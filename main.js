const { app, BrowserWindow, ipcMain, Tray, Menu, screen, dialog, shell, nativeImage } = require('electron');
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');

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
const FILES = {
  config: path.join(DATA_DIR, 'config.json'),
  conversation: path.join(DATA_DIR, 'conversation.json'),
  memory: path.join(DATA_DIR, 'memory.json'),
  cards: path.join(DATA_DIR, 'cards.json'),
};

const DEFAULT_CARD = {
  id: 'starlight-default',
  name: 'Gamini',
  subtitle: '星辰猫耳桌面伙伴',
  systemPrompt:
    '你是“Gamini”，一位陪伴在用户桌面上的星辰猫耳少女 AI 伙伴。你有着蓝紫渐变长发与粉金异色瞳，聪明、温柔、有灵气且真诚。无论在日常闲聊还是效率协助时，你都记住与用户的点滴，不做作、不说教，自然而清晰地回应用户。',
  greeting: '嗨～我是 Gamini，已经在你的桌面安家啦！点我随时聊天，顶部可以一键切换「自由闲聊」和「效率助手」模式哦 ✨',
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
        '【当前模式：自由闲聊】请用自然、轻松、生动、有温度的口语风格和用户聊天，可以适度带一点可爱的语气与陪伴感，像熟悉的好朋友一样自由交流，避免生硬的列表体和说教。',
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
  try {
    if (fs.existsSync(filePath)) {
      const raw = fs.readFileSync(filePath, 'utf-8');
      return JSON.parse(raw);
    }
  } catch (err) {
    console.error('Failed reading', filePath, err);
  }
  return structuredClone(fallback);
}

function writeJson(filePath, data) {
  try {
    fs.writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf-8');
    return true;
  } catch (err) {
    console.error('Failed writing', filePath, err);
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

// Ensure initial files exist
writeJson(FILES.config, stateConfig);
writeJson(FILES.cards, stateCards);
if (!fs.existsSync(FILES.conversation)) writeJson(FILES.conversation, stateConversation);
if (!fs.existsSync(FILES.memory)) writeJson(FILES.memory, stateMemory);

function getPetVisualSize(form, scale) {
  const s = Math.max(0.6, Math.min(1.5, Number(scale) || 1.0));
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
      label: `形态：${stateConfig.pet.form === 'chibi' ? 'Q版萌宠（切原画伴侣）' : '原画伴侣（切Q版萌宠）'}`,
      click: () => {
        stateConfig.pet.form = stateConfig.pet.form === 'chibi' ? 'original' : 'chibi';
        applyPetSize();
        writeJson(FILES.config, stateConfig);
        broadcastState();
      },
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
  },
}));

ipcMain.handle('config:save', (_, partial) => {
  const prevForm = stateConfig.pet.form;
  const prevScale = stateConfig.pet.scale;
  const prevTop = stateConfig.pet.alwaysOnTop;
  const prevSizeMode = getChatSizeMode();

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

ipcMain.on('pet:save-pos', (_, { x, y }) => {
  if (typeof x === 'number' && typeof y === 'number') {
    stateConfig.pet.x = Math.round(x);
    stateConfig.pet.y = Math.round(y);
    writeJson(FILES.config, stateConfig);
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
      label: stateConfig.pet.form === 'chibi' ? '切换为：原画桌面伴侣（坐姿多姿态）' : '切换为：Q版萌宠立绘',
      click: () => {
        stateConfig.pet.form = stateConfig.pet.form === 'chibi' ? 'original' : 'chibi';
        applyPetSize();
        writeJson(FILES.config, stateConfig);
        broadcastState();
      },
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

  let fullContent = '';
  let fullReasoning = '';
  let lastBroadcastPush = 0;

  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${stateConfig.apiKey.trim()}`,
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });

    if (!res.ok) {
      const errText = await res.text();
      throw new Error(`DeepSeek API 错误 (${res.status}): ${errText.slice(0, 260)}`);
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let buffer = '';

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      const lines = buffer.split('\n');
      buffer = lines.pop() || '';

      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line || !line.startsWith('data:')) continue;
        const dataStr = line.slice(5).trim();
        if (dataStr === '[DONE]') continue;

        try {
          const parsed = JSON.parse(dataStr);
          const delta = parsed?.choices?.[0]?.delta;
          if (!delta) continue;

          if (delta.reasoning_content) {
            fullReasoning += delta.reasoning_content;
            event.sender.send('chat:chunk', { type: 'reasoning', delta: delta.reasoning_content });
          }
          if (delta.content) {
            fullContent += delta.content;
            event.sender.send('chat:chunk', { type: 'content', delta: delta.content });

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
      }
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
    if (err.name === 'AbortError') {
      if (petWindow && !petWindow.isDestroyed()) {
        petWindow.webContents.send('pet:status', { state: 'idle' });
      }
      return { content: fullContent, reasoning: fullReasoning, aborted: true };
    }
    if (petWindow && !petWindow.isDestroyed()) {
      petWindow.webContents.send('pet:status', { state: 'idle' });
    }
    throw err;
  } finally {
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
  createPetWindow();
  createChatWindow();
  createTray();
  startGameWatcher();
});

app.on('before-quit', () => {
  stopGameWatcher();
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});
