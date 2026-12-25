'use strict';

/* ---------- 基础工具 ---------- */
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

function truncate(s, n) {
  const t = String(s || '');
  return t.length > n ? t.slice(0, n) + '…' : t;
}

function todayStr() {
  const d = new Date();
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function timeNow() {
  const d = new Date();
  const p = n => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

const ICON_NAMES = {
  read: '读', write: '写', recite: '背', dictation: '听写',
  preview: '预习', reading: '阅读', stick: '贴', parent: '家长',
};
const LEVEL_NAMES = { none: '不需要', thumbnail: '缩略图', clear: '清晰整图' };
const ROLE_NAMES = { point: '指向型', reference: '对照型', none: '无关' };

const state = {
  view: 'input',
  settings: null,
  editorImages: [],
  editorImgSeq: 0,
  job: null,
  dirty: false,
  saveTimer: null,
  crop: null,
  cropDrag: null,
};

/* ---------- API 与鉴权 ---------- */
async function api(path, { method = 'GET', body } = {}) {
  const headers = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const code = localStorage.getItem('accessCode');
  if (code) headers['x-access-code'] = code;
  let resp;
  try {
    resp = await fetch(path, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  } catch (e) {
    throw new Error('无法连接本机服务，请确认服务已启动');
  }
  let data = null;
  try { data = await resp.json(); } catch (e) { /* ignore */ }
  if (resp.status === 401) {
    const input = window.prompt('请输入家庭访问码');
    if (input && input.trim()) {
      localStorage.setItem('accessCode', input.trim());
      return api(path, { method, body });
    }
    throw new Error('需要访问码');
  }
  if (!resp.ok) {
    const err = new Error((data && data.error) || `请求失败（${resp.status}）`);
    err.code = data && data.code;
    err.status = resp.status;
    throw err;
  }
  return data;
}

function withCode(url) {
  const code = localStorage.getItem('accessCode');
  if (!code) return url;
  return url + (url.includes('?') ? '&' : '?') + 'code=' + encodeURIComponent(code);
}

/* ---------- 通用 UI ---------- */
let toastTimer = null;
function showToast(msg, type = '', ms = 2800) {
  const el = $('#toast');
  el.textContent = msg;
  el.className = 'toast' + (type === 'error' ? ' error' : '');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), ms);
}

function setOverlay(show, text = '正在处理…') {
  const el = $('#overlay');
  $('#overlay-text').textContent = text;
  el.classList.toggle('hidden', !show);
}

function openModal(id) {
  $('#' + id).classList.remove('hidden');
}
function closeModal(id) {
  $('#' + id).classList.add('hidden');
  if (id === 'modal-preview') $('#preview-frame').src = 'about:blank';
  if (id === 'modal-crop') state.crop = null;
}

function setView(view) {
  if (state.view === 'review' && view !== 'review' && state.job && state.dirty) {
    saveJob().catch(() => {});
  }
  state.view = view;
  $$('.view').forEach(v => v.classList.add('hidden'));
  $('#view-' + view).classList.remove('hidden');
  $$('.nav-btn[data-nav]').forEach(b => b.classList.toggle('active', b.dataset.nav === view));
  if (view === 'history') loadHistory();
  if (view === 'input') refreshAiBanner();
  window.scrollTo({ top: 0 });
}

/* ---------- 设置 ---------- */
async function loadSettings() {
  state.settings = await api('/api/settings');
  refreshAiBanner();
}

function refreshAiBanner() {
  const ok = state.settings && state.settings.hasApiKey;
  $('#ai-banner').classList.toggle('hidden', Boolean(ok));
}

function openSettings() {
  const s = state.settings || {};
  $('#set-base-url').value = s.baseUrl || '';
  $('#set-model').value = s.model || '';
  $('#set-api-key').value = '';
  $('#set-api-key').placeholder = s.hasApiKey ? `已保存：${s.apiKeyMask}（留空不修改）` : '尚未配置，请填写 API Key';
  $('#set-child-name').value = s.childName || '';
  $('#set-bot-client-id').value = s.dingtalkClientId || '';
  $('#set-bot-client-secret').value = '';
  $('#set-bot-client-secret').placeholder = s.hasBotSecret ? '已保存（留空不修改）' : '未配置';
  $('#set-bot-enabled').checked = Boolean(s.dingtalkBotEnabled);
  $('#set-debug-log').checked = s.debugLog !== false;
  refreshBotStatus();
  loadPromptEditor();
  $('#set-test-result').className = 'test-result hidden';
  openModal('modal-settings');
}

let loadedPrompt = '';
async function loadPromptEditor() {
  const box = $('#set-prompt');
  try {
    const r = await api('/api/prompt');
    loadedPrompt = r.content || '';
    box.value = loadedPrompt;
    box.placeholder = r.custom ? '已自定义（data\\prompt.md）' : '当前为内置默认提示词';
  } catch (e) {
    loadedPrompt = '';
    box.value = '';
    box.placeholder = '提示词加载失败：' + e.message;
  }
}

async function refreshBotStatus() {
  const box = $('#bot-status');
  box.className = 'bot-status';
  box.textContent = '机器人状态查询中…';
  try {
    const st = await api('/api/bot/status');
    const stateText = !st.enabled
      ? '未启用'
      : (st.connected ? '已连接钉钉（正常）' : '已启动，正在连接/重连…');
    box.classList.add(st.enabled && st.connected ? 'ok' : 'warn');
    box.innerHTML = `<b>机器人状态：${esc(stateText)}</b>`
      + (st.logs && st.logs.length ? `<pre>${esc(st.logs.slice(-8).join('\n'))}</pre>` : (st.enabled ? '<div class="muted small">暂无日志</div>' : ''));
  } catch (e) {
    box.classList.add('warn');
    box.textContent = '机器人状态查询失败：' + e.message;
  }
}

function settingsFormValues() {
  const v = {
    baseUrl: $('#set-base-url').value.trim(),
    model: $('#set-model').value.trim(),
    apiKey: $('#set-api-key').value.trim(),
    childName: $('#set-child-name').value.trim(),
    dingtalkClientId: $('#set-bot-client-id').value.trim(),
    dingtalkBotEnabled: $('#set-bot-enabled').checked,
    debugLog: $('#set-debug-log').checked,
  };
  const secret = $('#set-bot-client-secret').value.trim();
  if (secret) v.dingtalkClientSecret = secret;
  return v;
}

async function testSettings() {
  const btn = $('#btn-test-settings');
  const box = $('#set-test-result');
  const v = settingsFormValues();
  btn.disabled = true;
  box.className = 'test-result';
  box.textContent = '正在测试连接…';
  try {
    const r = await api('/api/settings/test', { method: 'POST', body: { baseUrl: v.baseUrl, model: v.model, apiKey: v.apiKey } });
    box.className = 'test-result ' + (r.ok ? 'ok' : 'fail');
    box.textContent = r.ok ? r.message : (r.message || '连接失败');
  } catch (e) {
    box.className = 'test-result fail';
    box.textContent = e.message || '连接失败';
  } finally {
    btn.disabled = false;
  }
}

async function saveSettings() {
  const btn = $('#btn-save-settings');
  const v = settingsFormValues();
  btn.disabled = true;
  try {
    const payload = { ...v };
    if (!payload.apiKey) delete payload.apiKey;
    state.settings = await api('/api/settings', { method: 'PUT', body: payload });
    // 提示词有改动时单独保存（空内容 = 恢复内置默认）
    const promptText = $('#set-prompt').value;
    if (promptText !== loadedPrompt) {
      await api('/api/prompt', { method: 'PUT', body: { content: promptText } });
    }
    refreshAiBanner();
    closeModal('modal-settings');
    showToast('设置已保存');
  } catch (e) {
    showToast('保存失败：' + e.message, 'error');
  } finally {
    btn.disabled = false;
  }
}

/* ---------- 新建视图：图文一体的“老师原文”编辑区 ---------- */
function fileToDataUrl(file) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(r.result);
    r.onerror = () => reject(new Error('读取图片失败'));
    r.readAsDataURL(file);
  });
}

function maybeCompress(dataUrl, file) {
  return new Promise(resolve => {
    const img = new Image();
    img.onload = () => {
      const maxDim = 2200;
      const tooBig = Math.max(img.naturalWidth, img.naturalHeight) > maxDim || (file && file.size > 3.5 * 1024 * 1024);
      if (!tooBig) return resolve(dataUrl);
      const scale = Math.min(1, maxDim / Math.max(img.naturalWidth, img.naturalHeight));
      const w = Math.round(img.naturalWidth * scale);
      const h = Math.round(img.naturalHeight * scale);
      const cv = document.createElement('canvas');
      cv.width = w; cv.height = h;
      cv.getContext('2d').drawImage(img, 0, 0, w, h);
      resolve(cv.toDataURL('image/jpeg', 0.9));
    };
    img.onerror = () => resolve(dataUrl);
    img.src = dataUrl;
  });
}

/* “老师原文”区域：可编辑图文混排区，图片直接插在文字中光标所在位置 */

function showOriginHint(msg) {
  const el = $('#origin-hint');
  if (!el) return;
  el.textContent = msg;
  el.hidden = false;
}

function hideOriginHint() {
  const el = $('#origin-hint');
  if (el) el.hidden = true;
}

function sanitizePastedText(text) {
  return String(text || '')
    .replace(/\r\n/g, '\n')
    .replace(/\u00A0/g, ' ')
    .replace(/[\uFFFC\uE000-\uF8FF]/g, '');
}

function getEditorCaretRange() {
  const ed = $('#input-editor');
  const sel = window.getSelection();
  if (sel && sel.rangeCount && ed.contains(sel.getRangeAt(0).commonAncestorContainer)) {
    return sel.getRangeAt(0).cloneRange();
  }
  const r = document.createRange();
  r.selectNodeContents(ed);
  r.collapse(false);
  return r;
}

function setEditorSelection(range) {
  const sel = window.getSelection();
  if (!sel) return;
  sel.removeAllRanges();
  sel.addRange(range);
}

// 在指定位置插入节点，返回紧跟在插入内容之后的新光标位置
function editorInsertFragment(frag, caret) {
  const ed = $('#input-editor');
  ed.focus();
  let range = caret && caret.startContainer && ed.contains(caret.startContainer) ? caret : getEditorCaretRange();
  range.deleteContents();
  const lastNode = frag.lastChild;
  range.insertNode(frag);
  const after = document.createRange();
  if (lastNode && lastNode.parentNode) {
    after.setStartAfter(lastNode);
  } else {
    after.selectNodeContents(ed);
  }
  after.collapse(true);
  setEditorSelection(after);
  return after;
}

function editorInsertText(text, caret) {
  if (!text) return caret;
  const frag = document.createDocumentFragment();
  const lines = sanitizePastedText(text).split('\n');
  lines.forEach((line, i) => {
    if (i > 0) frag.appendChild(document.createElement('br'));
    if (line) frag.appendChild(document.createTextNode(line));
  });
  return editorInsertFragment(frag, caret);
}

function editorInsertImage(name, dataUrl, caret) {
  const ed = $('#input-editor');
  if (state.editorImages.length >= 10) {
    showToast('一次最多 10 张图片', 'error');
    return caret;
  }
  const id = 'ed' + (++state.editorImgSeq);
  state.editorImages.push({ id, name: name || '图片', dataUrl });
  const wrap = document.createElement('div');
  wrap.className = 'editor-img';
  wrap.setAttribute('contenteditable', 'false');
  wrap.dataset.edId = id;
  const img = document.createElement('img');
  img.src = dataUrl;
  img.alt = name || '图片';
  const rm = document.createElement('button');
  rm.type = 'button';
  rm.className = 'rm';
  rm.title = '移除这张图片';
  rm.textContent = '×';
  wrap.appendChild(img);
  wrap.appendChild(rm);
  // 图片下面留一个换行，方便光标继续在图片下方输入或粘贴下一张图
  const frag = document.createDocumentFragment();
  frag.appendChild(wrap);
  frag.appendChild(document.createElement('br'));
  return editorInsertFragment(frag, caret);
}

function getEditorContent() {
  const ed = $('#input-editor');
  let text = '';
  const images = [];
  const walk = (node) => {
    for (const child of node.childNodes) {
      if (child.nodeType === Node.TEXT_NODE) {
        text += child.textContent.replace(/\u200B/g, '');
      } else if (child.nodeType === Node.ELEMENT_NODE) {
        if (child.tagName === 'BR') {
          text += '\n';
        } else if (child.classList && child.classList.contains('editor-img')) {
          const id = child.dataset.edId;
          const im = id ? state.editorImages.find(x => x.id === id) : null;
          if (im) {
            images.push(im);
            text += `[[IMG${images.length}]]`;
          }
        } else if (child.tagName === 'DIV' || child.tagName === 'P') {
          if (text && !text.endsWith('\n')) text += '\n';
          walk(child);
          if (!text.endsWith('\n')) text += '\n';
        } else {
          walk(child);
        }
      }
    }
  };
  if (ed) walk(ed);
  text = sanitizePastedText(text).replace(/\n{3,}/g, '\n\n').trim();
  return { text, images };
}

// 把一段文字和若干图片插入编辑器：若文字里有 [图片] 占位，就按位置放图；否则先文字后图片
async function insertClipboardContent(rawText, imageDataUrls, startCaret) {
  const ed = $('#input-editor');
  ed.focus();
  let caret = startCaret || getEditorCaretRange();
  const images = (imageDataUrls || []).map((dataUrl, i) => ({ name: `剪贴板图片${i + 1}`, dataUrl }));
  const text = String(rawText || '').replace(/\r\n/g, '\n');
  const parts = text.split(/(\[图片\]|\uFFFC)/);
  const hasPlaceholders = parts.length > 1;
  let imgIdx = 0;
  if (hasPlaceholders && images.length) {
    for (const part of parts) {
      if (part === '[图片]' || part === '\uFFFC') {
        if (imgIdx < images.length && state.editorImages.length < 10) {
          caret = editorInsertImage(images[imgIdx].name, images[imgIdx].dataUrl, caret);
          imgIdx++;
        } else {
          caret = editorInsertText('[图片]', caret);
        }
      } else {
        const seg = sanitizePastedText(part);
        if (seg) caret = editorInsertText(seg, caret);
      }
    }
  } else {
    const seg = sanitizePastedText(text).trim();
    if (seg) caret = editorInsertText(seg, caret);
  }
  while (imgIdx < images.length && state.editorImages.length < 10) {
    caret = editorInsertImage(images[imgIdx].name, images[imgIdx].dataUrl, caret);
    imgIdx++;
  }
  return caret;
}

// AI 整理层级：只改文本段落，图片节点保留（移到末尾），支持"还原原文"
let rewriteBackupHtml = '';

async function rewriteEditorText() {
  const btn = $('#btn-rewrite');
  if (btn && btn.disabled) return;
  const ed = $('#input-editor');
  const rawText = (ed.innerText || '').trim();
  if (!rawText) {
    showToast('请先把老师发的作业内容粘贴到文本框', 'error');
    return;
  }
  if (btn) { btn.disabled = true; btn.textContent = 'AI 整理中…'; }
  try {
    const r = await api('/api/rewrite', { method: 'POST', body: { text: rawText } });
    const out = String(r.text || '').trim();
    if (!out) throw new Error('模型没有返回整理结果');
    if (!rewriteBackupHtml) rewriteBackupHtml = ed.innerHTML;
    // 保留图片容器（.editor-img 携带 data-ed-id，移动整个容器，样式与图片数据关联不变）
    const imgWraps = [...ed.querySelectorAll('.editor-img')];
    ed.innerHTML = '';
    out.split('\n').forEach(line => {
      const div = document.createElement('div');
      div.textContent = line;
      ed.appendChild(div);
    });
    imgWraps.forEach(w => ed.appendChild(w));
    const undoBtn = $('#btn-undo-rewrite');
    if (undoBtn) undoBtn.hidden = false;
    showToast('已按层级整理，请检查修改后点“生成孩子版草稿”');
  } catch (e) {
    showToast(e.message || 'AI 整理失败', 'error', 5000);
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = 'AI 整理层级'; }
  }
}

function undoRewrite() {
  const ed = $('#input-editor');
  if (!rewriteBackupHtml) return;
  ed.innerHTML = rewriteBackupHtml;
  rewriteBackupHtml = '';
  const undoBtn = $('#btn-undo-rewrite');
  if (undoBtn) undoBtn.hidden = true;
  showToast('已还原原文');
}

async function readClipboardIntoEditor() {
  const btn = $('#btn-read-clipboard');
  if (btn && btn.disabled) return;
  if (btn) btn.disabled = true;
  const ed = $('#input-editor');
  ed.focus();
  let caret = getEditorCaretRange();
  try {
    const r = await api('/api/clipboard/read', { method: 'POST' });
    const text = r.text || '';
    const images = Array.isArray(r.images) ? r.images : [];
    if (!String(text).trim() && !images.length) {
      showToast('剪贴板里没有可读取的文字或图片', 'error');
      return;
    }
    await insertClipboardContent(text, images, caret);
    if (images.length) {
      hideOriginHint();
      showToast(`已从剪贴板读取 ${images.length} 张图片` + (r.failed ? `（另有 ${r.failed} 张没读到）` : ''));
    } else {
      showToast('已从剪贴板读取文字');
    }
  } catch (e) {
    showToast(e.message || '读取剪贴板失败，可尝试在输入框里直接 Ctrl+V 粘贴', 'error', 5000);
  } finally {
    if (btn) btn.disabled = false;
  }
}

function imageNaturalSize(dataUrl) {
  return new Promise(resolve => {
    const img = new Image();
    img.onload = () => resolve({ w: img.naturalWidth, h: img.naturalHeight });
    img.onerror = () => resolve({ w: 0, h: 0 });
    img.src = dataUrl;
  });
}

// 从剪贴板 HTML 的 <img> 中收集图片信息（跳过表情、图标类小图）
// 支持完整链接、data URL、本机 file 路径、钉钉 @/$iwEc 短令牌，
// 以及网页复制常见的协议相对地址（//host/x.png）与配合 <base href> 的相对路径
function extractHtmlImageSources(htmlDoc) {
  const out = [];
  const seen = new Set();
  if (!htmlDoc) return out;
  const baseEl = htmlDoc.querySelector('base[href]');
  const baseHref = baseEl ? (baseEl.getAttribute('href') || '').trim() : '';
  htmlDoc.querySelectorAll('img').forEach(im => {
    let src = (im.getAttribute('src') || '').trim();
    if (!src) return;
    if (src.startsWith('//')) src = 'https:' + src;
    if (baseHref && !/^(data:image\/|blob:|https?:\/\/|file:\/\/|[a-zA-Z]:[\\/]|@|\$iwEc)/i.test(src)) {
      try { src = new URL(src, baseHref).href; } catch (err) { return; }
    }
    if (!/^(data:image\/|https?:\/\/|file:\/\/|[a-zA-Z]:[\\/]|@|\$iwEc)/i.test(src)) return;
    if (/emoji|emoticon|emotion|face|avatar|icon/i.test(src)) return;
    const w = Math.round(Number(im.getAttribute('width') || 0) || 0);
    const h = Math.round(Number(im.getAttribute('height') || 0) || 0);
    if (w && h && (w < 48 || h < 48)) return;
    if (seen.has(src)) return;
    seen.add(src);
    out.push({ src, width: w, height: h });
  });
  return out;
}

// 从剪贴板 RTF 里提取内嵌的 PNG/JPEG 图片（部分客户端图文消息会放在 RTF 中）
function extractRtfImages(rtf) {
  const out = [];
  if (!rtf) return out;
  const re = /\\pict\b([\s\S]*?)\}/g;
  let m;
  while ((m = re.exec(rtf))) {
    const body = m[1];
    const isPng = /\\pngblip\b/.test(body);
    const isJpeg = /\\jpegblip\b/.test(body);
    if (!isPng && !isJpeg) continue;
    let hex = body.replace(/\\[a-zA-Z]+-?\d* ?/g, '').replace(/[^0-9a-fA-F]/g, '');
    if (hex.length % 2) hex = hex.slice(0, -1);
    if (hex.length < 200) continue;
    try {
      const bytes = new Uint8Array(hex.length / 2);
      for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(hex.substr(i * 2, 2), 16);
      let bin = '';
      const chunk = 0x8000;
      for (let i = 0; i < bytes.length; i += chunk) {
        bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
      }
      out.push({
        __dataUrl: `data:image/${isPng ? 'png' : 'jpeg'};base64,${btoa(bin)}`,
        name: '图片',
        __fromClipboard: true,
      });
    } catch (err) { /* ignore */ }
  }
  return out;
}

const DINGTALK_IMG_HINT = '图片没有跟过来：如果图片来自钉钉/微信等聊天工具，请先在聊天里点开这几张图片加载一下，再整段重新复制粘贴；仍不行时，可把光标放到对应任务下面，右键图片“复制图片”后按 Ctrl+V 粘贴。';

async function handleEditorPaste(e) {
  const cd = e.clipboardData;
  if (!cd) return;
  const ed = $('#input-editor');
  ed.focus();
  let caret = getEditorCaretRange();

  // 1) 剪贴板里直接带的图片文件（截图 / 右键“复制图片”）
  const files = [];
  if (cd.items) {
    for (const it of cd.items) {
      if (it.kind === 'file' && it.type && it.type.startsWith('image/')) {
        const f = it.getAsFile();
        if (f) files.push({ file: f });
      }
    }
  }
  if (!files.length && cd.files) {
    for (const f of cd.files) {
      if (f && f.type && f.type.startsWith('image/')) files.push({ file: f });
    }
  }

  // 2) 剪贴板 HTML / RTF 里的图片（钉钉整段复制时在这里）
  let text = cd.getData('text/plain') || '';
  const html = cd.getData('text/html') || '';
  let htmlDoc = null;
  if (html) {
    try { htmlDoc = new DOMParser().parseFromString(html, 'text/html'); } catch (err) { htmlDoc = null; }
  }
  const htmlImgCount = htmlDoc ? htmlDoc.querySelectorAll('img').length : 0;
  const sources = [];
  if (!files.length) {
    for (const info of extractHtmlImageSources(htmlDoc)) {
      if (info.src.startsWith('data:image/')) {
        files.push({ __dataUrl: info.src, name: '图片', __fromClipboard: true });
      } else {
        sources.push(info);
      }
    }
    if (!files.length && !sources.length) {
      const rtf = cd.getData('text/rtf') || '';
      if (rtf) files.push(...extractRtfImages(rtf));
    }
  }
  if (!text && htmlDoc && htmlDoc.body) {
    text = htmlDoc.body.innerText || htmlDoc.body.textContent || '';
  }
  const rawText = text || '';
  const cleanAll = sanitizePastedText(rawText);
  const hadObjectPlaceholder = /\uFFFC|\[图片\]/.test(rawText);

  e.preventDefault();

  // 浏览器粘贴没拿到图片、但原文里有图片位置时，改为直接从系统剪贴板兜底读取图片
  if (!files.length && !sources.length && (/\[图片\]|\uFFFC/.test(rawText) || htmlImgCount > 0)) {
    try {
      const cr = await api('/api/clipboard/read', { method: 'POST' });
      const imgs = Array.isArray(cr && cr.images) ? cr.images : [];
      for (const dataUrl of imgs) {
        if (files.length + sources.length >= 10) break;
        files.push({ __dataUrl: dataUrl, name: '剪贴板图片' });
      }
    } catch (err) { /* 忽略，继续走原来的提示 */ }
  }

  if (!cleanAll && !files.length && !sources.length) {
    showToast('剪贴板里没有可粘贴的文字或图片', 'error');
    return;
  }

  // 所有待插入的图片，按剪贴板里的出现顺序排队
  const jobs = [];
  files.forEach(item => jobs.push({ kind: 'file', item }));
  sources.forEach(info => jobs.push({ kind: 'source', src: info.src, width: info.width, height: info.height }));

  let inserted = 0;
  let failed = 0;
  let skippedTiny = 0;
  let jobIndex = 0;

  const processJob = async (job, curCaret) => {
    if (job.kind === 'file') {
      const item = job.item;
      let dataUrl = item.__dataUrl ? item.__dataUrl : await fileToDataUrl(item.file);
      if (!item.__dataUrl) dataUrl = await maybeCompress(dataUrl, item.file);
      if (item.__fromClipboard || item.__dataUrl) {
        const size = await imageNaturalSize(dataUrl);
        if (size.w && size.h && size.w < 70 && size.h < 70) return { ok: false, tiny: true, caret: curCaret };
      }
      return { ok: true, caret: editorInsertImage(item.name || (item.file && item.file.name) || '图片', dataUrl, curCaret) };
    }
    const r = await api('/api/fetch-image', { method: 'POST', body: { url: job.src, width: job.width, height: job.height } });
    const dataUrl = await maybeCompress(r.dataUrl, null);
    const size = await imageNaturalSize(dataUrl);
    if (size.w && size.h && size.w < 70 && size.h < 70) return { ok: false, tiny: true, caret: curCaret };
    return { ok: true, caret: editorInsertImage('钉钉图片', dataUrl, curCaret) };
  };

  const insertNextJob = async (curCaret) => {
    if (jobIndex >= jobs.length) return { done: true, ok: true, caret: curCaret };
    if (state.editorImages.length >= 10) {
      showToast('一次最多 10 张图片', 'error');
      return { done: true, ok: false, caret: curCaret };
    }
    const job = jobs[jobIndex++];
    try {
      const r = await processJob(job, curCaret);
      if (r.ok) { inserted++; return { done: false, ok: true, caret: r.caret }; }
      failed++;
      if (r.tiny) skippedTiny++;
      return { done: false, ok: false, caret: curCaret };
    } catch (err) {
      failed++;
      return { done: false, ok: false, caret: curCaret };
    }
  };

  // 原文里有 [图片] / 占位符时，把图片按顺序插到各自所在的位置（整段粘贴图文自动归位）
  const parts = rawText.split(/(\[图片\]|\uFFFC)/);
  const hasPlaceholders = parts.length > 1;
  if (hasPlaceholders && jobs.length) {
    for (const part of parts) {
      if (part === '[图片]' || part === '\uFFFC') {
        if (jobIndex < jobs.length && state.editorImages.length < 10) {
          const r = await insertNextJob(caret);
          caret = r.caret;
          if (!r.ok) caret = editorInsertText('[图片]', caret);
        } else {
          caret = editorInsertText('[图片]', caret);
        }
      } else {
        const seg = sanitizePastedText(part);
        if (seg) caret = editorInsertText(seg, caret);
      }
    }
    // 图片比占位符多时，剩余图片继续追加到末尾
    while (jobIndex < jobs.length && state.editorImages.length < 10) {
      const r = await insertNextJob(caret);
      caret = r.caret;
      if (r.done) break;
    }
  } else {
    if (cleanAll) caret = editorInsertText(cleanAll, caret);
    while (jobIndex < jobs.length && state.editorImages.length < 10) {
      const r = await insertNextJob(caret);
      caret = r.caret;
      if (r.done) break;
    }
  }

  // 兜底：远端图片一张都没拿到时，尝试直接读系统剪贴板里的位图（复制时许多应用会同时放一份位图）
  if (!inserted && !files.length && sources.length) {
    try {
      const cr = await api('/api/clipboard/read', { method: 'POST' });
      const imgs = Array.isArray(cr && cr.images) ? cr.images : [];
      for (const dataUrl of imgs) {
        if (state.editorImages.length >= 10) break;
        const r = await insertNextJob({ kind: 'file', item: { __dataUrl: dataUrl, name: '剪贴板图片', __fromClipboard: true } });
        caret = r.caret;
        if (r.ok) inserted++;
      }
      if (inserted) showToast(`图片链接没能读取，已改用系统剪贴板里的 ${inserted} 张图片`, '', 5000);
    } catch (err) { /* 忽略，走统一的结果提示 */ }
  }

  if (!jobs.length) {
    if (hadObjectPlaceholder || htmlImgCount > 0) {
      showOriginHint(DINGTALK_IMG_HINT);
      showToast('剪贴板里没带出图片：请先在原应用里点开图片加载后再整段复制粘贴', 'error', 6000);
    }
  } else if (inserted && !failed) {
    hideOriginHint();
    showToast(`已把 ${inserted} 张图片插入到原文对应位置`);
  } else if (inserted && failed) {
    showOriginHint(DINGTALK_IMG_HINT);
    showToast(`已插入 ${inserted} 张图片，另有 ${failed} 张没读到（请点开图片加载后再复制整段内容）`, 'error', 6000);
  } else if (failed) {
    showOriginHint(DINGTALK_IMG_HINT);
    showToast(`有 ${failed} 张图片没读到：请点开图片加载后再整段复制粘贴`, 'error', 6000);
  } else if (skippedTiny) {
    showToast('剪贴板里的图片太小（可能只是表情图标），没有插入', 'error', 4000);
  }
}

async function generateDraft() {
  const { text, images } = getEditorContent();
  if (!text && !images.length) {
    showToast('请先把老师发的整段作业粘贴到“老师原文”里', 'error');
    $('#input-editor').focus();
    return;
  }
  if (!state.settings || !state.settings.hasApiKey) {
    showToast('请先在“设置”里配置模型 API Key', 'error');
    openSettings();
    return;
  }
  const btn = $('#btn-generate');
  btn.disabled = true;
  setOverlay(true, images.length ? 'AI 正在识图、拆分任务并改写…' : 'AI 正在拆分任务并改写…');
  try {
    const job = await api('/api/jobs', {
      method: 'POST',
      body: {
        text: text || '（作业内容见图片）',
        date: $('#input-date').value || todayStr(),
        images: images.map(im => ({ name: im.name, dataUrl: im.dataUrl })),
      },
    });
    state.job = job;
    state.dirty = false;
    // 保留“老师原文”内容与图片：改字重生成、对照检查时不用重新粘贴
    setView('input');
    setOverlay(true, 'AI 已完成，正在生成 PDF…');
    const r = await api(`/api/jobs/${encodeURIComponent(job.id)}/export`, { method: 'POST' });
    showExportModal(r);
    showToast('任务单已生成，可直接打开或下载 PDF');
  } catch (e) {
    if (e.code === 'NO_AI_CONFIG') openSettings();
    showToast(e.message || '生成失败，请重试', 'error', 5000);
  } finally {
    btn.disabled = false;
    setOverlay(false);
  }
}

/* ---------- 校对视图 ---------- */
function setSaveStatus(text, isError = false) {
  const el = $('#save-status');
  el.textContent = text;
  el.classList.toggle('error', Boolean(isError));
}

function renderReview() {
  const job = state.job;
  if (!job) return;
  $('#review-date').value = job.date || '';
  $('#review-parent-notes').value = (job.parentNotes || []).join('\n');
  renderLearned();
  renderTaskList();
  renderImageList();
  $$('#image-mode-switch input').forEach(r => {
    r.checked = r.value === (job.imageMode === 'pool' ? 'pool' : 'follow');
  });
  setSaveStatus('已保存');
}

function renderLearned() {
  const box = $('#learned-box');
  const items = (state.job && state.job.learned) || [];
  if (!items.length) {
    box.classList.add('hidden');
    box.innerHTML = '';
    return;
  }
  box.classList.remove('hidden');
  box.innerHTML = `今日所学：${items.map(esc).join('；')}`;
}

// 待确认只向家长展示“缺什么”，确认方法不占显示空间
function pendingMissingOnly(text) {
  const s = String(text || '');
  const cut = s.split(/[；;]\s*(?:如何)?确认\s*[:：]/)[0];
  return cut.replace(/^缺\s*[:：]\s*/, '').trim() || s.trim();
}

function taskBadgesHtml(task) {
  let h = '';
  if (task.uncertain && task.uncertain.length) {
    h += `<div class="badge-row">${task.uncertain.map((u, i) =>
      `<span class="tag-chip warn">待确认：${esc(pendingMissingOnly(u))} <button data-op="uncertain" data-idx="${i}" title="已确认，移除">✓</button></span>`
    ).join('')}</div>`;
  }
  if (task.issues && task.issues.length) {
    h += `<div class="badge-row"><span class="tag-chip danger">缺少：${task.issues.map(esc).join('、')}</span></div>`;
  }
  return h;
}

function taskCardHtml(task, idx) {
  return `
  <div class="task-edit" data-id="${esc(task.id)}">
    <div class="te-head">
      <span class="te-num">${idx + 1}</span>
      <label class="te-cat">分类 <input data-field="category" value="${esc(task.category || '')}" placeholder="如：复习巩固"></label>
      <div class="te-ops">
        <button class="icon-btn" data-op="up" title="上移" ${idx === 0 ? 'disabled' : ''}>↑</button>
        <button class="icon-btn" data-op="down" title="下移" ${idx === state.job.tasks.length - 1 ? 'disabled' : ''}>↓</button>
        <button class="icon-btn danger" data-op="del" title="删除">删除</button>
      </div>
    </div>
    <div class="orig-quote">
      <span class="tag">老师原话</span>
      <div class="orig-text">${esc(task.originalText || '（无对应原句）')}</div>
    </div>
    <label class="field">
      <span>给孩子的任务说明</span>
      <textarea data-field="instruction" rows="2">${esc(task.instruction || '')}</textarea>
    </label>
    <label class="field">
      <span>子项</span>
      <textarea data-field="steps" rows="${Math.max(2, Math.min(6, (task.steps || []).length + 1))}" placeholder="每行一条，没有就留空">${esc((task.steps || []).join('\n'))}</textarea>
    </label>
    <div class="badges" data-badges>${taskBadgesHtml(task)}</div>
  </div>`;
}

function renderTaskList() {
  const list = $('#task-list');
  const tasks = state.job.tasks || [];
  if (!tasks.length) {
    list.innerHTML = '<div class="card"><p class="muted" style="margin:0">还没有任务，点右上角“＋ 添加任务”手动补一条。</p></div>';
    return;
  }
  list.innerHTML = tasks.map((t, i) => taskCardHtml(t, i)).join('');
}

function updateBadgesFromSaved() {
  const job = state.job;
  if (!job) return;
  (job.tasks || []).forEach(t => {
    const card = $(`.task-edit[data-id="${t.id}"]`);
    if (!card) return;
    const box = $('[data-badges]', card);
    if (box) box.innerHTML = taskBadgesHtml(t);
  });
}

/* ---------- 保存（串行队列，避免并发覆盖） ---------- */
let saveChain = Promise.resolve();

function collectPayload() {
  const job = state.job;
  return JSON.parse(JSON.stringify({
    date: job.date,
    parentNotes: job.parentNotes || [],
    pending: job.pending || [],
    tasks: job.tasks || [],
    images: job.images || [],
    imageMode: job.imageMode || 'follow',
  }));
}

function markDirty() {
  if (!state.job) return;
  state.dirty = true;
  setSaveStatus('未保存…');
  clearTimeout(state.saveTimer);
  state.saveTimer = setTimeout(() => { saveJob().catch(() => {}); }, 900);
}

function saveJob() {
  if (!state.job) return Promise.resolve(null);
  clearTimeout(state.saveTimer);
  const jobId = state.job.id;
  const payload = collectPayload();
  state.dirty = false;
  setSaveStatus('保存中…');
  const p = saveChain.catch(() => {}).then(async () => {
    try {
      const saved = await api(`/api/jobs/${encodeURIComponent(jobId)}`, { method: 'PUT', body: payload });
      if (state.job && state.job.id === jobId) {
        state.job = saved;
        updateBadgesFromSaved();
        if (!state.dirty) setSaveStatus('已保存 ' + timeNow());
      }
      return saved;
    } catch (e) {
      state.dirty = true;
      setSaveStatus('保存失败：' + (e.message || ''), true);
      showToast('保存失败：' + e.message, 'error');
      throw e;
    }
  });
  saveChain = p.catch(() => {});
  return p;
}

/* ---------- 任务编辑事件 ---------- */
function handleTaskField(e) {
  const card = e.target.closest('.task-edit');
  if (!card) return;
  const field = e.target.dataset.field;
  if (!field) return;
  const task = state.job.tasks.find(t => t.id === card.dataset.id);
  if (!task) return;
  if (field === 'steps') {
    task.steps = e.target.value.split('\n').map(s => s.trim()).filter(Boolean);
  } else {
    task[field] = e.target.value;
  }
  markDirty();
}

function handleTaskClick(e) {
  const btn = e.target.closest('[data-op]');
  if (!btn) return;
  const card = btn.closest('.task-edit');
  if (!card) return;
  const idx = state.job.tasks.findIndex(t => t.id === card.dataset.id);
  if (idx < 0) return;
  const task = state.job.tasks[idx];
  const op = btn.dataset.op;

  if (op === 'uncertain') {
    task.uncertain.splice(Number(btn.dataset.idx), 1);
    updateBadgesFromSaved();
    markDirty();
  } else if (op === 'up' && idx > 0) {
    [state.job.tasks[idx - 1], state.job.tasks[idx]] = [state.job.tasks[idx], state.job.tasks[idx - 1]];
    afterStructureChange();
  } else if (op === 'down' && idx < state.job.tasks.length - 1) {
    [state.job.tasks[idx + 1], state.job.tasks[idx]] = [state.job.tasks[idx], state.job.tasks[idx + 1]];
    afterStructureChange();
  } else if (op === 'del') {
    const doDelete = () => {
      state.job.tasks.splice(idx, 1);
      (state.job.images || []).forEach(im => { if (im.taskId === task.id) im.taskId = null; });
      afterStructureChange();
    };
    if (task.instruction || task.originalText) {
      if (!window.confirm(`确定删除第 ${idx + 1} 项任务吗？`)) return;
    }
    doDelete();
  }
}

function afterStructureChange() {
  renderTaskList();
  renderImageList();
  markDirty();
}

function addTask() {
  const used = new Set(state.job.tasks.map(t => t.id));
  let n = state.job.tasks.length + 1;
  while (used.has('t' + n)) n++;
  state.job.tasks.push({
    id: 't' + n, category: '', icon: 'read', instruction: '', steps: [], materials: '', criteria: '',
    needParent: '', originalText: '', uncertain: [], issues: [],
  });
  afterStructureChange();
}

/* ---------- 图片面板 ---------- */
function imageUrl(img) {
  return withCode(`/api/jobs/${encodeURIComponent(state.job.id)}/image/${encodeURIComponent(img.id)}`);
}

function renderImageList() {
  const box = $('#image-list');
  const job = state.job;
  if (!job.images || !job.images.length) {
    box.innerHTML = '<p class="muted small" style="margin:8px 0 0">这次作业没有上传图片。</p>';
    return;
  }
  const tasks = job.tasks || [];
  box.innerHTML = job.images.map((img, idx) => {
    const taskOpts = tasks.map((t, i) =>
      `<option value="${t.id}" ${img.taskId === t.id ? 'selected' : ''}>第${i + 1}项：${esc(truncate(t.instruction || '（未填）', 10))}</option>`).join('');
    return `
    <div class="img-card ${img.level === 'none' ? 'off' : ''}" data-img="${esc(img.id)}">
      <canvas class="img-thumb" width="172" height="172" data-thumb="${esc(img.id)}"></canvas>
      <div class="img-info">
        <div class="img-title">图${idx + 1}</div>
        <div class="level-btns">
          ${['none', 'thumbnail', 'clear'].map(lv =>
            `<button class="seg ${img.level === lv ? 'active' : ''}" data-op="level" data-level="${lv}">${LEVEL_NAMES[lv]}</button>`).join('')}
        </div>
        <div class="img-row">
          <label>对应任务 <select data-op="bind">
            <option value="" ${!img.taskId ? 'selected' : ''}>不绑定</option>${taskOpts}
          </select></label>
          <button class="btn tiny" data-op="crop">调整裁剪</button>
        </div>
      </div>
    </div>`;
  }).join('');
  job.images.forEach(img => {
    const cv = box.querySelector(`canvas[data-thumb="${img.id}"]`);
    if (cv) drawCropThumb(cv, img);
  });
}

function drawCropThumb(canvas, img) {
  const im = new Image();
  im.onload = () => {
    const ctx = canvas.getContext('2d');
    const W = canvas.width, H = canvas.height;
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, W, H);
    const c = img.crop || { x: 0, y: 0, w: 1, h: 1 };
    const sx = c.x * im.naturalWidth;
    const sy = c.y * im.naturalHeight;
    const sw = Math.max(1, c.w * im.naturalWidth);
    const sh = Math.max(1, c.h * im.naturalHeight);
    const scale = Math.min((W - 8) / sw, (H - 8) / sh);
    const dw = sw * scale;
    const dh = sh * scale;
    ctx.drawImage(im, sx, sy, sw, sh, (W - dw) / 2, (H - dh) / 2, dw, dh);
  };
  im.src = imageUrl(img);
}

function handleImageClick(e) {
  const btn = e.target.closest('[data-op]');
  if (!btn) return;
  if (btn.dataset.op === 'crop') {
    const card = btn.closest('.img-card');
    const img = state.job.images.find(x => x.id === card.dataset.img);
    if (img) openCropModal(img);
    return;
  }
  if (btn.dataset.op === 'level') {
    const card = btn.closest('.img-card');
    const img = state.job.images.find(x => x.id === card.dataset.img);
    if (!img) return;
    const level = btn.dataset.level;
    img.level = level;
    if (level !== 'none' && !img.taskId && state.job.tasks.length) {
      img.taskId = state.job.tasks[0].id;
    }
    renderImageList();
    markDirty();
    return;
  }
}

function handleImageChange(e) {
  const op = e.target.dataset.op;
  if (op !== 'bind') return;
  const card = e.target.closest('.img-card');
  const img = state.job.images.find(x => x.id === card.dataset.img);
  if (!img) return;
  img.taskId = e.target.value || null;
  markDirty();
}

/* ---------- 裁剪弹窗 ---------- */
function openCropModal(img) {
  state.crop = {
    img,
    crop: JSON.parse(JSON.stringify(img.crop || { x: 0, y: 0, w: 1, h: 1 })),
  };
  const imgEl = $('#crop-img');
  imgEl.onload = () => drawCropRect();
  imgEl.src = imageUrl(img) + (imageUrl(img).includes('?') ? '&' : '?') + '_=' + Date.now();
  drawCropRect();
  openModal('modal-crop');
}

function drawCropRect() {
  if (!state.crop) return;
  const c = state.crop.crop;
  const rect = $('#crop-rect');
  rect.style.left = (c.x * 100) + '%';
  rect.style.top = (c.y * 100) + '%';
  rect.style.width = (c.w * 100) + '%';
  rect.style.height = (c.h * 100) + '%';
}

function bindCropDrag() {
  const rect = $('#crop-rect');
  const wrap = $('#crop-wrap');

  const getCrop = () => state.crop && state.crop.crop;

  rect.addEventListener('pointerdown', e => {
    if (!state.crop) return;
    const handle = e.target.dataset.h || 'move';
    const box = wrap.getBoundingClientRect();
    state.cropDrag = {
      handle,
      startX: e.clientX,
      startY: e.clientY,
      boxW: box.width || 1,
      boxH: box.height || 1,
      origin: { ...getCrop() },
    };
    try { rect.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }
    e.preventDefault();
  });

  rect.addEventListener('pointermove', e => {
    const d = state.cropDrag;
    if (!d || !state.crop) return;
    const dx = (e.clientX - d.startX) / d.boxW;
    const dy = (e.clientY - d.startY) / d.boxH;
    const o = d.origin;
    const min = 0.05;
    let x = o.x, y = o.y, w = o.w, h = o.h;
    if (d.handle === 'move') {
      x = Math.min(1 - w, Math.max(0, o.x + dx));
      y = Math.min(1 - h, Math.max(0, o.y + dy));
    } else {
      let x2 = o.x + o.w;
      let y2 = o.y + o.h;
      if (d.handle.includes('w')) x = Math.min(x2 - min, Math.max(0, o.x + dx));
      if (d.handle.includes('e')) x2 = Math.max(x + min, Math.min(1, o.x + o.w + dx));
      if (d.handle.includes('n')) y = Math.min(y2 - min, Math.max(0, o.y + dy));
      if (d.handle.includes('s')) y2 = Math.max(y + min, Math.min(1, o.y + o.h + dy));
      w = x2 - x;
      h = y2 - y;
    }
    state.crop.crop = { x, y, w, h };
    drawCropRect();
  });

  const endDrag = e => {
    if (!state.cropDrag) return;
    state.cropDrag = null;
    try { rect.releasePointerCapture(e.pointerId); } catch (err) { /* ignore */ }
  };
  rect.addEventListener('pointerup', endDrag);
  rect.addEventListener('pointercancel', endDrag);
}

function saveCrop() {
  if (!state.crop || !state.job) return;
  const c = state.crop.crop;
  const round = v => Math.round(v * 10000) / 10000;
  const target = state.job.images.find(x => x.id === state.crop.img.id);
  if (target) target.crop = { x: round(c.x), y: round(c.y), w: round(c.w), h: round(c.h) };
  closeModal('modal-crop');
  renderImageList();
  markDirty();
}

/* ---------- 预览与导出 ---------- */
async function openPreview() {
  if (!state.job) return;
  try {
    await saveJob();
  } catch (e) {
    return;
  }
  $('#preview-frame').src = withCode(`/api/jobs/${encodeURIComponent(state.job.id)}/preview?t=${Date.now()}`);
  openModal('modal-preview');
}

async function exportPdf() {
  if (!state.job) return;
  try {
    await saveJob();
  } catch (e) {
    return;
  }
  closeModal('modal-preview');
  setOverlay(true, '正在排版并生成 PDF，请稍等…');
  try {
    const r = await api(`/api/jobs/${encodeURIComponent(state.job.id)}/export`, { method: 'POST' });
    showExportModal(r);
  } catch (e) {
    showToast(e.message || '导出失败，请重试', 'error', 5000);
  } finally {
    setOverlay(false);
  }
}

// 生成或从历史打开后直接出 PDF，不需要进入校对页
async function exportJobAndShow(job) {
  if (!job) return;
  state.job = job;
  state.dirty = false;
  setOverlay(true, '正在生成 PDF，请稍等…');
  try {
    const r = await api(`/api/jobs/${encodeURIComponent(job.id)}/export`, { method: 'POST' });
    showExportModal(r);
  } catch (e) {
    showToast(e.message || '生成 PDF 失败，请重试', 'error', 5000);
  } finally {
    setOverlay(false);
  }
}

const ROLE_LABELS = {
  worksheet_blank: '空白练习卷',
  reference_table: '参考表',
  example_photo: '示例照片',
  decorative: '装饰图',
};
// 决策简化为“打 / 不打”：打 = 该图独占一个附页；不打 = 纸质版已发，清单里只留文字指认
function decisionPrinted(d) {
  return d === 'full_page' || d === 'thumbnail_inline';
}
function decisionFromPrinted(printed) {
  return printed ? 'full_page' : 'text_anchor_only';
}

function renderPlanTable(plan) {
  const box = $('#export-plan');
  if (!plan || !plan.length) {
    box.innerHTML = '';
    return;
  }
  box.innerHTML = `
    <div class="export-plan-title">图片决策表 <span class="muted">（每张图独占一页附页；纸质版已发的选“不打”）</span></div>
    ${plan.map(p => {
      const printed = decisionPrinted(p.decision);
      return `
      <div class="plan-row" data-img="${esc(p.id)}">
        <img src="${esc(withCode(p.thumbUrl))}" alt="">
        <div class="p-main">
          <input class="p-cap" data-plan-field="caption" value="${esc(p.caption || '')}" placeholder="图片用途说明（孩子能执行的句子）">
          <input class="p-items" data-plan-field="items" value="${esc(p.itemsSpec || '')}" placeholder="覆盖第几项（如 2 或 1-3，可留空）">
        </div>
        <span class="p-role">${ROLE_LABELS[p.imageRole] || '参考表'}${p.taskNo ? ` · 第${p.taskNo}个作业` : ''}${p.sourceQuote && p.quoteValid === false ? ' ⚠引文不符' : ''}</span>
        <input type="hidden" data-plan-field="decision" value="${decisionFromPrinted(printed)}">
        <button type="button" class="toggle-print ${printed ? 'on' : ''}" data-print="${printed ? '1' : '0'}">${printed ? '打（附页）' : '不打'}</button>
      </div>`;
    }).join('')}`;
  box.hidden = false;
}

// 任务修正区：把“缺少/待确认”变成可直接修改的入口，改完随决策表一起应用
function renderFixTable() {
  const box = $('#export-fix');
  const job = state.job;
  if (!job || !job.tasks) { box.innerHTML = ''; return; }
  const rows = (job.tasks || [])
    .map((t, i) => ({ t, no: i + 1 }))
    .filter(({ t }) => (t.issues && t.issues.length) || (t.uncertain && t.uncertain.length));
  if (!rows.length) {
    box.innerHTML = '';
    return;
  }
  box.innerHTML = `
    <div class="export-fix-title">需要处理的任务 <span class="muted">（改正后点下方按钮重新导出；✓ 表示已确认、不再提示）</span></div>
    ${rows.map(({ t, no }) => `
      <div class="fix-row" data-task="${esc(t.id)}">
        <div class="fix-head">
          <span>第${no}项</span>
          ${t.issues && t.issues.length ? `<span class="tag-chip danger">缺少：${esc(t.issues.join('、'))}</span>` : ''}
        </div>
        <input class="f-inst" data-fix="instruction" value="${esc(t.instruction || '')}" placeholder="任务说明">
        <textarea class="f-steps" data-fix="steps" rows="${Math.max(2, Math.min(5, (t.steps || []).length + 1))}" placeholder="子项（每行一条，没有就留空）">${esc((t.steps || []).join('\n'))}</textarea>
        ${t.uncertain && t.uncertain.length ? `
          <div class="fix-unc-wrap">
            ${t.uncertain.map((u, ui) => `
              <span class="fix-unc" data-text="${esc(u)}">${esc(u)}<button type="button" data-dismiss="${ui}" title="已确认，不再提示">✓</button></span>`).join('')}
          </div>` : ''}
        <div class="fix-hint">改文字请把老师原话里的遍数、单元、书名、方法词（贴/书空/盖住拼音…）补回来。</div>
      </div>`).join('')}`;
  box.hidden = false;
}

function collectFixChanges() {
  const rows = $$('#export-fix .fix-row');
  if (!rows.length || !state.job) return null;
  const tasks = JSON.parse(JSON.stringify(state.job.tasks || []));
  rows.forEach(row => {
    const t = tasks.find(x => x.id === row.dataset.task);
    if (!t) return;
    t.instruction = row.querySelector('[data-fix="instruction"]').value.trim();
    t.steps = row.querySelector('[data-fix="steps"]').value.split('\n').map(s => s.trim()).filter(Boolean);
    t.uncertain = $$('.fix-unc:not(.dismissed)', row).map(el => el.dataset.text);
  });
  return tasks;
}

function markExportDirty() {
  $('#btn-apply-plan').classList.remove('hidden');
  $('#export-open').classList.add('hidden');
  $('#export-download').classList.add('hidden');
}

function showExportModal(r) {
  const summary = $('#export-summary');
  summary.textContent = (r.pages === 1 ? '已生成单页 A4 任务单' : `已生成 ${r.pages} 页任务单`) + `（正文字号 ${r.fontPt}pt）`;
  const warns = r.warnings || [];
  $('#export-warnings').innerHTML = warns.length
    ? `<ul class="export-warnings">${warns.map(w => `<li>${esc(w)}</li>`).join('')}</ul>`
    : '';
  renderFixTable();
  renderPlanTable(r.plan);
  $('#export-open').href = withCode(r.pdfUrl);
  $('#export-download').href = withCode(r.downloadUrl);
  $('#export-open').classList.remove('hidden');
  $('#export-download').classList.remove('hidden');
  $('#btn-apply-plan').classList.add('hidden');
  openModal('modal-export');
}

// 决策表/任务修正有改动时显示「应用并重新导出」；第 2 轮执行是本地模板，不需要再调 AI
function watchExportChanges() {
  const planBox = $('#export-plan');
  planBox.addEventListener('click', e => {
    const btn = e.target.closest('.toggle-print');
    if (!btn) return;
    const row = btn.closest('.plan-row');
    const input = row.querySelector('[data-plan-field="decision"]');
    const printed = input.value !== 'text_anchor_only';
    input.value = decisionFromPrinted(!printed);
    btn.dataset.print = !printed ? '1' : '0';
    btn.classList.toggle('on', !printed);
    btn.textContent = !printed ? '打（附页）' : '不打';
    row.dispatchEvent(new Event('change', { bubbles: true }));
  });
  planBox.addEventListener('change', () => {
    markExportDirty();
    planBox.querySelectorAll('.plan-row').forEach(row => {
      const sel = row.querySelector('input[data-plan-field="decision"]');
      const cap = row.querySelector('[data-plan-field="caption"]');
      const items = row.querySelector('[data-plan-field="items"]');
      const orig = row.dataset.orig || '';
      const origSel = row.dataset.origDecision || '';
      const origItems = row.dataset.origItems || '';
      if ((cap && cap.value.trim() !== orig) || (sel && sel.value !== origSel) || (items && items.value.trim() !== origItems)) {
        row.classList.add('is-changed');
      } else {
        row.classList.remove('is-changed');
      }
    });
  });
  planBox.addEventListener('focusin', e => {
    if (e.target.matches('[data-plan-field="caption"]') || e.target.matches('[data-plan-field="items"]')) {
      const row = e.target.closest('.plan-row');
      row.dataset.orig = row.querySelector('[data-plan-field="caption"]').value.trim();
      row.dataset.origDecision = row.querySelector('input[data-plan-field="decision"]').value;
      row.dataset.origItems = row.querySelector('[data-plan-field="items"]').value.trim();
    }
  });

  const fixBox = $('#export-fix');
  fixBox.addEventListener('input', markExportDirty);
  fixBox.addEventListener('change', markExportDirty);
  fixBox.addEventListener('click', e => {
    const btn = e.target.closest('[data-dismiss]');
    if (!btn) return;
    const chip = btn.closest('.fix-unc');
    if (chip) {
      chip.classList.add('dismissed');
      markExportDirty();
    }
  });
}

async function applyPlanAndReexport() {
  const btn = $('#btn-apply-plan');
  const jobId = state.job && state.job.id;
  if (!jobId) return;
  btn.disabled = true;
  setOverlay(true, '正在按修改重新排版…');
  try {
    const rows = $$('#export-plan .plan-row');
    const body = {};
    if (rows.length) {
      body.images = rows.map(row => ({
        id: row.dataset.img,
        decision: row.querySelector('[data-plan-field="decision"]').value,
        caption: row.querySelector('[data-plan-field="caption"]').value.trim(),
        itemsSpec: (row.querySelector('[data-plan-field="items"]') || {}).value ? row.querySelector('[data-plan-field="items"]').value.trim() : undefined,
      }));
    }
    const tasks = collectFixChanges();
    if (tasks) body.tasks = tasks;
    const saved = await api(`/api/jobs/${encodeURIComponent(jobId)}`, { method: 'PUT', body });
    if (state.job && state.job.id === jobId) {
      state.job = saved;
      state.dirty = false;
    }
    const r = await api(`/api/jobs/${encodeURIComponent(jobId)}/export`, { method: 'POST' });
    showExportModal(r);
    showToast('已按修改重新导出');
  } catch (e) {
    showToast(e.message || '重新导出失败，请重试', 'error', 5000);
  } finally {
    btn.disabled = false;
    setOverlay(false);
  }
}

/* ---------- 历史 ---------- */
async function loadHistory() {
  const box = $('#history-list');
  box.innerHTML = '<p class="muted">加载中…</p>';
  try {
    const { jobs } = await api('/api/jobs');
    if (!jobs.length) {
      box.innerHTML = '<p class="muted">还没有保存过任务单。</p>';
      return;
    }
    box.innerHTML = jobs.map(j => {
      const when = new Date(j.updatedAt);
      const label = isNaN(when) ? '' : `${when.getMonth() + 1}月${when.getDate()}日 ${String(when.getHours()).padStart(2, '0')}:${String(when.getMinutes()).padStart(2, '0')}`;
      return `
      <div class="history-row" data-id="${esc(j.id)}">
        <div class="history-main">
          <div class="history-date">${esc(j.date)} · ${j.taskCount} 项任务</div>
          <div class="history-sub">${esc(j.previewText || '')} ${label ? '· 更新于 ' + label : ''}</div>
        </div>
        <div class="history-ops">
          <button class="btn small primary" data-hop="open">打开</button>
          <button class="btn small" data-hop="copy">复制</button>
          <button class="btn small ghost" data-hop="del">删除</button>
        </div>
      </div>`;
    }).join('');
  } catch (e) {
    box.innerHTML = `<p class="muted">加载失败：${esc(e.message)}</p>`;
  }
}

async function handleHistoryClick(e) {
  const btn = e.target.closest('[data-hop]');
  if (!btn) return;
  const row = btn.closest('.history-row');
  const id = row.dataset.id;
  const op = btn.dataset.hop;
  if (op === 'open') {
    try {
      const job = await api(`/api/jobs/${encodeURIComponent(id)}`);
      await exportJobAndShow(job);
    } catch (err) {
      showToast(err.message, 'error');
    }
  } else if (op === 'copy') {
    try {
      const job = await api(`/api/jobs/${encodeURIComponent(id)}/copy`, { method: 'POST' });
      await exportJobAndShow(job);
      showToast('已复制并生成 PDF');
    } catch (err) {
      showToast(err.message, 'error');
    }
  } else if (op === 'del') {
    if (!window.confirm('确定删除这份任务单吗？删除后无法恢复。')) return;
    try {
      await api(`/api/jobs/${encodeURIComponent(id)}`, { method: 'DELETE' });
      loadHistory();
      showToast('已删除');
    } catch (err) {
      showToast(err.message, 'error');
    }
  }
}

/* ---------- 事件绑定与初始化 ---------- */
// 从文件选择器/拖拽插入图片（手机上点“＋ 选择图片”走这里）
async function insertImageFileList(fileList) {
  const ed = $('#input-editor');
  ed.focus();
  let caret = getEditorCaretRange();
  let inserted = 0;
  for (const f of fileList) {
    if (state.editorImages.length >= 10) { showToast('一次最多 10 张图片', 'error'); break; }
    if (!f.type || !f.type.startsWith('image/')) continue;
    try {
      let dataUrl = await fileToDataUrl(f);
      dataUrl = await maybeCompress(dataUrl, f);
      caret = editorInsertImage(f.name || '图片', dataUrl, caret);
      inserted++;
    } catch (err) { /* 单张失败忽略 */ }
  }
  if (inserted) {
    hideOriginHint();
    showToast(`已把 ${inserted} 张图片插入原文中`);
  }
}

function bindEvents() {
  // 顶栏
  $('#brand-home').addEventListener('click', () => setView('input'));
  $$('.nav-btn[data-nav]').forEach(b => b.addEventListener('click', () => setView(b.dataset.nav)));
  $('#btn-open-settings').addEventListener('click', openSettings);
  $('#banner-open-settings').addEventListener('click', openSettings);

  // 设置弹窗
  $('#btn-save-settings').addEventListener('click', saveSettings);
  $('#btn-test-settings').addEventListener('click', testSettings);

  // 弹窗只通过弹窗内的关闭按钮（× / 取消 / 关闭 / 功能按钮）关闭，
  // 点击弹窗以外的区域、按 Esc 都不关闭，避免误触丢掉填写内容
  $$('[data-close]').forEach(b => b.addEventListener('click', () => closeModal(b.dataset.close)));

  // 新建：图文混排的“老师原文”编辑区
  const editor = $('#input-editor');
  editor.addEventListener('paste', handleEditorPaste);
  editor.addEventListener('input', () => {
    if (!editor.querySelector('.editor-img') && editor.textContent.replace(/\u200B/g, '').trim() === '') {
      if (editor.innerHTML.replace(/<br\s*\/?>/gi, '') === '') editor.innerHTML = '';
    }
  });
  editor.addEventListener('click', e => {
    const btn = e.target.closest('.editor-img .rm');
    if (!btn) return;
    const wrap = btn.closest('.editor-img');
    if (!wrap) return;
    const id = wrap.dataset.edId;
    state.editorImages = state.editorImages.filter(im => im.id !== id);
    wrap.remove();
    editor.focus();
  });
  editor.addEventListener('dragover', e => {
    if (e.dataTransfer && Array.from(e.dataTransfer.types || []).includes('Files')) e.preventDefault();
  });
  editor.addEventListener('drop', async e => {
    const files = e.dataTransfer && e.dataTransfer.files
      ? Array.from(e.dataTransfer.files).filter(f => f.type && f.type.startsWith('image/'))
      : [];
    if (!files.length) return;
    e.preventDefault();
    let caret = getEditorCaretRange();
    let inserted = 0;
    for (const f of files) {
      if (state.editorImages.length >= 10) { showToast('一次最多 10 张图片', 'error'); break; }
      try {
        let dataUrl = await fileToDataUrl(f);
        dataUrl = await maybeCompress(dataUrl, f);
        caret = editorInsertImage(f.name || '图片', dataUrl, caret);
        inserted++;
      } catch (err) {
        showToast('有一张图片读取失败', 'error');
      }
    }
    if (inserted) {
      hideOriginHint();
      showToast(`已把 ${inserted} 张图片插入原文中`);
    }
  });
  $('#btn-read-clipboard').addEventListener('click', readClipboardIntoEditor);
  $('#btn-rewrite').addEventListener('click', rewriteEditorText);
  $('#btn-undo-rewrite').addEventListener('click', undoRewrite);
  $('#btn-pick-images').addEventListener('click', () => $('#input-image-files').click());
  $('#input-image-files').addEventListener('change', async e => {
    const files = Array.from(e.target.files || []);
    e.target.value = '';
    await insertImageFileList(files);
  });
  $('#btn-apply-plan').addEventListener('click', applyPlanAndReexport);
  watchExportChanges();
  $('#btn-generate').addEventListener('click', generateDraft);

  // 校对顶栏
  $('#btn-back-input').addEventListener('click', () => setView('input'));
  $('#review-date').addEventListener('change', e => {
    if (!state.job) return;
    state.job.date = e.target.value || todayStr();
    markDirty();
  });
  $('#btn-preview').addEventListener('click', openPreview);
  $('#btn-export').addEventListener('click', exportPdf);
  $('#btn-preview-export').addEventListener('click', exportPdf);
  $('#btn-add-task').addEventListener('click', addTask);

  // 任务列表
  const taskList = $('#task-list');
  taskList.addEventListener('input', handleTaskField);
  taskList.addEventListener('change', handleTaskField);
  taskList.addEventListener('click', handleTaskClick);

  // 温馨提示
  $('#review-parent-notes').addEventListener('input', e => {
    if (!state.job) return;
    state.job.parentNotes = e.target.value.split('\n');
    markDirty();
  });

  // 图片面板
  $('#image-list').addEventListener('click', handleImageClick);
  $('#image-list').addEventListener('change', handleImageChange);
  $('#image-mode-switch').addEventListener('change', e => {
    if (!state.job || e.target.name !== 'imageMode') return;
    state.job.imageMode = e.target.value;
    markDirty();
  });

  // 裁剪
  bindCropDrag();
  $('#btn-crop-reset').addEventListener('click', () => {
    if (!state.crop) return;
    state.crop.crop = { x: 0, y: 0, w: 1, h: 1 };
    drawCropRect();
  });
  $('#btn-crop-save').addEventListener('click', saveCrop);

  // 历史
  $('#history-list').addEventListener('click', handleHistoryClick);
}

async function init() {
  $('#input-date').value = todayStr();
  bindEvents();
  setView('input');
  try {
    await loadSettings();
  } catch (e) {
    showToast('加载设置失败：' + e.message, 'error');
  }
  // 支持 ?job=xxx 直接打开某份任务单并生成 PDF
  const jobId = new URLSearchParams(window.location.search).get('job');
  if (jobId) {
    try {
      const job = await api(`/api/jobs/${encodeURIComponent(jobId)}`);
      await exportJobAndShow(job);
    } catch (e) {
      showToast('打开任务单失败：' + e.message, 'error');
    }
  }
}

document.addEventListener('DOMContentLoaded', init);
