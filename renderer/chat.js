// Lightweight safe Markdown renderer (supports headings, lists, bold/italic, inline code, links, blockquotes, tables & streaming fenced code blocks)
function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function cleanIpcErrorMessage(err) {
  const raw = String(err?.message || err || '未知错误');
  return raw.replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/i, '').trim();
}

function copyTextSafe(text) {
  if (!navigator.clipboard || typeof navigator.clipboard.writeText !== 'function') return;
  navigator.clipboard.writeText(String(text || '')).catch(() => {});
}

const DEFAULT_AVATAR_SRC = '../assets/ai-gemini/avatar.png';

function safeCardImageSrc(raw) {
  if (typeof raw !== 'string') return DEFAULT_AVATAR_SRC;
  const trimmed = raw.trim();
  if (/^data:image\/(png|jpe?g|webp|gif);base64,[A-Za-z0-9+/=\r\n]+$/i.test(trimmed)) {
    return trimmed;
  }
  return DEFAULT_AVATAR_SRC;
}

function formatInlineMarkdown(escapedLine) {
  const inlineCodes = [];
  let s = escapedLine.replace(/`([^`\n]+)`/g, (_, code) => {
    const idx = inlineCodes.length;
    inlineCodes.push(`<code>${code}</code>`);
    return `\u0001IC_${idx}\u0001`;
  });
  // Safe http/https Markdown links ONLY (blocks javascript:/data: XSS)
  s = s.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, (_, label, url) => {
    return `<a href="${url}" target="_blank" rel="noopener noreferrer">${label}</a>`;
  });
  s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  s = s.replace(/\*([^*\n]+)\*/g, '<em>$1</em>');
  s = s.replace(/\u0001IC_(\d+)\u0001/g, (_, i) => inlineCodes[Number(i)] || '');
  return s;
}

function splitTableRow(line) {
  const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  return trimmed.split('|').map((c) => c.trim());
}

function isTableSeparator(line) {
  const trimmed = line.trim();
  if (!trimmed.includes('|') || !trimmed.includes('-')) return false;
  const cells = splitTableRow(trimmed);
  return cells.length >= 2 && cells.every((c) => /^:?-{3,}:?$/.test(c));
}

function renderMarkdown(text) {
  if (!text) return '';
  const codeBlocks = [];
  // 1. Closed fenced code blocks
  let src = String(text).replace(/```([a-zA-Z0-9_-]*)\r?\n([\s\S]*?)```/g, (_, lang, code) => {
    const idx = codeBlocks.length;
    codeBlocks.push({ lang: lang || '', code: code.replace(/\n$/, '') });
    return `\n\u0000CODEBLOCK_${idx}\u0000\n`;
  });
  // 2. Unclosed trailing fenced code block during live streaming!
  src = src.replace(/```([a-zA-Z0-9_-]*)\r?\n([\s\S]*)$/, (_, lang, code) => {
    const idx = codeBlocks.length;
    codeBlocks.push({ lang: lang || '', code: code.replace(/\n$/, '') });
    return `\n\u0000CODEBLOCK_${idx}\u0000\n`;
  });

  src = escapeHtml(src);

  const lines = src.split(/\r?\n/);
  const out = [];
  let inUl = false;
  let inOl = false;

  const closeLists = () => {
    if (inUl) { out.push('</ul>'); inUl = false; }
    if (inOl) { out.push('</ol>'); inOl = false; }
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const cbMatch = line.trim().match(/^\u0000CODEBLOCK_(\d+)\u0000$/);
    if (cbMatch) {
      closeLists();
      out.push(line.trim());
      continue;
    }

    // Markdown table block
    if (line.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
      closeLists();
      const headers = splitTableRow(line);
      const bodyRows = [];
      let j = i + 2;
      while (j < lines.length && lines[j].trim() && lines[j].includes('|') && !lines[j].trim().startsWith('\u0000CODEBLOCK_')) {
        bodyRows.push(splitTableRow(lines[j]));
        j++;
      }
      const thead = `<thead><tr>${headers.map((h) => `<th>${formatInlineMarkdown(h)}</th>`).join('')}</tr></thead>`;
      const tbody = bodyRows.length
        ? `<tbody>${bodyRows
            .map((row) => `<tr>${headers.map((_, ci) => `<td>${formatInlineMarkdown(row[ci] ?? '')}</td>`).join('')}</tr>`)
            .join('')}</tbody>`
        : '';
      out.push(`<div class="md-table-wrap"><table>${thead}${tbody}</table></div>`);
      i = j - 1;
      continue;
    }

    const hMatch = line.match(/^(#{1,3})\s+(.*)$/);
    if (hMatch) {
      closeLists();
      const lvl = hMatch[1].length;
      out.push(`<h${lvl}>${formatInlineMarkdown(hMatch[2])}</h${lvl}>`);
      continue;
    }

    const bqMatch = line.match(/^&gt;\s?(.*)$/);
    if (bqMatch) {
      closeLists();
      out.push(`<blockquote>${formatInlineMarkdown(bqMatch[1])}</blockquote>`);
      continue;
    }

    const ulMatch = line.match(/^\s*[-*•]\s+(.*)$/);
    if (ulMatch) {
      if (inOl) { out.push('</ol>'); inOl = false; }
      if (!inUl) { out.push('<ul>'); inUl = true; }
      out.push(`<li>${formatInlineMarkdown(ulMatch[1])}</li>`);
      continue;
    }

    const olMatch = line.match(/^\s*\d+\.\s+(.*)$/);
    if (olMatch) {
      if (inUl) { out.push('</ul>'); inUl = false; }
      if (!inOl) { out.push('<ol>'); inOl = true; }
      out.push(`<li>${formatInlineMarkdown(olMatch[1])}</li>`);
      continue;
    }

    closeLists();
    if (line.trim() === '') {
      out.push('<div style="height:6px"></div>');
    } else {
      out.push(`<p>${formatInlineMarkdown(line)}</p>`);
    }
  }
  closeLists();

  let html = out.join('');
  html = html.replace(/\u0000CODEBLOCK_(\d+)\u0000/g, (_, idxStr) => {
    const block = codeBlocks[Number(idxStr)];
    if (!block) return '';
    const safeCode = escapeHtml(block.code);
    const encoded = encodeURIComponent(block.code);
    return `<pre><button class="copy-code-btn" data-code="${encoded}">复制</button><code>${safeCode}</code></pre>`;
  });

  return html;
}

// Fast Token Estimator (Chinese ~1.5 chars/token, English ~4 chars/token)
function estimateTokens(text) {
  if (!text) return 0;
  let cjk = 0;
  let other = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0x4e00 && code <= 0x9fff) cjk++;
    else other++;
  }
  return Math.ceil(cjk * 0.72 + other * 0.28);
}

// ---------- State ----------
let state = {
  config: null,
  cards: [],
  memory: { summary: '', facts: [], lastSummarizedCount: 0 },
  conversation: { messages: [] },
  dataDir: '',
};

let isStreaming = false;
let streamingMsgIndex = -1;
let streamingDom = null;
let streamRafId = 0;
let toastTimer = null;

// DOM Elements
const headerAvatar = document.getElementById('headerAvatar');
const headerName = document.getElementById('headerName');
const headerSub = document.getElementById('headerSub');
const btnModeCasual = document.getElementById('btnModeCasual');
const btnModeEfficiency = document.getElementById('btnModeEfficiency');
const btnQuickTheme = document.getElementById('btnQuickTheme');
const btnMiniMode = document.getElementById('btnMiniMode');
const btnExpand = document.getElementById('btnExpand');
const btnHide = document.getElementById('btnHide');
const btnQuickModel = document.getElementById('btnQuickModel');
const btnWeatherChip = document.getElementById('btnWeatherChip');
const statusMemoryHint = document.getElementById('statusMemoryHint');
const btnQuickCompress = document.getElementById('btnQuickCompress');
const messagesList = document.getElementById('messagesList');
const tokenEstimateText = document.getElementById('tokenEstimateText');
const chatInput = document.getElementById('chatInput');
const btnSend = document.getElementById('btnSend');
const toastEl = document.getElementById('toast');

function showToast(msg) {
  toastEl.textContent = msg;
  toastEl.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toastEl.classList.remove('show'), 2600);
}

function getActiveCard() {
  return state.cards.find((c) => c.id === state.config.activeCardId) || state.cards[0];
}

function switchView(viewName) {
  document.querySelectorAll('.tab-btn').forEach((b) => {
    b.classList.toggle('active', b.dataset.view === viewName);
  });
  document.querySelectorAll('.view').forEach((v) => {
    v.classList.toggle('active', v.id === `view-${viewName}`);
  });
  if (viewName === 'memory') renderMemoryView();
  if (viewName === 'cards') renderCardsView();
  if (viewName === 'settings') renderSettingsView();
}

function resizeChatInput() {
  if (document.body.classList.contains('mini-mode')) {
    chatInput.style.height = '34px';
    chatInput.style.overflowY = 'hidden';
    return;
  }
  chatInput.style.height = 'auto';
  const nextH = Math.min(112, Math.max(32, chatInput.scrollHeight));
  chatInput.style.height = nextH + 'px';
  chatInput.style.overflowY = chatInput.scrollHeight > 112 ? 'auto' : 'hidden';
}

function updateTokenEstimate() {
  if (!state.config) return;
  const card = getActiveCard();
  const mode = state.config.mode || 'casual';
  const modeCfg = state.config.modes[mode];

  // Stable cached prefix
  let prefixText = (card?.systemPrompt || '') + '\n' + (modeCfg?.extraPrompt || '');
  const enabledFacts = (state.memory.facts || []).filter((f) => f.enabled !== false);
  if (enabledFacts.length) {
    prefixText += '\n' + enabledFacts.map((f) => f.text).join('\n');
  }
  if (state.memory.summary) {
    prefixText += '\n' + state.memory.summary;
  }
  const prefixTokens = estimateTokens(prefixText);

  // Sliding window recent turns
  const turns = Number(state.config.memorySettings?.recentWindowTurns) || 8;
  const recent = (state.conversation.messages || []).slice(-(turns * 2));
  const windowTokens =
    recent.reduce((acc, m) => acc + estimateTokens(m.content || ''), 0) +
    estimateTokens(chatInput.value || '');

  const total = prefixTokens + windowTokens;
  tokenEstimateText.innerHTML = `预估 <span class="token-highlight">~${total}</span> Tokens · 缓存 ~${prefixTokens}`;
}

function renderHeaderAndTheme() {
  const cfg = state.config;
  if (!cfg) return;
  const card = getActiveCard();

  const isDark = cfg.pet?.theme === 'dark';
  document.body.classList.toggle('theme-dark', isDark);

  headerName.textContent = card?.name || 'Gamini';
  headerSub.textContent = cfg.mode === 'efficiency' ? '效率助手' : '自由闲聊';
  headerAvatar.src = card?.customImageDataUrl
    ? safeCardImageSrc(card.customImageDataUrl)
    : DEFAULT_AVATAR_SRC;

  btnModeCasual.className = 'mode-btn' + (cfg.mode === 'casual' ? ' active-casual' : '');
  btnModeEfficiency.className = 'mode-btn' + (cfg.mode === 'efficiency' ? ' active-efficiency' : '');

  const sizeMode = cfg.pet?.chatSizeMode || (cfg.pet?.expandedChat ? 'expanded' : 'normal');
  const isMini = sizeMode === 'mini';
  document.body.classList.toggle('mini-mode', isMini);
  chatInput.placeholder = '问问 Gamini';
  if (isMini) {
    document.querySelectorAll('.tab-btn').forEach((b) => b.classList.toggle('active', b.dataset.view === 'chat'));
    document.querySelectorAll('.view').forEach((v) => v.classList.toggle('active', v.id === 'view-chat'));
  }

  btnQuickTheme.title = isDark ? '切换为纯白主题' : '切换为深黑主题';
  btnMiniMode.title = isMini ? '展开完整聊天面板' : '收窄为迷你输入条';
  btnExpand.classList.toggle('is-expanded', sizeMode === 'expanded');
  btnExpand.title = sizeMode === 'expanded' ? '还原窗口大小' : '放大窗口';
  btnQuickModel.textContent = cfg.model || 'deepseek-chat';

  const w = state.runtime?.weather;
  if (cfg.pet?.weatherEnabled !== false && w) {
    btnWeatherChip.style.display = 'inline-flex';
    btnWeatherChip.textContent = `${w.condition} ${w.temp}°C`;
    btnWeatherChip.title = `${w.city} · ${w.condition} ${w.temp}°C（体感 ${w.feelsLike}°C · 今日 ${w.tempMin}~${w.tempMax}°C · 降雨概率 ${w.rainProbToday}%）\n点击刷新并播报`;
  } else {
    btnWeatherChip.style.display = 'none';
  }

  const enabledFactsCount = (state.memory.facts || []).filter((f) => f.enabled !== false).length;
  const turns = cfg.memorySettings?.recentWindowTurns || 8;
  statusMemoryHint.textContent = `${turns} 轮 · ${enabledFactsCount} 条记忆`;

  resizeChatInput();
  updateTokenEstimate();
}

function renderMessages() {
  const msgs = state.conversation.messages || [];
  const card = getActiveCard();
  if (msgs.length === 0) {
    messagesList.innerHTML = `
      <div class="empty-state">
        <svg class="empty-sparkle" viewBox="0 0 24 24" aria-hidden="true">
          <path fill="url(#gmSparkleGrad)" d="M12 2C12.6 7.2 16.8 11.4 22 12C16.8 12.6 12.6 16.8 12 22C11.4 16.8 7.2 12.6 2 12C7.2 11.4 11.4 7.2 12 2Z" />
        </svg>
        <h3>你好，我是 ${escapeHtml(card?.name || 'Gamini')}</h3>
        <p>${escapeHtml(card?.greeting || '随时可在顶部切换「闲聊」与「效率」，持续记忆且自动省 Token。')}</p>
        ${!state.config?.apiKey ? '<p style="margin-top:10px;color:var(--accent);font-weight:500;">请先前往「设置」填入 DeepSeek API Key</p>' : ''}
      </div>
    `;
    return;
  }

  messagesList.innerHTML = '';
  streamingDom = null;
  const frag = document.createDocumentFragment();
  msgs.forEach((msg, index) => {
    const row = document.createElement('div');
    row.className = `msg-row ${msg.role}`;

    const bubble = document.createElement('div');
    bubble.className = 'msg-bubble';

    if (msg.role === 'assistant') {
      let details = null;
      let reasoningEl = null;
      if (msg.reasoning) {
        details = document.createElement('details');
        details.className = 'reasoning-box';
        if (isStreaming && index === streamingMsgIndex && !msg.content) {
          details.open = true;
        }
        const sum = document.createElement('summary');
        sum.textContent = '深度思考过程';
        reasoningEl = document.createElement('div');
        reasoningEl.className = 'reasoning-content';
        reasoningEl.textContent = msg.reasoning;
        details.append(sum, reasoningEl);
        bubble.appendChild(details);
      }
      const body = document.createElement('div');
      body.className = 'md-body';
      body.innerHTML = msg.content ? renderMarkdown(msg.content) : '<span style="color:var(--text-muted)">思考中…</span>';
      bubble.appendChild(body);
      if (isStreaming && index === streamingMsgIndex) {
        streamingDom = { bubble, details, reasoningEl, body };
      }
    } else {
      bubble.style.whiteSpace = 'pre-wrap';
      bubble.textContent = msg.content;
    }

    const meta = document.createElement('div');
    meta.className = 'msg-meta';
    const timeStr = msg.timestamp
      ? new Date(msg.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
      : '';
    meta.innerHTML = `<span>${timeStr}</span>`;

    const actions = document.createElement('div');
    actions.className = 'msg-actions';

    if (msg.role === 'user') {
      const editBtn = document.createElement('button');
      editBtn.className = 'msg-act-btn';
      editBtn.textContent = '编辑';
      editBtn.onclick = async () => {
        if (isStreaming) return;
        chatInput.value = msg.content;
        state.conversation.messages = state.conversation.messages.slice(0, index);
        await syncMemoryCursorAfterTrim(state.conversation.messages.length);
        await window.petAPI.saveConversation(state.conversation);
        renderMessages();
        resizeChatInput();
        updateTokenEstimate();
        chatInput.focus();
      };
      actions.appendChild(editBtn);
    } else {
      const regenBtn = document.createElement('button');
      regenBtn.className = 'msg-act-btn';
      regenBtn.textContent = '重试';
      regenBtn.onclick = () => regenerateFrom(index);
      actions.appendChild(regenBtn);
    }

    const copyBtn = document.createElement('button');
    copyBtn.className = 'msg-act-btn';
    copyBtn.textContent = '复制';
    copyBtn.onclick = () => {
      copyTextSafe(msg.content || '');
      showToast('已复制');
    };
    actions.appendChild(copyBtn);

    const delBtn = document.createElement('button');
    delBtn.className = 'msg-act-btn';
    delBtn.textContent = '删除';
    delBtn.onclick = async () => {
      if (isStreaming) return;
      state.conversation.messages.splice(index, 1);
      await syncMemoryCursorAfterTrim(state.conversation.messages.length, index);
      await window.petAPI.saveConversation(state.conversation);
      renderMessages();
      updateTokenEstimate();
    };
    actions.appendChild(delBtn);

    meta.appendChild(actions);

    if (msg.role === 'assistant') {
      const aiWrap = document.createElement('div');
      aiWrap.className = 'ai-wrap';
      aiWrap.innerHTML = `
        <svg class="ai-sparkle" viewBox="0 0 24 24" aria-hidden="true">
          <path fill="url(#gmSparkleGrad)" d="M12 2C12.6 7.2 16.8 11.4 22 12C16.8 12.6 12.6 16.8 12 22C11.4 16.8 7.2 12.6 2 12C7.2 11.4 11.4 7.2 12 2Z" />
        </svg>
      `;
      aiWrap.appendChild(bubble);
      row.appendChild(aiWrap);
    } else {
      row.appendChild(bubble);
    }
    row.appendChild(meta);
    frag.appendChild(row);
  });

  messagesList.appendChild(frag);
  messagesList.scrollTop = messagesList.scrollHeight;
}

// Copy code block handler via event delegation
messagesList.addEventListener('click', (e) => {
  const btn = e.target.closest('.copy-code-btn');
  if (!btn) return;
  let code = '';
  try {
    code = decodeURIComponent(btn.dataset.code || '');
  } catch {
    code = btn.dataset.code || '';
  }
  copyTextSafe(code);
  btn.textContent = '已复制 ✓';
  setTimeout(() => (btn.textContent = '复制'), 1500);
});

async function syncMemoryCursorAfterTrim(newLen, deletedIdx = -1) {
  const validLen = state.conversation.messages.filter((m) => !m.isError).length;
  let cur = Number(state.memory?.lastSummarizedCount) || 0;
  let next = cur;
  if (deletedIdx >= 0 && deletedIdx < cur) {
    next = Math.max(0, cur - 1);
  }
  if (next > Math.min(newLen, validLen)) {
    next = Math.min(newLen, validLen);
  }
  if (next !== cur) {
    state.memory.lastSummarizedCount = next;
    await window.petAPI.saveMemory(state.memory);
  }
}

async function sendCurrentMessage() {
  if (isStreaming) {
    window.petAPI.abortChat();
    return;
  }
  const text = chatInput.value.trim();
  if (!text) return;

  if (!state.config?.apiKey) {
    showToast('请先在「设置」中填写 DeepSeek API Key');
    switchView('settings');
    return;
  }

  chatInput.value = '';
  resizeChatInput();

  // Drop transient error placeholders so failed turns never pollute conversation history
  state.conversation.messages = (state.conversation.messages || []).filter((m) => !m.isError);

  state.conversation.messages.push({
    role: 'user',
    content: text,
    mode: state.config.mode,
    timestamp: Date.now(),
  });

  await executeAssistantReply();
}

async function regenerateFrom(assistantIndex) {
  if (isStreaming) return;
  state.conversation.messages = state.conversation.messages.slice(0, assistantIndex).filter((m) => !m.isError);
  await syncMemoryCursorAfterTrim(state.conversation.messages.length);
  await executeAssistantReply();
}

async function executeAssistantReply() {
  isStreaming = true;
  btnSend.classList.add('stop');
  btnSend.title = '停止生成';
  btnSend.setAttribute('aria-label', '停止生成');

  const snapshot = state.conversation.messages.filter((m) => !m.isError);
  const aiMsg = {
    role: 'assistant',
    content: '',
    reasoning: '',
    mode: state.config.mode,
    timestamp: Date.now(),
  };
  state.conversation.messages.push(aiMsg);
  streamingMsgIndex = state.conversation.messages.length - 1;
  renderMessages();

  try {
    const result = await window.petAPI.sendChat({ messagesSnapshot: snapshot });
    aiMsg.content = result.content || aiMsg.content;
    aiMsg.reasoning = result.reasoning || aiMsg.reasoning;
    await window.petAPI.saveConversation(state.conversation);

    // Optional auto-summarize check
    const memCfg = state.config.memorySettings;
    if (memCfg?.autoSummarize) {
      const totalMsgs = state.conversation.messages.filter((m) => !m.isError).length;
      const unsummarized = totalMsgs - (state.memory.lastSummarizedCount || 0);
      const triggerMsgs = (memCfg.autoSummarizeEveryTurns || 10) * 2 + (memCfg.recentWindowTurns || 8);
      if (unsummarized >= triggerMsgs) {
        window.petAPI.compressMemory({ forceAll: false }).then((r) => {
          if (!r.skipped) showToast(`后台已自动整理记忆（新增 ${r.addedCount} 条事实）`);
        }).catch(() => {});
      }
    }
  } catch (err) {
    const cleanMsg = cleanIpcErrorMessage(err);
    aiMsg.isError = true;
    aiMsg.content = `请求失败：${cleanMsg}`;
    showToast(cleanMsg || '调用 DeepSeek 失败，请检查 API Key 或网络');
  } finally {
    if (streamRafId) {
      cancelAnimationFrame(streamRafId);
      streamRafId = 0;
    }
    isStreaming = false;
    streamingMsgIndex = -1;
    streamingDom = null;
    btnSend.classList.remove('stop');
    btnSend.title = '发送 (Enter)';
    btnSend.setAttribute('aria-label', '发送');
    renderMessages();
    updateTokenEstimate();
  }
}

function flushStreamingBubble() {
  streamRafId = 0;
  if (!isStreaming || streamingMsgIndex < 0) return;
  const msg = state.conversation.messages[streamingMsgIndex];
  if (!msg) return;
  if (!streamingDom || !streamingDom.bubble.isConnected) {
    renderMessages();
    return;
  }

  const nearBottom = messagesList.scrollHeight - messagesList.scrollTop - messagesList.clientHeight < 96;

  if (msg.reasoning) {
    if (!streamingDom.details) {
      const details = document.createElement('details');
      details.className = 'reasoning-box';
      details.open = !msg.content;
      const sum = document.createElement('summary');
      sum.textContent = '深度思考过程';
      const reasoningEl = document.createElement('div');
      reasoningEl.className = 'reasoning-content';
      details.append(sum, reasoningEl);
      streamingDom.bubble.insertBefore(details, streamingDom.body);
      streamingDom.details = details;
      streamingDom.reasoningEl = reasoningEl;
    }
    streamingDom.reasoningEl.textContent = msg.reasoning;
    if (msg.content && streamingDom.details.open) {
      streamingDom.details.open = false;
    }
  }
  if (msg.content) {
    streamingDom.body.innerHTML = renderMarkdown(msg.content);
  }
  if (nearBottom) {
    messagesList.scrollTop = messagesList.scrollHeight;
  }
}

window.petAPI.onChatChunk((chunk) => {
  if (!isStreaming || streamingMsgIndex < 0) return;
  const msg = state.conversation.messages[streamingMsgIndex];
  if (!msg) return;
  if (chunk.type === 'reasoning') {
    msg.reasoning = (msg.reasoning || '') + chunk.delta;
  } else if (chunk.type === 'content') {
    msg.content = (msg.content || '') + chunk.delta;
  }
  if (!streamRafId) {
    streamRafId = requestAnimationFrame(flushStreamingBubble);
  }
});

// ---------- Memory View ----------
function renderMemoryView() {
  const mem = state.memory;
  const cfg = state.config;
  const totalMsgs = (state.conversation.messages || []).length;
  const turns = cfg.memorySettings?.recentWindowTurns || 8;
  const savedMsgs = Math.max(0, totalMsgs - turns * 2);

  document.getElementById('memoryStatsText').textContent =
    `当前总历史消息 ${totalMsgs} 条，每次仅发送最近 ${turns} 轮（最多 ${turns * 2} 条）原话，已为你跳过 ${savedMsgs} 条旧消息重复计费。已整理至第 ${mem.lastSummarizedCount || 0} 条。`;

  document.getElementById('rangeWindowTurns').value = turns;
  document.getElementById('lblWindowTurns').textContent = `${turns} 轮`;
  document.getElementById('chkAutoSummarize').checked = Boolean(cfg.memorySettings?.autoSummarize);
  document.getElementById('txtSummary').value = mem.summary || '';

  const factList = document.getElementById('factList');
  factList.innerHTML = '';
  const facts = mem.facts || [];
  if (facts.length === 0) {
    factList.innerHTML = '<p class="hint">暂无长期记忆条目。聊天后点击「立即整理」自动提炼，或直接在上方手动添加。</p>';
    return;
  }

  facts.forEach((fact, idx) => {
    const item = document.createElement('div');
    item.className = 'fact-item';

    const chk = document.createElement('input');
    chk.type = 'checkbox';
    chk.checked = fact.enabled !== false;
    chk.onchange = async () => {
      fact.enabled = chk.checked;
      await window.petAPI.saveMemory(state.memory);
      renderMemoryView();
      renderHeaderAndTheme();
    };

    const span = document.createElement('span');
    span.className = 'fact-text' + (fact.enabled === false ? ' disabled' : '');
    span.textContent = fact.text;

    const del = document.createElement('button');
    del.className = 'msg-act-btn';
    del.textContent = '删除';
    del.onclick = async () => {
      state.memory.facts.splice(idx, 1);
      await window.petAPI.saveMemory(state.memory);
      renderMemoryView();
      renderHeaderAndTheme();
    };

    item.append(chk, span, del);
    factList.appendChild(item);
  });
}

async function triggerMemoryCompress(btnEl) {
  if (!state.config?.apiKey) {
    showToast('请先填写 DeepSeek API Key');
    return;
  }
  const labelEl = btnEl.querySelector('span') || btnEl;
  const prevText = labelEl.textContent;
  btnEl.disabled = true;
  labelEl.textContent = '整理中…';
  try {
    const res = await window.petAPI.compressMemory({ forceAll: true });
    if (res.skipped) {
      showToast(res.reason || '暂无需要整理的新对话');
    } else {
      showToast(`整理完成，浓缩 ${res.compressedMessages} 条对话，新增 ${res.addedCount} 条记忆`);
    }
  } catch (err) {
    showToast(cleanIpcErrorMessage(err) || '记忆整理失败');
  } finally {
    btnEl.disabled = false;
    labelEl.textContent = prevText;
  }
}

// ---------- Cards View ----------
function renderCardsView() {
  const listEl = document.getElementById('cardList');
  listEl.innerHTML = '';
  const active = getActiveCard();

  state.cards.forEach((card) => {
    const item = document.createElement('div');
    item.className = 'char-item' + (card.id === active?.id ? ' active' : '');

    // Build DOM nodes safely (zero innerHTML interpolation of user/imported card data!)
    const img = document.createElement('img');
    img.className = 'char-thumb';
    img.alt = '';
    img.src = card.customImageDataUrl
      ? safeCardImageSrc(card.customImageDataUrl)
      : DEFAULT_AVATAR_SRC;

    const info = document.createElement('div');
    info.className = 'char-info';

    const nameEl = document.createElement('div');
    nameEl.className = 'char-name';
    nameEl.textContent = `${card.name || '未命名角色'}${card.id === active?.id ? ' ✦' : ''}`;

    const subEl = document.createElement('div');
    subEl.className = 'char-sub';
    subEl.textContent = card.subtitle || (card.systemPrompt || '').slice(0, 30);

    info.append(nameEl, subEl);
    item.append(img, info);
    item.onclick = async () => {
      await window.petAPI.saveConfig({ activeCardId: card.id });
      showToast(`已切换到角色卡：${card.name}`);
    };
    listEl.appendChild(item);
  });

  if (active) {
    document.getElementById('editCardName').value = active.name || '';
    document.getElementById('editCardSub').value = active.subtitle || '';
    document.getElementById('editCardPrompt').value = active.systemPrompt || '';
    document.getElementById('editCardGreeting').value = active.greeting || '';
    document.getElementById('cardDeleteRow').style.display = state.cards.length > 1 ? 'flex' : 'none';
  }
}

// ---------- Settings View ----------
function renderSettingsView() {
  const cfg = state.config;
  if (!cfg) return;
  document.getElementById('cfgApiKey').value = cfg.apiKey || '';
  document.getElementById('cfgBaseUrl').value = cfg.baseUrl || 'https://api.deepseek.com';
  document.getElementById('cfgModel').value = cfg.model || 'deepseek-chat';

  document.getElementById('cfgCasualTemp').value = cfg.modes.casual.temperature;
  document.getElementById('lblCasualTemp').textContent = Number(cfg.modes.casual.temperature).toFixed(2);
  document.getElementById('cfgEffTemp').value = cfg.modes.efficiency.temperature;
  document.getElementById('lblEffTemp').textContent = Number(cfg.modes.efficiency.temperature).toFixed(2);
  document.getElementById('cfgCasualPrompt').value = cfg.modes.casual.extraPrompt || '';
  document.getElementById('cfgEffPrompt').value = cfg.modes.efficiency.extraPrompt || '';

  const scale = cfg.pet?.scale || 1.0;
  document.getElementById('cfgPetScale').value = scale;
  document.getElementById('lblPetScale').textContent = `${Math.round(scale * 100)}%`;
  const isDark = cfg.pet?.theme === 'dark';
  document.getElementById('btnThemeLight').classList.toggle('primary', !isDark);
  document.getElementById('btnThemeDark').classList.toggle('primary', isDark);

  const weatherOn = cfg.pet?.weatherEnabled !== false;
  document.getElementById('cfgWeatherEnabled').checked = weatherOn;
  document.getElementById('cfgWeatherProactive').checked = cfg.pet?.weatherProactive !== false;
  const cityInputEl = document.getElementById('cfgWeatherCity');
  if (document.activeElement !== cityInputEl) {
    cityInputEl.value = cfg.pet?.weatherCity || '';
  }
  const weatherStatusEl = document.getElementById('weatherStatusText');
  const w = state.runtime?.weather;
  if (!weatherOn) {
    weatherStatusEl.textContent = '已关闭天气权限，Gamini 不会获取你的位置或实时天气。';
  } else if (w) {
    const rainNote = w.isRain ? '正在降雨' : w.rainSoon ? `未来3小时降雨概率 ${w.rainSoonProb}%` : `今日降雨概率 ${w.rainProbToday}%`;
    weatherStatusEl.textContent = `当前：${w.city} · ${w.condition} ${w.temp}°C（体感 ${w.feelsLike}°C · 今日 ${w.tempMin}~${w.tempMax}°C · ${rainNote}）`;
  } else if (state.runtime?.weatherError) {
    weatherStatusEl.textContent = `暂未获取到天气（${state.runtime.weatherError}），可手动填写城市后点击保存。`;
  } else {
    weatherStatusEl.textContent = '正在获取实时天气…（留空城市会自动定位）';
  }

  const l2dScale = Number(cfg.pet?.live2dScale ?? 1.0);
  document.getElementById('cfgLive2DScale').value = l2dScale;
  document.getElementById('lblLive2DScale').textContent = `${Math.round(l2dScale * 100)}%`;
  const l2dSelect = document.getElementById('cfgLive2DModel');
  const l2dModels = state.runtime?.live2d?.models || [];
  const activeL2DId = cfg.pet?.live2dModelId || l2dModels[0]?.id || '';
  l2dSelect.innerHTML = l2dModels.length
    ? l2dModels
        .map((m) => {
          const tag = m.engine === 'layered39' ? '39层 WebGL2' : `Cubism ${m.cubism}`;
          return `<option value="${escapeHtml(m.id)}" ${m.id === activeL2DId ? 'selected' : ''}>${escapeHtml(m.name)} (${tag})</option>`;
        })
        .join('')
    : '<option value="">暂未检测到 Live2D 模型</option>';
  const l2dStatusEl = document.getElementById('live2dStatusText');
  const userCount = l2dModels.filter((m) => m.source === 'user').length;
  l2dStatusEl.textContent = userCount > 0
    ? `已内置 39 层 Gemini 娘 Live2D（原作 ZipZipPipe，个人非商用）+ ${userCount} 个已导入模型。支持全屏眼神追视、真实眨眼、星星眼、头发/裙摆/猫尾物理与 6 层口型同步。`
    : '已内置 39 层 Gemini 娘 Live2D 模型（原作 ZipZipPipe，个人非商用），自带全屏眼神追视、真实眨眼、星星眼、物理发尾与 6 层口型同步；也支持导入任意 .model3.json 模型！';

  document.getElementById('cfgAutoGameDetect').checked = cfg.pet?.autoGameDetect !== false;
  document.getElementById('cfgGameMode').checked = Boolean(cfg.pet?.gameMode);
  document.getElementById('cfgBroadcastOnPet').checked = cfg.pet?.broadcastOnPet !== false;
  document.getElementById('cfgActivitySense').checked = cfg.pet?.activitySense !== false;
  document.getElementById('cfgMiniChatMode').checked = (cfg.pet?.chatSizeMode || 'normal') === 'mini';
  document.getElementById('cfgAlwaysOnTop').checked = Boolean(cfg.pet?.alwaysOnTop);
  document.getElementById('dataDirText').textContent = `本地数据目录：${state.dataDir}`;
}

// ---------- Event Bindings ----------
document.querySelectorAll('.tab-btn').forEach((btn) => {
  btn.onclick = () => switchView(btn.dataset.view);
});

btnHide.onclick = () => window.petAPI.hideChat();

btnQuickTheme.onclick = () => {
  const nextTheme = state.config?.pet?.theme === 'dark' ? 'light' : 'dark';
  window.petAPI.saveConfig({ pet: { ...state.config.pet, theme: nextTheme } });
  showToast(nextTheme === 'dark' ? '已切换为深黑主题' : '已切换为纯白主题');
};

btnMiniMode.onclick = () => {
  const curMode = state.config.pet?.chatSizeMode || (state.config.pet?.expandedChat ? 'expanded' : 'normal');
  const nextMode = curMode === 'mini' ? 'normal' : 'mini';
  window.petAPI.saveConfig({
    pet: { ...state.config.pet, chatSizeMode: nextMode, expandedChat: false },
  });
};

document.getElementById('btnMiniExpand').onclick = () => {
  window.petAPI.saveConfig({
    pet: { ...state.config.pet, chatSizeMode: 'normal', expandedChat: false },
  });
};

btnExpand.onclick = () => {
  const curMode = state.config.pet?.chatSizeMode || (state.config.pet?.expandedChat ? 'expanded' : 'normal');
  const nextMode = curMode === 'expanded' ? 'normal' : 'expanded';
  window.petAPI.saveConfig({
    pet: { ...state.config.pet, chatSizeMode: nextMode, expandedChat: nextMode === 'expanded' },
  });
};

btnModeCasual.onclick = () => {
  window.petAPI.saveConfig({ mode: 'casual' });
  showToast('已切换为自由闲聊模式');
};

btnModeEfficiency.onclick = () => {
  window.petAPI.saveConfig({ mode: 'efficiency' });
  showToast('已切换为效率助手模式');
};

btnQuickModel.onclick = () => {
  const nextModel = state.config.model === 'deepseek-chat' ? 'deepseek-reasoner' : 'deepseek-chat';
  window.petAPI.saveConfig({ model: nextModel });
  showToast(`已切换模型：${nextModel}`);
};

btnWeatherChip.onclick = async () => {
  btnWeatherChip.disabled = true;
  try {
    const res = await window.petAPI.refreshWeather({ announce: true });
    if (res?.ok && res.weather) {
      const w = res.weather;
      showToast(`${w.city} ${w.condition} ${w.temp}°C（今日 ${w.tempMin}~${w.tempMax}°C）`);
    } else {
      showToast(res?.error || '天气刷新失败，请检查网络');
    }
  } finally {
    btnWeatherChip.disabled = false;
  }
};

btnQuickCompress.onclick = () => triggerMemoryCompress(btnQuickCompress);
document.getElementById('btnCompressNow').onclick = () =>
  triggerMemoryCompress(document.getElementById('btnCompressNow'));

btnSend.onclick = sendCurrentMessage;

let chatMouseInside = false;
let chatInputFocused = false;
function syncTypingState() {
  window.petAPI.setUserTyping(chatMouseInside || (chatInputFocused && chatInput.value.trim().length > 0));
}
document.addEventListener('mouseenter', () => { chatMouseInside = true; syncTypingState(); });
document.addEventListener('mouseleave', () => { chatMouseInside = false; syncTypingState(); });
chatInput.addEventListener('focus', () => { chatInputFocused = true; syncTypingState(); });
chatInput.addEventListener('blur', () => { chatInputFocused = false; syncTypingState(); });

chatInput.addEventListener('input', () => {
  resizeChatInput();
  updateTokenEstimate();
  syncTypingState();
});

chatInput.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    window.petAPI.hideChat();
    return;
  }
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    sendCurrentMessage();
  }
});

// Memory panel controls
document.getElementById('rangeWindowTurns').oninput = (e) => {
  document.getElementById('lblWindowTurns').textContent = `${e.target.value} 轮`;
};
document.getElementById('rangeWindowTurns').onchange = (e) => {
  window.petAPI.saveConfig({
    memorySettings: { ...state.config.memorySettings, recentWindowTurns: Number(e.target.value) },
  });
  showToast(`滑动窗口已设为最近 ${e.target.value} 轮`);
};
document.getElementById('chkAutoSummarize').onchange = (e) => {
  window.petAPI.saveConfig({
    memorySettings: { ...state.config.memorySettings, autoSummarize: e.target.checked },
  });
  showToast(e.target.checked ? '已开启自动整理记忆' : '已切换为手动整理记忆');
};
document.getElementById('btnAddFact').onclick = async () => {
  const input = document.getElementById('inputNewFact');
  const txt = input.value.trim();
  if (!txt) return;
  state.memory.facts.push({
    id: `fact_${Date.now()}`,
    text: txt,
    enabled: true,
    createdAt: Date.now(),
  });
  input.value = '';
  await window.petAPI.saveMemory(state.memory);
  renderMemoryView();
  showToast('已添加一条长期记忆');
};
document.getElementById('btnSaveSummary').onclick = async () => {
  state.memory.summary = document.getElementById('txtSummary').value.trim();
  await window.petAPI.saveMemory(state.memory);
  showToast('过往摘要已保存');
};

// Cards panel controls
document.getElementById('btnNewCard').onclick = async () => {
  const card = {
    id: `card_${Date.now()}`,
    name: '新角色',
    subtitle: '自定义角色卡',
    systemPrompt: '你是一位聪明友好的桌面 AI 伙伴，请自然、真诚地和用户对话。',
    greeting: '你好呀，我是新来的桌面伙伴！',
    casualTemp: 1.2,
    efficiencyTemp: 0.35,
    topP: 0.95,
    customImageDataUrl: '',
  };
  state.cards.push(card);
  await window.petAPI.saveCards(state.cards);
  await window.petAPI.saveConfig({ activeCardId: card.id });
  showToast('已新建角色卡');
};

document.getElementById('btnSaveCard').onclick = async () => {
  const active = getActiveCard();
  if (!active) return;
  active.name = document.getElementById('editCardName').value.trim() || '未命名角色';
  active.subtitle = document.getElementById('editCardSub').value.trim();
  active.systemPrompt = document.getElementById('editCardPrompt').value.trim();
  active.greeting = document.getElementById('editCardGreeting').value.trim();
  await window.petAPI.saveCards(state.cards);
  showToast('角色卡已保存');
};

document.getElementById('btnDeleteCard').onclick = async () => {
  if (state.cards.length <= 1) return;
  const active = getActiveCard();
  state.cards = state.cards.filter((c) => c.id !== active.id);
  await window.petAPI.saveCards(state.cards);
  await window.petAPI.saveConfig({ activeCardId: state.cards[0].id });
  showToast('已删除角色卡');
};

document.getElementById('btnExportCard').onclick = async () => {
  try {
    const active = getActiveCard();
    const res = await window.petAPI.exportCard(active?.id);
    if (!res.canceled) showToast('角色卡 JSON 导出成功！');
  } catch (err) {
    showToast(err.message || '导出角色卡失败');
  }
};

document.getElementById('btnImportCard').onclick = async () => {
  try {
    const res = await window.petAPI.importCard();
    if (!res.canceled) showToast(`成功导入角色卡：${res.card.name}`);
  } catch (err) {
    showToast(cleanIpcErrorMessage(err) || '导入失败：角色卡 JSON 格式无效');
  }
};

// Settings panel controls
document.getElementById('btnSaveApi').onclick = async () => {
  await window.petAPI.saveConfig({
    apiKey: document.getElementById('cfgApiKey').value.trim(),
    baseUrl: document.getElementById('cfgBaseUrl').value.trim() || 'https://api.deepseek.com',
    model: document.getElementById('cfgModel').value,
  });
  showToast('DeepSeek API 配置已保存到本地');
};

document.getElementById('cfgCasualTemp').oninput = (e) => {
  document.getElementById('lblCasualTemp').textContent = Number(e.target.value).toFixed(2);
};
document.getElementById('cfgEffTemp').oninput = (e) => {
  document.getElementById('lblEffTemp').textContent = Number(e.target.value).toFixed(2);
};

document.getElementById('btnSaveModes').onclick = async () => {
  await window.petAPI.saveConfig({
    modes: {
      casual: {
        ...state.config.modes.casual,
        temperature: Number(document.getElementById('cfgCasualTemp').value),
        extraPrompt: document.getElementById('cfgCasualPrompt').value.trim(),
      },
      efficiency: {
        ...state.config.modes.efficiency,
        temperature: Number(document.getElementById('cfgEffTemp').value),
        extraPrompt: document.getElementById('cfgEffPrompt').value.trim(),
      },
    },
  });
  showToast('双模式参数已保存');
};

document.getElementById('cfgPetScale').oninput = (e) => {
  document.getElementById('lblPetScale').textContent = `${Math.round(Number(e.target.value) * 100)}%`;
};
document.getElementById('cfgPetScale').onchange = (e) => {
  window.petAPI.saveConfig({ pet: { ...state.config.pet, scale: Number(e.target.value) } });
};

document.getElementById('cfgWeatherEnabled').onchange = (e) => {
  window.petAPI.saveConfig({ pet: { ...state.config.pet, weatherEnabled: e.target.checked } });
  showToast(e.target.checked ? '已开启实时天气权限' : '已关闭实时天气权限');
};

document.getElementById('cfgWeatherProactive').onchange = (e) => {
  window.petAPI.saveConfig({ pet: { ...state.config.pet, weatherProactive: e.target.checked } });
  showToast(e.target.checked ? '已开启天冷/天热/落雨主动提醒' : '已关闭主动天气提醒');
};

document.getElementById('btnSaveWeatherCity').onclick = async () => {
  const city = document.getElementById('cfgWeatherCity').value.trim();
  await window.petAPI.saveConfig({
    pet: { ...state.config.pet, weatherEnabled: true, weatherCity: city },
  });
  const res = await window.petAPI.refreshWeather({ announce: false });
  if (res?.ok && res.weather) {
    showToast(`已更新天气：${res.weather.city} ${res.weather.condition} ${res.weather.temp}°C`);
  } else {
    showToast(res?.error || '城市保存成功，天气刷新中');
  }
};

document.getElementById('btnRefreshWeather').onclick = async () => {
  if (state.config?.pet?.weatherEnabled === false) {
    showToast('请先打开上方的实时天气权限开关');
    return;
  }
  const btn = document.getElementById('btnRefreshWeather');
  btn.disabled = true;
  btn.textContent = '刷新中…';
  try {
    const res = await window.petAPI.refreshWeather({ announce: true });
    if (res?.ok && res.weather) {
      showToast(`${res.weather.city} · ${res.weather.condition} ${res.weather.temp}°C`);
    } else {
      showToast(res?.error || '获取天气失败');
    }
  } finally {
    btn.disabled = false;
    btn.textContent = '立即刷新';
  }
};

document.getElementById('cfgLive2DModel').onchange = (e) => {
  if (!e.target.value) return;
  window.petAPI.saveConfig({
    pet: { ...state.config.pet, live2dModelId: e.target.value },
  });
  showToast('正在切换 Live2D 模型…');
};

document.getElementById('cfgLive2DScale').oninput = (e) => {
  document.getElementById('lblLive2DScale').textContent = `${Math.round(Number(e.target.value) * 100)}%`;
};
document.getElementById('cfgLive2DScale').onchange = (e) => {
  window.petAPI.saveConfig({ pet: { ...state.config.pet, live2dScale: Number(e.target.value) } });
};

document.getElementById('btnImportLive2D').onclick = async () => {
  try {
    const res = await window.petAPI.importLive2D();
    if (!res.canceled) {
      showToast(`已导入并启用 Live2D 模型：${res.model?.name || '自定义模型'}`);
    }
  } catch (err) {
    showToast(cleanIpcErrorMessage(err) || '导入 Live2D 模型失败');
  }
};

document.getElementById('btnOpenLive2DDir').onclick = () => {
  window.petAPI.openLive2DDir();
};

document.getElementById('btnRescanLive2D').onclick = async () => {
  const res = await window.petAPI.scanLive2D();
  showToast(`已扫描到 ${res?.models?.length || 0} 个可用 Live2D 模型`);
};

document.getElementById('cfgAutoGameDetect').onchange = (e) => {
  window.petAPI.saveConfig({ pet: { ...state.config.pet, autoGameDetect: e.target.checked } });
  showToast(e.target.checked ? '已开启自动检测电脑游戏' : '已关闭自动游戏检测');
};

document.getElementById('cfgGameMode').onchange = (e) => {
  window.petAPI.saveConfig({ pet: { ...state.config.pet, gameMode: e.target.checked } });
  window.petAPI.setPetStatus({
    bubble: e.target.checked ? '游戏模式开启，我乖乖安静看你玩～' : '游戏模式已关闭，我又可以自由活动啦',
  });
  showToast(e.target.checked ? '已开启游戏模式（安静勿扰）' : '已关闭游戏模式');
};

document.getElementById('cfgBroadcastOnPet').onchange = (e) => {
  window.petAPI.saveConfig({ pet: { ...state.config.pet, broadcastOnPet: e.target.checked } });
  showToast(e.target.checked ? '已开启立绘头顶实时播报' : '已关闭立绘头顶播报');
};

document.getElementById('cfgActivitySense').onchange = (e) => {
  window.petAPI.saveConfig({ pet: { ...state.config.pet, activitySense: e.target.checked } });
  showToast(e.target.checked ? '已开启智能场景感知（反作弊安全）' : '已关闭智能场景感知');
};

document.getElementById('cfgMiniChatMode').onchange = (e) => {
  const nextMode = e.target.checked ? 'mini' : 'normal';
  window.petAPI.saveConfig({ pet: { ...state.config.pet, chatSizeMode: nextMode, expandedChat: false } });
  showToast(e.target.checked ? '已切换为迷你小窗聊天模式' : '已恢复完整聊天面板');
};

document.getElementById('cfgAlwaysOnTop').onchange = (e) => {
  window.petAPI.saveConfig({ pet: { ...state.config.pet, alwaysOnTop: e.target.checked } });
};

document.getElementById('btnThemeDark').onclick = () => {
  window.petAPI.saveConfig({ pet: { ...state.config.pet, theme: 'dark' } });
};
document.getElementById('btnThemeLight').onclick = () => {
  window.petAPI.saveConfig({ pet: { ...state.config.pet, theme: 'light' } });
};

document.getElementById('btnOpenDataDir').onclick = () => window.petAPI.openDataDir();
document.getElementById('btnExportBackup').onclick = async () => {
  try {
    const res = await window.petAPI.exportBackup();
    if (!res.canceled) showToast('完整本地备份已导出');
  } catch (err) {
    showToast(cleanIpcErrorMessage(err) || '导出备份失败');
  }
};
document.getElementById('btnImportBackup').onclick = async () => {
  if (isStreaming) {
    showToast('正在回复中，请先停止生成再导入备份');
    return;
  }
  try {
    const res = await window.petAPI.importBackup();
    if (!res.canceled) {
      renderMessages();
      updateTokenEstimate();
      showToast(`已恢复备份（${res.msgCount} 条对话 · ${res.factCount} 条记忆 · ${res.cardCount} 张角色卡）`);
    }
  } catch (err) {
    showToast(cleanIpcErrorMessage(err) || '导入备份失败');
  }
};

document.getElementById('btnClearHistory').onclick = async () => {
  if (isStreaming) {
    showToast('正在回复中，请先停止生成再清空');
    return;
  }
  if (!confirm('确定清空历史聊天记录吗？（你的长期记忆和过往摘要会完整保留）')) return;
  state.conversation.messages = [];
  state.memory.lastSummarizedCount = 0;
  await window.petAPI.saveConversation(state.conversation);
  await window.petAPI.saveMemory(state.memory);
  renderMessages();
  updateTokenEstimate();
  showToast('已清空聊天记录，长期记忆已保留');
};

// Sync state from main process (preserve in-flight streaming conversation safely!)
window.petAPI.onStateUpdated((nextState) => {
  const prevMsgs = state.conversation?.messages || [];
  const prevSig = `${prevMsgs.length}:${prevMsgs[prevMsgs.length - 1]?.timestamp || 0}`;
  if (isStreaming && state.conversation) {
    state = { ...nextState, conversation: state.conversation };
  } else {
    state = nextState;
  }
  renderHeaderAndTheme();
  const nextMsgs = state.conversation?.messages || [];
  const nextSig = `${nextMsgs.length}:${nextMsgs[nextMsgs.length - 1]?.timestamp || 0}`;
  if (!isStreaming && prevSig !== nextSig) {
    renderMessages();
  }
  if (document.getElementById('view-memory').classList.contains('active')) renderMemoryView();
  if (document.getElementById('view-cards').classList.contains('active')) renderCardsView();
  if (document.getElementById('view-settings').classList.contains('active')) renderSettingsView();
});

window.petAPI.onChatOpened(() => {
  chatInput.focus();
  messagesList.scrollTop = messagesList.scrollHeight;
});

// Initial load
window.petAPI.getState().then((initial) => {
  state = initial;
  renderHeaderAndTheme();
  renderMessages();
});
