const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('petAPI', {
  getState: () => ipcRenderer.invoke('state:get'),
  saveConfig: (partial) => ipcRenderer.invoke('config:save', partial),
  saveConversation: (conversation) => ipcRenderer.invoke('conversation:save', conversation),
  saveMemory: (memory) => ipcRenderer.invoke('memory:save', memory),
  compressMemory: (opts) => ipcRenderer.invoke('memory:compress', opts),
  saveCards: (cards) => ipcRenderer.invoke('cards:save', cards),
  exportCard: (cardId) => ipcRenderer.invoke('cards:export', cardId),
  importCard: () => ipcRenderer.invoke('cards:import'),
  pickCardImage: () => ipcRenderer.invoke('cards:pick-image'),
  exportBackup: () => ipcRenderer.invoke('backup:export'),
  openDataDir: () => ipcRenderer.invoke('backup:open-dir'),
  refreshWeather: (opts) => ipcRenderer.invoke('weather:refresh', opts),
  scanVideoPack: () => ipcRenderer.invoke('videopack:scan'),
  openVideoPackDir: () => ipcRenderer.invoke('videopack:open-dir'),
  exportVideoKit: () => ipcRenderer.invoke('videopack:export-kit'),
  importVideoClip: (slot) => ipcRenderer.invoke('videopack:import-clip', slot),
  scanLive2D: () => ipcRenderer.invoke('live2d:scan'),
  importLive2D: () => ipcRenderer.invoke('live2d:import'),
  openLive2DDir: () => ipcRenderer.invoke('live2d:open-dir'),

  // Chat streaming
  sendChat: (payload) => ipcRenderer.invoke('chat:send', payload),
  abortChat: () => ipcRenderer.send('chat:abort'),
  onChatChunk: (cb) => {
    const handler = (_, chunk) => cb(chunk);
    ipcRenderer.on('chat:chunk', handler);
    return () => ipcRenderer.removeListener('chat:chunk', handler);
  },

  // Window & Pet interactions
  toggleChat: () => ipcRenderer.send('pet:toggle-chat'),
  showChat: () => ipcRenderer.send('pet:show-chat'),
  hideChat: () => ipcRenderer.send('chat:hide'),
  setIgnoreMouse: (ignore) => ipcRenderer.send('pet:set-ignore-mouse', ignore),
  reportPetRect: (rect) => ipcRenderer.send('pet:report-rect', rect),
  setUserTyping: (isTyping) => ipcRenderer.send('chat:typing-state', isTyping),
  savePetPos: (x, y) => ipcRenderer.send('pet:save-pos', { x, y }),
  isChatOpen: () => ipcRenderer.invoke('pet:is-chat-open'),
  openPetMenu: () => ipcRenderer.send('pet:context-menu'),
  setPetStatus: (status) => ipcRenderer.send('pet:set-status', status),

  // Listeners
  onStateUpdated: (cb) => {
    const handler = (_, state) => cb(state);
    ipcRenderer.on('state:updated', handler);
    return () => ipcRenderer.removeListener('state:updated', handler);
  },
  onPetStatus: (cb) => {
    const handler = (_, status) => cb(status);
    ipcRenderer.on('pet:status', handler);
    return () => ipcRenderer.removeListener('pet:status', handler);
  },
  onChatOpened: (cb) => {
    const handler = () => cb();
    ipcRenderer.on('chat:opened', handler);
    return () => ipcRenderer.removeListener('chat:opened', handler);
  },
});
