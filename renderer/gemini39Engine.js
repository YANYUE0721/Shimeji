/*
 * Gamini 39-Layer WebGL2 Hierarchical Live2D-Grade Renderer
 * 100% original renderer written for Gamini desktop pet.
 * Drives assets/ai-gemini/rig.json (39 RGBA parts, ZipZipPipe fan art).
 * Features:
 *  - Hardware stencil-buffer clipBy masks (eyes, mouth, neck shadow)
 *  - Tilted facial-axis (-22.6 deg) aligned blink, iris tracking & 6-layer lip sync
 *  - 2.5D head/body parallax + cheek-grip arm tracking + 2nd-order hair/skirt/tail springs
 *  - Premultiplied-alpha WebGL2 rendering with zero halo fringes at native 60 FPS
 */
(function initGemini39Engine(global) {
  'use strict';

  function clamp(v, lo, hi) {
    return v < lo ? lo : (v > hi ? hi : v);
  }

  function smoothstep(edge0, edge1, x) {
    const t = clamp((x - edge0) / (edge1 - edge0 || 1e-6), 0, 1);
    return t * t * (3 - 2 * t);
  }

  function rotateAround(x, y, cx, cy, angle) {
    const c = Math.cos(angle);
    const s = Math.sin(angle);
    const dx = x - cx;
    const dy = y - cy;
    return [cx + dx * c - dy * s, cy + dx * s + dy * c];
  }

  class Gemini39Renderer {
    constructor(canvas) {
      this.canvas = canvas;
      this.gl = null;
      this.prog = null;
      this.loc = null;
      this.vbo = null;
      this.ibo = null;

      this.rig = null;
      this.parts = [];
      this.partMap = new Map();
      this.loading = false;
      this.ready = false;
      this.loadedUrl = '';
      this.lastError = '';

      this.viewW = 1;
      this.viewH = 1;
      this.dpr = 1;

      // Bounding metrics computed from rig
      this.footX = 578;
      this.footY = 1427;
      this.contentH = 1341;
      this.faceAxisRad = -22.6 * (Math.PI / 180);

      // Continuous 60 FPS physics & expression state
      this.state = {
        yaw: 0,
        pitch: 0,
        roll: 0,
        eyeX: 0,
        eyeY: 0,
        blink: 0,
        blinkL: 0,
        blinkR: 0,
        starry: 0,
        pout: 0,
        mouthOpen: 0,
        browLift: 0,
        breath: 0,
        earTwitch: 0,
        // 2nd-order damped springs
        hairX: 0,
        hairVx: 0,
        hairY: 0,
        hairVy: 0,
        skirtX: 0,
        skirtVx: 0,
        tailX: 0,
        tailVx: 0,
        armL: 0,
        armLv: 0,
        eyeHiX: 0,
        eyeHiVx: 0,
        prevYaw: 0,
        prevPetX: null,
        patBoost: 0,
        winkTimer: 0,
      };
    }

    initGL() {
      if (this.gl) return true;
      const gl =
        this.canvas.getContext('webgl2', {
          alpha: true,
          premultipliedAlpha: true,
          antialias: true,
          stencil: true,
          depth: false,
          powerPreference: 'high-performance',
        }) ||
        this.canvas.getContext('webgl', {
          alpha: true,
          premultipliedAlpha: true,
          antialias: true,
          stencil: true,
          depth: false,
        });
      if (!gl) {
        this.lastError = 'WebGL 不可用';
        return false;
      }
      this.gl = gl;

      const vsSrc = `
        attribute vec2 aPos;
        attribute vec2 aUv;
        varying vec2 vUv;
        void main() {
          vUv = aUv;
          gl_Position = vec4(aPos, 0.0, 1.0);
        }
      `;
      const fsSrc = `
        precision mediump float;
        uniform sampler2D uTex;
        uniform float uAlpha;
        uniform int uMaskMode;
        varying vec2 vUv;
        void main() {
          vec4 c = texture2D(uTex, vUv);
          if (uMaskMode == 1) {
            if (c.a < 0.06) discard;
            gl_FragColor = vec4(1.0);
            return;
          }
          vec4 outC = c * uAlpha;
          if (outC.a < 0.004) discard;
          gl_FragColor = outC;
        }
      `;

      const compile = (type, src) => {
        const sh = gl.createShader(type);
        gl.shaderSource(sh, src);
        gl.compileShader(sh);
        if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
          throw new Error(gl.getShaderInfoLog(sh) || 'Shader compile failed');
        }
        return sh;
      };

      const vs = compile(gl.VERTEX_SHADER, vsSrc);
      const fs = compile(gl.FRAGMENT_SHADER, fsSrc);
      const prog = gl.createProgram();
      gl.attachShader(prog, vs);
      gl.attachShader(prog, fs);
      gl.linkProgram(prog);
      if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
        throw new Error(gl.getProgramInfoLog(prog) || 'Program link failed');
      }
      this.prog = prog;
      this.loc = {
        aPos: gl.getAttribLocation(prog, 'aPos'),
        aUv: gl.getAttribLocation(prog, 'aUv'),
        uTex: gl.getUniformLocation(prog, 'uTex'),
        uAlpha: gl.getUniformLocation(prog, 'uAlpha'),
        uMaskMode: gl.getUniformLocation(prog, 'uMaskMode'),
      };
      this.vbo = gl.createBuffer();
      this.ibo = gl.createBuffer();

      gl.enable(gl.BLEND);
      gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
      return true;
    }

    resize(viewW, viewH, dpr) {
      this.viewW = Math.max(1, viewW);
      this.viewH = Math.max(1, viewH);
      this.dpr = Math.max(1, dpr || 1);
      const pw = Math.round(this.viewW * this.dpr);
      const ph = Math.round(this.viewH * this.dpr);
      if (this.canvas.width !== pw || this.canvas.height !== ph) {
        this.canvas.width = pw;
        this.canvas.height = ph;
      }
      if (this.gl) {
        this.gl.viewport(0, 0, pw, ph);
      }
    }

    async load(rigUrl, baseDir) {
      if (this.loadedUrl === rigUrl && (this.ready || this.loading)) return;
      if (!this.initGL()) return;
      this.loading = true;
      this.ready = false;
      this.loadedUrl = rigUrl;
      this.lastError = '';

      try {
        const res = await fetch(rigUrl);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const rig = await res.json();
        this.rig = rig;

        if (rig.eyeLCenter && rig.eyeRCenter) {
          this.faceAxisRad = Math.atan2(
            rig.eyeLCenter[1] - rig.eyeRCenter[1],
            rig.eyeLCenter[0] - rig.eyeRCenter[0]
          );
        }

        // Compute tight bounding box for crisp taskbar foot alignment
        let minY = rig.canvasHeight || 1536;
        let maxY = 0;
        for (const p of rig.parts || []) {
          if (p.bounds) {
            minY = Math.min(minY, p.bounds.y);
            maxY = Math.max(maxY, p.bounds.y + p.bounds.h);
          }
        }
        this.footX = rig.headPivot ? rig.headPivot[0] : (rig.canvasWidth || 1152) * 0.5;
        this.footY = maxY > 0 ? maxY : 1427;
        this.contentH = Math.max(200, this.footY - minY);

        const sorted = [...(rig.parts || [])].sort((a, b) => a.zIndex - b.zIndex);
        const loadedParts = await Promise.all(
          sorted.map((p) => this._loadPart(p, baseDir))
        );

        // Clean up any old textures
        this.disposeTextures();
        this.parts = loadedParts;
        this.partMap.clear();
        for (const lp of loadedParts) {
          this.partMap.set(lp.id, lp);
        }

        this.ready = true;
        this.loading = false;
      } catch (err) {
        console.error('Gemini39Renderer load error:', err);
        this.lastError = err.message || String(err);
        this.loading = false;
        this.ready = false;
      }
    }

    _loadPart(def, baseDir) {
      return new Promise((resolve, reject) => {
        const img = new Image();
        img.onload = () => {
          const gl = this.gl;
          const tex = gl.createTexture();
          gl.bindTexture(gl.TEXTURE_2D, tex);
          gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
          gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, img);

          const cols = Math.max(2, Math.min(18, def.meshCols || 8));
          const rows = Math.max(2, Math.min(20, def.meshRows || 8));
          const vertCount = (cols + 1) * (rows + 1);
          const idxList = [];
          for (let r = 0; r < rows; r++) {
            for (let c = 0; c < cols; c++) {
              const i0 = r * (cols + 1) + c;
              const i1 = i0 + 1;
              const i2 = i0 + (cols + 1);
              const i3 = i2 + 1;
              idxList.push(i0, i1, i2, i1, i3, i2);
            }
          }

          const ibo = gl.createBuffer();
          gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ibo);
          gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, new Uint16Array(idxList), gl.STATIC_DRAW);

          resolve({
            ...def,
            tex,
            ibo,
            indexCount: idxList.length,
            cols,
            rows,
            vertBuf: new Float32Array(vertCount * 4), // x, y, u, v
            lastAlpha: 1,
          });
        };
        img.onerror = () => reject(new Error(`无法加载贴图 ${def.src}`));
        const rel = String(def.src || '').replace(/^\.?\//, '');
        img.src = `${baseDir}${rel}`;
      });
    }

    disposeTextures() {
      if (!this.gl) return;
      for (const p of this.parts) {
        if (p.tex) this.gl.deleteTexture(p.tex);
        if (p.ibo) this.gl.deleteBuffer(p.ibo);
      }
      this.parts = [];
    }

    triggerReaction(kind) {
      const s = this.state;
      if (kind === 'pat' || kind === 'happy') {
        s.patBoost = 2.4;
        s.tailVx += (Math.random() < 0.5 ? 1 : -1) * 8.5;
        s.hairVx += (Math.random() < 0.5 ? 1 : -1) * 5.0;
        s.armLv += 4.2;
        if (kind === 'pat') s.winkTimer = 0.55;
      } else if (kind === 'tap') {
        s.patBoost = Math.max(s.patBoost, 1.3);
        s.tailVx += 6.0;
        s.hairVy -= 3.5;
      }
    }

    updatePhysics(ctxState) {
      const s = this.state;
      const dt = Math.min(0.05, Math.max(0.001, ctxState.dt || 0.016));
      const now = ctxState.now || performance.now();
      const tSec = now * 0.001;

      const quietGame = Boolean(ctxState.quietGame);
      const isDragging = Boolean(ctxState.isDragging);
      const isWalking = Boolean(ctxState.isWalking);
      const isSleepy = Boolean(ctxState.isSleepy);
      const isThinking = Boolean(ctxState.isThinking);
      const isHappy = Boolean(ctxState.isHappy);
      const isTalking = Boolean(ctxState.isTalking);
      const isHovered = Boolean(ctxState.isHovered);

      if (s.patBoost > 0) s.patBoost = Math.max(0, s.patBoost - dt);
      if (s.winkTimer > 0) s.winkTimer = Math.max(0, s.winkTimer - dt);

      // 1. Calm realistic breathing (~15 breaths/min)
      s.breath = Math.sin(tSec * 1.55) + 0.22 * Math.sin(tSec * 3.1 - 0.5);

      // 2. Smooth cursor gaze & 3D head orientation
      let targetYaw = 0;
      let targetPitch = 0;
      let targetEyeX = 0;
      let targetEyeY = 0;

      const petTilt = Number(ctxState.petTilt) || 0;
      const petX = Number(ctxState.petX) || 0;
      const petY = Number(ctxState.petY) || 0;
      const mouseX = Number(ctxState.mouseX) || petX;
      const mouseY = Number(ctxState.mouseY) || petY;
      const targetH = Math.max(1, Number(ctxState.targetH) || 300);

      if (isSleepy) {
        targetYaw = Math.sin(tSec * 0.6) * 0.08;
        targetPitch = 0.35 + Math.max(0, Math.sin(tSec * 1.3)) * 0.16;
      } else if (!quietGame && !isDragging && ctxState.cursorRecent) {
        const dx = clamp((mouseX - petX) / 360, -1, 1);
        const dy = clamp((mouseY - (petY - targetH * 0.78)) / 320, -1, 1);
        targetYaw = dx * 0.85;
        targetPitch = dy * 0.72;
        targetEyeX = dx * 1.0;
        targetEyeY = dy * 0.9;
      } else if (isWalking) {
        const dir = ctxState.facing >= 0 ? 1 : -1;
        targetYaw = dir * 0.55;
        targetPitch = -0.05;
        targetEyeX = dir * 0.72;
        targetEyeY = -0.05;
      } else {
        targetYaw = Math.sin(tSec * 0.55) * (quietGame ? 0.10 : 0.24);
        targetPitch = Math.sin(tSec * 0.38 + 1.1) * (quietGame ? 0.05 : 0.12);
        targetEyeX = Math.sin(tSec * 0.62) * (quietGame ? 0.12 : 0.32);
        targetEyeY = Math.sin(tSec * 0.44) * 0.12;
      }

      const gazeDamp = Math.min(1, dt * 6.5);
      const eyeDamp = Math.min(1, dt * 11.0);
      s.prevYaw = s.yaw;
      s.yaw += (targetYaw - s.yaw) * gazeDamp;
      s.pitch += (targetPitch - s.pitch) * gazeDamp;
      s.eyeX += (targetEyeX - s.eyeX) * eyeDamp;
      s.eyeY += (targetEyeY - s.eyeY) * eyeDamp;

      // Head roll (playful curiosity tilt + music/talking rhythm)
      let targetRoll = s.yaw * 0.065;
      if (isHappy || s.patBoost > 0.2) {
        targetRoll += Math.sin(tSec * 3.8) * 0.065;
      } else if (isTalking) {
        targetRoll += Math.sin(tSec * 3.1) * 0.038;
      } else if (isThinking) {
        targetRoll -= 0.065;
      } else if (isDragging) {
        targetRoll = clamp(-petTilt * 0.45, -0.18, 0.18);
      } else if (!quietGame) {
        targetRoll += Math.sin(tSec * 0.95 - 0.4) * 0.028;
      }
      s.roll += (targetRoll - s.roll) * Math.min(1, dt * 6.0);

      // 3. Expressions: Blink, Starry Eyes, Pout, Brows, Lip Sync
      const baseBlink = isSleepy ? 1.0 : clamp(ctxState.blink || 0, 0, 1);
      s.blink = baseBlink;
      s.blinkL = baseBlink;
      s.blinkR = s.winkTimer > 0 ? Math.max(baseBlink, Math.sin((s.winkTimer / 0.55) * Math.PI)) : baseBlink;

      const wantStarry = !isSleepy && !isDragging && (isHappy || s.patBoost > 0.3 || (isHovered && !quietGame));
      s.starry += ((wantStarry ? 1 : 0) - s.starry) * Math.min(1, dt * 8.0);

      const wantPout = !isSleepy && !isTalking && (isDragging || isThinking || ctxState.isPout);
      s.pout += ((wantPout ? 1 : 0) - s.pout) * Math.min(1, dt * 9.0);

      const targetMouth = isSleepy ? 0 : clamp(ctxState.mouthOpen || 0, 0, 1);
      s.mouthOpen += (targetMouth - s.mouthOpen) * Math.min(1, dt * 20.0);

      const targetBrow = isDragging ? 0.9 : (wantStarry ? 0.55 : (isThinking ? -0.45 : (isTalking ? 0.25 : 0)));
      s.browLift += (targetBrow - s.browLift) * Math.min(1, dt * 7.5);
      s.earTwitch = (ctxState.earL || 0) - (ctxState.earR || 0);

      // 4. Secondary 2nd-order spring physics (hair, skirt/ribbons, cat tail, left arm, eye highlights)
      const petDx = s.prevPetX === null ? 0 : clamp((petX - s.prevPetX) / Math.max(dt, 0.008), -700, 700);
      s.prevPetX = petX;
      const yawVel = (s.yaw - s.prevYaw) / Math.max(dt, 0.008);

      const windX = -petDx * 0.0038 - yawVel * 0.16 - petTilt * 1.45 + Math.sin(tSec * 1.35) * 0.14;
      s.hairVx += ((windX - s.hairX) * 44 - s.hairVx * 8.5) * dt;
      s.hairX = clamp(s.hairX + s.hairVx * dt, -1.6, 1.6);

      const hairTargetY = isWalking ? Math.abs(Math.sin(ctxState.walkPhase || 0)) * 0.35 : (s.breath * 0.08);
      s.hairVy += ((hairTargetY - s.hairY) * 56 - s.hairVy * 10.5) * dt;
      s.hairY = clamp(s.hairY + s.hairVy * dt, -0.8, 0.8);

      const skirtTarget = -petDx * 0.0042 - petTilt * 1.6 + Math.sin(tSec * 1.7 + 0.5) * 0.12;
      s.skirtVx += ((skirtTarget - s.skirtX) * 38 - s.skirtVx * 7.8) * dt;
      s.skirtX = clamp(s.skirtX + s.skirtVx * dt, -1.5, 1.5);

      const tailFreq = isDragging ? 7.2 : ((isHappy || s.patBoost > 0.2) ? 4.4 : (isWalking ? 3.8 : (quietGame ? 1.1 : 1.9)));
      const tailAmp = isDragging ? 1.15 : ((isHappy || s.patBoost > 0.2) ? 1.05 : (isWalking ? 0.85 : (quietGame ? 0.30 : 0.58)));
      const tailTarget = Math.sin(tSec * tailFreq) * tailAmp - petDx * 0.0022;
      s.tailVx += ((tailTarget - s.tailX) * 42 - s.tailVx * 7.2) * dt;
      s.tailX = clamp(s.tailX + s.tailVx * dt, -1.6, 1.6);

      const armTarget = isWalking
        ? Math.sin(ctxState.walkPhase || 0) * 0.24
        : (isHappy || s.patBoost > 0.2 ? Math.sin(tSec * 4.6) * 0.16 : Math.sin(tSec * 1.45) * 0.045);
      s.armLv += ((armTarget - s.armL) * 46 - s.armLv * 9.5) * dt;
      s.armL = clamp(s.armL + s.armLv * dt, -0.5, 0.5);

      const hiTarget = s.eyeX * 0.55 + Math.sin(tSec * 3.4) * 0.22;
      s.eyeHiVx += ((hiTarget - s.eyeHiX) * 90 - s.eyeHiVx * 11.0) * dt;
      s.eyeHiX = clamp(s.eyeHiX + s.eyeHiVx * dt, -1.2, 1.2);
    }

    _computeHeadPoint(x, y, depth, isHeadLocal = true) {
      const s = this.state;
      const hp = this.rig.headPivot || [578, 344.11];
      let px = x;
      let py = y;
      if (isHeadLocal) {
        // Subtle 3D perspective compression on head turn
        const dxCenter = px - hp[0];
        px += s.yaw * 10.5 * depth - (dxCenter * Math.abs(s.yaw) * 0.045 * depth);
        py += s.pitch * 6.5 * depth;
        [px, py] = rotateAround(px, py, hp[0], hp[1], s.roll);
      }
      return [px, py];
    }

    _computeBodyPoint(x, y, ctxState) {
      const s = this.state;
      const upperW = smoothstep(1380, 620, y);
      let px = x;
      let py = y;

      // Gentle breathing expansion & upper-body lift (shoes stay planted at footY!)
      py -= s.breath * 4.5 * upperW;
      px += s.yaw * 7.5 * upperW;

      // Subtle body tilt around feet (or chest when airborne/dragged)
      const petTilt = Number(ctxState.petTilt) || 0;
      const tiltAngle = (ctxState.isDragging || ctxState.isAirborne)
        ? petTilt * 0.52
        : (petTilt * 0.26 + s.yaw * 0.024);
      const pivotY = (ctxState.isDragging || ctxState.isAirborne) ? 540 : this.footY;
      [px, py] = rotateAround(px, py, this.footX, pivotY, tiltAngle);

      // Gentle bounce when walking or joyful
      const walkBob = ctxState.isWalking
        ? -Math.abs(Math.sin(ctxState.walkPhase || 0)) * 22
        : (ctxState.isHappy ? -Math.abs(Math.sin((ctxState.now || 0) * 0.006)) * 10 : 0);
      py += walkBob;
      return [px, py];
    }

    _getPartOpacity(id) {
      const s = this.state;
      // Eyes: smooth crossfade between open eye layers and closed eyelid layers!
      if (id.startsWith('eye_L_')) {
        const b = s.blinkL;
        if (id === 'eye_L_closed') return smoothstep(0.54, 0.84, b);
        const openA = 1 - smoothstep(0.64, 0.90, b);
        if (id === 'eye_L_starry') return openA * s.starry;
        return openA;
      }
      if (id.startsWith('eye_R_')) {
        const b = s.blinkR;
        if (id === 'eye_R_closed') return smoothstep(0.54, 0.84, b);
        const openA = 1 - smoothstep(0.64, 0.90, b);
        if (id === 'eye_R_starry') return openA * s.starry;
        return openA;
      }

      // Mouth: 6-layer lip sync + pout + cute ':3' closed smile
      if (id.startsWith('mouth_')) {
        const openT = smoothstep(0.06, 0.22, s.mouthOpen);
        const poutT = s.pout * (1 - openT);
        const closedT = (1 - openT) * (1 - poutT);
        if (id === 'mouth_closed') return closedT;
        if (id === 'mouth_pout') return poutT;
        return openT;
      }
      return 1.0;
    }

    _deformPartVertex(part, rawX, rawY, u, v, ctxState, gripDelta) {
      const s = this.state;
      const id = part.id;
      const piv = part.pivot || [this.footX, this.footY];
      const b = part.bounds;
      const nowSec = (ctxState.now || 0) * 0.001;

      let x = rawX;
      let y = rawY;

      // A. Local feature animations BEFORE head/body transform
      if (id.startsWith('eye_L_') || id.startsWith('eye_R_')) {
        const isL = id.startsWith('eye_L_');
        const ec = isL ? (this.rig.eyeLCenter || piv) : (this.rig.eyeRCenter || piv);
        const blink = isL ? s.blinkL : s.blinkR;

        // Transform into tilted facial-axis space (-22.6 deg) so blink & gaze match her head tilt 100%!
        const cosA = Math.cos(-this.faceAxisRad);
        const sinA = Math.sin(-this.faceAxisRad);
        let lx = (x - ec[0]) * cosA - (y - ec[1]) * sinA;
        let ly = (x - ec[0]) * sinA + (y - ec[1]) * cosA;

        if (id.endsWith('_iris')) {
          lx += s.eyeX * 5.2;
          ly += s.eyeY * 3.4;
        } else if (id.endsWith('_highlight_main')) {
          lx += s.eyeX * 5.6 + s.eyeHiX * 1.4;
          ly += s.eyeY * 3.6 + Math.sin(nowSec * 4.2) * 0.7;
        } else if (id.endsWith('_starry')) {
          const pulse = 0.94 + 0.12 * Math.sin(nowSec * 6.0);
          lx = lx * pulse + s.eyeX * 5.2;
          ly = ly * pulse + s.eyeY * 3.4;
        }

        if (id.endsWith('_sclera') || id.endsWith('_iris') || id.endsWith('_highlight_main') || id.endsWith('_starry')) {
          const sy = Math.max(0.08, 1 - blink * 1.12);
          ly *= sy;
        } else if (id.endsWith('_lashes_upper') || id.endsWith('_crease')) {
          ly = ly * (1 - blink * 0.35) + blink * 11.5;
        } else if (id.endsWith('_lashes_lower')) {
          ly -= blink * 2.5;
        }

        // Rotate back from tilted facial-axis space
        const cosB = Math.cos(this.faceAxisRad);
        const sinB = Math.sin(this.faceAxisRad);
        x = ec[0] + lx * cosB - ly * sinB;
        y = ec[1] + lx * sinB + ly * cosB;

        [x, y] = this._computeHeadPoint(x, y, 0.68, true);
      } else if (id.startsWith('mouth_')) {
        const mc = this.rig.mouthCenter || piv;
        const cosA = Math.cos(-this.faceAxisRad);
        const sinA = Math.sin(-this.faceAxisRad);
        let lx = (x - mc[0]) * cosA - (y - mc[1]) * sinA;
        let ly = (x - mc[0]) * sinA + (y - mc[1]) * cosA;

        if (id !== 'mouth_closed' && id !== 'mouth_pout') {
          const vowelW = 0.92 + 0.15 * Math.sin(nowSec * 14.0);
          const openSy = 0.36 + 0.84 * s.mouthOpen;
          lx *= vowelW;
          ly *= openSy;
        } else if (id === 'mouth_closed' && s.starry > 0.1) {
          // Subtle happier smile curve when starry/happy
          lx *= 1 + s.starry * 0.06;
          ly -= Math.abs(lx) * s.starry * 0.08;
        }

        const cosB = Math.cos(this.faceAxisRad);
        const sinB = Math.sin(this.faceAxisRad);
        x = mc[0] + lx * cosB - ly * sinB;
        y = mc[1] + lx * sinB + ly * cosB;

        [x, y] = this._computeHeadPoint(x, y, 0.74, true);
      } else if (id === 'brow_L' || id === 'brow_R') {
        y -= s.browLift * 4.5;
        [x, y] = this._computeHeadPoint(x, y, 0.72, true);
      } else if (id === 'nose') {
        [x, y] = this._computeHeadPoint(x, y, 0.88, true);
      } else if (id === 'face_base') {
        [x, y] = this._computeHeadPoint(x, y, 0.30, true);
      } else if (id === 'headdress_main') {
        // Subtle cat-ear twitch at the top corners of the ears!
        const topW = smoothstep(210, 95, y);
        const sideSign = x < piv[0] ? -1 : 1;
        const twitch = s.earTwitch * topW * (sideSign < 0 ? 1 : -1);
        y -= Math.abs(twitch) * 6.5;
        x += twitch * 5.0;
        [x, y] = this._computeHeadPoint(x, y, 0.62, true);
      } else if (id === 'hair_bangs') {
        const t = clamp((y - piv[1]) / Math.max(1, b.y + b.h - piv[1]), 0, 1);
        const w = t * t;
        x += s.hairX * 15 * w + Math.sin(nowSec * 2.1 + u * 3.0) * 2.5 * w;
        y += s.hairY * 6 * w;
        [x, y] = this._computeHeadPoint(x, y, 0.94, true);
      } else if (id === 'hair_side_L' || id === 'hair_side_R') {
        const t = clamp((y - piv[1]) / Math.max(1, b.y + b.h - piv[1]), 0, 1);
        const w = t * t;
        const phase = id === 'hair_side_L' ? 0.5 : 2.1;
        x += s.hairX * 28 * w + Math.sin(nowSec * 1.95 + t * 2.4 + phase) * 5.0 * w;
        y += s.hairY * 10 * w;
        [x, y] = this._computeHeadPoint(x, y, 0.85, true);
      } else if (id === 'back_hair') {
        const t = clamp((y - piv[1]) / Math.max(1, b.y + b.h - piv[1]), 0, 1);
        const w = t * t;
        // Flowing silk hair wave + reverse 2.5D head parallax!
        x += s.hairX * 42 * w + Math.sin(nowSec * 1.7 + t * 2.8 + u * 2.0) * 8.5 * w;
        y += s.hairY * 14 * w;
        const hp = this.rig.headPivot || [578, 344.11];
        x -= s.yaw * 13.5 * (0.4 + 0.6 * (1 - t));
        y -= s.pitch * 6.5 * (0.4 + 0.6 * (1 - t));
        [x, y] = rotateAround(x, y, hp[0], hp[1], s.roll * (0.45 * (1 - t * 0.5)));
      } else if (id === 'cat_tail') {
        // Fluid S-curve wagging cat tail anchored strictly at tail root (609, 810)!
        const dx = x - piv[0];
        const dy = y - piv[1];
        const dist = Math.hypot(dx, dy);
        const t = clamp(dist / 420, 0, 1);
        const w = t * t;
        const sCurve = Math.sin(t * 2.6 - nowSec * 3.0) * 14 * w;
        [x, y] = rotateAround(x, y, piv[0], piv[1], s.tailX * 0.16 * w);
        x += s.tailX * 36 * w + sCurve;
        y -= Math.abs(s.tailX) * 10 * w;
      } else if (id === 'skirt_pleated') {
        const t = clamp((y - piv[1]) / Math.max(1, b.y + b.h - piv[1]), 0, 1);
        const w = t * t;
        x += s.skirtX * 26 * w + Math.sin(nowSec * 2.2 + u * 4.0) * 4.0 * w;
        y += Math.abs(s.skirtX) * 4 * w;
      } else if (id === 'skirt_ribbons') {
        const t = clamp((y - piv[1]) / Math.max(1, b.y + b.h - piv[1]), 0, 1);
        const w = t * t;
        const sidePhase = u < 0.5 ? 0 : 1.7;
        x += s.skirtX * 44 * w + Math.sin(nowSec * 2.0 + t * 3.0 + sidePhase) * 9.5 * w;
        y += Math.sin(nowSec * 1.6 + sidePhase) * 5.0 * w;
      } else if (id === 'arm_L') {
        [x, y] = rotateAround(x, y, piv[0], piv[1], s.armL);
      } else if (id === 'arm_R') {
        // Keep shoulder locked while fingertip follows her cheek grip point smoothly!
        const distFromShoulder = Math.hypot(x - piv[0], y - piv[1]);
        const gripAt = part.grip?.at || [551, 329];
        const refDist = Math.max(40, Math.hypot(gripAt[0] - piv[0], gripAt[1] - piv[1]));
        const gw = smoothstep(0.10, 0.95, distFromShoulder / refDist);
        x += gripDelta[0] * gw;
        y += gripDelta[1] * gw;
      } else if (id === 'jacket_torso') {
        // Subtle breathing chest expansion
        const cx = piv[0];
        const cy = piv[1] + 75;
        x = cx + (x - cx) * (1 + s.breath * 0.009);
        y = cy + (y - cy) * (1 + s.breath * 0.006);
      } else if (id === 'neck_shadow') {
        y += s.pitch * 3.5;
        x += s.yaw * 2.5;
      } else if (id === 'body_inner') {
        // Subtle walking stride weight-shift on lower legs/boots
        if (ctxState.isWalking && y > 860) {
          const legT = smoothstep(860, 1410, y);
          const ph = ctxState.walkPhase || 0;
          const isLeftBoot = x > 580;
          const swing = Math.sin(ph + (isLeftBoot ? Math.PI : 0));
          x += swing * 18 * legT;
          y -= Math.max(0, Math.cos(ph + (isLeftBoot ? Math.PI : 0))) * 16 * legT;
        }
      }

      // B. Global grounded body transform
      return this._computeBodyPoint(x, y, ctxState);
    }

    render(drawFeetX, drawFeetY, targetH, ctxState) {
      if (!this.ready || !this.gl || !this.parts.length) return false;
      const gl = this.gl;

      this.updatePhysics({ ...ctxState, targetH });

      gl.clearColor(0, 0, 0, 0);
      gl.clearStencil(0);
      gl.clear(gl.COLOR_BUFFER_BIT | gl.STENCIL_BUFFER_BIT);
      gl.useProgram(this.prog);

      const scale = targetH / this.contentH;
      const invW = 2 / this.viewW;
      const invH = 2 / this.viewH;

      // Precompute cheek grip delta so arm_R's fingertip stays glued to face_base!
      const armRPart = this.partMap.get('arm_R');
      let gripDelta = [0, 0];
      if (armRPart?.grip?.at) {
        const [gx, gy] = armRPart.grip.at;
        const [ngX, ngY] = this._computeHeadPoint(gx, gy, 0.30, true);
        gripDelta = [ngX - gx, ngY - gy];
      }

      const toNdc = (cx, cy) => {
        const sx = drawFeetX + (cx - this.footX) * scale;
        const sy = drawFeetY + (cy - this.footY) * scale;
        return [sx * invW - 1, 1 - sy * invH];
      };

      const buildMesh = (part) => {
        const b = part.bounds;
        const cols = part.cols;
        const rows = part.rows;
        const vb = part.vertBuf;
        let ptr = 0;
        for (let r = 0; r <= rows; r++) {
          const v = r / rows;
          const ry = b.y + v * b.h;
          for (let c = 0; c <= cols; c++) {
            const u = c / cols;
            const rx = b.x + u * b.w;
            const [dx, dy] = this._deformPartVertex(part, rx, ry, u, v, ctxState, gripDelta);
            const [nx, ny] = toNdc(dx, dy);
            vb[ptr++] = nx;
            vb[ptr++] = ny;
            vb[ptr++] = u;
            vb[ptr++] = v;
          }
        }
      };

      const drawPartMesh = (part, alpha, maskMode) => {
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, part.tex);
        gl.uniform1i(this.loc.uTex, 0);
        gl.uniform1f(this.loc.uAlpha, alpha);
        gl.uniform1i(this.loc.uMaskMode, maskMode);

        gl.bindBuffer(gl.ARRAY_BUFFER, this.vbo);
        gl.bufferData(gl.ARRAY_BUFFER, part.vertBuf, gl.DYNAMIC_DRAW);
        gl.enableVertexAttribArray(this.loc.aPos);
        gl.vertexAttribPointer(this.loc.aPos, 2, gl.FLOAT, false, 16, 0);
        gl.enableVertexAttribArray(this.loc.aUv);
        gl.vertexAttribPointer(this.loc.aUv, 2, gl.FLOAT, false, 16, 8);

        gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, part.ibo);
        gl.drawElements(gl.TRIANGLES, part.indexCount, gl.UNSIGNED_SHORT, 0);
      };

      let activeClipId = null;

      for (let i = 0; i < this.parts.length; i++) {
        const part = this.parts[i];
        if (part.visible === false) continue;

        const alpha = (part.opacity ?? 1) * this._getPartOpacity(part.id);
        part.lastAlpha = alpha;
        if (alpha <= 0.005) continue;

        buildMesh(part);

        const wantClip = part.clipBy || null;
        if (wantClip !== activeClipId) {
          if (wantClip) {
            const maskPart = this.partMap.get(wantClip);
            if (maskPart && maskPart.lastAlpha > 0.005) {
              gl.enable(gl.STENCIL_TEST);
              gl.clear(gl.STENCIL_BUFFER_BIT);
              gl.colorMask(false, false, false, false);
              gl.stencilFunc(gl.ALWAYS, 1, 0xff);
              gl.stencilOp(gl.KEEP, gl.KEEP, gl.REPLACE);
              drawPartMesh(maskPart, 1.0, 1);

              gl.colorMask(true, true, true, true);
              gl.stencilFunc(gl.EQUAL, 1, 0xff);
              gl.stencilOp(gl.KEEP, gl.KEEP, gl.KEEP);
              activeClipId = wantClip;
            } else {
              gl.disable(gl.STENCIL_TEST);
              activeClipId = null;
              continue; // mask invisible -> skip clipped child!
            }
          } else {
            gl.disable(gl.STENCIL_TEST);
            activeClipId = null;
          }
        }

        drawPartMesh(part, alpha, 0);
      }

      if (activeClipId) {
        gl.disable(gl.STENCIL_TEST);
      }
      return true;
    }
  }

  global.Gemini39Renderer = Gemini39Renderer;
})(window);
