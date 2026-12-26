<p align="center">
  <img src="assets/cover.jpg" width="320" alt="桌宠 Cover" />
</p>

<h1 align="center">桌宠 v1.0 · 本地 DeepSeek Live2D 桌面伙伴</h1>

<p align="center">
  一款免环境配置、开箱即用的 Windows 透明无边框 <strong>Live2D AI 桌面宠物</strong>，云端直连 DeepSeek API，采用 <strong>Google Material 3 极简纯白 / 深黑双色 UI</strong>，内置 <strong>39 层 Gemini 娘 60fps WebGL2 Live2D 模型</strong>（支持导入外部 Cubism `.model3.json` / `.model.json` 模型），支持自由闲聊 ⇄ 效率助手双模式、三层省 Token 持续记忆、全 HTTPS 实时天气关怀、零内存读取反作弊安全场景感知与游戏自动勿扰模式。
</p>

---

## 核心特性

- **纯正 60fps WebGL2 Live2D 透明桌宠（零 GC 渲染引擎）**
  - **内置 39 层 Gemini 娘 Live2D 模型**：开箱即用，支持全屏眼神追视、2.5D 转头视差、歪头轴线对齐真实眨眼/摸头单眼眨、开心/悬停「星星眼」、思考/拎起「嘟嘴」、6 层口型同步，以及长发、百褶裙摆、星辉飘带、猫尾二阶弹簧物理与贴腮手指联动。
  - **优雅「原地静动」模式**：不会满屏乱跑干扰工作或游戏，支持鼠标自由拖放到桌面任意位置稳稳停留并自动记忆坐标。
  - **外部 Live2D 扩展兼容**：支持一键导入外部 Cubism 2 / 3 / 4 / 5 模型（`.model3.json` / `.model.json` 按需懒加载运行库）。
  - 全工作区透明点击穿透，支持 `webglcontextlost` 显卡重置自动恢复、多分辨率/DPI 缩放防出界与锁屏 **0% 功耗真零唤醒暂停**。
- **Google Material 3 纯白 / 深黑双色 UI**
  - 默认纯白主题，一键切换正统深黑（`#131314`）；提供完整面板、放大模式与 `388×56px` 迷你悬浮输入条三种形态，并平滑跟随桌宠移动。
- **自由闲聊 ⇄ 效率助手一键切换**
  - 独立配置 Temperature 与系统指令，支持 `deepseek-chat` 与 `deepseek-reasoner`（可折叠展示深度思考过程）、O(1) 流畅流式输出、Markdown 表格/引用/代码块一键复制，以及立绘头顶实时文字气泡播报（全程静音无语音打扰）。
- **全 HTTPS 实时天气权限与主动关怀（零天气 API Key）**
  - 可随时在设置或右键菜单开关权限，支持自动定位或手动指定城市；聊天时可直接询问本地或其他城市天气（不破坏 DeepSeek 上下文缓存），并在**天冷、天热、落雨、雷雨、大风、大温差**时主动关怀提醒。
- **唯一持续对话 + 三层省 Token 记忆引擎**
  - 短期滑动窗口 + 过往对话摘要 + 可视化长期记忆库，固定前缀置顶最大化命中 DeepSeek 上下文缓存。
- **角色卡与完整备份导入 / 导出**
  - 支持新建、编辑、导入导出 `.json` 角色卡；支持完整本地备份（对话 + 记忆 + 角色卡）一键导出与导入恢复。
- **自动游戏检测勿扰 + 反作弊安全场景感知**
  - 自动检测全屏与主流游戏进程，游戏期间安静不打扰；前台窗口感知仅使用最低只读元数据权限（`PROCESS_QUERY_LIMITED_INFORMATION`），**零 `PROCESS_VM_READ`**，绝不接触游戏内存与画面。
- **纯本地绿色便携**
  - 所有聊天记录、长期记忆、角色卡与 API Key 均采用原子写入 + `.bak` 自动容灾保存在同目录 `StarlightPet_Data/` 文件夹中，零云端数据留存。

---

## 直接使用（免环境配置）

从本仓库的 [**Releases**](https://github.com/YANYUE0721/Shimeji/releases) 下载 **`桌宠.exe`**（直链文件名为 `DesktopPet.exe`）双击直接运行：
1. 点击桌宠展开面板 → 进入 **「设置」** → 填入你的 DeepSeek API Key 并保存；
2. 点击桌宠即可开始聊天，右键桌宠或右下角托盘图标可快速切换 Live2D 模型、主题、迷你输入条、天气权限与游戏模式。

---

## 本地开发与自行打包

需要 Node.js 20+：

```bash
npm install
npm start       # 本地启动预览
npm run build   # 打包 Windows 便携版 dist/桌宠.exe
```

---

## 美术署名说明

- 内置 39 层 Gemini 娘立绘与拆件素材源自原作者 **ZipZipPipe**（Pixiv `148186519` / Bilibili `BV1bARXBYEZz`），详见 [`assets/ai-gemini/LICENSE.md`](assets/ai-gemini/LICENSE.md)，**仅限署名的个人非商业使用**。
