const { app, BrowserWindow, ipcMain, Tray, Menu, screen, dialog, shell, nativeImage, net, protocol, powerMonitor } = require('electron');
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const { pathToFileURL } = require('url');

// Register custom local protocol BEFORE app.whenReady() so Live2D Cubism fetch() loads both built-in & user models with zero CORS/file:// issues!
protocol.registerSchemesAsPrivileged([
  {
    scheme: 'gamini-l2d',
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
      bypassCSP: true,
    },
  },
]);

// Ensure single instance
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
}

const PET_TOP_CLIP = 36; // Top 36 DIP px physically clipped via Win32 SetWindowRgn -> impossible for Windows DWM titlebar to ever render!

let petWindow = null;
let chatWindow = null;
let tray = null;
let isQuitting = false;
let activeStreamController = null;
let petRectOnScreen = { x: 0, y: 0, width: 190, height: 220 };
let gameWatcherProc = null;
let autoGameDetected = false;
let detectedGameName = '';
let lastFollowMoveKey = '';
let petWindowShown = false;
let lastActivityCategory = '';
let lastActivityReactAt = 0;
let lastGameAnnouncedAt = 0;

// Live Weather & Proactive Care Runtime State
let currentWeather = null;
let weatherLastError = '';
let weatherRefreshTimer = null;
let weatherStartupTimer = null;
let weatherFetchInFlight = null;
let lastWeatherAlertAt = 0;
let lastWeatherAlertKey = '';
let lastWeatherAlertKeyAt = {};
const cityGeoCache = new Map();

// Portable data directory: prefer folder right next to portable .exe
function resolveDataDir() {
  const candidates = [];
  if (process.env.PORTABLE_EXECUTABLE_DIR) {
    candidates.push(path.join(process.env.PORTABLE_EXECUTABLE_DIR, 'StarlightPet_Data'));
  }
  if (app.isPackaged) {
    candidates.push(path.join(path.dirname(app.getPath('exe')), 'StarlightPet_Data'));
  } else {
    candidates.push(path.join(__dirname, 'StarlightPet_Data'));
  }
  candidates.push(path.join(app.getPath('userData'), 'StarlightPet_Data'));

  for (const dir of candidates) {
    try {
      fs.mkdirSync(dir, { recursive: true });
      const probe = path.join(dir, '.write-test');
      fs.writeFileSync(probe, 'ok');
      fs.unlinkSync(probe);
      return dir;
    } catch {
      // Try next candidate
    }
  }
  const fallback = app.getPath('userData');
  fs.mkdirSync(fallback, { recursive: true });
  return fallback;
}

const DATA_DIR = resolveDataDir();
const VIDEO_PACK_DIR = path.join(DATA_DIR, 'video-pack');
const VIDEO_SLOTS = [
  'idle',
  'stand',
  'happy',
  'sit_to_happy',
  'think',
  'sit_to_think',
  'walk',
  'stand_to_walk',
  'umbrella',
  'drag',
  'sleep',
];
let videoPackState = { dir: VIDEO_PACK_DIR, count: 0, slots: {}, version: Date.now() };
const LIVE2D_USER_DIR = path.join(DATA_DIR, 'live2d');
let live2dModelsState = { dir: LIVE2D_USER_DIR, models: [], version: Date.now() };

function getMimeType(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  const map = {
    '.json': 'application/json; charset=utf-8',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.webp': 'image/webp',
    '.moc3': 'application/octet-stream',
    '.moc': 'application/octet-stream',
    '.mtn': 'text/plain; charset=utf-8',
    '.wav': 'audio/wav',
    '.mp3': 'audio/mpeg',
    '.ogg': 'audio/ogg',
  };
  return map[ext] || 'application/octet-stream';
}

function registerLive2DProtocol() {
  protocol.handle('gamini-l2d', (request) => {
    try {
      const u = new URL(request.url);
      const host = u.hostname; // 'builtin' | 'user'
      const rel = decodeURIComponent(u.pathname).replace(/^\/+/, '');
      const baseRoot = host === 'user' ? LIVE2D_USER_DIR : path.join(__dirname, 'assets', 'live2d', 'models');
      const resolved = path.resolve(baseRoot, rel);
      const safeRoot = path.resolve(baseRoot);
      if (!resolved.startsWith(safeRoot) || !fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
        return new Response('Not Found', { status: 404 });
      }
      const data = fs.readFileSync(resolved);
      return new Response(data, {
        status: 200,
        headers: {
          'Content-Type': getMimeType(resolved),
          'Access-Control-Allow-Origin': '*',
          'Cache-Control': 'no-cache',
        },
      });
    } catch (err) {
      return new Response(String(err.message || err), { status: 500 });
    }
  });
}

function findLive2DEntries(rootDir, prefixHost, maxDepth = 3) {
  const found = [];
  const walk = (dir, depth) => {
    if (depth > maxDepth || !fs.existsSync(dir)) return;
    let items = [];
    try { items = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const it of items) {
      const full = path.join(dir, it.name);
      if (it.isDirectory()) {
        walk(full, depth + 1);
      } else if (it.isFile() && /\.(model3|model)\.json$/i.test(it.name)) {
        const relPosix = path.relative(rootDir, full).split(path.sep).map(encodeURIComponent).join('/');
        const baseName = it.name.replace(/\.(model3|model)\.json$/i, '');
        const parentName = path.basename(path.dirname(full));
        const label = baseName === 'model' || baseName === 'index' ? parentName : baseName;
        found.push({
          id: `${prefixHost}:${relPosix}`,
          name: prefixHost === 'builtin' ? `${label}（内置 Live2D）` : label,
          source: prefixHost,
          cubism: /\.model3\.json$/i.test(it.name) ? 4 : 2,
          url: `gamini-l2d://${prefixHost}/${relPosix}`,
        });
      }
    }
  };
  walk(rootDir, 0);
  return found;
}

function scanLive2DModels() {
  try { fs.mkdirSync(LIVE2D_USER_DIR, { recursive: true }); } catch {}
  const builtinRoot = path.join(__dirname, 'assets', 'live2d', 'models');
  const gemini39Rig = path.join(__dirname, 'assets', 'ai-gemini', 'rig.json');
  const builtinLayered = fs.existsSync(gemini39Rig)
    ? [
        {
          id: 'builtin:ai-gemini',
          name: 'Gemini 娘（39层 Live2D · 默认）',
          source: 'builtin',
          engine: 'layered39',
          cubism: 39,
          url: '../assets/ai-gemini/rig.json',
          baseDir: '../assets/ai-gemini/',
        },
      ]
    : [];
  const models = [
    ...builtinLayered,
    ...findLive2DEntries(LIVE2D_USER_DIR, 'user', 3),
    ...findLive2DEntries(builtinRoot, 'builtin', 3),
  ];
  live2dModelsState = { dir: LIVE2D_USER_DIR, models, version: Date.now() };
  if (models.length > 0 && !models.some((m) => m.id === stateConfig?.pet?.live2dModelId)) {
    if (stateConfig?.pet) {
      stateConfig.pet.live2dModelId = models[0].id;
    }
  }
  return live2dModelsState;
}

function copyDirRecursive(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const it of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, it.name);
    const d = path.join(dst, it.name);
    if (it.isDirectory()) copyDirRecursive(s, d);
    else if (it.isFile()) fs.copyFileSync(s, d);
  }
}

function ensureVideoPackKit(overwrite = false) {
  try {
    const kfDest = path.join(VIDEO_PACK_DIR, 'keyframes');
    fs.mkdirSync(kfDest, { recursive: true });
    const kitSrc = path.join(__dirname, 'assets', 'video-kit');
    const guideSrc = path.join(kitSrc, '生成指南与提示词.txt');
    const guideDest = path.join(VIDEO_PACK_DIR, '生成指南与提示词.txt');
    if (fs.existsSync(guideSrc) && (overwrite || !fs.existsSync(guideDest))) {
      fs.copyFileSync(guideSrc, guideDest);
    }
    const kfSrc = path.join(kitSrc, 'keyframes');
    if (fs.existsSync(kfSrc)) {
      for (const name of fs.readdirSync(kfSrc)) {
        if (!name.toLowerCase().endsWith('.png')) continue;
        const dst = path.join(kfDest, name);
        if (overwrite || !fs.existsSync(dst)) {
          fs.copyFileSync(path.join(kfSrc, name), dst);
        }
      }
    }
  } catch (err) {
    console.error('Failed seeding video-pack kit:', err);
  }
}

function scanVideoPack() {
  ensureVideoPackKit(false);
  const slots = {};
  let count = 0;
  try {
    const entries = fs.readdirSync(VIDEO_PACK_DIR);
    const lowerMap = new Map();
    for (const f of entries) {
      lowerMap.set(f.toLowerCase(), f);
    }
    for (const slot of VIDEO_SLOTS) {
      const picked = lowerMap.get(`${slot}.webm`) || lowerMap.get(`${slot}.mp4`) || lowerMap.get(`${slot}.mov`);
      if (picked) {
        const full = path.join(VIDEO_PACK_DIR, picked);
        const st = fs.statSync(full);
        if (st.isFile() && st.size > 1024) {
          slots[slot] = {
            fileName: picked,
            ext: path.extname(picked).toLowerCase(),
            size: st.size,
            mtimeMs: st.mtimeMs,
            fileUrl: `${pathToFileURL(full).href}?t=${Math.round(st.mtimeMs)}`,
          };
          count++;
        }
      }
    }
  } catch (err) {
    console.error('Failed scanning video-pack:', err);
  }
  videoPackState = { dir: VIDEO_PACK_DIR, count, slots, version: Date.now() };
  return videoPackState;
}

const FILES = {
  config: path.join(DATA_DIR, 'config.json'),
  conversation: path.join(DATA_DIR, 'conversation.json'),
  memory: path.join(DATA_DIR, 'memory.json'),
  cards: path.join(DATA_DIR, 'cards.json'),
};

const DEFAULT_CARD = {
  id: 'starlight-default',
  name: 'Gamini',
  subtitle: '猫耳桌面 AI 伙伴',
  systemPrompt:
    '你是“Gamini”，一位陪伴在用户桌面上的猫耳 AI 伙伴，戴着细框圆眼镜、穿着米色西装外套与白T恤，聪明、温柔、自然且真诚。请直接用自然口语和用户聊天，严禁输出任何括号里的动作/神态旁白（例如“翻看一下星辰笔记”“晃晃尾巴”“歪头笑”等），不做作、不说教，自然清晰地回应用户。',
  greeting: '嗨～我是 Gamini，随时点我就能聊天，顶部可以一键切换「闲聊」和「效率」模式。',
  casualTemp: 1.2,
  efficiencyTemp: 0.35,
  topP: 0.95,
  customImageDataUrl: '',
  useBuiltinSprites: true,
};

const DEFAULT_CONFIG = {
  apiKey: '',
  baseUrl: 'https://api.deepseek.com',
  model: 'deepseek-chat',
  mode: 'casual', // 'casual' | 'efficiency'
  activeCardId: 'starlight-default',
  modes: {
    casual: {
      temperature: 1.2,
      topP: 0.95,
      maxTokens: 2048,
      extraPrompt:
        '【当前模式：自由闲聊】请用自然、轻松、有温度的日常口语和用户聊天，像熟悉的好朋友一样真诚交流。禁止输出括号舞台动作旁白（如“翻看星辰笔记”“晃尾巴”等），避免生硬列表和说教。',
    },
    efficiency: {
      temperature: 0.35,
      topP: 0.9,
      maxTokens: 4096,
      extraPrompt:
        '【当前模式：效率助手】请保持专业、精准、高效与条理清晰。优先直接给出结论、方案或可运行的代码，使用简洁规范的 Markdown 结构，减少无关寒暄。',
    },
  },
  memorySettings: {
    recentWindowTurns: 8, // 只发送最近 N 轮原话
    autoSummarize: false, // 默认手动，可开启每满 N 轮自动整理
    autoSummarizeEveryTurns: 10,
  },
  pet: {
    form: 'chibi', // 'chibi' | 'original'
    scale: 1.0, // 0.6 ~ 1.5
    alwaysOnTop: true,
    wander: true, // 允许桌面自由走动与动态动作
    gameMode: false, // 手动游戏模式：安静待机不打扰
    autoGameDetect: true, // 自动检测电脑是否正在运行游戏
    activitySense: true, // 零风险智能场景感知（仅读取前台窗口标题与进程名，绝不触碰游戏内存/画面）
    voiceEnabled: true, // Gamini 中文语音播报
    broadcastOnPet: true, // 回复时在立绘头顶播报
    weatherEnabled: true, // 权限开关：允许查看实时天气（问答 + 状态）
    weatherProactive: true, // 天冷、天热、落雨、大风、大温差时主动提醒关怀
    weatherCity: '', // 手动指定所在城市（留空自动定位）
    videoPackEnabled: true, // 启用 AI 首尾帧透明视频动作包（存在视频片段时自动以 60fps GPU 抠像播放）
    videoBgMode: 'auto', // 'auto' | 'green' | 'alpha' | 'white'
    videoChromaStrength: 0.38, // 绿幕抠像敏感度 (0.15 ~ 0.70)
    live2dModelId: 'builtin:ai-gemini', // 当前激活的 Live2D 模型 ID（默认内置 39 层 Gemini 娘，并兼容 .model3.json / .model.json）
    live2dScale: 1.0, // Live2D 模型缩放微调
    chatSizeMode: 'normal', // 'mini' | 'normal' | 'expanded'
    x: null,
    y: null,
    theme: 'light', // 'light' (纯白) | 'dark' (纯黑)
    expandedChat: false,
  },
};

const DEFAULT_MEMORY = {
  summary: '',
  facts: [],
  lastSummarizedCount: 0,
  updatedAt: null,
};

const DEFAULT_CONVERSATION = {
  messages: [],
};

function readJson(filePath, fallback) {
  for (const candidate of [filePath, `${filePath}.bak`]) {
    try {
      if (fs.existsSync(candidate)) {
        const raw = fs.readFileSync(candidate, 'utf-8');
        if (raw && raw.trim()) {
          return JSON.parse(raw);
        }
      }
    } catch (err) {
      console.error('Failed reading', candidate, err);
    }
  }
  return structuredClone(fallback);
}

function writeJson(filePath, data) {
  const payload = JSON.stringify(data, null, 2);
  const tmpPath = `${filePath}.tmp`;
  const bakPath = `${filePath}.bak`;
  try {
    fs.writeFileSync(tmpPath, payload, 'utf-8');
    if (fs.existsSync(filePath)) {
      try { fs.copyFileSync(filePath, bakPath); } catch {}
    }
    try {
      fs.renameSync(tmpPath, filePath);
    } catch {
      // Fallback on Windows when AV momentarily holds a file handle
      fs.writeFileSync(filePath, payload, 'utf-8');
      try { fs.unlinkSync(tmpPath); } catch {}
    }
    return true;
  } catch (err) {
    console.error('Failed writing', filePath, err);
    try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch {}
    return false;
  }
}

function deepMergeConfig(saved) {
  return {
    ...DEFAULT_CONFIG,
    ...saved,
    modes: {
      casual: { ...DEFAULT_CONFIG.modes.casual, ...(saved?.modes?.casual || {}) },
      efficiency: { ...DEFAULT_CONFIG.modes.efficiency, ...(saved?.modes?.efficiency || {}) },
    },
    memorySettings: {
      ...DEFAULT_CONFIG.memorySettings,
      ...(saved?.memorySettings || {}),
    },
    pet: {
      ...DEFAULT_CONFIG.pet,
      ...(saved?.pet || {}),
    },
  };
}

let stateConfig = deepMergeConfig(readJson(FILES.config, DEFAULT_CONFIG));
let stateConversation = readJson(FILES.conversation, DEFAULT_CONVERSATION);
let stateMemory = readJson(FILES.memory, DEFAULT_MEMORY);
let stateCards = readJson(FILES.cards, [DEFAULT_CARD]);
if (!Array.isArray(stateCards) || stateCards.length === 0) {
  stateCards = [structuredClone(DEFAULT_CARD)];
}

// Auto-upgrade legacy built-in default persona & casual prompt so cheesy "星辰笔记"/stage-direction phrasing is removed cleanly
let migratedDefaults = false;
const defaultCardEntry = stateCards.find((c) => c.id === 'starlight-default');
if (defaultCardEntry && typeof defaultCardEntry.systemPrompt === 'string' && defaultCardEntry.systemPrompt.includes('星辰猫耳少女')) {
  defaultCardEntry.subtitle = DEFAULT_CARD.subtitle;
  defaultCardEntry.systemPrompt = DEFAULT_CARD.systemPrompt;
  defaultCardEntry.greeting = DEFAULT_CARD.greeting;
  migratedDefaults = true;
}
if (
  stateConfig.modes?.casual?.extraPrompt &&
  stateConfig.modes.casual.extraPrompt.includes('可以适度带一点可爱的语气与陪伴感')
) {
  stateConfig.modes.casual.extraPrompt = DEFAULT_CONFIG.modes.casual.extraPrompt;
  migratedDefaults = true;
}
// One-time upgrade to the new built-in 39-layer Gemini-chan Live2D model!
if (stateConfig.pet && !stateConfig.pet.gemini39Migrated) {
  if (!stateConfig.pet.live2dModelId || stateConfig.pet.live2dModelId === 'builtin:Hiyori/Hiyori.model3.json') {
    stateConfig.pet.live2dModelId = 'builtin:ai-gemini';
  }
  stateConfig.pet.form = 'live2d';
  stateConfig.pet.gemini39Migrated = true;
  migratedDefaults = true;
}
if (migratedDefaults) {
  writeJson(FILES.config, stateConfig);
  writeJson(FILES.cards, stateCards);
}

// Ensure initial files exist without redundant startup writes
if (!fs.existsSync(FILES.config)) writeJson(FILES.config, stateConfig);
if (!fs.existsSync(FILES.cards)) writeJson(FILES.cards, stateCards);
if (!fs.existsSync(FILES.conversation)) writeJson(FILES.conversation, stateConversation);
if (!fs.existsSync(FILES.memory)) writeJson(FILES.memory, stateMemory);

function getPetVisualSize(form, scale) {
  const s = Math.max(0.6, Math.min(1.5, Number(scale) || 1.0));
  if (form === 'live2d') {
    return { width: Math.round(230 * s), height: Math.round(310 * s) };
  }
  if (form === 'original') {
    return { width: Math.round(180 * s), height: Math.round(280 * s) };
  }
  return { width: Math.round(168 * s), height: Math.round(196 * s) };
}

function getChatSizeMode() {
  if (stateConfig.pet?.chatSizeMode) return stateConfig.pet.chatSizeMode;
  return stateConfig.pet?.expandedChat ? 'expanded' : 'normal';
}

function getChatWindowSize(mode) {
  if (mode === 'mini') return { width: 388, height: 56 };
  if (mode === 'expanded') return { width: 680, height: 740 };
  return { width: 400, height: 590 };
}

function applyChatWindowSize(mode) {
  if (!chatWindow || chatWindow.isDestroyed()) return;
  const next = getChatWindowSize(mode);
  // Must enable resizable BEFORE setSize on Windows, otherwise setSize is ignored!
  chatWindow.setResizable(true);
  chatWindow.setMinimumSize(mode === 'mini' ? 280 : 360, mode === 'mini' ? 48 : 480);
  chatWindow.setSize(next.width, next.height, false);
  chatWindow.setContentSize(next.width, next.height);
  if (mode === 'mini') {
    chatWindow.setResizable(false);
  }
  positionChatNearPet();
}

function getNativeHwndStr(win) {
  try {
    if (!win || win.isDestroyed()) return '0';
    const buf = win.getNativeWindowHandle();
    return (buf.length >= 8 ? buf.readBigUInt64LE(0) : BigInt(buf.readUInt32LE(0))).toString();
  } catch {
    return '0';
  }
}

function sendWinHelperCmd(cmdLine) {
  try {
    if (gameWatcherProc && !gameWatcherProc.killed && gameWatcherProc.stdin && gameWatcherProc.stdin.writable) {
      gameWatcherProc.stdin.write(cmdLine + '\n');
    }
  } catch {}
}

function positionChatNearPet(useFastNativeMove = false) {
  if (!petWindow || !chatWindow || petWindow.isDestroyed() || chatWindow.isDestroyed()) return;
  const display = screen.getPrimaryDisplay();
  const wa = display.workArea;

  // petRectOnScreen is reported in workArea-relative DIP coordinates
  const petBounds = {
    x: wa.x + Math.round(petRectOnScreen.x),
    y: wa.y + Math.round(petRectOnScreen.y),
    width: Math.round(petRectOnScreen.width),
    height: Math.round(petRectOnScreen.height),
  };
  const mode = getChatSizeMode();
  const chatSize = getChatWindowSize(mode);

  let x;
  let y;
  if (mode === 'mini') {
    // Mini input bar follows right beneath Gamini's feet (or neatly beside her if near bottom edge)
    x = petBounds.x + Math.round((petBounds.width - chatSize.width) / 2);
    y = petBounds.y + petBounds.height + 6;
    if (y + chatSize.height > wa.y + wa.height - 6) {
      // Near taskbar bottom -> tuck cleanly to left or right of Gamini
      y = petBounds.y + petBounds.height - chatSize.height - 4;
      x = petBounds.x - chatSize.width - 12;
      if (x < wa.x + 8) {
        x = petBounds.x + petBounds.width + 12;
      }
    }
  } else {
    // Full / expanded panel -> prefer left of pet, fallback right
    x = petBounds.x - chatSize.width - 14;
    if (x < wa.x + 8) {
      x = petBounds.x + petBounds.width + 14;
    }
    y = petBounds.y + petBounds.height - chatSize.height;
  }

  // Clamp strictly inside workArea
  x = Math.max(wa.x + 8, Math.min(wa.x + wa.width - chatSize.width - 8, Math.round(x)));
  y = Math.max(wa.y + 8, Math.min(wa.y + wa.height - chatSize.height - 8, Math.round(y)));

  const key = `${x},${y}`;
  if (useFastNativeMove) {
    if (key === lastFollowMoveKey) return;
    lastFollowMoveKey = key;
    const chatHwnd = getNativeHwndStr(chatWindow);
    if (chatHwnd !== '0' && gameWatcherProc && !gameWatcherProc.killed) {
      const phys = screen.dipToScreenPoint({ x, y });
      sendWinHelperCmd(`MOVE ${chatHwnd} ${Math.round(phys.x)} ${Math.round(phys.y)}`);
      return;
    }
  }
  lastFollowMoveKey = key;
  chatWindow.setPosition(x, y, false);
}

function isEffectiveGameMode() {
  return Boolean(stateConfig.pet?.gameMode) || (stateConfig.pet?.autoGameDetect !== false && autoGameDetected);
}

function broadcastState() {
  const payload = {
    config: stateConfig,
    cards: stateCards,
    memory: stateMemory,
    conversation: stateConversation,
    dataDir: DATA_DIR,
    runtime: {
      autoGameDetected,
      detectedGameName,
      effectiveGameMode: isEffectiveGameMode(),
      weather: stateConfig.pet?.weatherEnabled !== false ? currentWeather : null,
      weatherError: stateConfig.pet?.weatherEnabled !== false ? weatherLastError : '',
      videoPack: videoPackState,
      live2d: live2dModelsState,
    },
  };
  if (petWindow && !petWindow.isDestroyed()) {
    petWindow.webContents.send('state:updated', payload);
  }
  if (chatWindow && !chatWindow.isDestroyed()) {
    chatWindow.webContents.send('state:updated', payload);
  }
  updateTrayMenu();
}

function resolveWinHelperPath() {
  const unpacked = path.join(__dirname.replace('app.asar', 'app.asar.unpacked'), 'assets', 'winhelper.exe');
  if (fs.existsSync(unpacked)) return unpacked;
  return path.join(__dirname, 'assets', 'winhelper.exe');
}

function revealPetWindowSafely() {
  if (petWindowShown || !petWindow || petWindow.isDestroyed()) return;
  petWindowShown = true;
  const wa = screen.getPrimaryDisplay().workArea;
  try {
    // Kernel SetWindowRgn physically clips top 36 DIP px where Windows DWM could ever paint a titlebar!
    petWindow.setShape([{ x: 0, y: PET_TOP_CLIP, width: wa.width, height: wa.height - PET_TOP_CLIP }]);
  } catch {}
  petWindow.showInactive();
  if (stateConfig.pet.alwaysOnTop) {
    petWindow.setAlwaysOnTop(true, 'screen-saver');
  }
  petWindow.setIgnoreMouseEvents(true, { forward: true });
}

function friendlyGameName(raw) {
  const k = (raw || '').toLowerCase();
  if (!k) return '游戏';
  if (k === 'aces' || k.includes('war thunder')) return '战争雷霆';
  if (k.includes('tarkov')) return '逃离塔科夫';
  if (k.includes('starrail')) return '崩坏：星穹铁道';
  if (k.includes('yuanshen') || k.includes('genshin')) return '原神';
  if (k.includes('zenless')) return '绝区零';
  if (k.includes('wuthering')) return '鸣潮';
  if (k === 'cs2' || k === 'csgo') return 'CS2';
  if (k.includes('valorant')) return '无畏契约';
  if (k.includes('league of legends')) return '英雄联盟';
  if (k.includes('dota2')) return 'Dota 2';
  if (k.includes('naraka')) return '永劫无间';
  if (k.includes('eldenring')) return '艾尔登法环';
  if (k.includes('cyberpunk')) return '赛博朋克 2077';
  if (k.includes('b1-win64') || k.includes('wukong')) return '黑神话：悟空';
  if (k.includes('apex') || k === 'r5apex') return 'Apex 英雄';
  if (k.includes('pubg') || k === 'tslgame') return '绝地求生';
  if (k.includes('overwatch')) return '守望先锋';
  if (k.includes('minecraft') || k === 'javaw') return '我的世界';
  if (k.includes('gta5')) return 'GTA V';
  if (k.includes('helldivers')) return '绝地潜兵 2';
  return raw;
}

function cleanSpeechText(raw) {
  if (!raw || typeof raw !== 'string') return '';
  let text = raw
    .replace(/```[\s\S]*?```/g, '，代码部分我写在对话框里啦，')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/[#*_>~✦✨🎵🐾🎮👀🔊💡🌙☀️]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (text.length > 110) {
    const cut = text.slice(0, 110);
    const lastPunc = Math.max(cut.lastIndexOf('。'), cut.lastIndexOf('！'), cut.lastIndexOf('？'), cut.lastIndexOf('～'), cut.lastIndexOf('，'));
    text = (lastPunc > 30 ? cut.slice(0, lastPunc + 1) : cut) + '……';
  }
  return text;
}

function classifyUserActivity(procName, title) {
  const p = (procName || '').toLowerCase();
  const t = (title || '').toLowerCase();
  if (!p || p === 'gamini' || p === 'electron' || p === 'winhelper' || p === 'explorer' || p === 'shellexperiencehost' || p === 'searchhost') {
    return null;
  }
  if (/^(code|cursor|antigravity|devenv|idea64|pycharm64|webstorm64|clion64|goland64|rider64|sublime_text|notepad\+\+|windowsterminal|wt|powershell|pwsh|cmd)$/.test(p)
      || /(visual studio code|github|stackoverflow|leetcode|csdn|掘金|代码|debug)/.test(t)) {
    return 'coding';
  }
  if (/^(cloudmusic|qqmusic|kugou|kuwo|spotify|foobar2000|musicbee|lx-music-desktop)$/.test(p)
      || /(网易云音乐|qq音乐|spotify|正在播放|歌单)/.test(t)) {
    return 'music';
  }
  if (/^(potplayermini64|potplayermini|vlc|mpv|bilibili|iqiyi|qqlive|youku)$/.test(p)
      || /(哔哩哔哩|bilibili|youtube|爱奇艺|腾讯视频|优酷|抖音|twitch|斗鱼|虎牙|直播间)/.test(t)) {
    return 'video';
  }
  if (/^(wechat|weixin|qq|telegram|discord|dingtalk|feishu|lark|tim)$/.test(p)
      || /(微信|telegram|discord|飞书|钉钉)/.test(t)) {
    return 'chat_app';
  }
  if (/^(winword|excel|powerpnt|wps|et|wpp|notion|obsidian|typora|acrobat|foxitpdfreader)$/.test(p)
      || /(\.docx|\.xlsx|\.pptx|\.pdf|飞书文档|腾讯文档|石墨文档|简历|报告|论文)/.test(t)) {
    return 'work_doc';
  }
  if (/^(steam|epicgameslauncher|wegame|battle\.net|hyp)$/.test(p)) {
    return 'game_launcher';
  }
  return null;
}

const ACTIVITY_REACTIONS = {
  coding: {
    action: 'study_focus',
    lines: [
      '在写代码呀～加油加油，遇到报错随时叫我帮忙看哦 ✨',
      '认真敲代码的样子好酷！记得隔一会儿眨眨眼休息下～',
      '代码运转中…我在旁边安静给你打气，祝一次编译通过！',
    ],
  },
  video: {
    action: 'happy_idle',
    lines: [
      '在看视频摸鱼嘛～带我一起看看呀 ✨',
      '哇，这个视频看起来挺有意思的，我也凑过来瞄一眼～',
      '看剧看番时间到！记得保护视力别靠太近哦～',
    ],
  },
  music: {
    action: 'music',
    lines: [
      '🎵 这首歌节奏好好听，我也跟着晃一晃～',
      '戴上耳机听歌最舒服啦，一起享受音乐时光吧 🎵',
    ],
  },
  chat_app: {
    action: 'peek',
    lines: [
      '在和朋友聊天吗？我乖乖躲一边不偷看，嘻嘻～',
      '消息叮咚响～聊完记得也来找我玩呀 ✦',
    ],
  },
  work_doc: {
    action: 'study_focus',
    lines: [
      '在整理文档资料呀，需要我帮你润色或总结随时叫我！',
      '认真办公辛苦啦～写累了就伸个懒腰喝口水吧 ✨',
    ],
  },
  game_launcher: {
    action: 'celebrate',
    lines: [
      '打开游戏启动器啦！准备开黑哪一款呀，我在旁边给你加油 🎮',
      '要开启快乐游戏时间了吗？祝你把把顺风、战绩拉满 🎮',
    ],
  },
};

function handleActivityUpdate(isGame, procName, title) {
  if (!petWindow || petWindow.isDestroyed()) return;
  if (stateConfig.pet?.activitySense === false) return;
  if (isGame || isEffectiveGameMode()) return; // 游戏期间保持绝对安静

  const category = classifyUserActivity(procName, title);
  if (!category || category === lastActivityCategory) return;

  const now = Date.now();
  if (now - lastActivityReactAt < 45000) return;

  lastActivityCategory = category;
  lastActivityReactAt = now;

  const preset = ACTIVITY_REACTIONS[category];
  if (!preset) return;
  const line = preset.lines[Math.floor(Math.random() * preset.lines.length)];
  petWindow.webContents.send('pet:status', {
    semanticAction: preset.action === 'happy_idle' ? 'greet_wave' : preset.action,
    bubble: line,
    speak: stateConfig.pet?.voiceEnabled !== false ? cleanSpeechText(line) : undefined,
  });
}

// Persistent 10KB native C# Win32 helper (<20ms startup, 0% idle CPU):
// 1) Disables DWM non-client rendering + strips WS_CAPTION -> 0 white titlebar guaranteed
// 2) Moves chatWindow via Win32 SetWindowPos(SWP_NOSIZE) -> 60fps smooth follow with 0 DPI resize drift
// 3) Auto-detects games + read-only foreground window title/process activity sensing (100% anti-cheat safe)
function startGameWatcher() {
  if (process.platform !== 'win32' || gameWatcherProc) return;

  const helperExe = resolveWinHelperPath();
  if (!fs.existsSync(helperExe)) {
    revealPetWindowSafely();
    return;
  }

  const petHwnd = getNativeHwndStr(petWindow);
  const chatHwnd = getNativeHwndStr(chatWindow);

  try {
    gameWatcherProc = spawn(helperExe, [petHwnd, chatHwnd], {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'ignore'],
    });

    // Safety fallback if READY hasn't arrived within 400ms
    const fallbackTimer = setTimeout(() => revealPetWindowSafely(), 400);

    let buf = '';
    gameWatcherProc.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      const lines = buf.split(/\r?\n/);
      buf = lines.pop() || '';
      for (const line of lines) {
        const trimmed = line.trim();
        if (trimmed === 'READY') {
          clearTimeout(fallbackTimer);
          revealPetWindowSafely();
          continue;
        }
        if (trimmed.startsWith('ACT|')) {
          const parts = trimmed.split('|');
          const isG = parts[1] === '1';
          const procName = (parts[2] || '').trim();
          const title = parts.slice(3).join('|').trim();
          handleActivityUpdate(isG, procName, title);
          continue;
        }
        if (!trimmed.startsWith('GAME:')) continue;
        const parts = trimmed.split(':');
        const detected = parts[1] === '1';
        const name = parts.slice(2).join(':').trim();
        const prevDetected = autoGameDetected;
        if (detected !== autoGameDetected || (detected && name !== detectedGameName)) {
          autoGameDetected = detected;
          detectedGameName = detected ? name : '';
          broadcastState();

          if (petWindow && !petWindow.isDestroyed() && stateConfig.pet?.activitySense !== false) {
            const now = Date.now();
            if (detected && !prevDetected && now - lastGameAnnouncedAt > 15000) {
              lastGameAnnouncedAt = now;
              lastActivityCategory = 'gaming';
              const gName = friendlyGameName(name);
              const msg = `🎮 检测到正在玩「${gName}」，我乖乖在旁边给你加油，随时可以把我拖到顺眼的位置哦～`;
              petWindow.webContents.send('pet:status', {
                semanticAction: 'celebrate',
                bubble: msg,
                speak: stateConfig.pet?.voiceEnabled !== false ? cleanSpeechText(msg) : undefined,
              });
            } else if (!detected && prevDetected) {
              lastActivityCategory = '';
              lastActivityReactAt = now;
              const msg = '打完游戏回来啦～战绩怎么样？喝口水歇一歇吧 ✨';
              petWindow.webContents.send('pet:status', {
                semanticAction: 'greet_wave',
                bubble: msg,
                speak: stateConfig.pet?.voiceEnabled !== false ? cleanSpeechText(msg) : undefined,
              });
            }
          }
        }
      }
    });

    gameWatcherProc.on('exit', () => {
      gameWatcherProc = null;
    });
  } catch (err) {
    console.error('Failed starting winhelper:', err);
    revealPetWindowSafely();
  }
}

function stopGameWatcher() {
  if (gameWatcherProc) {
    try {
      sendWinHelperCmd('QUIT');
      gameWatcherProc.kill();
    } catch {}
    gameWatcherProc = null;
  }
}

function createPetWindow() {
  const wa = screen.getPrimaryDisplay().workArea;
  const vis = getPetVisualSize(stateConfig.pet.form, stateConfig.pet.scale);
  petRectOnScreen = {
    x: wa.width - vis.width - 48,
    y: wa.height - vis.height - 6,
    width: vis.width,
    height: vis.height,
  };

  // Start hidden (show: false) covering exact workArea:
  // winhelper disables DWM non-client rendering + strips WS_CAPTION + setShape clips top 36px BEFORE showInactive()!
  petWindow = new BrowserWindow({
    x: wa.x,
    y: wa.y,
    width: wa.width,
    height: wa.height,
    show: false,
    transparent: true,
    backgroundColor: '#00000000',
    backgroundMaterial: 'none',
    roundedCorners: false,
    frame: false,
    resizable: false,
    focusable: false,
    hasShadow: false,
    alwaysOnTop: Boolean(stateConfig.pet.alwaysOnTop),
    skipTaskbar: true,
    icon: path.join(__dirname, 'assets', 'icon.ico'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  petWindow.setMenu(null);
  petWindow.setTitle('');
  petWindow.loadFile(path.join(__dirname, 'renderer', 'pet.html'));

  petWindow.on('closed', () => {
    petWindow = null;
  });
}

function createChatWindow() {
  const mode = getChatSizeMode();
  const size = getChatWindowSize(mode);
  chatWindow = new BrowserWindow({
    width: size.width,
    height: size.height,
    show: false,
    transparent: true,
    backgroundColor: '#00000000',
    roundedCorners: false,
    frame: false,
    resizable: mode !== 'mini',
    minWidth: mode === 'mini' ? 280 : 360,
    minHeight: mode === 'mini' ? 48 : 480,
    alwaysOnTop: Boolean(stateConfig.pet.alwaysOnTop),
    skipTaskbar: false,
    icon: path.join(__dirname, 'assets', 'icon.ico'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  chatWindow.loadFile(path.join(__dirname, 'renderer', 'chat.html'));

  chatWindow.on('close', (e) => {
    if (!isQuitting) {
      e.preventDefault();
      chatWindow.hide();
    }
  });
}

function toggleChatWindow(forceShow = null) {
  if (!chatWindow || chatWindow.isDestroyed()) {
    createChatWindow();
  }
  const shouldShow = forceShow !== null ? forceShow : !chatWindow.isVisible();
  if (shouldShow) {
    lastFollowMoveKey = '';
    positionChatNearPet(false);
    chatWindow.show();
    chatWindow.focus();
    sendWinHelperCmd(`CHAT ${getNativeHwndStr(chatWindow)}`);
    chatWindow.webContents.send('chat:opened');
  } else {
    chatWindow.hide();
  }
  if (petWindow && !petWindow.isDestroyed()) {
    petWindow.webContents.send('pet:status', { chatOpen: shouldShow });
  }
}

function updateTrayMenu() {
  if (!tray) return;
  const menu = Menu.buildFromTemplate([
    {
      label: chatWindow && chatWindow.isVisible() ? '收起聊天窗口' : '打开聊天窗口',
      click: () => toggleChatWindow(),
    },
    { type: 'separator' },
    {
      label: `形态切换（当前：${stateConfig.pet.form === 'live2d' ? 'Live2D 流畅模型' : (stateConfig.pet.form === 'original' ? '原画伴侣' : 'Q版萌宠')}）`,
      submenu: [
        {
          label: 'Live2D 60帧模型（Gemini 娘 39层）',
          type: 'radio',
          checked: stateConfig.pet.form === 'live2d',
          click: () => {
            stateConfig.pet.form = 'live2d';
            applyPetSize();
            writeJson(FILES.config, stateConfig);
            broadcastState();
          },
        },
        {
          label: '原画伴侣（西装圆眼镜）',
          type: 'radio',
          checked: stateConfig.pet.form === 'original',
          click: () => {
            stateConfig.pet.form = 'original';
            applyPetSize();
            writeJson(FILES.config, stateConfig);
            broadcastState();
          },
        },
        {
          label: 'Q版萌宠立绘',
          type: 'radio',
          checked: stateConfig.pet.form === 'chibi',
          click: () => {
            stateConfig.pet.form = 'chibi';
            applyPetSize();
            writeJson(FILES.config, stateConfig);
            broadcastState();
          },
        },
      ],
    },
    {
      label: `模式：${stateConfig.mode === 'casual' ? '自由闲聊（切效率助手）' : '效率助手（切自由闲聊）'}`,
      click: () => {
        stateConfig.mode = stateConfig.mode === 'casual' ? 'efficiency' : 'casual';
        writeJson(FILES.config, stateConfig);
        broadcastState();
      },
    },
    {
      label: stateConfig.pet.theme === 'dark' ? '对话框主题：🌙 纯黑（切纯白）' : '对话框主题：☀️ 纯白（切纯黑）',
      click: () => {
        stateConfig.pet.theme = stateConfig.pet.theme === 'dark' ? 'light' : 'dark';
        writeJson(FILES.config, stateConfig);
        broadcastState();
      },
    },
    {
      label: getChatSizeMode() === 'mini' ? '聊天窗口：切换回完整面板' : '聊天窗口：切换为迷你小窗',
      click: () => {
        const nextMode = getChatSizeMode() === 'mini' ? 'normal' : 'mini';
        stateConfig.pet.chatSizeMode = nextMode;
        stateConfig.pet.expandedChat = false;
        writeJson(FILES.config, stateConfig);
        applyChatWindowSize(nextMode);
        broadcastState();
      },
    },
    {
      label: '🎲 随机表演一个动作',
      click: () => {
        if (petWindow && !petWindow.isDestroyed()) {
          petWindow.webContents.send('pet:status', { action: 'random-show' });
        }
      },
    },
    {
      label: '🎭 角色形象动作包（原画动作）',
      submenu: [
        { label: '坐姿待机', click: () => triggerActionPackPose('original', 10) },
        { label: '优雅站立', click: () => triggerActionPackPose('original_stand', 10) },
        { label: '45° 半侧身转身过渡', click: () => triggerActionPackPose('original_turn45', 8) },
        { label: '90° 侧身散步（自动转身）', click: () => triggerActionPackPose('walk', 0) },
        { label: '开心招手', click: () => triggerActionPackPose('original_happy', 8) },
        { label: '扶眼镜思考', click: () => triggerActionPackPose('original_think', 8) },
        { label: '下雨撑伞', click: () => triggerActionPackPose('original_umbrella', 12) },
        { label: '趴桌午睡', click: () => triggerActionPackPose('original_sleep', 12) },
        { type: 'separator' },
        {
          label: '🎬 打开视频动作包目录（首尾帧 + 提示词）',
          click: () => {
            ensureVideoPackKit(false);
            shell.openPath(VIDEO_PACK_DIR);
          },
        },
      ],
    },
    {
      label: autoGameDetected
        ? `🎮 自动检测游戏（运行中：${detectedGameName || '游戏'}）`
        : '🎮 自动检测电脑游戏（安静勿扰）',
      type: 'checkbox',
      checked: stateConfig.pet.autoGameDetect !== false,
      click: (item) => {
        stateConfig.pet.autoGameDetect = item.checked;
        writeJson(FILES.config, stateConfig);
        broadcastState();
      },
    },
    {
      label: '🎮 手动游戏模式（强制安静）',
      type: 'checkbox',
      checked: Boolean(stateConfig.pet.gameMode),
      click: (item) => {
        stateConfig.pet.gameMode = item.checked;
        writeJson(FILES.config, stateConfig);
        broadcastState();
        if (petWindow && !petWindow.isDestroyed()) {
          petWindow.webContents.send('pet:status', {
            bubble: item.checked ? '🎮 手动游戏模式开启，我乖乖安静看你玩～' : '手动游戏模式已关闭 ✦',
          });
        }
      },
    },
    {
      label: currentWeather && stateConfig.pet.weatherEnabled !== false
        ? `🌤 实时天气：${currentWeather.city} ${currentWeather.condition} ${currentWeather.temp}°C（点击播报）`
        : '🌤 查看并播报实时天气',
      click: () => {
        if (stateConfig.pet.weatherEnabled === false) {
          stateConfig.pet.weatherEnabled = true;
          writeJson(FILES.config, stateConfig);
          broadcastState();
          startWeatherWatcher(false);
        }
        refreshLocalWeather({ announce: true, force: true }).catch(() => {});
      },
    },
    {
      label: '🌤 天气权限与主动关怀（冷/热/落雨提醒）',
      type: 'checkbox',
      checked: stateConfig.pet.weatherEnabled !== false,
      click: (item) => {
        stateConfig.pet.weatherEnabled = item.checked;
        writeJson(FILES.config, stateConfig);
        if (item.checked) {
          startWeatherWatcher(true);
        } else {
          stopWeatherWatcher();
          currentWeather = null;
          weatherLastError = '';
        }
        broadcastState();
      },
    },
    {
      label: '👀 智能场景感知（安全看你在干嘛）',
      type: 'checkbox',
      checked: stateConfig.pet.activitySense !== false,
      click: (item) => {
        stateConfig.pet.activitySense = item.checked;
        writeJson(FILES.config, stateConfig);
        broadcastState();
      },
    },
    {
      label: '🔊 Gamini 语音播报（中文语音）',
      type: 'checkbox',
      checked: stateConfig.pet.voiceEnabled !== false,
      click: (item) => {
        stateConfig.pet.voiceEnabled = item.checked;
        writeJson(FILES.config, stateConfig);
        broadcastState();
      },
    },
    {
      label: '自由走动（自主漫游）',
      type: 'checkbox',
      checked: stateConfig.pet.wander !== false,
      click: (item) => {
        stateConfig.pet.wander = item.checked;
        writeJson(FILES.config, stateConfig);
        broadcastState();
      },
    },
    {
      label: '置顶桌宠',
      type: 'checkbox',
      checked: Boolean(stateConfig.pet.alwaysOnTop),
      click: (item) => {
        stateConfig.pet.alwaysOnTop = item.checked;
        if (petWindow && !petWindow.isDestroyed()) {
          petWindow.setAlwaysOnTop(item.checked, item.checked ? 'screen-saver' : 'normal');
        }
        if (chatWindow && !chatWindow.isDestroyed()) {
          chatWindow.setAlwaysOnTop(item.checked);
        }
        writeJson(FILES.config, stateConfig);
        broadcastState();
      },
    },
    {
      label: '重置桌宠到右下角',
      click: () => {
        if (!petWindow || petWindow.isDestroyed()) return;
        petWindow.webContents.send('pet:status', { action: 'reset-pos' });
      },
    },
    { type: 'separator' },
    {
      label: '打开本地数据文件夹',
      click: () => shell.openPath(DATA_DIR),
    },
    {
      label: '退出 Gamini',
      click: () => {
        isQuitting = true;
        app.quit();
      },
    },
  ]);
  tray.setContextMenu(menu);
}

function createTray() {
  const iconPath = path.join(__dirname, 'assets', 'tray-icon.png');
  const img = nativeImage.createFromPath(iconPath);
  tray = new Tray(img.isEmpty() ? path.join(__dirname, 'assets', 'icon.ico') : img);
  tray.setToolTip('Gamini · DeepSeek AI 桌宠');
  tray.on('click', () => toggleChatWindow());
  updateTrayMenu();
}

function applyPetSize() {
  // Visual scaling is rendered directly inside the fixed full-workarea canvas -> zero OS resize glitches
}

// ---------- Live Weather Permission Service & Proactive Care Engine (Zero API Key) ----------

async function fetchJsonSmart(url, timeoutMs = 6500, preferDirect = true) {
  const tryNodeFetch = async () => {
    const res = await fetch(url, {
      headers: { 'User-Agent': 'GaminiDesktopPet/1.0' },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  };

  const tryElectronFetch = async () => {
    if (!net || typeof net.fetch !== 'function') throw new Error('net.fetch unavailable');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await net.fetch(url, {
        headers: { 'User-Agent': 'GaminiDesktopPet/1.0' },
        signal: controller.signal,
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.json();
    } finally {
      clearTimeout(timer);
    }
  };

  const first = preferDirect ? tryNodeFetch : tryElectronFetch;
  const second = preferDirect ? tryElectronFetch : tryNodeFetch;
  try {
    return await first();
  } catch (err1) {
    try {
      return await second();
    } catch {
      throw err1;
    }
  }
}

function cleanCityDisplayName(name) {
  const s = String(name || '').trim().replace(/區$/, '区').replace(/縣$/, '县');
  if (!s) return '本地';
  if (/^[\u4e00-\u9fa5]{2,}市$/.test(s)) return s.slice(0, -1);
  return s;
}

function decodeWmoWeather(code) {
  const c = Number(code);
  if (c === 0) return { label: '晴', category: 'clear', isRain: false, isSnow: false, isStorm: false };
  if (c === 1) return { label: '大部晴朗', category: 'clear', isRain: false, isSnow: false, isStorm: false };
  if (c === 2) return { label: '多云', category: 'cloudy', isRain: false, isSnow: false, isStorm: false };
  if (c === 3) return { label: '阴', category: 'cloudy', isRain: false, isSnow: false, isStorm: false };
  if (c === 45 || c === 48) return { label: '有雾', category: 'fog', isRain: false, isSnow: false, isStorm: false };
  if (c === 51) return { label: '毛毛雨', category: 'rain', isRain: true, isSnow: false, isStorm: false };
  if (c === 53 || c === 55) return { label: '细雨', category: 'rain', isRain: true, isSnow: false, isStorm: false };
  if (c === 56 || c === 57) return { label: '冻毛毛雨', category: 'rain', isRain: true, isSnow: false, isStorm: false };
  if (c === 61) return { label: '小雨', category: 'rain', isRain: true, isSnow: false, isStorm: false };
  if (c === 63) return { label: '中雨', category: 'rain', isRain: true, isSnow: false, isStorm: false };
  if (c === 65) return { label: '大雨', category: 'rain', isRain: true, isSnow: false, isStorm: false };
  if (c === 66 || c === 67) return { label: '冻雨', category: 'rain', isRain: true, isSnow: false, isStorm: false };
  if (c === 71) return { label: '小雪', category: 'snow', isRain: false, isSnow: true, isStorm: false };
  if (c === 73) return { label: '中雪', category: 'snow', isRain: false, isSnow: true, isStorm: false };
  if (c === 75) return { label: '大雪', category: 'snow', isRain: false, isSnow: true, isStorm: false };
  if (c === 77 || c === 85 || c === 86) return { label: '阵雪', category: 'snow', isRain: false, isSnow: true, isStorm: false };
  if (c === 80) return { label: '阵雨', category: 'rain', isRain: true, isSnow: false, isStorm: false };
  if (c === 81) return { label: '中阵雨', category: 'rain', isRain: true, isSnow: false, isStorm: false };
  if (c === 82) return { label: '强阵雨', category: 'rain', isRain: true, isSnow: false, isStorm: false };
  if (c === 95) return { label: '雷阵雨', category: 'storm', isRain: true, isSnow: false, isStorm: true };
  if (c === 96 || c === 99) return { label: '雷暴冰雹', category: 'storm', isRain: true, isSnow: false, isStorm: true };
  return { label: '多云', category: 'cloudy', isRain: false, isSnow: false, isStorm: false };
}

async function detectLocationByIp() {
  // Prefer domestic direct lookup first so VPN/system proxy won't skew user's real city
  try {
    const j = await fetchJsonSmart('http://ip-api.com/json/?lang=zh-CN', 5500, true);
    if (j && j.status === 'success' && typeof j.lat === 'number' && typeof j.lon === 'number') {
      return {
        city: cleanCityDisplayName(j.city || j.regionName || '本地'),
        lat: j.lat,
        lon: j.lon,
      };
    }
  } catch {}

  const j2 = await fetchJsonSmart('https://ipwho.is/?lang=zh-CN', 6000, true);
  if (j2 && j2.success && typeof j2.latitude === 'number' && typeof j2.longitude === 'number') {
    return {
      city: cleanCityDisplayName(j2.city || j2.region || '本地'),
      lat: j2.latitude,
      lon: j2.longitude,
    };
  }
  throw new Error('自动定位失败，请在设置中手动填写所在城市');
}

async function geocodeCity(cityQuery, timeoutMs = 5500) {
  const cleaned = cleanCityDisplayName(cityQuery);
  if (!cleaned) throw new Error('城市名称不能为空');
  if (cityGeoCache.has(cleaned)) return cityGeoCache.get(cleaned);

  const url = `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(cleaned)}&count=5&language=zh&format=json`;
  const data = await fetchJsonSmart(url, timeoutMs, true);
  const results = Array.isArray(data?.results) ? data.results : [];
  if (!results.length) {
    throw new Error(`未找到城市「${cleaned}」`);
  }
  const hasCjk = /[\u4e00-\u9fa5]/.test(cleaned);
  const picked = (hasCjk && results.find((r) => r.country_code === 'CN')) || results[0];
  const loc = {
    city: cleanCityDisplayName(picked.name || cleaned),
    lat: picked.latitude,
    lon: picked.longitude,
  };
  cityGeoCache.set(cleaned, loc);
  return loc;
}

async function fetchWeatherByCoords(lat, lon, city, timeoutMs = 6500) {
  const url =
    `https://api.open-meteo.com/v1/forecast?latitude=${encodeURIComponent(lat)}&longitude=${encodeURIComponent(lon)}` +
    '&current=temperature_2m,apparent_temperature,relative_humidity_2m,weather_code,wind_speed_10m,is_day' +
    '&hourly=precipitation_probability,weather_code,temperature_2m' +
    '&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max' +
    '&timezone=auto&forecast_days=3';
  const data = await fetchJsonSmart(url, timeoutMs, true);
  const cur = data?.current;
  const daily = data?.daily;
  const hourly = data?.hourly;
  if (!cur || typeof cur.temperature_2m !== 'number') {
    throw new Error('天气数据格式异常');
  }

  const decoded = decodeWmoWeather(cur.weather_code);
  const tomorrowDecoded = decodeWmoWeather(daily?.weather_code?.[1] ?? cur.weather_code);

  // Check next 3 hours for upcoming rain/storm
  let rainSoon = false;
  let rainSoonProb = 0;
  let rainSoonLabel = '';
  if (Array.isArray(hourly?.time) && cur.time) {
    const curPrefix = String(cur.time).slice(0, 13); // YYYY-MM-DDTHH
    let idx = hourly.time.findIndex((t) => String(t).slice(0, 13) >= curPrefix);
    if (idx < 0) idx = 0;
    for (let i = idx + 1; i <= Math.min(hourly.time.length - 1, idx + 3); i++) {
      const p = Number(hourly.precipitation_probability?.[i] || 0);
      const hDec = decodeWmoWeather(hourly.weather_code?.[i]);
      if (p > rainSoonProb) rainSoonProb = p;
      if (p >= 60 || ((hDec.isRain || hDec.isStorm) && p >= 45)) {
        rainSoon = true;
        if (!rainSoonLabel && (hDec.isRain || hDec.isStorm)) rainSoonLabel = hDec.label;
      }
    }
  }

  return {
    city: cleanCityDisplayName(city),
    lat,
    lon,
    temp: Math.round(cur.temperature_2m),
    feelsLike: Math.round(cur.apparent_temperature ?? cur.temperature_2m),
    humidity: Math.round(cur.relative_humidity_2m ?? 0),
    windKmh: Math.round(cur.wind_speed_10m ?? 0),
    isDay: Boolean(cur.is_day),
    weatherCode: Number(cur.weather_code),
    condition: decoded.label,
    category: decoded.category,
    isRain: decoded.isRain,
    isSnow: decoded.isSnow,
    isStorm: decoded.isStorm,
    tempMax: Math.round(daily?.temperature_2m_max?.[0] ?? cur.temperature_2m),
    tempMin: Math.round(daily?.temperature_2m_min?.[0] ?? cur.temperature_2m),
    rainProbToday: Math.round(daily?.precipitation_probability_max?.[0] ?? 0),
    rainSoon,
    rainSoonProb: Math.round(rainSoonProb),
    rainSoonLabel,
    tomorrow: {
      condition: tomorrowDecoded.label,
      tempMax: Math.round(daily?.temperature_2m_max?.[1] ?? cur.temperature_2m),
      tempMin: Math.round(daily?.temperature_2m_min?.[1] ?? cur.temperature_2m),
      rainProb: Math.round(daily?.precipitation_probability_max?.[1] ?? 0),
    },
    updatedAt: Date.now(),
  };
}

function buildFriendlyWeatherReport(w) {
  let care = '今天温度挺舒服的，记得保持好心情哦～';
  if (w.isStorm) care = '外面打雷下雨呢，注意关好门窗、尽量待在室内安全又暖和～';
  else if (w.isRain) care = '外面正在落雨，出门别忘带伞，小心别淋湿着凉啦～';
  else if (w.isSnow) care = '外面在下雪啦，出门记得穿暖和、小心路滑哦～';
  else if (w.rainSoon) care = `等会儿大概率会落雨（降雨概率 ${w.rainSoonProb}%），出门记得提前带伞呀～`;
  else if (w.temp <= 3 || w.feelsLike <= 1) care = '外面好冷呀，一定多穿点保暖，喝杯热水暖暖身子～';
  else if (w.temp <= 11 || w.feelsLike <= 9) care = '天有点冷哦，记得添件外套别着凉啦～';
  else if (w.temp >= 33 || w.feelsLike >= 35) care = '外面非常热，记得多喝水开空调、做好防晒别中暑呀～';
  else if (w.temp >= 29 || w.feelsLike >= 31) care = '今天天比较热，注意补水和防晒哦～';
  else if (w.windKmh >= 32) care = '外面风比较大，出门穿件防风外套更安心～';
  else if (w.tempMax - w.tempMin >= 11) care = `今天早晚温差挺大（${w.tempMin}~${w.tempMax}°C），记得备件外套方便穿脱哦～`;

  return `${w.city}现在 ${w.condition} ${w.temp}°C（体感 ${w.feelsLike}°C，今日 ${w.tempMin}~${w.tempMax}°C）。${care}`;
}

function triggerActionPackPose(packAction, duration = 10) {
  if (stateConfig.pet.form !== 'original') {
    stateConfig.pet.form = 'original';
    applyPetSize();
    writeJson(FILES.config, stateConfig);
    broadcastState();
  }
  if (petWindow && !petWindow.isDestroyed()) {
    petWindow.webContents.send('pet:status', { packAction, duration });
  }
}

function sendPetWeatherNotice(text, action = 'greet_wave', packAction = null) {
  if (!petWindow || petWindow.isDestroyed()) return;
  petWindow.webContents.send('pet:status', {
    semanticAction: packAction ? undefined : action,
    packAction: packAction || undefined,
    duration: packAction ? 10 : undefined,
    bubble: text,
    speak: stateConfig.pet?.voiceEnabled !== false ? cleanSpeechText(text) : undefined,
  });
}

function evaluateWeatherProactiveCare(prevW, w) {
  if (!w) return;
  if (stateConfig.pet?.weatherEnabled === false || stateConfig.pet?.weatherProactive === false) return;
  if (isEffectiveGameMode() || activeStreamController) return;
  if (!petWindow || petWindow.isDestroyed() || !petWindowShown) return;

  const now = Date.now();
  const hour = new Date().getHours();
  const startedRaining = Boolean(prevW && !prevW.isRain && w.isRain);
  const startedStorm = Boolean(prevW && !prevW.isStorm && w.isStorm);
  const suddenDrop = Boolean(prevW && prevW.temp - w.temp >= 5);
  const urgentChange = startedRaining || startedStorm || suddenDrop;

  // Respect global anti-spam cooldown (2 hours normally, 25 mins for sudden weather changes)
  const minGlobalGap = urgentChange ? 25 * 60 * 1000 : 120 * 60 * 1000;
  if (lastWeatherAlertAt > 0 && now - lastWeatherAlertAt < minGlobalGap) return;

  let candidate = null;

  if (w.isStorm) {
    candidate = {
      key: 'storm',
      action: 'comfort_hug',
      text: `外面打雷下雨啦（${w.city} ${w.temp}°C，${w.condition}）！注意关好门窗，待在室内暖暖的别淋湿啦～`,
    };
  } else if (w.isRain) {
    candidate = {
      key: startedRaining ? 'rain_start' : 'rain',
      action: 'greet_wave',
      text: startedRaining
        ? `咦，外面开始落雨了呀（${w.city} ${w.temp}°C，${w.condition}）！出门记得带伞，窗户和晾在外面的衣服也注意一下哦～`
        : `外面正在下${w.condition}呢（${w.city} ${w.temp}°C），如果待会出门记得随身带伞，别淋湿着凉啦～`,
    };
  } else if (w.isSnow) {
    candidate = {
      key: 'snow',
      action: 'celebrate',
      text: `哇，外面下${w.condition}啦（${w.city} ${w.temp}°C）！出门一定要穿厚实点、注意脚下防滑哦～`,
    };
  } else if (w.rainSoon) {
    candidate = {
      key: 'rain_soon',
      action: 'greet_wave',
      text: `我看天气说等会儿大概率要落雨啦（降雨概率 ${w.rainSoonProb}%），待会出门的话记得提前带上伞哦～`,
    };
  } else if (suddenDrop) {
    candidate = {
      key: 'temp_drop',
      action: 'comfort_hug',
      text: `呀，刚降温了不少（现在 ${w.temp}°C，体感 ${w.feelsLike}°C）！天突然转凉了，快添件衣服别感冒啦～`,
    };
  } else if (w.temp <= 3 || w.feelsLike <= 1) {
    candidate = {
      key: 'freezing',
      action: 'comfort_hug',
      text: `天好冷呀（${w.city} 现在 ${w.temp}°C，体感 ${w.feelsLike}°C）！记得穿暖和点，手脚别冻着，喝杯热水暖暖胃吧～`,
    };
  } else if (w.temp <= 11 || w.feelsLike <= 9) {
    candidate = {
      key: 'cold',
      action: 'comfort_hug',
      text: `天冷了哦（${w.city} ${w.temp}°C，体感 ${w.feelsLike}°C），记得多穿件外套，小心别着凉啦～`,
    };
  } else if (w.temp >= 34 || w.feelsLike >= 36) {
    candidate = {
      key: 'very_hot',
      action: 'comfort_hug',
      text: `外面热得像蒸笼啦（${w.city} ${w.temp}°C，体感 ${w.feelsLike}°C）！记得多喝水开空调，出门一定要防晒别中暑呀～`,
    };
  } else if (w.temp >= 29 || w.feelsLike >= 31) {
    candidate = {
      key: 'hot',
      action: 'greet_wave',
      text: `天热了哦（${w.city} ${w.temp}°C，体感 ${w.feelsLike}°C），记得多补充水分，出门做好防晒呀～`,
    };
  } else if (w.windKmh >= 32) {
    candidate = {
      key: 'windy',
      action: 'greet_wave',
      text: `外面风好大呀（阵风 ${w.windKmh} km/h），出门记得穿件防风外套，注意安全哦～`,
    };
  } else if (w.tempMax - w.tempMin >= 11 && ((hour >= 6 && hour <= 11) || (hour >= 17 && hour <= 22))) {
    candidate = {
      key: 'big_swing',
      action: 'greet_wave',
      text: `今天早晚温差挺大的（最高 ${w.tempMax}°C / 最低 ${w.tempMin}°C），出门记得备件薄外套方便穿脱哦～`,
    };
  } else if (w.category === 'clear' && w.temp >= 18 && w.temp <= 26 && hour >= 9 && hour <= 17) {
    candidate = {
      key: 'nice',
      action: 'celebrate',
      text: `今天${w.city}天气真舒服（${w.condition} ${w.temp}°C），忙完手头的事记得起来伸个懒腰、透透气呀～`,
    };
  }

  if (!candidate) return;

  // Don't repeat the same reminder category within 4.5 hours (or 10 hours for 'nice')
  const sameKeyCooldown = candidate.key === 'nice' ? 10 * 60 * 60 * 1000 : 4.5 * 60 * 60 * 1000;
  const lastSameAt = lastWeatherAlertKeyAt[candidate.key] || 0;
  if (!urgentChange && lastSameAt > 0 && now - lastSameAt < sameKeyCooldown) return;
  if (!urgentChange && candidate.key === lastWeatherAlertKey && now - lastWeatherAlertAt < sameKeyCooldown) return;

  lastWeatherAlertAt = now;
  lastWeatherAlertKey = candidate.key;
  lastWeatherAlertKeyAt[candidate.key] = now;
  sendPetWeatherNotice(candidate.text, candidate.action);
}

async function refreshLocalWeather({ announce = false, checkProactive = false, force = false } = {}) {
  if (stateConfig.pet?.weatherEnabled === false) {
    currentWeather = null;
    weatherLastError = '';
    broadcastState();
    return { ok: false, disabled: true };
  }

  if (weatherFetchInFlight && !force) {
    return await weatherFetchInFlight;
  }

  const run = (async () => {
    const prevWeather = currentWeather;
    try {
      const manualCity = (stateConfig.pet?.weatherCity || '').trim();
      const loc = manualCity ? await geocodeCity(manualCity) : await detectLocationByIp();
      const weather = await fetchWeatherByCoords(loc.lat, loc.lon, loc.city);
      currentWeather = weather;
      weatherLastError = '';
      broadcastState();

      if (announce) {
        sendPetWeatherNotice(
          buildFriendlyWeatherReport(weather),
          weather.isRain ? 'comfort_hug' : 'greet_wave',
          weather.isRain && stateConfig.pet.form === 'original' ? 'original_umbrella' : null
        );
      } else if (checkProactive) {
        evaluateWeatherProactiveCare(prevWeather, weather);
      }
      return { ok: true, weather };
    } catch (err) {
      weatherLastError = err.message || '获取天气失败';
      broadcastState();
      if (announce) {
        sendPetWeatherNotice(`暂时没查到天气呢（${weatherLastError}），稍后再试试或在设置里填一下城市吧～`, 'greet_wave');
      }
      return { ok: false, error: weatherLastError };
    } finally {
      if (weatherFetchInFlight === run) {
        weatherFetchInFlight = null;
      }
    }
  })();

  weatherFetchInFlight = run;
  return await run;
}

function stopWeatherWatcher() {
  if (weatherStartupTimer) {
    clearTimeout(weatherStartupTimer);
    weatherStartupTimer = null;
  }
  if (weatherRefreshTimer) {
    clearInterval(weatherRefreshTimer);
    weatherRefreshTimer = null;
  }
}

function startWeatherWatcher(initialProactive = true) {
  stopWeatherWatcher();
  if (stateConfig.pet?.weatherEnabled === false) return;

  // Initial fetch shortly after launch (gives startup greeting time to show first)
  weatherStartupTimer = setTimeout(() => {
    refreshLocalWeather({ checkProactive: initialProactive }).catch(() => {});
  }, 9500);

  // Periodic silent refresh & proactive care check every 30 minutes (0 DeepSeek tokens!)
  weatherRefreshTimer = setInterval(() => {
    refreshLocalWeather({ checkProactive: true }).catch(() => {});
  }, 30 * 60 * 1000);
}

function extractQueriedCityFromText(text) {
  if (!text || typeof text !== 'string') return '';
  if (!/(天气|下雨|落雨|下雪|气温|温度|冷不冷|热不热|带伞|预报|风大|几度|晴天|阴天|台风|降温|升温)/.test(text)) {
    return '';
  }
  const stopWords = new Set([
    '今天', '明天', '后天', '昨天', '现在', '目前', '当前', '最近', '这里', '这边', '外面', '外头', '室外',
    '本地', '当地', '咱们', '我们', '你们', '他们', '请问', '帮我', '一下', '看看', '查查', '查下', '问下',
    '怎么', '什么', '哪里', '哪儿', '这儿', '那儿', '今天天气', '明天天气', '天气', '一会', '等会', '待会',
    '早上', '上午', '中午', '下午', '晚上', '夜间', '早晚', '今天会', '明天会', '会不会',
  ]);
  const match = text.match(
    /(?:^|[，,。！？!\s]|查询|查一下|查下|看看|看下|问一下|问下|想知道)([\u4e00-\u9fa5]{2,5}?)(?:市|区|县)?(?:今天|明天|后天|现在|目前|最近|这几天|晚上|早上|上午|下午)?(?:的)?(?:天气|会下雨|下雨|落雨|下雪|气温|温度|冷不冷|热不热|预报|几度|多少度)/
  );
  if (!match || !match[1]) return '';
  let candidate = match[1].replace(/^(?:在|去|到|查|看|问)/, '');
  if (candidate.length < 2 || stopWords.has(candidate)) return '';
  return candidate;
}

function formatSingleWeatherLine(w) {
  const rainPart = w.isRain
    ? `当前正在下${w.condition}`
    : w.rainSoon
      ? `未来3小时降雨概率 ${w.rainSoonProb}%`
      : `今日降雨概率 ${w.rainProbToday}%`;
  return `${w.city}：${w.condition} ${w.temp}°C（体感 ${w.feelsLike}°C，湿度 ${w.humidity}%，风速 ${w.windKmh}km/h，今日 ${w.tempMin}~${w.tempMax}°C，${rainPart}；明日 ${w.tomorrow.condition} ${w.tomorrow.tempMin}~${w.tomorrow.tempMax}°C）`;
}

function buildLiveEnvironmentNote(localW, queriedW = null) {
  const now = new Date();
  const weekdays = ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'];
  const pad = (n) => String(n).padStart(2, '0');
  const timeStr = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())} ${weekdays[now.getDay()]}`;

  const parts = [`当前本地时间 ${timeStr}`];
  if (localW) parts.push(`用户所在地实时天气 ${formatSingleWeatherLine(localW)}`);
  if (queriedW && (!localW || queriedW.city !== localW.city)) {
    parts.push(`用户问到的城市实时天气 ${formatSingleWeatherLine(queriedW)}`);
  }
  return `\n\n[实时环境感知（已获用户授权，请自然结合这些真实数据回复，可贴心提醒冷暖/带伞，勿复述此括号标签）：${parts.join('；')}]`;
}

// ---------- DeepSeek API & Three-Layer Memory Engine ----------

function getActiveCard() {
  return stateCards.find((c) => c.id === stateConfig.activeCardId) || stateCards[0] || DEFAULT_CARD;
}

function buildApiMessages(conversationMessages, modeOverride = null) {
  const card = getActiveCard();
  const mode = modeOverride || stateConfig.mode || 'casual';
  const modeCfg = stateConfig.modes[mode] || DEFAULT_CONFIG.modes.casual;

  // Layer 1 & 2 (Stable prefix at top -> maximizes DeepSeek Context Caching!)
  const systemParts = [card.systemPrompt.trim()];
  if (modeCfg.extraPrompt && modeCfg.extraPrompt.trim()) {
    systemParts.push(modeCfg.extraPrompt.trim());
  }

  const enabledFacts = (stateMemory.facts || []).filter((f) => f.enabled !== false && f.text && f.text.trim());
  if (enabledFacts.length > 0) {
    const factsText = enabledFacts.map((f, i) => `${i + 1}. ${f.text.trim()}`).join('\n');
    systemParts.push(`【关于用户的长期记忆（请自然记住并运用，无需生硬背诵）】\n${factsText}`);
  }

  if (stateMemory.summary && stateMemory.summary.trim()) {
    systemParts.push(`【过往对话摘要（用于保持长期连续性）】\n${stateMemory.summary.trim()}`);
  }

  const systemContent = systemParts.join('\n\n');

  // Layer 3: Sliding window of recent N turns
  const maxTurns = Math.max(1, Math.min(30, Number(stateConfig.memorySettings?.recentWindowTurns) || 8));
  const maxMsgs = maxTurns * 2;
  const validMsgs = (conversationMessages || []).filter(
    (m) => (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string' && m.content.trim().length > 0
  );
  const recentSlice = validMsgs.slice(-maxMsgs).map((m) => ({
    role: m.role,
    content: m.content,
  }));

  return {
    messages: [{ role: 'system', content: systemContent }, ...recentSlice],
    systemContent,
    recentSlice,
    modeCfg,
  };
}

function normalizeEndpoint(baseUrl) {
  const cleaned = (baseUrl || 'https://api.deepseek.com').trim().replace(/\/+$/, '');
  if (cleaned.endsWith('/chat/completions')) return cleaned;
  return `${cleaned}/chat/completions`;
}

async function runMemoryCompression(forceAll = false) {
  if (!stateConfig.apiKey || !stateConfig.apiKey.trim()) {
    throw new Error('请先在设置中填写 DeepSeek API Key');
  }

  const allMsgs = (stateConversation.messages || []).filter(
    (m) => (m.role === 'user' || m.role === 'assistant') && m.content && m.content.trim()
  );
  const keepRecent = Math.max(2, (Number(stateConfig.memorySettings?.recentWindowTurns) || 8) * 2);
  const cutoff = forceAll ? allMsgs.length : Math.max(0, allMsgs.length - Math.floor(keepRecent / 2));
  const startIdx = Math.min(stateMemory.lastSummarizedCount || 0, cutoff);

  const sliceToCompress = allMsgs.slice(startIdx, cutoff);
  if (sliceToCompress.length < 2) {
    return { skipped: true, reason: '近期还没有需要整理的新对话', memory: stateMemory };
  }

  const existingFacts = (stateMemory.facts || []).map((f) => f.text);
  const transcript = sliceToCompress
    .map((m) => `${m.role === 'user' ? '用户' : 'AI'}：${m.content.slice(0, 600)}`)
    .join('\n');

  const prompt = `你是一个精准的“记忆整理助手”。请根据【已有过往摘要】、【已有长期记忆】和【新增对话片段】，输出更新后的精简记忆。

要求：
1. updated_summary：将已有摘要与新增对话合并浓缩成一段连贯、紧凑的中文摘要（控制在 250~450 字内），保留重要事件、约定与上下文进展，丢弃无关寒暄。
2. new_facts：从新增对话中提炼出值得长期记住的**新事实/用户偏好/身份信息/正在进行的项目/重要约定**（字符串数组，每条尽量简短 10~35 字，不要与已有长期记忆重复；如果没有新事实则返回空数组 []）。
3. 严格只输出合法 JSON，不要输出任何额外解释或 markdown 代码块标记，格式如下：
{"updated_summary": "...", "new_facts": ["...", "..."]}

【已有过往摘要】
${stateMemory.summary || '（无）'}

【已有长期记忆】
${existingFacts.length ? existingFacts.map((f, i) => `${i + 1}. ${f}`).join('\n') : '（无）'}

【新增对话片段】
${transcript}`;

  const endpoint = normalizeEndpoint(stateConfig.baseUrl);
  const res = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${stateConfig.apiKey.trim()}`,
    },
    body: JSON.stringify({
      model: 'deepseek-chat',
      temperature: 0.2,
      max_tokens: 1024,
      messages: [
        { role: 'system', content: '你是严谨的记忆压缩引擎，只返回纯 JSON 对象。' },
        { role: 'user', content: prompt },
      ],
    }),
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`记忆整理请求失败 (${res.status}): ${errText.slice(0, 200)}`);
  }

  const json = await res.json();
  let rawText = json?.choices?.[0]?.message?.content || '';
  rawText = rawText.trim().replace(/^```json\s*/i, '').replace(/^```\s*/i, '').replace(/```$/i, '').trim();

  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    const match = rawText.match(/\{[\s\S]*\}/);
    if (!match) throw new Error('记忆整理返回格式异常，请稍后重试');
    parsed = JSON.parse(match[0]);
  }

  if (typeof parsed.updated_summary === 'string' && parsed.updated_summary.trim()) {
    stateMemory.summary = parsed.updated_summary.trim();
  }

  let addedCount = 0;
  if (Array.isArray(parsed.new_facts)) {
    const existingSet = new Set((stateMemory.facts || []).map((f) => f.text.trim()));
    for (const factText of parsed.new_facts) {
      if (typeof factText === 'string' && factText.trim() && !existingSet.has(factText.trim())) {
        stateMemory.facts.push({
          id: `fact_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
          text: factText.trim(),
          enabled: true,
          createdAt: Date.now(),
        });
        existingSet.add(factText.trim());
        addedCount++;
      }
    }
  }

  stateMemory.lastSummarizedCount = cutoff;
  stateMemory.updatedAt = Date.now();
  writeJson(FILES.memory, stateMemory);
  broadcastState();

  return { skipped: false, addedCount, compressedMessages: sliceToCompress.length, memory: stateMemory };
}

// ---------- IPC Handlers ----------

ipcMain.handle('state:get', () => ({
  config: stateConfig,
  cards: stateCards,
  memory: stateMemory,
  conversation: stateConversation,
  dataDir: DATA_DIR,
  runtime: {
    autoGameDetected,
    detectedGameName,
    effectiveGameMode: isEffectiveGameMode(),
    weather: stateConfig.pet?.weatherEnabled !== false ? currentWeather : null,
    weatherError: stateConfig.pet?.weatherEnabled !== false ? weatherLastError : '',
    videoPack: videoPackState,
    live2d: live2dModelsState,
  },
}));

ipcMain.handle('live2d:scan', () => {
  const res = scanLive2DModels();
  broadcastState();
  return res;
});

ipcMain.handle('live2d:open-dir', () => {
  try { fs.mkdirSync(LIVE2D_USER_DIR, { recursive: true }); } catch {}
  shell.openPath(LIVE2D_USER_DIR);
  return LIVE2D_USER_DIR;
});

ipcMain.handle('live2d:import', async () => {
  const { canceled, filePaths } = await dialog.showOpenDialog(chatWindow || petWindow, {
    title: '选择 Live2D 模型入口文件 (*.model3.json 或 *.model.json)',
    filters: [{ name: 'Live2D 模型描述文件', extensions: ['json'] }],
    properties: ['openFile'],
  });
  if (canceled || !filePaths || !filePaths[0]) return { canceled: true };
  const pickedFile = filePaths[0];
  if (!/\.(model3|model)\.json$/i.test(pickedFile)) {
    throw new Error('请选择以 .model3.json（Cubism 3/4/5）或 .model.json（Cubism 2）结尾的模型文件');
  }

  const srcDir = path.dirname(pickedFile);
  const entryName = path.basename(pickedFile);
  const folderName = path.basename(srcDir).replace(/[<>:"/\\|?*]/g, '_') || `model_${Date.now()}`;
  const destDir = path.join(LIVE2D_USER_DIR, folderName);

  // Copy entire model folder if not already inside StarlightPet_Data/live2d
  if (path.resolve(srcDir) !== path.resolve(destDir)) {
    copyDirRecursive(srcDir, destDir);
  }

  const res = scanLive2DModels();
  const relPosix = path.relative(LIVE2D_USER_DIR, path.join(destDir, entryName)).split(path.sep).map(encodeURIComponent).join('/');
  const targetId = `user:${relPosix}`;
  const matched = res.models.find((m) => m.id === targetId) || res.models[0];
  if (matched) {
    stateConfig.pet.live2dModelId = matched.id;
    stateConfig.pet.form = 'live2d';
    writeJson(FILES.config, stateConfig);
  }
  broadcastState();
  return { canceled: false, model: matched, live2d: res };
});

ipcMain.handle('videopack:scan', () => {
  const res = scanVideoPack();
  broadcastState();
  return res;
});

ipcMain.handle('videopack:open-dir', () => {
  ensureVideoPackKit(false);
  shell.openPath(VIDEO_PACK_DIR);
  return VIDEO_PACK_DIR;
});

ipcMain.handle('videopack:export-kit', () => {
  ensureVideoPackKit(true);
  shell.openPath(VIDEO_PACK_DIR);
  return { ok: true, dir: VIDEO_PACK_DIR };
});

ipcMain.handle('videopack:import-clip', async (_, slotName) => {
  const slot = VIDEO_SLOTS.includes(slotName) ? slotName : 'idle';
  const { canceled, filePaths } = await dialog.showOpenDialog(chatWindow || petWindow, {
    title: `选择「${slot}」动作视频 (.mp4 / .webm)`,
    filters: [{ name: '视频文件', extensions: ['mp4', 'webm', 'mov'] }],
    properties: ['openFile'],
  });
  if (canceled || !filePaths || !filePaths[0]) return { canceled: true };
  ensureVideoPackKit(false);
  const srcPath = filePaths[0];
  const ext = path.extname(srcPath).toLowerCase() || '.mp4';
  // Clean up any previous file with another extension for the same slot
  for (const oldExt of ['.mp4', '.webm', '.mov']) {
    const oldFile = path.join(VIDEO_PACK_DIR, `${slot}${oldExt}`);
    if (fs.existsSync(oldFile)) {
      try { fs.unlinkSync(oldFile); } catch {}
    }
  }
  const destPath = path.join(VIDEO_PACK_DIR, `${slot}${ext}`);
  fs.copyFileSync(srcPath, destPath);
  const res = scanVideoPack();
  broadcastState();
  return { canceled: false, slot, fileName: `${slot}${ext}`, videoPack: res };
});

ipcMain.handle('weather:refresh', async (_, opts = {}) => {
  return await refreshLocalWeather({
    announce: Boolean(opts?.announce),
    checkProactive: Boolean(opts?.checkProactive),
    force: true,
  });
});

ipcMain.handle('config:save', (_, partial) => {
  const prevForm = stateConfig.pet.form;
  const prevScale = stateConfig.pet.scale;
  const prevTop = stateConfig.pet.alwaysOnTop;
  const prevSizeMode = getChatSizeMode();
  const prevWeatherEnabled = stateConfig.pet.weatherEnabled !== false;
  const prevWeatherCity = (stateConfig.pet.weatherCity || '').trim();

  stateConfig = deepMergeConfig({ ...stateConfig, ...partial });
  const nextSizeMode = getChatSizeMode();
  stateConfig.pet.chatSizeMode = nextSizeMode;
  stateConfig.pet.expandedChat = nextSizeMode === 'expanded';
  writeJson(FILES.config, stateConfig);

  if (prevForm !== stateConfig.pet.form || prevScale !== stateConfig.pet.scale) {
    applyPetSize();
  }
  if (prevTop !== stateConfig.pet.alwaysOnTop) {
    if (petWindow && !petWindow.isDestroyed()) {
      petWindow.setAlwaysOnTop(stateConfig.pet.alwaysOnTop, stateConfig.pet.alwaysOnTop ? 'screen-saver' : 'normal');
    }
    if (chatWindow && !chatWindow.isDestroyed()) {
      chatWindow.setAlwaysOnTop(stateConfig.pet.alwaysOnTop);
    }
  }
  if (prevSizeMode !== nextSizeMode && chatWindow && !chatWindow.isDestroyed()) {
    applyChatWindowSize(nextSizeMode);
  }

  const nextWeatherEnabled = stateConfig.pet.weatherEnabled !== false;
  const nextWeatherCity = (stateConfig.pet.weatherCity || '').trim();
  if (prevWeatherEnabled !== nextWeatherEnabled) {
    if (nextWeatherEnabled) {
      startWeatherWatcher(false);
      refreshLocalWeather({ checkProactive: false, force: true }).catch(() => {});
    } else {
      stopWeatherWatcher();
      currentWeather = null;
      weatherLastError = '';
    }
  } else if (nextWeatherEnabled && prevWeatherCity !== nextWeatherCity) {
    refreshLocalWeather({ checkProactive: false, force: true }).catch(() => {});
  }

  broadcastState();
  return stateConfig;
});

ipcMain.handle('conversation:save', (_, conversation) => {
  stateConversation = conversation;
  writeJson(FILES.conversation, stateConversation);
  return true;
});

ipcMain.handle('memory:save', (_, memory) => {
  stateMemory = { ...stateMemory, ...memory, updatedAt: Date.now() };
  writeJson(FILES.memory, stateMemory);
  broadcastState();
  return stateMemory;
});

ipcMain.handle('memory:compress', async (_, { forceAll = false } = {}) => {
  return await runMemoryCompression(forceAll);
});

ipcMain.handle('cards:save', (_, cards) => {
  if (Array.isArray(cards) && cards.length > 0) {
    stateCards = cards;
    writeJson(FILES.cards, stateCards);
    broadcastState();
  }
  return stateCards;
});

ipcMain.handle('cards:export', async (_, cardId) => {
  const card = stateCards.find((c) => c.id === cardId) || getActiveCard();
  const { canceled, filePath } = await dialog.showSaveDialog(chatWindow || petWindow, {
    title: '导出角色卡',
    defaultPath: `${card.name || 'character'}-角色卡.json`,
    filters: [{ name: '角色卡 JSON', extensions: ['json'] }],
  });
  if (canceled || !filePath) return { canceled: true };
  fs.writeFileSync(filePath, JSON.stringify({ format: 'starlight-pet-card-v1', card }, null, 2), 'utf-8');
  return { canceled: false, filePath };
});

ipcMain.handle('cards:import', async () => {
  const { canceled, filePaths } = await dialog.showOpenDialog(chatWindow || petWindow, {
    title: '导入角色卡 JSON',
    filters: [{ name: '角色卡 JSON', extensions: ['json'] }],
    properties: ['openFile'],
  });
  if (canceled || !filePaths || !filePaths[0]) return { canceled: true };

  const raw = JSON.parse(fs.readFileSync(filePaths[0], 'utf-8'));
  const incoming = raw.card || raw;
  const importedCard = {
    id: `card_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    name: incoming.name || '未命名角色',
    subtitle: incoming.subtitle || incoming.description?.slice(0, 24) || '导入的角色卡',
    systemPrompt: incoming.systemPrompt || incoming.system_prompt || incoming.personality || incoming.description || DEFAULT_CARD.systemPrompt,
    greeting: incoming.greeting || incoming.first_mes || '',
    casualTemp: Number(incoming.casualTemp) || 1.2,
    efficiencyTemp: Number(incoming.efficiencyTemp) || 0.35,
    topP: Number(incoming.topP) || 0.95,
    customImageDataUrl: incoming.customImageDataUrl || '',
    useBuiltinSprites: incoming.customImageDataUrl ? false : Boolean(incoming.useBuiltinSprites ?? true),
  };

  stateCards.push(importedCard);
  stateConfig.activeCardId = importedCard.id;
  writeJson(FILES.cards, stateCards);
  writeJson(FILES.config, stateConfig);
  broadcastState();
  return { canceled: false, card: importedCard };
});

ipcMain.handle('cards:pick-image', async () => {
  const { canceled, filePaths } = await dialog.showOpenDialog(chatWindow || petWindow, {
    title: '选择自定义桌宠图片 (PNG / GIF / WebP)',
    filters: [{ name: '图片文件', extensions: ['png', 'gif', 'webp', 'jpg', 'jpeg'] }],
    properties: ['openFile'],
  });
  if (canceled || !filePaths || !filePaths[0]) return { canceled: true };
  const filePath = filePaths[0];
  const ext = path.extname(filePath).slice(1).toLowerCase() || 'png';
  const mime = ext === 'jpg' ? 'jpeg' : ext;
  const base64 = fs.readFileSync(filePath).toString('base64');
  return { canceled: false, dataUrl: `data:image/${mime};base64,${base64}` };
});

ipcMain.handle('backup:export', async () => {
  const { canceled, filePath } = await dialog.showSaveDialog(chatWindow || petWindow, {
    title: '导出完整本地备份（对话 + 记忆 + 角色卡）',
    defaultPath: `星语桌宠备份-${new Date().toISOString().slice(0, 10)}.json`,
    filters: [{ name: '备份 JSON', extensions: ['json'] }],
  });
  if (canceled || !filePath) return { canceled: true };
  const bundle = {
    format: 'starlight-pet-backup-v1',
    exportedAt: Date.now(),
    conversation: stateConversation,
    memory: stateMemory,
    cards: stateCards,
  };
  fs.writeFileSync(filePath, JSON.stringify(bundle, null, 2), 'utf-8');
  return { canceled: false, filePath };
});

ipcMain.handle('backup:open-dir', () => {
  shell.openPath(DATA_DIR);
  return DATA_DIR;
});

// Pet window controls
ipcMain.on('pet:toggle-chat', () => toggleChatWindow());
ipcMain.on('pet:show-chat', () => toggleChatWindow(true));
ipcMain.on('chat:hide', () => toggleChatWindow(false));
// Pet overlay click-through & position sync
ipcMain.on('pet:set-ignore-mouse', (_, ignore) => {
  if (!petWindow || petWindow.isDestroyed()) return;
  if (ignore) {
    petWindow.setIgnoreMouseEvents(true, { forward: true });
  } else {
    petWindow.setIgnoreMouseEvents(false);
  }
});

ipcMain.on('pet:report-rect', (_, rect) => {
  if (rect && typeof rect.x === 'number') {
    const moved =
      Math.abs(rect.x - petRectOnScreen.x) >= 1 ||
      Math.abs(rect.y - petRectOnScreen.y) >= 1;
    petRectOnScreen = rect;
    // Whenever Gamini moves (walk/hop/drag/float), open dialog smoothly follows her via Win32 SWP_NOSIZE!
    if (moved && chatWindow && !chatWindow.isDestroyed() && chatWindow.isVisible()) {
      positionChatNearPet(true);
    }
  }
});

ipcMain.on('chat:typing-state', (_, isTyping) => {
  if (petWindow && !petWindow.isDestroyed()) {
    petWindow.webContents.send('pet:status', { userTyping: Boolean(isTyping) });
  }
});

let petPosSaveTimer = null;
function flushPetPosSave() {
  if (petPosSaveTimer) {
    clearTimeout(petPosSaveTimer);
    petPosSaveTimer = null;
    writeJson(FILES.config, stateConfig);
  }
}

ipcMain.on('pet:save-pos', (_, { x, y }) => {
  if (typeof x === 'number' && typeof y === 'number') {
    const rx = Math.round(x);
    const ry = Math.round(y);
    if (stateConfig.pet.x === rx && stateConfig.pet.y === ry) return;
    stateConfig.pet.x = rx;
    stateConfig.pet.y = ry;
    if (petPosSaveTimer) clearTimeout(petPosSaveTimer);
    petPosSaveTimer = setTimeout(() => {
      petPosSaveTimer = null;
      writeJson(FILES.config, stateConfig);
    }, 450);
  }
});

ipcMain.handle('pet:is-chat-open', () => {
  return Boolean(chatWindow && !chatWindow.isDestroyed() && chatWindow.isVisible());
});
ipcMain.on('pet:context-menu', () => {
  if (!petWindow || petWindow.isDestroyed()) return;
  const menu = Menu.buildFromTemplate([
    {
      label: chatWindow && chatWindow.isVisible() ? '收起聊天窗口' : '展开聊天窗口',
      click: () => toggleChatWindow(),
    },
    { type: 'separator' },
    {
      label: `形态切换（当前：${stateConfig.pet.form === 'live2d' ? 'Live2D 流畅模型' : (stateConfig.pet.form === 'original' ? '原画伴侣' : 'Q版萌宠')}）`,
      submenu: [
        {
          label: 'Live2D 60帧模型（Gemini 娘 39层）',
          type: 'radio',
          checked: stateConfig.pet.form === 'live2d',
          click: () => {
            stateConfig.pet.form = 'live2d';
            applyPetSize();
            writeJson(FILES.config, stateConfig);
            broadcastState();
          },
        },
        {
          label: '原画伴侣（西装圆眼镜）',
          type: 'radio',
          checked: stateConfig.pet.form === 'original',
          click: () => {
            stateConfig.pet.form = 'original';
            applyPetSize();
            writeJson(FILES.config, stateConfig);
            broadcastState();
          },
        },
        {
          label: 'Q版萌宠立绘',
          type: 'radio',
          checked: stateConfig.pet.form === 'chibi',
          click: () => {
            stateConfig.pet.form = 'chibi';
            applyPetSize();
            writeJson(FILES.config, stateConfig);
            broadcastState();
          },
        },
      ],
    },
    {
      label: stateConfig.mode === 'casual' ? '切换为：效率助手模式' : '切换为：自由闲聊模式',
      click: () => {
        stateConfig.mode = stateConfig.mode === 'casual' ? 'efficiency' : 'casual';
        writeJson(FILES.config, stateConfig);
        broadcastState();
      },
    },
    {
      label: stateConfig.pet.theme === 'dark' ? '对话框主题：🌙 纯黑（切纯白）' : '对话框主题：☀️ 纯白（切纯黑）',
      click: () => {
        stateConfig.pet.theme = stateConfig.pet.theme === 'dark' ? 'light' : 'dark';
        writeJson(FILES.config, stateConfig);
        broadcastState();
      },
    },
    {
      label: getChatSizeMode() === 'mini' ? '聊天窗口：切换回完整面板' : '聊天窗口：切换为迷你小窗',
      click: () => {
        const nextMode = getChatSizeMode() === 'mini' ? 'normal' : 'mini';
        stateConfig.pet.chatSizeMode = nextMode;
        stateConfig.pet.expandedChat = false;
        writeJson(FILES.config, stateConfig);
        applyChatWindowSize(nextMode);
        broadcastState();
      },
    },
    {
      label: '🎲 随机表演一个动作',
      click: () => {
        if (petWindow && !petWindow.isDestroyed()) {
          petWindow.webContents.send('pet:status', { action: 'random-show' });
        }
      },
    },
    {
      label: '🎭 角色形象动作包（原画动作）',
      submenu: [
        { label: '坐姿待机', click: () => triggerActionPackPose('original', 10) },
        { label: '优雅站立', click: () => triggerActionPackPose('original_stand', 10) },
        { label: '45° 半侧身转身过渡', click: () => triggerActionPackPose('original_turn45', 8) },
        { label: '90° 侧身散步（自动转身）', click: () => triggerActionPackPose('walk', 0) },
        { label: '开心招手', click: () => triggerActionPackPose('original_happy', 8) },
        { label: '扶眼镜思考', click: () => triggerActionPackPose('original_think', 8) },
        { label: '下雨撑伞', click: () => triggerActionPackPose('original_umbrella', 12) },
        { label: '趴桌午睡', click: () => triggerActionPackPose('original_sleep', 12) },
        { type: 'separator' },
        {
          label: '🎬 打开视频动作包目录（首尾帧 + 提示词）',
          click: () => {
            ensureVideoPackKit(false);
            shell.openPath(VIDEO_PACK_DIR);
          },
        },
      ],
    },
    {
      label: autoGameDetected
        ? `🎮 自动检测游戏（运行中：${detectedGameName || '游戏'}）`
        : '🎮 自动检测电脑游戏（安静勿扰）',
      type: 'checkbox',
      checked: stateConfig.pet.autoGameDetect !== false,
      click: (item) => {
        stateConfig.pet.autoGameDetect = item.checked;
        writeJson(FILES.config, stateConfig);
        broadcastState();
      },
    },
    {
      label: '🎮 手动游戏模式（强制安静）',
      type: 'checkbox',
      checked: Boolean(stateConfig.pet.gameMode),
      click: (item) => {
        stateConfig.pet.gameMode = item.checked;
        writeJson(FILES.config, stateConfig);
        broadcastState();
        if (petWindow && !petWindow.isDestroyed()) {
          petWindow.webContents.send('pet:status', {
            bubble: item.checked ? '🎮 手动游戏模式开启，我乖乖安静看你玩～' : '手动游戏模式已关闭 ✦',
          });
        }
      },
    },
    {
      label: currentWeather && stateConfig.pet.weatherEnabled !== false
        ? `🌤 实时天气：${currentWeather.city} ${currentWeather.condition} ${currentWeather.temp}°C（点击播报）`
        : '🌤 查看并播报实时天气',
      click: () => {
        if (stateConfig.pet.weatherEnabled === false) {
          stateConfig.pet.weatherEnabled = true;
          writeJson(FILES.config, stateConfig);
          broadcastState();
          startWeatherWatcher(false);
        }
        refreshLocalWeather({ announce: true, force: true }).catch(() => {});
      },
    },
    {
      label: '🌤 天气权限与主动关怀（冷/热/落雨提醒）',
      type: 'checkbox',
      checked: stateConfig.pet.weatherEnabled !== false,
      click: (item) => {
        stateConfig.pet.weatherEnabled = item.checked;
        writeJson(FILES.config, stateConfig);
        if (item.checked) {
          startWeatherWatcher(true);
        } else {
          stopWeatherWatcher();
          currentWeather = null;
          weatherLastError = '';
        }
        broadcastState();
      },
    },
    {
      label: '👀 智能场景感知（安全看你在干嘛）',
      type: 'checkbox',
      checked: stateConfig.pet.activitySense !== false,
      click: (item) => {
        stateConfig.pet.activitySense = item.checked;
        writeJson(FILES.config, stateConfig);
        broadcastState();
      },
    },
    {
      label: '🔊 Gamini 语音播报（中文语音）',
      type: 'checkbox',
      checked: stateConfig.pet.voiceEnabled !== false,
      click: (item) => {
        stateConfig.pet.voiceEnabled = item.checked;
        writeJson(FILES.config, stateConfig);
        broadcastState();
      },
    },
    {
      label: '自由走动（自主漫游）',
      type: 'checkbox',
      checked: stateConfig.pet.wander !== false,
      click: (item) => {
        stateConfig.pet.wander = item.checked;
        writeJson(FILES.config, stateConfig);
        broadcastState();
      },
    },
    {
      label: '置顶显示',
      type: 'checkbox',
      checked: Boolean(stateConfig.pet.alwaysOnTop),
      click: (item) => {
        stateConfig.pet.alwaysOnTop = item.checked;
        petWindow.setAlwaysOnTop(item.checked, item.checked ? 'screen-saver' : 'normal');
        if (chatWindow && !chatWindow.isDestroyed()) chatWindow.setAlwaysOnTop(item.checked);
        writeJson(FILES.config, stateConfig);
        broadcastState();
      },
    },
    { type: 'separator' },
    {
      label: '退出 Gamini',
      click: () => {
        isQuitting = true;
        app.quit();
      },
    },
  ]);
  menu.popup();
});

ipcMain.on('pet:set-status', (_, status) => {
  if (petWindow && !petWindow.isDestroyed()) {
    petWindow.webContents.send('pet:status', status);
  }
});

// Semantic trigger detector: maps specific user/AI phrases to expressive pet choreography
function detectSemanticAction(text) {
  if (!text || typeof text !== 'string') return null;
  const t = text.toLowerCase();

  // Direct physical commands first (highest priority)
  if (/(转个圈|转圈|旋转|翻滚|spin)/.test(t)) return 'spin_joy';
  if (/(飞起来|起飞|浮空|悬浮|施法|魔法|fly|float)/.test(t)) return 'float_magic';
  if (/(跳一下|蹦一下|跳起来|起跳|蹦跶|jump|hop)/.test(t)) return 'hop_prep';
  if (/(跑起来|冲刺|溜达|散步|走两步|run|walk)/.test(t)) return 'dash_run';
  if (/(跳舞|跳个舞|唱歌|听歌|音乐|节奏|舞|dance|sing|music)/.test(t)) return 'music';

  // Affection / praise / petting
  if (/(摸摸|贴贴|抱抱|喜欢你|爱你|真可爱|好可爱|可爱|最棒|真棒|厉害|夸夸|么么|亲亲|辛苦了|谢谢你)/.test(t)) {
    return 'affection_spin';
  }

  // Sleep / goodnight
  if (/(晚安|睡觉|好困|困了|打盹|睡啦|good\s*night|sleep)/.test(t)) {
    return 'goodnight_nap';
  }

  // Morning / greeting
  if (/(早安|早上好|午安|晚上好|你好|哈喽|嗨|hello|hi\b)/.test(t)) {
    return 'greet_wave';
  }

  // Teasing / tsundere / angry
  if (/(笨蛋|坏蛋|傻瓜|哼|讨厌|气死|欺负|敲打|打你)/.test(t)) {
    return 'pout_stomp';
  }

  // Comfort / tired / sad
  if (/(好累|累死了|难过|委屈|伤心|安慰|压力大|崩溃|emo)/.test(t)) {
    return 'comfort_hug';
  }

  // Food / snacks
  if (/(饿了|干饭|吃饭|小鱼干|奶茶|零食|吃什么|夜宵|好吃)/.test(t)) {
    return 'hungry_hop';
  }

  // Work / study / code / thinking
  if (/(写代码|代码|报错|debug|分析|查一下|总结|翻译|学习|工作|笔记|方案|规划|为什么|怎么办)/.test(t)) {
    return 'study_focus';
  }

  // Celebration / yes
  if (/(太棒了|成功了|搞定了|赢了|庆祝|耶|yes|nice|棒极了)/.test(t)) {
    return 'celebrate';
  }

  // Weather / temperature care
  if (/(天气|下雨|落雨|下雪|好冷|好热|降温|升温|带伞)/.test(t)) {
    return 'greet_wave';
  }

  return null;
}

// Streaming DeepSeek Chat API
ipcMain.handle('chat:send', async (event, { messagesSnapshot }) => {
  if (!stateConfig.apiKey || !stateConfig.apiKey.trim()) {
    throw new Error('请先点击右上角「设置」填写你的 DeepSeek API Key');
  }

  if (activeStreamController) {
    activeStreamController.abort();
    activeStreamController = null;
  }

  const controller = new AbortController();
  activeStreamController = controller;

  const { messages, modeCfg } = buildApiMessages(messagesSnapshot);
  const endpoint = normalizeEndpoint(stateConfig.baseUrl);
  const model = stateConfig.model || 'deepseek-chat';
  const isReasoner = model.includes('reasoner');

  const lastUserMsg = [...(messagesSnapshot || [])].reverse().find((m) => m.role === 'user');
  const userTriggeredAction = detectSemanticAction(lastUserMsg?.content || '');
  const broadcastEnabled = stateConfig.pet?.broadcastOnPet !== false;

  if (petWindow && !petWindow.isDestroyed()) {
    petWindow.webContents.send('pet:status', {
      state: 'thinking',
      semanticAction: userTriggeredAction || undefined,
      broadcast: broadcastEnabled ? { phase: 'thinking', text: '正在思考中…' } : undefined,
    });
  }

  // Inject real-time time & weather ONLY into the transient last user message (100% DeepSeek prefix cache safe!)
  if (stateConfig.pet?.weatherEnabled !== false) {
    try {
      const stale = !currentWeather || Date.now() - currentWeather.updatedAt > 30 * 60 * 1000;
      if (stale) {
        await Promise.race([
          refreshLocalWeather({ checkProactive: false }),
          new Promise((resolve) => setTimeout(resolve, 3200)),
        ]);
      }

      let queriedWeather = null;
      const queriedCity = extractQueriedCityFromText(lastUserMsg?.content || '');
      if (queriedCity && (!currentWeather || cleanCityDisplayName(queriedCity) !== currentWeather.city)) {
        queriedWeather = await Promise.race([
          (async () => {
            const loc = await geocodeCity(queriedCity, 2800);
            return await fetchWeatherByCoords(loc.lat, loc.lon, loc.city, 2800);
          })().catch(() => null),
          new Promise((resolve) => setTimeout(() => resolve(null), 3200)),
        ]);
      }

      const envNote = buildLiveEnvironmentNote(currentWeather, queriedWeather);
      for (let i = messages.length - 1; i >= 0; i--) {
        if (messages[i].role === 'user') {
          messages[i] = { ...messages[i], content: messages[i].content + envNote };
          break;
        }
      }
    } catch {}
  }

  const body = {
    model,
    messages,
    stream: true,
    max_tokens: Number(modeCfg.maxTokens) || 2048,
  };
  if (!isReasoner) {
    body.temperature = Number(modeCfg.temperature);
    body.top_p = Number(modeCfg.topP);
  }

  let fullContent = '';
  let fullReasoning = '';
  let lastBroadcastPush = 0;
  let connectTimer = null;

  const formatApiHttpError = (status, rawErr) => {
    if (status === 401) return 'API Key 无效或已失效，请在「设置」中检查 DeepSeek API Key';
    if (status === 402) return 'DeepSeek 账户余额不足，请前往开放平台充值后重试';
    if (status === 429) return '请求过于频繁，请稍等几秒再发送';
    if (status >= 500) return `DeepSeek 服务器暂时繁忙 (${status})，请稍后重试`;
    return `DeepSeek API 错误 (${status}): ${String(rawErr || '').slice(0, 220)}`;
  };

  try {
    connectTimer = setTimeout(() => {
      if (activeStreamController === controller) {
        controller.abort('timeout');
      }
    }, 45000);

    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${stateConfig.apiKey.trim()}`,
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    clearTimeout(connectTimer);
    connectTimer = null;

    if (!res.ok) {
      const errText = await res.text();
      throw new Error(formatApiHttpError(res.status, errText));
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let buffer = '';

    const processSseLine = (rawLine) => {
      const line = rawLine.trim();
      if (!line || !line.startsWith('data:')) return;
      const dataStr = line.slice(5).trim();
      if (dataStr === '[DONE]') return;
      try {
        const parsed = JSON.parse(dataStr);
        const delta = parsed?.choices?.[0]?.delta;
        if (!delta) return;

        if (delta.reasoning_content) {
          fullReasoning += delta.reasoning_content;
          if (!event.sender.isDestroyed()) {
            event.sender.send('chat:chunk', { type: 'reasoning', delta: delta.reasoning_content });
          }
        }
        if (delta.content) {
          fullContent += delta.content;
          if (!event.sender.isDestroyed()) {
            event.sender.send('chat:chunk', { type: 'content', delta: delta.content });
          }
          // Real-time live speech broadcast above pet sprite!
          if (broadcastEnabled && petWindow && !petWindow.isDestroyed()) {
            const now = Date.now();
            if (now - lastBroadcastPush > 90) {
              lastBroadcastPush = now;
              petWindow.webContents.send('pet:status', {
                broadcast: { phase: 'streaming', text: fullContent },
              });
            }
          }
        }
      } catch {
        // Ignore partial JSON lines
      }
    };

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      const lines = buffer.split('\n');
      buffer = lines.pop() || '';
      for (const rawLine of lines) processSseLine(rawLine);
    }
    buffer += decoder.decode();
    if (buffer.trim()) {
      for (const rawLine of buffer.split('\n')) processSseLine(rawLine);
    }

    // Trigger final semantic choreography + complete broadcast + optional voice above pet
    const replyAction = userTriggeredAction || detectSemanticAction(fullContent);
    if (petWindow && !petWindow.isDestroyed()) {
      petWindow.webContents.send('pet:status', {
        state: stateConfig.mode === 'efficiency' ? 'work' : 'happy',
        semanticAction: replyAction || undefined,
        broadcast: broadcastEnabled && fullContent.trim()
          ? { phase: 'done', text: fullContent }
          : undefined,
        speak: stateConfig.pet?.voiceEnabled !== false && fullContent.trim()
          ? cleanSpeechText(fullContent)
          : undefined,
      });
    }

    return { content: fullContent, reasoning: fullReasoning, aborted: false };
  } catch (err) {
    if (connectTimer) clearTimeout(connectTimer);
    if (err.name === 'AbortError' || controller.signal.aborted) {
      if (petWindow && !petWindow.isDestroyed()) {
        petWindow.webContents.send('pet:status', { state: 'idle' });
      }
      if (controller.signal.reason === 'timeout') {
        throw new Error('连接 DeepSeek 超时，请检查网络或代理设置后重试');
      }
      return { content: fullContent, reasoning: fullReasoning, aborted: true };
    }
    if (petWindow && !petWindow.isDestroyed()) {
      petWindow.webContents.send('pet:status', { state: 'idle' });
    }
    throw err;
  } finally {
    if (connectTimer) clearTimeout(connectTimer);
    if (activeStreamController === controller) {
      activeStreamController = null;
    }
  }
});

ipcMain.on('chat:abort', () => {
  if (activeStreamController) {
    activeStreamController.abort();
    activeStreamController = null;
  }
});

// App lifecycle
app.on('second-instance', () => {
  if (petWindow && !petWindow.isDestroyed()) {
    petWindow.show();
    toggleChatWindow(true);
  }
});

app.whenReady().then(() => {
  registerLive2DProtocol();
  scanLive2DModels();
  createPetWindow();
  createChatWindow();
  createTray();
  startGameWatcher();
  startWeatherWatcher(true);
  // Defer optional video-pack folder scan off the initial startup critical path
  setImmediate(() => {
    scanVideoPack();
    broadcastState();
  });

  // Pause rendering completely when Windows is locked or suspended (0% CPU/GPU)
  const sendPowerPause = (paused) => {
    if (petWindow && !petWindow.isDestroyed()) {
      petWindow.webContents.send('pet:status', { powerPaused: Boolean(paused) });
    }
  };
  powerMonitor.on('suspend', () => sendPowerPause(true));
  powerMonitor.on('lock-screen', () => sendPowerPause(true));
  powerMonitor.on('resume', () => sendPowerPause(false));
  powerMonitor.on('unlock-screen', () => sendPowerPause(false));
});

app.on('before-quit', () => {
  isQuitting = true;
  if (activeStreamController) {
    try { activeStreamController.abort(); } catch {}
    activeStreamController = null;
  }
  flushPetPosSave();
  stopGameWatcher();
  stopWeatherWatcher();
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});
