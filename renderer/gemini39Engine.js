/*
 * Gamini 39-Layer WebGL2 Hierarchical Live2D-Grade Renderer
 * 100% original renderer written for Gamini desktop pet.
 * Drives assets/ai-gemini/rig.json (39 RGBA parts, ZipZipPipe fan art).
 * Features:
 *  - Zero-GC-allocation per-frame vertex deformer (precomputed trig + scalar registers)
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

  // Classify part role once at load time (integer tag avoids string startsWith/endsWith in inner vertex loop!)
  const ROLE_OTHER = 0;
  const ROLE_EYE_L_SCLERA = 1;
  const ROLE_EYE_L_IRIS = 2;
  const ROLE_EYE_L_HI = 3;
  const ROLE_EYE_L_STAR = 4;
  const ROLE_EYE_L_LASH_UP = 5;
  const ROLE_EYE_L_LASH_LO = 6;
  const ROLE_EYE_L_CLOSED = 7;
  const ROLE_EYE_R_SCLERA = 8;
  const ROLE_EYE_R_IRIS = 9;
  const ROLE_EYE_R_HI = 10;
  const ROLE_EYE_R_STAR = 11;
  const ROLE_EYE_R_LASH_UP = 12;
  const ROLE_EYE_R_LASH_LO = 13;
  const ROLE_EYE_R_CLOSED = 14;
  const ROLE_MOUTH_CLOSED = 15;
  const ROLE_MOUTH_POUT = 16;
  const ROLE_MOUTH_OPEN = 17;
  const ROLE_BROW = 18;
  const ROLE_NOSE = 19;
  const ROLE_FACE = 20;
  const ROLE_HEADDRESS = 21;
  const ROLE_BANGS = 22;
  const ROLE_HAIR_SIDE_L = 23;
  const ROLE_HAIR_SIDE_R = 24;
  const ROLE_BACK_HAIR = 25;
  const ROLE_CAT_TAIL = 26;
  const ROLE_SKIRT = 27;
  const ROLE_RIBBONS = 28;
  const ROLE_ARM_L = 29;
  const ROLE_ARM_R = 30;
  const ROLE_JACKET = 31;
  const ROLE_NECK_SHADOW = 32;
  const ROLE_BODY_INNER = 33;

  function classifyPartRole(id) {
    if (id === 'eye_L_sclera') return ROLE_EYE_L_SCLERA;
    if (id === 'eye_L_iris') return ROLE_EYE_L_IRIS;
    if (id === 'eye_L_highlight_main') return ROLE_EYE_L_HI;
    if (id === 'eye_L_starry') return ROLE_EYE_L_STAR;
    if (id === 'eye_L_lashes_upper' || id === 'eye_L_crease') return ROLE_EYE_L_LASH_UP;
    if (id === 'eye_L_lashes_lower') return ROLE_EYE_L_LASH_LO;
    if (id === 'eye_L_closed') return ROLE_EYE_L_CLOSED;
    if (id === 'eye_R_sclera') return ROLE_EYE_R_SCLERA;
    if (id === 'eye_R_iris') return ROLE_EYE_R_IRIS;
    if (id === 'eye_R_highlight_main') return ROLE_EYE_R_HI;
    if (id === 'eye_R_starry') return ROLE_EYE_R_STAR;
    if (id === 'eye_R_lashes_upper' || id === 'eye_R_crease') return ROLE_EYE_R_LASH_UP;
    if (id === 'eye_R_lashes_lower') return ROLE_EYE_R_LASH_LO;
    if (id === 'eye_R_closed') return ROLE_EYE_R_CLOSED;
    if (id === 'mouth_closed') return ROLE_MOUTH_CLOSED;
    if (id === 'mouth_pout') return ROLE_MOUTH_POUT;
    if (id.startsWith('mouth_')) return ROLE_MOUTH_OPEN;
    if (id === 'brow_L' || id === 'brow_R') return ROLE_BROW;
    if (id === 'nose') return ROLE_NOSE;
    if (id === 'face_base') return ROLE_FACE;
    if (id === 'headdress_main') return ROLE_HEADDRESS;
    if (id === 'hair_bangs') return ROLE_BANGS;
    if (id === 'hair_side_L') return ROLE_HAIR_SIDE_L;
    if (id === 'hair_side_R') return ROLE_HAIR_SIDE_R;
    if (id === 'back_hair') return ROLE_BACK_HAIR;
    if (id === 'cat_tail') return ROLE_CAT_TAIL;
    if (id === 'skirt_pleated') return ROLE_SKIRT;
    if (id === 'skirt_ribbons') return ROLE_RIBBONS;
    if (id === 'arm_L') return ROLE_ARM_L;
    if (id === 'arm_R') return ROLE_ARM_R;
    if (id === 'jacket_torso') return ROLE_JACKET;
    if (id === 'neck_shadow') return ROLE_NECK_SHADOW;
    if (id === 'body_inner') return ROLE_BODY_INNER;
    return ROLE_OTHER;
  }

  class Gemini39Renderer {
    constructor(canvas) {
      this.canvas = canvas;
      this.gl = null;
      this.prog = null;
      this.loc = null;
      this.vbo = null;

      this.rig = null;
      this.parts = [];
      this.partMap = new Map();
      this.loading = false;
      this.ready = false;
      this.loadedUrl = '';
      this.loadedBaseDir = '';
      this.lastError = '';
      this._loadSeq = 0;

      if (this.canvas && typeof this.canvas.addEventListener === 'function') {
        this.canvas.addEventListener('webglcontextlost', (e) => {
          e.preventDefault();
          this.gl = null;
          this.prog = null;
          this.loc = null;
          this.vbo = null;
          this.ready = false;
          this.loading = false;
          this.parts = [];
          this.partMap.clear();
        });
        this.canvas.addEventListener('webglcontextrestored', () => {
          const url = this.loadedUrl;
          const dir = this.loadedBaseDir;
          this.loadedUrl = '';
          if (url) {
            this.load(url, dir).catch(() => {});
          }
        });
      }

      this.viewW = 1;
      this.viewH = 1;
      this.dpr = 1;

      // Bounding & facial-axis metrics cached once on load
      this.footX = 578;
      this.footY = 1427;
      this.contentH = 1341;
      this.headPivotX = 578;
      this.headPivotY = 344.11;
      this.eyeLX = 613.37;
      this.eyeLY = 264.89;
      this.eyeRX = 546.77;
      this.eyeRY = 292.63;
      this.mouthX = 588.62;
      this.mouthY = 313.31;
      this.faceAxisRad = -22.6 * (Math.PI / 180);
      this.cosFaceNeg = Math.cos(-this.faceAxisRad);
      this.sinFaceNeg = Math.sin(-this.faceAxisRad);
      this.cosFacePos = Math.cos(this.faceAxisRad);
      this.sinFacePos = Math.sin(this.faceAxisRad);

      // Zero-allocation per-frame scalar registers
      this._vx = 0;
      this._vy = 0;
      this._fNowSec = 0;
      this._fCosRoll = 1;
      this._fSinRoll = 0;
      this._fCosTilt = 1;
      this._fSinTilt = 0;
      this._fBodyPivotY = 1427;
      this._fWalkBob = 0;
      this._fStarPulse = 1;
      this._fHiBob = 0;
      this._fVowelW = 1;
      this._fOpenSy = 1;
      this._fCosArmL = 1;
      this._fSinArmL = 0;
      this._fGripDx = 0;
      this._fGripDy = 0;
      this._fIsWalking = false;
      this._fWalkPhase = 0;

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
      const seq = ++this._loadSeq;
      this.loading = true;
      this.ready = false;
      this.loadedUrl = rigUrl;
      this.loadedBaseDir = baseDir || '';
      this.lastError = '';

      try {
        const res = await fetch(rigUrl);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const rig = await res.json();
        if (seq !== this._loadSeq || !this.gl) return;
        this.rig = rig;

        if (rig.headPivot) {
          this.headPivotX = rig.headPivot[0];
          this.headPivotY = rig.headPivot[1];
        }
        if (rig.eyeLCenter) {
          this.eyeLX = rig.eyeLCenter[0];
          this.eyeLY = rig.eyeLCenter[1];
        }
        if (rig.eyeRCenter) {
          this.eyeRX = rig.eyeRCenter[0];
          this.eyeRY = rig.eyeRCenter[1];
        }
        if (rig.mouthCenter) {
          this.mouthX = rig.mouthCenter[0];
          this.mouthY = rig.mouthCenter[1];
        }
        if (rig.eyeLCenter && rig.eyeRCenter) {
          this.faceAxisRad = Math.atan2(this.eyeLY - this.eyeRY, this.eyeLX - this.eyeRX);
          this.cosFaceNeg = Math.cos(-this.faceAxisRad);
          this.sinFaceNeg = Math.sin(-this.faceAxisRad);
          this.cosFacePos = Math.cos(this.faceAxisRad);
          this.sinFacePos = Math.sin(this.faceAxisRad);
        }

        let minY = rig.canvasHeight || 1536;
        let maxY = 0;
        for (const p of rig.parts || []) {
          if (p.bounds) {
            minY = Math.min(minY, p.bounds.y);
            maxY = Math.max(maxY, p.bounds.y + p.bounds.h);
          }
        }
        this.footX = this.headPivotX;
        this.footY = maxY > 0 ? maxY : 1427;
        this.contentH = Math.max(200, this.footY - minY);

        const sorted = [...(rig.parts || [])].sort((a, b) => a.zIndex - b.zIndex);
        const settled = await Promise.allSettled(sorted.map((p) => this._loadPart(p, baseDir)));
        const fulfilled = settled.filter((r) => r.status === 'fulfilled').map((r) => r.value);
        const rejected = settled.find((r) => r.status === 'rejected');

        if (seq !== this._loadSeq || !this.gl || rejected) {
          if (this.gl) {
            for (const fp of fulfilled) {
              if (fp.tex) this.gl.deleteTexture(fp.tex);
              if (fp.ibo) this.gl.deleteBuffer(fp.ibo);
            }
          }
          if (rejected) throw rejected.reason;
          return;
        }

        this.disposeTextures();
        this.parts = fulfilled;
        this.partMap.clear();
        for (const lp of fulfilled) {
          this.partMap.set(lp.id, lp);
        }

        this.ready = true;
        this.loading = false;
      } catch (err) {
        if (seq !== this._loadSeq) return;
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
          if (!gl) {
            reject(new Error('WebGL 上下文已释放'));
            return;
          }
          const tex = gl.createTexture();
          gl.bindTexture(gl.TEXTURE_2D, tex);
          gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
          gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, img);

          const cols = Math.max(2, Math.min(14, def.meshCols || 8));
          const rows = Math.max(2, Math.min(16, def.meshRows || 8));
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

          const pivX = def.pivot ? def.pivot[0] : this.footX;
          const pivY = def.pivot ? def.pivot[1] : this.footY;
          const gripAt = def.grip?.at;
          const gripRefDist = gripAt ? Math.max(40, Math.hypot(gripAt[0] - pivX, gripAt[1] - pivY)) : 100;

          resolve({
            ...def,
            role: classifyPartRole(def.id),
            pivX,
            pivY,
            gripRefDist,
            tex,
            ibo,
            indexCount: idxList.length,
            cols,
            rows,
            vertBuf: new Float32Array(vertCount * 4),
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
        targetEyeX = dx;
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

      // 4. Secondary 2nd-order spring physics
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

      // 5. Cache per-frame trig & scalar constants ONCE (eliminates thousands of Math.cos/sin per frame!)
      this._fNowSec = tSec;
      this._fCosRoll = Math.cos(s.roll);
      this._fSinRoll = Math.sin(s.roll);
      const tiltAngle = (isDragging || ctxState.isAirborne) ? petTilt * 0.52 : (petTilt * 0.26 + s.yaw * 0.024);
      this._fCosTilt = Math.cos(tiltAngle);
      this._fSinTilt = Math.sin(tiltAngle);
      this._fBodyPivotY = (isDragging || ctxState.isAirborne) ? 540 : this.footY;
      this._fWalkBob = isWalking
        ? -Math.abs(Math.sin(ctxState.walkPhase || 0)) * 22
        : (isHappy ? -Math.abs(Math.sin(now * 0.006)) * 10 : 0);
      this._fStarPulse = 0.94 + 0.12 * Math.sin(tSec * 6.0);
      this._fHiBob = Math.sin(tSec * 4.2) * 0.7;
      this._fVowelW = 0.92 + 0.15 * Math.sin(tSec * 14.0);
      this._fOpenSy = 0.36 + 0.84 * s.mouthOpen;
      this._fCosArmL = Math.cos(s.armL);
      this._fSinArmL = Math.sin(s.armL);
      this._fIsWalking = isWalking;
      this._fWalkPhase = ctxState.walkPhase || 0;

      // Precompute cheek-grip delta ONCE per frame
      const armRPart = this.partMap.get('arm_R');
      if (armRPart?.grip?.at) {
        const gx = armRPart.grip.at[0];
        const gy = armRPart.grip.at[1];
        this._applyHeadTransform(gx, gy, 0.30);
        this._fGripDx = this._vx - gx;
        this._fGripDy = this._vy - gy;
      } else {
        this._fGripDx = 0;
        this._fGripDy = 0;
      }
    }

    _applyHeadTransform(x, y, depth) {
      const s = this.state;
      const hpx = this.headPivotX;
      const hpy = this.headPivotY;
      const px = x + s.yaw * 10.5 * depth - (x - hpx) * Math.abs(s.yaw) * 0.045 * depth;
      const py = y + s.pitch * 6.5 * depth;
      const dx = px - hpx;
      const dy = py - hpy;
      this._vx = hpx + dx * this._fCosRoll - dy * this._fSinRoll;
      this._vy = hpy + dx * this._fSinRoll + dy * this._fCosRoll;
    }

    // Kept as compatibility helper for unit tests
    _computeHeadPoint(x, y, depth) {
      this._applyHeadTransform(x, y, depth);
      return [this._vx, this._vy];
    }

    _getPartOpacity(part) {
      const s = this.state;
      const r = part.role;
      if (r >= ROLE_EYE_L_SCLERA && r <= ROLE_EYE_L_CLOSED) {
        const b = s.blinkL;
        if (r === ROLE_EYE_L_CLOSED) return smoothstep(0.54, 0.84, b);
        const openA = 1 - smoothstep(0.64, 0.90, b);
        return r === ROLE_EYE_L_STAR ? openA * s.starry : openA;
      }
      if (r >= ROLE_EYE_R_SCLERA && r <= ROLE_EYE_R_CLOSED) {
        const b = s.blinkR;
        if (r === ROLE_EYE_R_CLOSED) return smoothstep(0.54, 0.84, b);
        const openA = 1 - smoothstep(0.64, 0.90, b);
        return r === ROLE_EYE_R_STAR ? openA * s.starry : openA;
      }
      if (r >= ROLE_MOUTH_CLOSED && r <= ROLE_MOUTH_OPEN) {
        const openT = smoothstep(0.06, 0.22, s.mouthOpen);
        const poutT = s.pout * (1 - openT);
        if (r === ROLE_MOUTH_CLOSED) return (1 - openT) * (1 - poutT);
        if (r === ROLE_MOUTH_POUT) return poutT;
        return openT;
      }
      return 1.0;
    }

    _deformVertexInPlace(part, rawX, rawY, u) {
      const s = this.state;
      const r = part.role;
      const b = part.bounds;
      const pivX = part.pivX;
      const pivY = part.pivY;
      const nowSec = this._fNowSec;

      let x = rawX;
      let y = rawY;

      // A. Local feature animation before head/body transform
      if (r >= ROLE_EYE_L_SCLERA && r <= ROLE_EYE_R_CLOSED) {
        const isL = r <= ROLE_EYE_L_CLOSED;
        const ecx = isL ? this.eyeLX : this.eyeRX;
        const ecy = isL ? this.eyeLY : this.eyeRY;
        const blink = isL ? s.blinkL : s.blinkR;
        const ddx = x - ecx;
        const ddy = y - ecy;
        let lx = ddx * this.cosFaceNeg - ddy * this.sinFaceNeg;
        let ly = ddx * this.sinFaceNeg + ddy * this.cosFaceNeg;

        if (r === ROLE_EYE_L_IRIS || r === ROLE_EYE_R_IRIS) {
          lx += s.eyeX * 5.2;
          ly += s.eyeY * 3.4;
          ly *= Math.max(0.08, 1 - blink * 1.12);
        } else if (r === ROLE_EYE_L_HI || r === ROLE_EYE_R_HI) {
          lx += s.eyeX * 5.6 + s.eyeHiX * 1.4;
          ly += s.eyeY * 3.6 + this._fHiBob;
          ly *= Math.max(0.08, 1 - blink * 1.12);
        } else if (r === ROLE_EYE_L_STAR || r === ROLE_EYE_R_STAR) {
          lx = lx * this._fStarPulse + s.eyeX * 5.2;
          ly = (ly * this._fStarPulse + s.eyeY * 3.4) * Math.max(0.08, 1 - blink * 1.12);
        } else if (r === ROLE_EYE_L_SCLERA || r === ROLE_EYE_R_SCLERA) {
          ly *= Math.max(0.08, 1 - blink * 1.12);
        } else if (r === ROLE_EYE_L_LASH_UP || r === ROLE_EYE_R_LASH_UP) {
          ly = ly * (1 - blink * 0.35) + blink * 11.5;
        } else if (r === ROLE_EYE_L_LASH_LO || r === ROLE_EYE_R_LASH_LO) {
          ly -= blink * 2.5;
        }

        x = ecx + lx * this.cosFacePos - ly * this.sinFacePos;
        y = ecy + lx * this.sinFacePos + ly * this.cosFacePos;
        this._applyHeadTransform(x, y, 0.68);
        x = this._vx; y = this._vy;
      } else if (r >= ROLE_MOUTH_CLOSED && r <= ROLE_MOUTH_OPEN) {
        const mcx = this.mouthX;
        const mcy = this.mouthY;
        const ddx = x - mcx;
        const ddy = y - mcy;
        let lx = ddx * this.cosFaceNeg - ddy * this.sinFaceNeg;
        let ly = ddx * this.sinFaceNeg + ddy * this.cosFaceNeg;
        if (r === ROLE_MOUTH_OPEN) {
          lx *= this._fVowelW;
          ly *= this._fOpenSy;
        } else if (r === ROLE_MOUTH_CLOSED && s.starry > 0.1) {
          lx *= 1 + s.starry * 0.06;
          ly -= Math.abs(lx) * s.starry * 0.08;
        }
        x = mcx + lx * this.cosFacePos - ly * this.sinFacePos;
        y = mcy + lx * this.sinFacePos + ly * this.cosFacePos;
        this._applyHeadTransform(x, y, 0.74);
        x = this._vx; y = this._vy;
      } else if (r === ROLE_BROW) {
        this._applyHeadTransform(x, y - s.browLift * 4.5, 0.72);
        x = this._vx; y = this._vy;
      } else if (r === ROLE_NOSE) {
        this._applyHeadTransform(x, y, 0.88);
        x = this._vx; y = this._vy;
      } else if (r === ROLE_FACE) {
        this._applyHeadTransform(x, y, 0.30);
        x = this._vx; y = this._vy;
      } else if (r === ROLE_HEADDRESS) {
        const topW = smoothstep(210, 95, y);
        const twitch = s.earTwitch * topW * (x < pivX ? 1 : -1);
        this._applyHeadTransform(x + twitch * 5.0, y - Math.abs(twitch) * 6.5, 0.62);
        x = this._vx; y = this._vy;
      } else if (r === ROLE_BANGS) {
        const t = clamp((y - pivY) / Math.max(1, b.y + b.h - pivY), 0, 1);
        const w = t * t;
        this._applyHeadTransform(
          x + s.hairX * 15 * w + Math.sin(nowSec * 2.1 + u * 3.0) * 2.5 * w,
          y + s.hairY * 6 * w,
          0.94
        );
        x = this._vx; y = this._vy;
      } else if (r === ROLE_HAIR_SIDE_L || r === ROLE_HAIR_SIDE_R) {
        const t = clamp((y - pivY) / Math.max(1, b.y + b.h - pivY), 0, 1);
        const w = t * t;
        const phase = r === ROLE_HAIR_SIDE_L ? 0.5 : 2.1;
        this._applyHeadTransform(
          x + s.hairX * 28 * w + Math.sin(nowSec * 1.95 + t * 2.4 + phase) * 5.0 * w,
          y + s.hairY * 10 * w,
          0.85
        );
        x = this._vx; y = this._vy;
      } else if (r === ROLE_BACK_HAIR) {
        const t = clamp((y - pivY) / Math.max(1, b.y + b.h - pivY), 0, 1);
        const w = t * t;
        x += s.hairX * 42 * w + Math.sin(nowSec * 1.7 + t * 2.8 + u * 2.0) * 8.5 * w;
        y += s.hairY * 14 * w;
        x -= s.yaw * 13.5 * (0.4 + 0.6 * (1 - t));
        y -= s.pitch * 6.5 * (0.4 + 0.6 * (1 - t));
        const rAng = s.roll * (0.45 * (1 - t * 0.5));
        const rc = Math.cos(rAng);
        const rs = Math.sin(rAng);
        const dx = x - this.headPivotX;
        const dy = y - this.headPivotY;
        x = this.headPivotX + dx * rc - dy * rs;
        y = this.headPivotY + dx * rs + dy * rc;
      } else if (r === ROLE_CAT_TAIL) {
        const dx = x - pivX;
        const dy = y - pivY;
        const t = clamp(Math.hypot(dx, dy) / 420, 0, 1);
        const w = t * t;
        const a = s.tailX * 0.16 * w;
        const ca = Math.cos(a);
        const sa = Math.sin(a);
        x = pivX + dx * ca - dy * sa + s.tailX * 36 * w + Math.sin(t * 2.6 - nowSec * 3.0) * 14 * w;
        y = pivY + dx * sa + dy * ca - Math.abs(s.tailX) * 10 * w;
      } else if (r === ROLE_SKIRT) {
        const t = clamp((y - pivY) / Math.max(1, b.y + b.h - pivY), 0, 1);
        const w = t * t;
        x += s.skirtX * 26 * w + Math.sin(nowSec * 2.2 + u * 4.0) * 4.0 * w;
        y += Math.abs(s.skirtX) * 4 * w;
      } else if (r === ROLE_RIBBONS) {
        const t = clamp((y - pivY) / Math.max(1, b.y + b.h - pivY), 0, 1);
        const w = t * t;
        const sidePhase = u < 0.5 ? 0 : 1.7;
        x += s.skirtX * 44 * w + Math.sin(nowSec * 2.0 + t * 3.0 + sidePhase) * 9.5 * w;
        y += Math.sin(nowSec * 1.6 + sidePhase) * 5.0 * w;
      } else if (r === ROLE_ARM_L) {
        const dx = x - pivX;
        const dy = y - pivY;
        x = pivX + dx * this._fCosArmL - dy * this._fSinArmL;
        y = pivY + dx * this._fSinArmL + dy * this._fCosArmL;
      } else if (r === ROLE_ARM_R) {
        const gw = smoothstep(0.10, 0.95, Math.hypot(x - pivX, y - pivY) / part.gripRefDist);
        x += this._fGripDx * gw;
        y += this._fGripDy * gw;
      } else if (r === ROLE_JACKET) {
        const cy = pivY + 75;
        x = pivX + (x - pivX) * (1 + s.breath * 0.009);
        y = cy + (y - cy) * (1 + s.breath * 0.006);
      } else if (r === ROLE_NECK_SHADOW) {
        x += s.yaw * 2.5;
        y += s.pitch * 3.5;
      } else if (r === ROLE_BODY_INNER && this._fIsWalking && y > 860) {
        const legT = smoothstep(860, 1410, y);
        const ph = this._fWalkPhase + (x > 580 ? Math.PI : 0);
        x += Math.sin(ph) * 18 * legT;
        y -= Math.max(0, Math.cos(ph)) * 16 * legT;
      }

      // B. Global grounded body transform (in-place, zero allocations!)
      const upperW = smoothstep(1380, 620, y);
      x += s.yaw * 7.5 * upperW;
      y -= s.breath * 4.5 * upperW;
      const bdx = x - this.footX;
      const bdy = y - this._fBodyPivotY;
      this._vx = this.footX + bdx * this._fCosTilt - bdy * this._fSinTilt;
      this._vy = this._fBodyPivotY + bdx * this._fSinTilt + bdy * this._fCosTilt + this._fWalkBob;
    }

    // Compatibility helper for unit tests
    _deformPartVertex(part, rawX, rawY, u) {
      this._deformVertexInPlace(part, rawX, rawY, u);
      return [this._vx, this._vy];
    }

    render(drawFeetX, drawFeetY, targetH, ctxState) {
      if (!this.ready || !this.gl || !this.parts.length) return false;
      const gl = this.gl;

      this.updatePhysics({ ...ctxState, targetH });

      gl.clearColor(0, 0, 0, 0);
      gl.clearStencil(0);
      gl.clear(gl.COLOR_BUFFER_BIT | gl.STENCIL_BUFFER_BIT);
      gl.useProgram(this.prog);
      gl.activeTexture(gl.TEXTURE0);
      gl.uniform1i(this.loc.uTex, 0);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.vbo);
      gl.enableVertexAttribArray(this.loc.aPos);
      gl.enableVertexAttribArray(this.loc.aUv);

      const scale = targetH / this.contentH;
      const invW = 2 / this.viewW;
      const invH = 2 / this.viewH;
      const footX = this.footX;
      const footY = this.footY;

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
            this._deformVertexInPlace(part, rx, ry, u);
            vb[ptr++] = (drawFeetX + (this._vx - footX) * scale) * invW - 1;
            vb[ptr++] = 1 - (drawFeetY + (this._vy - footY) * scale) * invH;
            vb[ptr++] = u;
            vb[ptr++] = v;
          }
        }
      };

      const drawPartMesh = (part, alpha, maskMode) => {
        gl.bindTexture(gl.TEXTURE_2D, part.tex);
        gl.uniform1f(this.loc.uAlpha, alpha);
        gl.uniform1i(this.loc.uMaskMode, maskMode);
        gl.bufferData(gl.ARRAY_BUFFER, part.vertBuf, gl.DYNAMIC_DRAW);
        gl.vertexAttribPointer(this.loc.aPos, 2, gl.FLOAT, false, 16, 0);
        gl.vertexAttribPointer(this.loc.aUv, 2, gl.FLOAT, false, 16, 8);
        gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, part.ibo);
        gl.drawElements(gl.TRIANGLES, part.indexCount, gl.UNSIGNED_SHORT, 0);
      };

      let activeClipId = null;

      for (let i = 0; i < this.parts.length; i++) {
        const part = this.parts[i];
        if (part.visible === false) continue;

        const alpha = (part.opacity ?? 1) * this._getPartOpacity(part);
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
              continue;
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
