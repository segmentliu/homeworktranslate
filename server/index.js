'use strict';

const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');
const { fileURLToPath } = require('url');
const sharp = require('sharp');
const store = require('./lib/store');
const ai = require('./lib/ai');
const { bindImagesByPosition, stripMarkers } = require('./lib/bindimages');
const pdf = require('./lib/pdf');
const { attachIssues } = require('./lib/rulecheck');
const bot = require('./lib/dingtalk-bot');

function loadDotEnv() {
  try {
    const file = path.join(__dirname, '..', '.env');
    if (!fs.existsSync(file)) return;
    for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
      const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/.exec(line);
      if (!m || line.trim().startsWith('#')) continue;
      const val = m[2].replace(/^['"]|['"]$/g, '');
      if (process.env[m[1]] === undefined) process.env[m[1]] = val;
    }
  } catch (e) { /* ignore */ }
}
loadDotEnv();

const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const MAX_BODY = 60 * 1024 * 1024;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
};

const ICON_SET = new Set(['read', 'write', 'recite', 'dictation', 'preview', 'reading', 'stick', 'parent']);
const LEVEL_SET = new Set(['none', 'thumbnail', 'clear']);
const ROLE_SET = new Set(['point', 'reference', 'none']);

function httpError(status, message, code = '') {
  const e = new Error(message);
  e.status = status;
  if (code) e.code = code;
  return e;
}

function cleanStr(v, max = 400) {
  if (v == null) return '';
  return String(v).replace(/\r\n/g, '\n').trim().slice(0, max);
}

function todayLocal() {
  const d = new Date();
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function readBody(req, limit = MAX_BODY) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', chunk => {
      size += chunk.length;
      if (size > limit) {
        reject(httpError(413, '上传内容太大，请减少图片数量或压缩后再试'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function readJson(req) {
  const buf = await readBody(req);
  if (!buf.length) return {};
  try {
    return JSON.parse(buf.toString('utf8'));
  } catch (e) {
    throw httpError(400, '请求内容不是合法的 JSON');
  }
}

function authorized(req, url) {
  const expected = process.env.ACCESS_CODE;
  if (!expected) return true;
  const got = req.headers['x-access-code'] || url.searchParams.get('code');
  return got === expected;
}

function clampCrop(crop) {
  return ai.clampCrop(crop);
}

function sanitizeTasks(list) {
  const out = [];
  const used = new Set();
  let auto = 1;
  (Array.isArray(list) ? list : []).forEach(raw => {
    if (!raw || typeof raw !== 'object') return;
    let id = typeof raw.id === 'string' && /^t[0-9a-zA-Z_-]{1,20}$/.test(raw.id) ? raw.id : '';
    if (!id || used.has(id)) {
      while (used.has(`t${auto}`)) auto++;
      id = `t${auto}`;
      auto++;
    }
    used.add(id);
    out.push({
      id,
      category: cleanStr(raw.category, 24),
      icon: ICON_SET.has(raw.icon) ? raw.icon : 'read',
      instruction: cleanStr(raw.instruction, 240),
      steps: Array.isArray(raw.steps)
        ? raw.steps.map(s => (typeof s === 'string' ? cleanStr(s, 240) : cleanStr((s && (s.instruction || s.text || s.title)) || '', 240))).filter(Boolean).slice(0, 12)
        : [],
      materials: cleanStr(raw.materials, 160),
      criteria: cleanStr(raw.criteria, 240),
      needParent: cleanStr(raw.needParent, 120),
      originalText: cleanStr(raw.originalText, 400),
      uncertain: Array.isArray(raw.uncertain) ? raw.uncertain.map(s => cleanStr(s, 160)).filter(Boolean) : [],
      issues: [],
    });
  });
  return out;
}

const DECISION_SET = new Set(ai.PRINT_DECISIONS);

  // 家长在导出弹窗里批准/修改决策表：只允许改 decision、caption、taskId、itemsSpec（覆盖项范围）
  function sanitizeImages(existingImages, incoming, taskIds) {
    const list = Array.isArray(incoming) ? incoming : [];
    const legacyDecision = (im) => {
      if (im.decision) return im.decision;
      // 兼容旧数据里的 level 字段
      if (im.level === 'none') return 'omit';
      return 'thumbnail_inline';
    };
    return (existingImages || []).map((img) => {
      const next = list.find(x => x && x.id === img.id) || {};
      const decision = DECISION_SET.has(next.decision) ? next.decision : legacyDecision(img);
      let taskId = next.taskId === undefined ? img.taskId : next.taskId;
      if (!taskIds.has(taskId)) taskId = null;
      const caption = next.caption === undefined ? (img.caption || '') : cleanStr(next.caption, 120);
      const itemsSpec = next.itemsSpec === undefined ? (img.itemsSpec || '') : ai.cleanItemsSpec(next.itemsSpec);
      return {
        ...img,
        decision,
        taskId: taskId || null,
        caption,
        itemsSpec,
      };
    });
  }

// 生成任务单核心流程：网页版“老师原文”与钉钉机器人转发共用
// text 可含 [图片n] 占位（按位置插图）；imageItems: [{ name, dataUrl }]
async function createJobCore({ text, imageItems = [], date }) {
  text = cleanStr(text, 6000);
  const rawImages = Array.isArray(imageItems) ? imageItems.slice(0, 10) : [];
  if (!text && !rawImages.length) throw httpError(400, '请先把老师发的作业内容粘贴到“老师原文”里');
  const settings = store.readSettings();
  if (!settings.baseUrl || !settings.apiKey) {
    throw httpError(400, '还没有配置模型 API Key，请先点右上角“设置”填写模型接口和 Key。', 'NO_AI_CONFIG');
  }
  date = /^\d{4}-\d{2}-\d{2}$/.test(String(date || '')) ? date : todayLocal();
  const jobId = store.newJobId(date);
  const saved = [];
  try {
    for (let i = 0; i < rawImages.length; i++) {
      const item = rawImages[i] || {};
      const img = await store.saveUploadedImage(jobId, i, item.dataUrl, cleanStr(item.name, 120));
      saved.push(img);
    }
    // 先规划后执行：第 1 轮 AI 只出内容拆解 + 逐图枚举决策表（图片重新传给模型判定），
    // 页面由本地模板按批准后的决策渲染，AI 不直接排版
    const aiText = text.replace(/\[\[IMG(\d+)\]\]/g, '[图片$1]');
    const aiImages = [];
    for (const img of saved) {
      const file = store.imageAbsolutePath({ id: jobId }, img);
      const dataUrl = await store.makeAiImage(file);
      aiImages.push({ id: img.id, dataUrl, originalName: img.originalName });
    }
    const draft = await ai.generateDraft({ settings, text: aiText, dateStr: date, images: aiImages });
    const tasks = draft.tasks;
    const taskIds = new Set(tasks.map(t => t.id));
    // 位置绑定兜底：AI 决策缺 attach_to_task 时用原文位置；stepIndex 始终按原文位置推
    const posBindings = bindImagesByPosition(stripMarkers(text), saved.length, tasks);
    const aiMap = new Map(draft.images.map(b => [b.imageId, b]));
    const images = saved.map((img, idx) => {
      const aiB = aiMap.get(img.id) || {};
      const pos = posBindings[idx] || { taskId: null, stepIndex: -1 };
      const taskId = (aiB.taskId && taskIds.has(aiB.taskId)) ? aiB.taskId : pos.taskId;
      const stepIndex = (pos.taskId && pos.taskId === taskId) ? pos.stepIndex : -1;
      return {
        id: img.id,
        filename: img.filename,
        originalName: img.originalName,
        width: img.width,
        height: img.height,
        imageRole: aiB.imageRole || 'reference_table',
        decision: aiB.decision || 'thumbnail_inline',
        taskId,
        stepIndex,
        itemsSpec: aiB.itemsSpec || '',
        crop: { x: 0, y: 0, w: 1, h: 1 },
        sourceQuote: aiB.sourceQuote || '',
        quoteValid: aiB.quoteValid === undefined ? null : aiB.quoteValid,
        caption: cleanStr(aiB.caption, 120),
        aiReason: cleanStr(aiB.reason, 200),
      };
    });
    const job = {
      id: jobId,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      date,
      subject: '语文',
      rawText: stripMarkers(text) || '（作业内容见图片）',
      learned: draft.learned,
      parentNotes: draft.parentNotes,
      pending: draft.pending,
      tasks,
      images,
      meta: { model: draft.model, generatedAt: new Date().toISOString() },
    };
    attachIssues(job);
    store.saveJob(job);
    return job;
  } catch (e) {
    // 生成失败时清理已落盘的图片，避免留下半成品
    try { store.deleteJob(jobId); } catch (e2) { /* ignore */ }
    throw e;
  }
}

async function handleCreateJob(req, res) {
  const body = await readJson(req);
  const date = /^\d{4}-\d{2}-\d{2}$/.test(String(body.date || '')) ? body.date : todayLocal();
  const imageItems = Array.isArray(body.images)
    ? body.images.slice(0, 10).map(im => ({ name: im && im.name, dataUrl: im && im.dataUrl }))
    : [];
  const job = await createJobCore({ text: body.text, imageItems, date });
  sendJson(res, 201, job);
}

async function handleUpdateJob(req, res, id) {
  const existing = store.getJob(id);
  if (!existing) throw httpError(404, '没有找到这份任务单，可能已被删除');
  const body = await readJson(req);
  const job = { ...existing };
  if (typeof body.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(body.date)) job.date = body.date;
  if (Array.isArray(body.learned)) job.learned = body.learned.map(s => cleanStr(s, 300)).filter(Boolean);
  if (Array.isArray(body.parentNotes)) job.parentNotes = body.parentNotes.map(s => cleanStr(s, 300)).filter(Boolean);
  if (Array.isArray(body.pending)) job.pending = body.pending.map(s => cleanStr(s, 200)).filter(Boolean);
  if (body.imageMode === 'follow' || body.imageMode === 'pool') job.imageMode = body.imageMode;
  if (Array.isArray(body.tasks)) job.tasks = sanitizeTasks(body.tasks);
  const taskIds = new Set((job.tasks || []).map(t => t.id));
  if (Array.isArray(body.images)) {
    job.images = sanitizeImages(existing.images || [], body.images, taskIds);
  } else {
    job.images = (existing.images || []).map(im => (taskIds.has(im.taskId) ? im : { ...im, taskId: null }));
  }
  attachIssues(job);
  store.saveJob(job);
  sendJson(res, 200, job);
}

async function handleSettingsTest(req, res) {
  const body = await readJson(req);
  const saved = store.readSettings();
  const cfg = {
    baseUrl: cleanStr(body.baseUrl, 300) || saved.baseUrl,
    model: cleanStr(body.model, 100) || saved.model,
    apiKey: cleanStr(body.apiKey, 400) || saved.apiKey,
  };
  if (!cfg.baseUrl) throw httpError(400, '请填写模型接口地址（Base URL）');
  if (!cfg.apiKey) throw httpError(400, '请填写模型 API Key');
  try {
    const r = await ai.testConnection(cfg);
    sendJson(res, 200, { ok: true, message: `连接成功（${r.ms} ms）` });
  } catch (e) {
    sendJson(res, 200, { ok: false, message: e.message || '连接失败', detail: e.detail || '' });
  }
}

// 钉钉客户端会把聊天图片缓存在本机：
// %APPDATA%\DingTalk\<账号目录>\resource_cache\<md5前2位>\<md5(图片URL)>.<ext>
// 剪贴板里的图片 URL 需要钉钉登录态（直接请求返回 403 cookie_empty），
// 但图片本体通常已经在本地缓存里，可以按 URL 的 MD5 直接找到。
function findDingTalkCacheFile(url) {
  let u;
  try { u = new URL(url); } catch (e) { return null; }
  if (!/(^|\.)dingtalk\.com$/i.test(u.hostname)) return null;
  const hash = crypto.createHash('md5').update(url, 'utf8').digest('hex');
  const prefix = hash.slice(0, 2);
  const roots = [];
  if (process.env.APPDATA) roots.push(path.join(process.env.APPDATA, 'DingTalk'));
  if (process.env.LOCALAPPDATA) {
    roots.push(path.join(process.env.LOCALAPPDATA, 'DingTalk'));
    roots.push(path.join(process.env.LOCALAPPDATA, 'DingTalkCN'));
  }
  for (const root of roots) {
    if (!fs.existsSync(root)) continue;
    const cacheDirs = [path.join(root, 'resource_cache')];
    try {
      fs.readdirSync(root, { withFileTypes: true })
        .filter(d => d.isDirectory())
        .forEach(d => cacheDirs.push(path.join(root, d.name, 'resource_cache')));
    } catch (e) { /* ignore */ }
    for (const cacheDir of cacheDirs) {
      const bucket = path.join(cacheDir, prefix);
      if (!fs.existsSync(bucket)) continue;
      let files = [];
      try { files = fs.readdirSync(bucket); } catch (e) { continue; }
      const hit = files.find(f => f.toLowerCase().startsWith(hash));
      if (hit) return path.join(bucket, hit);
    }
  }
  return null;
}

function getDingTalkResourceCacheDirs() {
  const roots = [];
  if (process.env.APPDATA) roots.push(path.join(process.env.APPDATA, 'DingTalk'));
  if (process.env.LOCALAPPDATA) {
    roots.push(path.join(process.env.LOCALAPPDATA, 'DingTalk'));
    roots.push(path.join(process.env.LOCALAPPDATA, 'DingTalkCN'));
  }
  const dirs = [];
  for (const root of roots) {
    if (!fs.existsSync(root)) continue;
    dirs.push(path.join(root, 'resource_cache'));
    try {
      fs.readdirSync(root, { withFileTypes: true })
        .filter(d => d.isDirectory())
        .forEach(d => dirs.push(path.join(root, d.name, 'resource_cache')));
    } catch (e) { /* ignore */ }
  }
  return dirs.filter(d => fs.existsSync(d));
}

// 只读必要的文件头字节快速取图片宽高（避免对上百个缓存文件逐个跑 sharp）
function readImageSizeQuick(filePath) {
  let fd;
  try {
    fd = fs.openSync(filePath, 'r');
    const head = Buffer.alloc(32);
    const n = fs.readSync(fd, head, 0, 32, 0);
    if (n < 26) return null;
    if (head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4e && head[3] === 0x47) {
      return { width: head.readUInt32BE(16), height: head.readUInt32BE(20) };
    }
    if (head[0] === 0x47 && head[1] === 0x49 && head[2] === 0x46) {
      return { width: head.readUInt16LE(6), height: head.readUInt16LE(8) };
    }
    if (head[0] === 0x42 && head[1] === 0x4d) {
      return { width: Math.abs(head.readInt32LE(18)), height: Math.abs(head.readInt32LE(22)) };
    }
    if (n >= 30 && head.toString('ascii', 0, 4) === 'RIFF' && head.toString('ascii', 8, 12) === 'WEBP') {
      const fmt = head.toString('ascii', 12, 16);
      if (fmt === 'VP8X') {
        return {
          width: 1 + (head[24] | (head[25] << 8) | (head[26] << 16)),
          height: 1 + (head[27] | (head[28] << 8) | (head[29] << 16)),
        };
      }
      if (fmt === 'VP8 ') return { width: head.readUInt16LE(26) & 0x3fff, height: head.readUInt16LE(28) & 0x3fff };
      if (fmt === 'VP8L') {
        const bits = head.readUInt32LE(21);
        return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
      }
      return null;
    }
    if (head[0] === 0xff && head[1] === 0xd8) {
      // JPEG 的 EXIF/ICC 段可能很大，按段跳着读，不把整个头部读进内存
      const fileSize = fs.fstatSync(fd).size;
      const two = Buffer.alloc(4);
      const sof = Buffer.alloc(9);
      let pos = 2;
      for (let guard = 0; guard < 120 && pos + 2 <= fileSize; guard++) {
        if (fs.readSync(fd, two, 0, 2, pos) < 2) return null;
        if (two[0] !== 0xff) { pos++; continue; }
        const marker = two[1];
        if (marker === 0xff) { pos += 1; continue; }
        if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
          pos += 2;
          continue;
        }
        if (marker === 0xda) return null;
        if (fs.readSync(fd, two, 0, 2, pos + 2) < 2) return null;
        const len = two.readUInt16BE(0);
        if (len < 2) return null;
        if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
          if (fs.readSync(fd, sof, 0, 9, pos) < 9) return null;
          return { width: sof.readUInt16BE(7), height: sof.readUInt16BE(5) };
        }
        pos += 2 + len;
      }
      return null;
    }
  } catch (e) {
    return null;
  } finally {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch (e) { /* ignore */ } }
  }
  return null;
}

// 钉钉另一种复制格式里，HTML 的 <img src="@lQDP..."> 是短令牌而不是链接，
// 但会带 width/height；按尺寸在钉钉本地图片缓存里取最近的一张匹配图片。
// 缓存目录里有一千多个文件，扫描一次较慢，所以启动后后台建索引并缓存 5 分钟。
let dtCacheIndex = [];
let dtCacheIndexAt = 0;
let dtCacheBuilding = null;

function buildDingTalkCacheIndex() {
  const candidates = [];
  const cutoff = Date.now() - 90 * 24 * 3600 * 1000;
  for (const cacheDir of getDingTalkResourceCacheDirs()) {
    let buckets = [];
    try { buckets = fs.readdirSync(cacheDir); } catch (e) { continue; }
    for (const b of buckets) {
      const bucketPath = path.join(cacheDir, b);
      let names = [];
      try {
        if (!fs.statSync(bucketPath).isDirectory()) continue;
        names = fs.readdirSync(bucketPath);
      } catch (e) { continue; }
      for (const name of names) {
        if (!/\.(jpe?g|png|webp|bmp|gif)$/i.test(name)) continue;
        const p = path.join(bucketPath, name);
        try {
          const st = fs.statSync(p);
          if (st.size < 12000 || st.mtimeMs < cutoff) continue;
          candidates.push({ p, mtime: st.mtimeMs, w: 0, h: 0 });
        } catch (e) { /* ignore */ }
      }
    }
  }
  candidates.sort((a, b) => b.mtime - a.mtime);
  for (const c of candidates) {
    const s = readImageSizeQuick(c.p);
    if (s) { c.w = s.width; c.h = s.height; }
  }
  return candidates;
}

function ensureDingTalkCacheIndex(force) {
  const now = Date.now();
  if (!force && dtCacheIndex.length && now - dtCacheIndexAt < 5 * 60 * 1000) {
    return Promise.resolve(dtCacheIndex);
  }
  if (dtCacheBuilding) return dtCacheBuilding;
  dtCacheBuilding = new Promise(resolve => {
    setImmediate(() => {
      let list = [];
      try { list = buildDingTalkCacheIndex(); } catch (e) { list = []; }
      dtCacheIndex = list;
      dtCacheIndexAt = Date.now();
      dtCacheBuilding = null;
      resolve(list);
    });
  });
  return dtCacheBuilding;
}

async function findDingTalkCacheBySize(width, height) {
  if (!width || !height) return null;
  const match = (list) => list.find(c =>
    c.w && ((c.w === width && c.h === height) || (c.w === height && c.h === width)));
  let hit = match(await ensureDingTalkCacheIndex(false));
  if (!hit && Date.now() - dtCacheIndexAt > 15000) {
    hit = match(await ensureDingTalkCacheIndex(true));
  }
  return hit ? hit.p : null;
}

// 从钉钉等客户端复制图文时，剪贴板 HTML 里的图片常常是远端 URL 或本机缓存 file:// 路径，
// 浏览器跨域读不到；由本机服务端代为读取并转成 data URL 返回给前端插入原文。
async function resolveImageBuffer(src, wantW = 0, wantH = 0) {
  const MAX_BYTES = 20 * 1024 * 1024;
  let buf = null;

  if (src.startsWith('data:image/')) {
    const m = /^data:image\/[a-zA-Z0-9.+-]+;base64,(.+)$/s.exec(src);
    if (!m) throw httpError(400, '图片数据格式不正确');
    buf = Buffer.from(m[1], 'base64');
  } else if (/^https?:\/\//i.test(src)) {
    // 优先查钉钉本地缓存（整段复制粘贴时无需用户单独复制图片）
    const cached = findDingTalkCacheFile(src);
    if (cached) {
      try {
        if (fs.statSync(cached).size <= MAX_BYTES) buf = fs.readFileSync(cached);
      } catch (e) {
        buf = null;
      }
    }
    if (!buf) {
      // 防盗链：钉钉域名用钉钉 Referer；其他站点先带自身站点 Referer，再试不带
      let referers;
      try {
        const u = new URL(src);
        referers = /dingtalk/i.test(u.hostname)
          ? ['https://www.dingtalk.com/']
          : [`${u.protocol}//${u.host}/`, undefined];
      } catch (e) {
        referers = [undefined];
      }
      let lastErr = '';
      for (const ref of referers) {
        try {
          const headers = {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36',
            'Accept': 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
          };
          if (ref) headers['Referer'] = ref;
          const resp = await fetch(src, { redirect: 'follow', headers, signal: AbortSignal.timeout(20000) });
          if (resp.ok) {
            const ct = (resp.headers.get('content-type') || '').toLowerCase();
            if (ct && !ct.startsWith('image/') && !ct.includes('octet-stream')) {
              // 返回的不是图片（多半是登录页/防盗链提示页）
              lastErr = `站点返回的是 ${ct.split(';')[0]} 而不是图片（可能需要登录）`;
              continue;
            }
            const len = Number(resp.headers.get('content-length') || 0);
            if (len > MAX_BYTES) throw httpError(413, '图片太大，无法读取');
            const ab = await resp.arrayBuffer();
            if (ab.byteLength > MAX_BYTES) throw httpError(413, '图片太大，无法读取');
            buf = Buffer.from(ab);
            break;
          }
          lastErr = `HTTP ${resp.status}`;
        } catch (e) {
          if (e && e.status) throw e;
          lastErr = e.message || String(e);
        }
      }
      if (!buf) {
        throw httpError(400, `读取图片失败（${lastErr}）。如果需要登录才能看到这张图，请先在原应用里点开图片加载一次，再重新复制整段内容`);
      }
    }
  } else if (src.startsWith('@') || src.startsWith('$iwEc')) {
    // 钉钉短令牌（@lQDP... / $iwEc...）：按宽高去本地缓存匹配图片，或把 $iwEc 还原成 ddmedia 链接查缓存
    let cached = null;
    if (src.startsWith('$iwEc')) {
      cached = findDingTalkCacheFile(`https://down.dingtalk.com/ddmedia/${src.slice(1)}.jpg`);
    }
    if (!cached) cached = await findDingTalkCacheBySize(wantW, wantH);
    if (!cached) {
      throw httpError(400, '钉钉图片没有在本机缓存中找到：请先在钉钉聊天里点开图片加载一下，再重新复制整段内容');
    }
    if (fs.statSync(cached).size > MAX_BYTES) throw httpError(413, '图片太大，无法读取');
    buf = fs.readFileSync(cached);
  } else if (/^file:\/\//i.test(src) || /^[a-zA-Z]:[\\/]/.test(src)) {
    let p;
    if (/^file:\/\//i.test(src)) {
      try { p = fileURLToPath(src); } catch (e) { throw httpError(400, '本机图片路径不正确'); }
    } else {
      p = src;
    }
    p = path.resolve(p);
    const low = p.toLowerCase();
    const home = os.homedir().toLowerCase();
    const tmp = os.tmpdir().toLowerCase();
    if (!(low.startsWith(home) || low.startsWith(tmp))) {
      throw httpError(403, '只允许读取本机用户目录下的图片');
    }
    if (!/\.(png|jpe?g|webp|bmp|gif)$/i.test(p)) throw httpError(400, '只支持读取图片文件');
    if (!fs.existsSync(p)) throw httpError(404, '本机缓存图片不存在');
    if (fs.statSync(p).size > MAX_BYTES) throw httpError(413, '图片太大，无法读取');
    buf = fs.readFileSync(p);
  } else {
    throw httpError(400, '不支持的图片地址格式');
  }

  if (!buf || !buf.length) throw httpError(400, '图片内容为空');
  if (buf.length > MAX_BYTES) throw httpError(413, '图片太大，无法读取');
  return buf;
}

async function normalizeImageBuffer(buf) {
  try {
    const meta = await sharp(buf).metadata();
    if (!meta.width || !meta.height) throw new Error('invalid image');
    const isPng = meta.format === 'png';
    let pipeline = sharp(buf).rotate();
    if (Math.max(meta.width, meta.height) > 2200) {
      pipeline = pipeline.resize({ width: 2200, height: 2200, fit: 'inside', withoutEnlargement: true });
    }
    const outBuf = isPng
      ? await pipeline.png().toBuffer()
      : await pipeline.flatten({ background: '#ffffff' }).jpeg({ quality: 90 }).toBuffer();
    return {
      dataUrl: `data:${isPng ? 'image/png' : 'image/jpeg'};base64,${outBuf.toString('base64')}`,
      width: meta.width,
      height: meta.height,
    };
  } catch (e) {
    throw httpError(400, '这个地址不是有效的图片');
  }
}

// 从钉钉等客户端复制图文时，剪贴板 HTML 里的图片常常是远端 URL 或本机缓存 file:// 路径，
// 浏览器跨域读不到；由本机服务端代为读取并转成 data URL 返回给前端插入原文。
async function handleFetchImage(req, res) {
  const body = await readJson(req);
  const src = cleanStr(body.url, 4000);
  if (!src) throw httpError(400, '缺少图片地址');
  const wantW = Math.round(Number(body.width || 0) || 0);
  const wantH = Math.round(Number(body.height || 0) || 0);
  const buf = await resolveImageBuffer(src, wantW, wantH);
  const out = await normalizeImageBuffer(buf);
  sendJson(res, 200, out);
}

function readWindowsClipboard() {
  return new Promise((resolve, reject) => {
    if (process.platform !== 'win32') {
      return reject(httpError(400, '直接读取剪贴板只支持 Windows，请使用输入框里的 Ctrl+V 粘贴'));
    }
    const script = path.join(__dirname, 'lib', 'clipboard.ps1');
    execFile(
      'powershell.exe',
      ['-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-File', script],
      { timeout: 15000, maxBuffer: 30 * 1024 * 1024, encoding: 'buffer', windowsHide: true },
      (err, stdout, stderr) => {
        if (err) {
          const msg = stderr ? stderr.toString('utf8').slice(-200) : err.message;
          return reject(httpError(500, '读取系统剪贴板失败：' + msg));
        }
        try {
          const txt = stdout.toString('utf8').replace(/^\uFEFF/, '').trim();
          const line = txt.split(/\r?\n/).filter(Boolean).pop() || '{}';
          resolve(JSON.parse(line));
        } catch (e) {
          reject(httpError(500, '解析剪贴板内容失败'));
        }
      }
    );
  });
}

function attrFromTag(tag, name) {
  const r = new RegExp(`${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i').exec(tag);
  return r ? (r[1] || r[2] || r[3] || '') : '';
}

function extractClipboardImageSpecs(clip) {
  const specs = [];
  const html = String(clip.html || '');
  const tagRe = /<img\b[^>]*>/gi;
  let m;
  while ((m = tagRe.exec(html))) {
    const tag = m[0];
    let src = attrFromTag(tag, 'src').replace(/&amp;/g, '&').trim();
    if (!src) continue;
    if (src.startsWith('//')) src = 'https:' + src;
    if (!/^(data:image\/|https?:\/\/|file:\/\/|[a-zA-Z]:[\\/]|@|\$iwEc)/i.test(src)) continue;
    if (/emoji|emoticon|emotion|face|avatar|icon/i.test(src)) continue;
    const w = Math.round(Number(attrFromTag(tag, 'width')) || 0);
    const h = Math.round(Number(attrFromTag(tag, 'height')) || 0);
    if (w && h && (w < 48 || h < 48)) continue;
    specs.push({ src, width: w, height: h });
  }
  if (!specs.length && clip.json) {
    try {
      const j = JSON.parse(String(clip.json).trim());
      const contents = Array.isArray(j.contents) ? j.contents : [];
      for (const c of contents) {
        const items = c && c.text && Array.isArray(c.text.items) ? c.text.items : [];
        for (const it of items) {
          if (it && it.type === 'image' && it.data) {
            const src = String(it.data.url || it.data.authMediaId || it.data.path || '').trim();
            if (!src) continue;
            const w = Math.round(Number(it.style && it.style.width) || 0);
            const h = Math.round(Number(it.style && it.style.height) || 0);
            specs.push({ src, width: w, height: h });
          }
        }
      }
    } catch (e) { /* ignore */ }
  }
  return specs;
}

// 直接从 Windows 系统剪贴板读取文字和图片（截图位图 / 钉钉整段复制 / 复制的图片文件）
async function handleClipboardRead(req, res) {
  const clip = await readWindowsClipboard();
  if (!clip || clip.empty) {
    return sendJson(res, 200, { ok: true, text: '', images: [], failed: 0 });
  }
  const text = cleanStr(clip.text, 12000) || '';
  const specs = extractClipboardImageSpecs(clip);
  const images = [];
  let failed = 0;

  if (specs.length) {
    for (const sp of specs.slice(0, 10)) {
      try {
        const buf = await resolveImageBuffer(sp.src, sp.width, sp.height);
        const out = await normalizeImageBuffer(buf);
        images.push(out.dataUrl);
      } catch (e) {
        failed++;
      }
    }
  } else {
    const bmps = Array.isArray(clip.images) ? clip.images : (clip.images ? [clip.images] : []);
    for (const b64 of bmps.slice(0, 10)) {
      try {
        const buf = Buffer.from(String(b64), 'base64');
        if (!buf.length) continue;
        const out = await normalizeImageBuffer(buf);
        images.push(out.dataUrl);
      } catch (e) {
        failed++;
      }
    }
  }

  const files = Array.isArray(clip.files) ? clip.files : (clip.files ? [clip.files] : []);
  for (const f of files.slice(0, 10)) {
    if (!/\.(png|jpe?g|webp|bmp|gif)$/i.test(f)) continue;
    if (images.length >= 10) break;
    try {
      const buf = await resolveImageBuffer(f, 0, 0);
      const out = await normalizeImageBuffer(buf);
      images.push(out.dataUrl);
    } catch (e) {
      failed++;
    }
  }

  sendJson(res, 200, { ok: true, text, images, failed });
}

async function handleExport(req, res, id) {
  const job = store.getJob(id);
  if (!job) throw httpError(404, '没有找到这份任务单');
  const result = await pdf.generatePdf(job);
  // 决策表：供导出弹窗内嵌批准/修改（第 1 轮 AI 的规划结果 + 家长可覆盖）
  const taskIdx = new Map((job.tasks || []).map((t, i) => [t.id, i + 1]));
  const plan = (job.images || []).map((im, i) => ({
    id: im.id,
    idx: i + 1,
    imageRole: im.imageRole || 'reference_table',
    decision: im.decision || 'thumbnail_inline',
    taskId: im.taskId || null,
    taskNo: taskIdx.get(im.taskId) || null,
    itemsSpec: im.itemsSpec || '',
    caption: im.caption || '',
    sourceQuote: im.sourceQuote || '',
    quoteValid: im.quoteValid === undefined ? null : im.quoteValid,
    thumbUrl: `/api/jobs/${encodeURIComponent(id)}/image/${encodeURIComponent(im.id)}`,
    aiReason: im.aiReason || '',
  }));
  sendJson(res, 200, {
    ok: true,
    pages: result.pages,
    fontPt: result.fontPt,
    warnings: result.warnings,
    plan,
    filename: store.exportFilename(job),
    pdfUrl: `/api/jobs/${encodeURIComponent(id)}/pdf?t=${Date.now()}`,
    downloadUrl: `/api/jobs/${encodeURIComponent(id)}/pdf?download=1&t=${Date.now()}`,
  });
}

async function handlePdf(req, res, url, id) {
  const job = store.getJob(id);
  if (!job) throw httpError(404, '没有找到这份任务单');
  const file = store.pdfPath(id);
  if (!fs.existsSync(file)) throw httpError(404, '还没有导出 PDF，请先点“导出 PDF”');
  const filename = store.exportFilename(job);
  const download = url.searchParams.get('download') === '1';
  res.writeHead(200, {
    'Content-Type': 'application/pdf',
    'Content-Length': fs.statSync(file).size,
    'Content-Disposition': `${download ? 'attachment' : 'inline'}; filename*=UTF-8''${encodeURIComponent(filename)}`,
    'Cache-Control': 'no-store',
  });
  fs.createReadStream(file).pipe(res);
}

async function handlePreview(req, res, url, id) {
  const job = store.getJob(id);
  if (!job) throw httpError(404, '没有找到这份任务单');
  const html = await pdf.renderPreviewHtml(job);
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(html);
}

function handleImage(req, res, id, imgId) {
  const job = store.getJob(id);
  if (!job) throw httpError(404, '没有找到这份任务单');
  const img = (job.images || []).find(x => x.id === imgId);
  if (!img) throw httpError(404, '没有找到这张图片');
  const file = store.imageAbsolutePath(job, img);
  if (!fs.existsSync(file)) throw httpError(404, '图片文件不存在');
  const type = /\.png$/i.test(img.filename) ? 'image/png' : 'image/jpeg';
  res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'private, max-age=3600' });
  fs.createReadStream(file).pipe(res);
}

async function routeApi(req, res, url) {
  const { pathname } = url;
  const method = req.method;

  if (method === 'GET' && pathname === '/api/health') {
    return sendJson(res, 200, { ok: true, name: 'grade1-task-sheet' });
  }

  if (method === 'GET' && pathname === '/api/settings') {
    return sendJson(res, 200, store.publicSettings());
  }
  if (method === 'PUT' && pathname === '/api/settings') {
    const body = await readJson(req);
    const patch = {};
    if (typeof body.baseUrl === 'string') patch.baseUrl = cleanStr(body.baseUrl, 300);
    if (typeof body.model === 'string') patch.model = cleanStr(body.model, 100);
    if (typeof body.childName === 'string') patch.childName = cleanStr(body.childName, 20);
    if (body.defaultImageMode === 'follow' || body.defaultImageMode === 'pool') patch.defaultImageMode = body.defaultImageMode;
    if (typeof body.apiKey === 'string' && body.apiKey.trim()) patch.apiKey = body.apiKey.trim().slice(0, 400);
    if (body.clearApiKey === true) patch.apiKey = '';
    if (typeof body.dingtalkClientId === 'string') patch.dingtalkClientId = cleanStr(body.dingtalkClientId, 100);
    if (typeof body.dingtalkClientSecret === 'string' && body.dingtalkClientSecret.trim()) patch.dingtalkClientSecret = body.dingtalkClientSecret.trim().slice(0, 200);
    if (body.dingtalkBotEnabled === true || body.dingtalkBotEnabled === false) patch.dingtalkBotEnabled = body.dingtalkBotEnabled;
    store.writeSettings(patch);
    ensureBot(store.readSettings());
    return sendJson(res, 200, store.publicSettings());
  }
  if (method === 'POST' && pathname === '/api/settings/test') {
    return handleSettingsTest(req, res);
  }
  if (method === 'POST' && pathname === '/api/fetch-image') {
    return handleFetchImage(req, res);
  }
  if (method === 'POST' && pathname === '/api/clipboard/read') {
    return handleClipboardRead(req, res);
  }
  if (method === 'GET' && pathname === '/api/bot/status') {
    const settings = store.readSettings();
    return sendJson(res, 200, {
      configured: Boolean(settings.dingtalkClientId && settings.dingtalkClientSecret),
      enabled: Boolean(settings.dingtalkBotEnabled),
      ...bot.status(),
    });
  }
  if (method === 'POST' && pathname === '/api/jobs') {
    return handleCreateJob(req, res);
  }
  if (method === 'GET' && pathname === '/api/jobs') {
    return sendJson(res, 200, { jobs: store.listJobs() });
  }

  let m = pathname.match(/^\/api\/jobs\/([^/]+)$/);
  if (m) {
    const id = decodeURIComponent(m[1]);
    if (method === 'GET') {
      const job = store.getJob(id);
      if (!job) throw httpError(404, '没有找到这份任务单');
      return sendJson(res, 200, job);
    }
    if (method === 'PUT') return handleUpdateJob(req, res, id);
    if (method === 'DELETE') {
      const job = store.getJob(id);
      if (!job) throw httpError(404, '没有找到这份任务单');
      store.deleteJob(id);
      return sendJson(res, 200, { ok: true });
    }
  }

  m = pathname.match(/^\/api\/jobs\/([^/]+)\/(copy|export|preview|pdf)$/);
  if (m) {
    const id = decodeURIComponent(m[1]);
    const action = m[2];
    if (action === 'copy' && method === 'POST') {
      const copy = store.copyJob(id);
      if (!copy) throw httpError(404, '没有找到这份任务单');
      return sendJson(res, 201, copy);
    }
    if (action === 'export' && method === 'POST') return handleExport(req, res, id);
    if (action === 'preview' && method === 'GET') return handlePreview(req, res, url, id);
    if (action === 'pdf' && method === 'GET') return handlePdf(req, res, url, id);
  }

  m = pathname.match(/^\/api\/jobs\/([^/]+)\/image\/([^/]+)$/);
  if (m && method === 'GET') {
    return handleImage(req, res, decodeURIComponent(m[1]), decodeURIComponent(m[2]));
  }

  throw httpError(404, '接口不存在');
}

function serveStatic(req, res, pathname) {
  let rel;
  try { rel = decodeURIComponent(pathname); } catch (e) { rel = pathname; }
  if (rel === '/') rel = '/index.html';
  const file = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!file.startsWith(PUBLIC_DIR)) {
    res.writeHead(403); res.end('Forbidden'); return;
  }
  if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not Found');
    return;
  }
  const ext = path.extname(file).toLowerCase();
  res.writeHead(200, {
    'Content-Type': MIME[ext] || 'application/octet-stream',
    'Cache-Control': 'no-cache',
  });
  fs.createReadStream(file).pipe(res);
}

function createServer() {
  // 启动后后台预热钉钉本地图片缓存索引，避免第一次粘贴时等待扫描
  setTimeout(() => { ensureDingTalkCacheIndex(false).catch(() => {}); }, 100);
  return http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    try {
      if (url.pathname.startsWith('/api/')) {
        if (!authorized(req, url)) {
          return sendJson(res, 401, { error: '需要访问码', code: 'AUTH_REQUIRED' });
        }
        await routeApi(req, res, url);
      } else if (req.method === 'GET' || req.method === 'HEAD') {
        serveStatic(req, res, url.pathname);
      } else {
        res.writeHead(405); res.end('Method Not Allowed');
      }
    } catch (e) {
      if (res.headersSent) {
        try { res.end(); } catch (e2) { /* ignore */ }
        return;
      }
      const status = Number(e.status) || 500;
      if (status >= 500) console.error('[error]', req.method, url.pathname, e);
      sendJson(res, status, {
        error: e.message || '服务器错误',
        code: e.code || 'SERVER_ERROR',
        detail: process.env.NODE_ENV === 'development' ? (e.stack || '') : (e.detail || ''),
      });
    }
  });
}

// 钉钉机器人：按设置启停（Stream 长连接）。测试环境用 TASK_SHEET_DISABLE_BOT=1 关闭
let botClient = null;
function ensureBot(settings) {
  if (botClient) {
    try { botClient.disconnect(); } catch (e) { /* ignore */ }
    botClient = null;
  }
  bot.markStopped();
  if (process.env.TASK_SHEET_DISABLE_BOT === '1') return;
  const enabled = settings.dingtalkBotEnabled && settings.dingtalkClientId && settings.dingtalkClientSecret;
  if (!enabled) return;
  try {
    botClient = bot.startBot({
      clientId: settings.dingtalkClientId,
      clientSecret: settings.dingtalkClientSecret,
      createJob: createJobCore,
      exportPdf: async (id) => pdf.generatePdf(store.getJob(id)),
      log: m => console.log('[bot]', m),
    });
  } catch (e) {
    console.error('[bot] 启动失败：', e.message);
  }
}

if (require.main === module) {
  const port = Number(process.env.PORT || 3123);
  const host = process.env.HOST || '0.0.0.0';
  const server = createServer();
  server.listen(port, host, () => {
    const settings = store.readSettings();
    const browser = pdf.findBrowser();
    console.log(`[task-sheet] 打开地址: http://localhost:${port}`);
    console.log(`[task-sheet] 数据目录: ${store.dataDir()}`);
    console.log(`[task-sheet] PDF 浏览器: ${browser || '未找到（请设置环境变量 EDGE_PATH）'}`);
    console.log(`[task-sheet] 模型配置: ${settings.apiKey ? `${settings.model}（已配置 API Key）` : '未配置 API Key，请在“设置”里填写'}`);
    ensureBot(settings);
  });
}

module.exports = { createServer, createJobCore };
