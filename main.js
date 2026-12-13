const { app, BrowserWindow, ipcMain, Tray, Menu, screen, dialog, shell, nativeImage } = require('electron');
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');

// Ensure single instance
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
}

let petWindow = null;
let chatWindow = null;
let tray = null;
let isQuitting = false;
let activeStreamController = null;
let petRectOnScreen = { x: 0, y: 0, width: 190, height: 220 };
let gameWatcherProc = null;
let autoGameDetected = false;
let detectedGameName = '';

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
    broadcastOnPet: true, // 回复时在立绘头顶播报
    chatSizeMode: 'normal', // 'mini' | 'normal' | 'expanded'
    x: null,
    y: null,
    theme: 'dark', // 'dark' | 'light'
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

function positionChatNearPet() {
  if (!petWindow || !chatWindow || petWindow.isDestroyed() || chatWindow.isDestroyed()) return;
  const winOrigin = petWindow.getBounds();
  const petBounds = {
    x: winOrigin.x + Math.round(petRectOnScreen.x),
    y: winOrigin.y + Math.round(petRectOnScreen.y),
    width: Math.round(petRectOnScreen.width),
    height: Math.round(petRectOnScreen.height),
  };
  const chatBounds = chatWindow.getBounds();
  const display = screen.getDisplayMatching(petBounds);
  const wa = display.workArea;

  // Prefer left of pet; if not enough space, place on right
  let x = petBounds.x - chatBounds.width - 14;
  if (x < wa.x + 8) {
    x = petBounds.x + petBounds.width + 14;
  }
  if (x + chatBounds.width > wa.x + wa.width - 8) {
    x = wa.x + wa.width - chatBounds.width - 12;
  }

  let y = petBounds.y + petBounds.height - chatBounds.height;
  if (y < wa.y + 8) y = wa.y + 8;
  if (y + chatBounds.height > wa.y + wa.height - 8) {
    y = wa.y + wa.height - chatBounds.height - 8;
  }

  chatWindow.setPosition(Math.round(x), Math.round(y), false);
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

// Persistent ultra-lightweight Windows helper (0% idle CPU, checks every 4s):
// 1) Strips Win32 WS_CAPTION/WS_THICKFRAME from petWindow HWND -> 100% impossible for Windows 11 DWM to ever draw a white titlebar!
// 2) Detects D3D fullscreen games, game launcher install paths, Unreal -Win64-Shipping games, and popular game processes.
function startGameWatcher() {
  if (process.platform !== 'win32' || gameWatcherProc) return;

  let petHwndStr = '0';
  try {
    if (petWindow && !petWindow.isDestroyed()) {
      const buf = petWindow.getNativeWindowHandle();
      petHwndStr = (buf.length >= 8 ? buf.readBigUInt64LE(0) : BigInt(buf.readUInt32LE(0))).toString();
    }
  } catch {}

  const psScript = `
$ErrorActionPreference = 'SilentlyContinue'
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
public static class GameDetectNative {
  [DllImport("shell32.dll")] public static extern int SHQueryUserNotificationState(out int state);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
  [DllImport("user32.dll", EntryPoint="GetWindowLongPtrW")] public static extern IntPtr GetWindowLongPtr(IntPtr hWnd, int nIndex);
  [DllImport("user32.dll", EntryPoint="SetWindowLongPtrW")] public static extern IntPtr SetWindowLongPtr(IntPtr hWnd, int nIndex, IntPtr dwNewLong);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);

  public static void EnsurePopupNoCaption(long hwndVal) {
    if (hwndVal <= 0) return;
    IntPtr hWnd = new IntPtr(hwndVal);
    long style = GetWindowLongPtr(hWnd, -16).ToInt64();
    long clean = (style & ~0x00CF0000L) | 0x80000000L;
    long ex = GetWindowLongPtr(hWnd, -20).ToInt64();
    long cleanEx = (ex & ~0x00040000L) | 0x08000080L; // WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW, remove WS_EX_APPWINDOW
    bool changed = false;
    if (clean != style) {
      SetWindowLongPtr(hWnd, -16, new IntPtr(clean));
      changed = true;
    }
    if (cleanEx != ex) {
      SetWindowLongPtr(hWnd, -20, new IntPtr(cleanEx));
      changed = true;
    }
    if (changed) {
      SetWindowPos(hWnd, IntPtr.Zero, 0, 0, 0, 0, 0x0037);
    }
  }
}
"@
$petHwnd = [int64]${petHwndStr}
for ($k = 0; $k -lt 6; $k++) {
  [GameDetectNative]::EnsurePopupNoCaption($petHwnd)
  Start-Sleep -Milliseconds 250
}
$knownGames = @(
  'aces','warthunder','leagueoflegends','league of legends','valorant-win64-shipping','valorant','cs2','csgo','dota2',
  'genshinimpact','yuanshen','starrail','zenlesszonezero','bh3','naraka','narakabladepoint',
  'tslgame','r5apex','overwatch','eldenring','cyberpunk2077','gta5','gtav','rdr2',
  'minecraft.windows','palworld','wow','wowclassic','ffxiv_dx11','monsterhunterworld','monsterhunterrise',
  'monsterhunterwilds','helldivers2','forzahorizon5','hearthstone','escapefromtarkov','terraria',
  'stardew valley','hollow_knight','balatro','crossfire','dnf','deltaforce','blackmythwukong',
  'wuthering waves','client-win64-shipping','pubg','bf2042','cod','destiny2','warframe.x64',
  'honkai','nikke','bluearchive','snowbreak','endfield','lostark','poe','pathofexile'
)
$nonGameExes = @('explorer','gamini','electron','chrome','msedge','firefox','code','antigravity','wechat','qq','discord','obs64','vlc','potplayermini64','notepad','windowsterminal','powershell','cmd','taskmgr')
while ($true) {
  [GameDetectNative]::EnsurePopupNoCaption($petHwnd)
  $isGame = $false
  $gameName = ''
  try {
    $qState = 0
    [void][GameDetectNative]::SHQueryUserNotificationState([ref]$qState)
    $hwnd = [GameDetectNative]::GetForegroundWindow()
    $pidVal = [uint32]0
    if ($hwnd -ne [IntPtr]::Zero) {
      [void][GameDetectNative]::GetWindowThreadProcessId($hwnd, [ref]$pidVal)
    }
    if ($pidVal -gt 0) {
      $proc = Get-Process -Id $pidVal -ErrorAction SilentlyContinue
      if ($proc) {
        $pname = $proc.ProcessName.ToLower()
        $ppath = ''
        try { $ppath = $proc.Path.ToLower() } catch {}
        if ($nonGameExes -notcontains $pname) {
          if ($qState -eq 3) {
            # QUNS_RUNNING_D3D_FULL_SCREEN (Direct3D exclusive fullscreen game)
            $isGame = $true
            $gameName = $proc.ProcessName
          } elseif ($knownGames -contains $pname) {
            $isGame = $true
            $gameName = $proc.ProcessName
          } elseif ($pname -match '-win64-shipping$' -or $pname -match '-shipping$') {
            $isGame = $true
            $gameName = $proc.ProcessName
          } elseif ($ppath -match '\\\\(steamapps\\\\common|epic games|riot games|wegameapps|mihoyo|hoyoplay|wuthering waves|war thunder|battle\\.net|ubisoft game launcher|ea games|origin games|xboxgames)\\\\') {
            $isGame = $true
            $gameName = $proc.ProcessName
          }
        }
      }
    }
  } catch {}
  Write-Output ("GAME:" + $(if ($isGame) { "1" } else { "0" }) + ":" + $gameName)
  Start-Sleep -Seconds 4
}
`;

  try {
    const encoded = Buffer.from(psScript, 'utf16le').toString('base64');
    gameWatcherProc = spawn('powershell.exe', ['-NoProfile', '-WindowStyle', 'Hidden', '-EncodedCommand', encoded], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    });

    let buf = '';
    gameWatcherProc.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      const lines = buf.split(/\r?\n/);
      buf = lines.pop() || '';
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed.startsWith('GAME:')) continue;
        const parts = trimmed.split(':');
        const detected = parts[1] === '1';
        const name = parts.slice(2).join(':').trim();
        if (detected !== autoGameDetected || (detected && name !== detectedGameName)) {
          autoGameDetected = detected;
          detectedGameName = detected ? name : '';
          broadcastState();
        }
      }
    });

    gameWatcherProc.on('exit', () => {
      gameWatcherProc = null;
    });
  } catch (err) {
    console.error('Failed starting game watcher:', err);
  }
}

function stopGameWatcher() {
  if (gameWatcherProc) {
    try {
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

  // Full work-area transparent click-through overlay.
  // focusable: false (WS_EX_NOACTIVATE) prevents Windows 11 DWM from ever painting
  // a white titlebar when the user clicks or drags the pet!
  petWindow = new BrowserWindow({
    x: wa.x,
    y: wa.y,
    width: wa.width,
    height: wa.height - 1,
    transparent: true,
    backgroundColor: '#00000000',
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
  if (stateConfig.pet.alwaysOnTop) {
    petWindow.setAlwaysOnTop(true, 'screen-saver');
  }
  // Default click-through with mousemove forwarding so desktop apps work seamlessly
  petWindow.setIgnoreMouseEvents(true, { forward: true });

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
    positionChatNearPet();
    chatWindow.show();
    chatWindow.focus();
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
      label: `形态：${stateConfig.pet.form === 'chibi' ? 'Q版萌宠（点击切原画）' : '原画立绘（点击切Q版）'}`,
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
    petRectOnScreen = rect;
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
      label: stateConfig.pet.form === 'chibi' ? '切换为：原画立绘形态' : '切换为：Q版差分形态',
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

    // Trigger final semantic choreography + complete broadcast above pet
    const replyAction = userTriggeredAction || detectSemanticAction(fullContent);
    if (petWindow && !petWindow.isDestroyed()) {
      petWindow.webContents.send('pet:status', {
        state: stateConfig.mode === 'efficiency' ? 'work' : 'happy',
        semanticAction: replyAction || undefined,
        broadcast: broadcastEnabled && fullContent.trim()
          ? { phase: 'done', text: fullContent }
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
