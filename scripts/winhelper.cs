using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;

static class WinHelper {
  [DllImport("shell32.dll")]
  static extern int SHQueryUserNotificationState(out int state);

  [DllImport("user32.dll")]
  static extern IntPtr GetForegroundWindow();

  [DllImport("user32.dll")]
  static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);

  [DllImport("user32.dll", EntryPoint = "GetWindowLongPtrW")]
  static extern IntPtr GetWindowLongPtr(IntPtr hWnd, int nIndex);

  [DllImport("user32.dll", EntryPoint = "SetWindowLongPtrW")]
  static extern IntPtr SetWindowLongPtr(IntPtr hWnd, int nIndex, IntPtr dwNewLong);

  [DllImport("user32.dll")]
  static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);

  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  static extern bool SetWindowTextW(IntPtr hWnd, string lpString);

  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  static extern int GetWindowTextW(IntPtr hWnd, StringBuilder lpString, int nMaxCount);

  [DllImport("dwmapi.dll")]
  static extern int DwmSetWindowAttribute(IntPtr hwnd, int dwAttribute, ref int pvAttribute, int cbAttribute);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern IntPtr OpenProcess(uint dwDesiredAccess, bool bInheritHandle, uint dwProcessId);

  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern bool QueryFullProcessImageNameW(IntPtr hProcess, uint dwFlags, StringBuilder lpExeName, ref int lpdwSize);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool CloseHandle(IntPtr hObject);

  const int GWL_STYLE = -16;
  const int GWL_EXSTYLE = -20;
  const int DWMWA_NCRENDERING_POLICY = 2;
  const int DWMNCRP_DISABLED = 1;
  const int DWMWA_WINDOW_CORNER_PREFERENCE = 33;
  const int DWMWCP_DONOTROUND = 1;
  const uint PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;

  // SWP_NOSIZE(0x01) | SWP_NOMOVE(0x02) | SWP_NOZORDER(0x04) | SWP_NOACTIVATE(0x10) | SWP_FRAMECHANGED(0x20)
  const uint SWP_FRAME_ONLY = 0x0037;
  // SWP_NOSIZE(0x01) | SWP_NOZORDER(0x04) | SWP_NOACTIVATE(0x10)
  const uint SWP_MOVE_ONLY = 0x0015;

  static long petHwndVal = 0;
  static long chatHwndVal = 0;

  static readonly HashSet<string> KnownGames = new HashSet<string>(StringComparer.OrdinalIgnoreCase) {
    "aces","warthunder","leagueoflegends","league of legends","valorant-win64-shipping","valorant","cs2","csgo","dota2",
    "genshinimpact","yuanshen","starrail","zenlesszonezero","bh3","naraka","narakabladepoint",
    "tslgame","r5apex","overwatch","eldenring","cyberpunk2077","gta5","gtav","rdr2",
    "minecraft.windows","palworld","wow","wowclassic","ffxiv_dx11","monsterhunterworld","monsterhunterrise",
    "monsterhunterwilds","helldivers2","forzahorizon5","hearthstone","escapefromtarkov","terraria",
    "stardew valley","hollow_knight","balatro","crossfire","dnf","deltaforce","blackmythwukong",
    "wuthering waves","client-win64-shipping","pubg","bf2042","cod","destiny2","warframe.x64",
    "honkai","nikke","bluearchive","snowbreak","endfield","lostark","poe","pathofexile"
  };

  static readonly HashSet<string> NonGameExes = new HashSet<string>(StringComparer.OrdinalIgnoreCase) {
    "explorer","gamini","\u684C\u5BA0","DesktopPet","electron","chrome","msedge","firefox","code","antigravity",
    "wechat","weixin","qq","discord","obs64","vlc","potplayermini64","notepad",
    "windowsterminal","wt","powershell","pwsh","cmd","taskmgr","winhelper"
  };

  static readonly Regex GamePathRegex = new Regex(
    @"\\(steamapps\\common|epic games|riot games|wegameapps|mihoyo|hoyoplay|wuthering waves|war thunder|battle\.net|ubisoft game launcher|ea games|origin games|xboxgames)\\",
    RegexOptions.IgnoreCase | RegexOptions.Compiled
  );

  // Anti-cheat safe path query: ONLY requests PROCESS_QUERY_LIMITED_INFORMATION (0x1000), ZERO PROCESS_VM_READ!
  static string TryGetProcessPathLimited(uint pid, StringBuilder pathBuf) {
    IntPtr hProc = IntPtr.Zero;
    try {
      hProc = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
      if (hProc == IntPtr.Zero) return "";
      pathBuf.Clear();
      int cap = pathBuf.Capacity;
      if (QueryFullProcessImageNameW(hProc, 0, pathBuf, ref cap) && cap > 0) {
        return pathBuf.ToString(0, cap);
      }
    } catch {
    } finally {
      if (hProc != IntPtr.Zero) CloseHandle(hProc);
    }
    return "";
  }

  static void StripPetCaption(long hwndVal) {
    if (hwndVal <= 0) return;
    try {
      IntPtr hWnd = new IntPtr(hwndVal);
      int ncrp = DWMNCRP_DISABLED;
      DwmSetWindowAttribute(hWnd, DWMWA_NCRENDERING_POLICY, ref ncrp, sizeof(int));
      int corner = DWMWCP_DONOTROUND;
      DwmSetWindowAttribute(hWnd, DWMWA_WINDOW_CORNER_PREFERENCE, ref corner, sizeof(int));
      SetWindowTextW(hWnd, "");
      long style = GetWindowLongPtr(hWnd, GWL_STYLE).ToInt64();
      long clean = (style & ~0x00CF0000L) | 0x80000000L;
      long ex = GetWindowLongPtr(hWnd, GWL_EXSTYLE).ToInt64();
      long cleanEx = (ex & ~0x00040000L) | 0x08000080L; // WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW
      bool changed = false;
      if (clean != style) {
        SetWindowLongPtr(hWnd, GWL_STYLE, new IntPtr(clean));
        changed = true;
      }
      if (cleanEx != ex) {
        SetWindowLongPtr(hWnd, GWL_EXSTYLE, new IntPtr(cleanEx));
        changed = true;
      }
      if (changed) {
        SetWindowPos(hWnd, IntPtr.Zero, 0, 0, 0, 0, SWP_FRAME_ONLY);
      }
    } catch { }
  }

  static void HardenChatWindow(long hwndVal) {
    if (hwndVal <= 0) return;
    try {
      IntPtr hWnd = new IntPtr(hwndVal);
      int ncrp = DWMNCRP_DISABLED;
      DwmSetWindowAttribute(hWnd, DWMWA_NCRENDERING_POLICY, ref ncrp, sizeof(int));
    } catch { }
  }

  static void MoveWindowNoResize(long hwndVal, int physX, int physY) {
    if (hwndVal <= 0) return;
    try {
      IntPtr hWnd = new IntPtr(hwndVal);
      SetWindowPos(hWnd, IntPtr.Zero, physX, physY, 0, 0, SWP_MOVE_ONLY);
    } catch { }
  }

  static void GameWatchLoop() {
    StringBuilder titleBuf = new StringBuilder(256);
    StringBuilder pathBuf = new StringBuilder(1024);
    string lastGameLine = "";
    string lastActLine = "";
    while (true) {
      StripPetCaption(petHwndVal);
      bool isGame = false;
      string gameName = "";
      string fgProcName = "";
      string fgTitle = "";
      try {
        int qState = 0;
        SHQueryUserNotificationState(out qState);
        IntPtr fg = GetForegroundWindow();
        uint pid = 0;
        if (fg != IntPtr.Zero) {
          GetWindowThreadProcessId(fg, out pid);
          titleBuf.Clear();
          GetWindowTextW(fg, titleBuf, titleBuf.Capacity);
          fgTitle = titleBuf.ToString().Replace("\r", " ").Replace("\n", " ").Replace("|", " ").Trim();
        }
        if (pid > 0) {
          using (var proc = Process.GetProcessById((int)pid)) {
            string pname = proc.ProcessName ?? "";
            fgProcName = pname;
            if (!NonGameExes.Contains(pname)) {
              if (qState == 3) {
                isGame = true; gameName = pname;
              } else if (KnownGames.Contains(pname)) {
                isGame = true; gameName = pname;
              } else if (pname.EndsWith("-Win64-Shipping", StringComparison.OrdinalIgnoreCase) ||
                         pname.EndsWith("-Shipping", StringComparison.OrdinalIgnoreCase)) {
                isGame = true; gameName = pname;
              } else {
                string ppath = TryGetProcessPathLimited(pid, pathBuf);
                if (!string.IsNullOrEmpty(ppath) && GamePathRegex.IsMatch(ppath)) {
                  isGame = true; gameName = pname;
                }
              }
            }
          }
        }
      } catch { }
      string gameLine = "GAME:" + (isGame ? "1:" : "0:") + gameName;
      string actLine = "ACT|" + (isGame ? "1" : "0") + "|" + fgProcName + "|" + fgTitle;
      bool emitted = false;
      if (gameLine != lastGameLine) {
        lastGameLine = gameLine;
        Console.WriteLine(gameLine);
        emitted = true;
      }
      if (actLine != lastActLine) {
        lastActLine = actLine;
        Console.WriteLine(actLine);
        emitted = true;
      }
      if (emitted) Console.Out.Flush();
      Thread.Sleep(4000);
    }
  }

  static void Main(string[] args) {
    UTF8Encoding utf8NoBom = new UTF8Encoding(false);
    Console.InputEncoding = utf8NoBom;
    Console.OutputEncoding = utf8NoBom;

    if (args.Length >= 1) long.TryParse(args[0], out petHwndVal);
    if (args.Length >= 2) long.TryParse(args[1], out chatHwndVal);

    StripPetCaption(petHwndVal);
    HardenChatWindow(chatHwndVal);
    Console.WriteLine("READY");
    Console.Out.Flush();

    Thread watcher = new Thread(GameWatchLoop);
    watcher.IsBackground = true;
    watcher.Start();

    string line;
    while ((line = Console.ReadLine()) != null) {
      string trimmed = line.Trim();
      if (trimmed.Length == 0) continue;
      string[] parts = trimmed.Split(' ');
      string cmd = parts[0];
      if (cmd == "MOVE" && parts.Length >= 4) {
        long h; int x; int y;
        if (long.TryParse(parts[1], out h) && int.TryParse(parts[2], out x) && int.TryParse(parts[3], out y)) {
          MoveWindowNoResize(h, x, y);
        }
      } else if (cmd == "STRIP" && parts.Length >= 2) {
        long h;
        if (long.TryParse(parts[1], out h)) {
          petHwndVal = h;
          StripPetCaption(h);
        }
      } else if (cmd == "CHAT" && parts.Length >= 2) {
        long h;
        if (long.TryParse(parts[1], out h)) {
          chatHwndVal = h;
          HardenChatWindow(h);
        }
      } else if (cmd == "QUIT") {
        break;
      }
    }
  }
}
