'use strict';

/* 钉钉机器人（Stream 模式）：
 * - 收到群/单聊里转发的作业消息（text / picture / richText 图文混排）
 * - 图片用 downloadCode 换取临时下载链接并下载
 * - 复用 createJobCore 生成任务单 → 导出 PDF → 回传钉钉（文件消息，失败则回文本链接）
 * 需要在钉钉开发者后台：企业内部应用 + 机器人能力 + Stream 模式。
 */

const fs = require('fs');
const fsp = require('fs').promises;
const path = require('path');
const store = require('./store');
const pdf = require('./pdf');

let sdk = null;
try { sdk = require('dingtalk-stream'); } catch (e) { sdk = null; }

const GET_TOKEN_URL = 'https://oapi.dingtalk.com/gettoken';
const MEDIA_UPLOAD_URL = 'https://oapi.dingtalk.com/media/upload';
const ROBOT_FILE_DOWNLOAD_URL = 'https://api.dingtalk.com/v1.0/robot/messageFiles/download';

function stripAtPrefix(s) {
  // 群里 @机器人 的文本会带 "@机器人xxx " 前缀（昵称不含空格），去掉它
  return String(s || '').replace(/^\s*@[^\s]+\s*/, '').trim();
}

// 把一条机器人消息解析成生成流程输入：
// { text: '…[图片1]…[图片2]', imageFiles: [{ name, dataUrl }] }
async function parseRobotMessage(msg, { getAccessToken, robotCode, downloadImage = downloadRobotFile }) {
  const parts = [];
  const imageFiles = [];
  const text = () => parts.filter(p => typeof p === 'string').join('\n').trim();
  const pushImages = async (downloadCode, name) => {
    const idx = imageFiles.length + 1;
    parts.push(`[图片${idx}]`);
    const buf = await downloadImage(downloadCode, robotCode, await getAccessToken());
    imageFiles.push({ name: name || `钉钉图片${idx}`, dataUrl: toDataUrl(buf) });
  };

  if (msg.msgtype === 'text' && msg.text && msg.text.content) {
    parts.push(stripAtPrefix(msg.text.content));
  } else if (msg.msgtype === 'picture' && msg.content && msg.content.downloadCode) {
    await pushImages(msg.content.downloadCode);
  } else if (msg.msgtype === 'richText' && Array.isArray(msg.content && msg.content.richText)) {
    for (const seg of msg.content.richText) {
      if (seg.type === 'text' && seg.text) parts.push(stripAtPrefix(seg.text));
      else if (seg.type === 'picture' && seg.downloadCode) await pushImages(seg.downloadCode);
    }
  }
  return { text: text(), imageFiles };
}

function toDataUrl(buf) {
  // 钉钉下载的图基本是 jpeg/png；交给 sharp 归一化，这里按魔数判断
  const isPng = buf.length > 8 && buf[0] === 0x89 && buf[1] === 0x50;
  return `data:image/${isPng ? 'png' : 'jpeg'};base64,${buf.toString('base64')}`;
}

async function getRobotAccessToken(clientId, clientSecret) {
  const u = new URL(GET_TOKEN_URL);
  u.searchParams.set('appkey', clientId);
  u.searchParams.set('appsecret', clientSecret);
  const resp = await fetch(u, { signal: AbortSignal.timeout(15000) });
  const data = await resp.json();
  if (!data.access_token) throw new Error(`获取钉钉 access_token 失败：${data.errmsg || resp.status}`);
  return data.access_token;
}

async function downloadRobotFile(downloadCode, robotCode, accessToken) {
  logLine(`下载机器人文件：token ${accessToken ? accessToken.length : 0} 字符，downloadCode ${downloadCode ? downloadCode.length : 0} 字符`);
  const resp = await fetch(ROBOT_FILE_DOWNLOAD_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-acs-dingtalk-access-token': accessToken,
    },
    body: JSON.stringify({ downloadCode, robotCode }),
    signal: AbortSignal.timeout(20000),
  });
  const data = await resp.json();
  if (!resp.ok || !data.downloadUrl) {
    throw new Error(`获取图片下载链接失败：HTTP ${resp.status} ${JSON.stringify(data).slice(0, 200)}（若提示 access_token 相关，请到钉钉开发者后台 → 权限管理，开通「机器人」相关权限）`);
  }
  const bin = await fetch(data.downloadUrl, { signal: AbortSignal.timeout(30000) });
  if (!bin.ok) throw new Error(`下载图片失败：HTTP ${bin.status}`);
  const ab = await bin.arrayBuffer();
  if (ab.byteLength > 20 * 1024 * 1024) throw new Error('图片太大，无法处理');
  return Buffer.from(ab);
}

async function uploadMediaPdf(accessToken, pdfFile, fileName) {
  // 旧版媒体上传接口：multipart/form-data，字段名 file，type=file
  const buf = await fsp.readFile(pdfFile);
  const boundary = `----task-sheet-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const head = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="media"; filename="${encodeURIComponent(fileName)}"\r\n` +
    `Content-Type: application/pdf\r\n\r\n`,
    'utf8'
  );
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');
  const body = Buffer.concat([head, buf, tail]);
  const resp = await fetch(`${MEDIA_UPLOAD_URL}?access_token=${encodeURIComponent(accessToken)}&type=file`, {
    method: 'POST',
    headers: { 'Content-Type': `multipart/form-data; boundary=${boundary}` },
    body,
    signal: AbortSignal.timeout(60000),
  });
  const data = await resp.json();
  if (!data.media_id) throw new Error(`上传 PDF 到钉钉失败：${data.errmsg || resp.status}`);
  return data.media_id;
}

// 钉钉 webhook 的坑：HTTP 200 不代表成功，成败在响应体的 errcode
async function postWebhook(url, payload, label) {
  const resp = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(30000),
  });
  const text = await resp.text();
  if (!resp.ok) throw new Error(`HTTP ${resp.status} ${text.slice(0, 200)}`);
  let body = null;
  try { body = JSON.parse(text); } catch (e) { /* 非 JSON 也算成功 */ }
  if (body && body.errcode !== undefined && body.errcode !== 0) {
    throw new Error(`钉钉返回 errcode=${body.errcode} errmsg=${body.errmsg || text.slice(0, 120)}`);
  }
  logLine(`${label} 成功`);
}

async function replyFile(msg, accessToken, pdfFile, fileName, fallbackText) {
  // 回传优先级：文件消息 → 失败则文本链接
  try {
    const mediaId = await uploadMediaPdf(accessToken, pdfFile, fileName);
    await postWebhook(msg.sessionWebhook, { msgtype: 'file', content: { mediaId } }, `已回复文件消息（${fileName}）`);
    return;
  } catch (e) {
    logLine(`文件消息回复失败，改用文本回复：${e.message}`);
  }
  try {
    await postWebhook(msg.sessionWebhook, { msgtype: 'text', text: { content: fallbackText } }, '已回复文本消息（附生成信息）');
  } catch (e) {
    logLine(`文本回复也失败：${e.message}`);
  }
}

async function replyText(msg, content) {
  try {
    // sessionWebhook 回复格式与收到的消息一致：{ msgtype: 'text', text: { content } }
    await postWebhook(msg.sessionWebhook, { msgtype: 'text', text: { content } }, '已回复文本消息');
  } catch (e) {
    logLine(`回复钉钉失败：${e.message}`);
  }
}

// 处理一条机器人消息（生成 + 导出 + 回传）。deps 可注入便于测试：
// { clientId, clientSecret, createJob, exportPdf, downloadImage?, getAccessToken?, replyFile?, replyText?, log }
async function handleRobotMessage(msg, deps) {
  const { clientId, clientSecret, createJob, exportPdf, downloadImage = downloadRobotFile, log } = deps;
  const getToken = deps.getAccessToken || (() => getRobotAccessToken(clientId, clientSecret));
  const doReplyFile = deps.replyFile || replyFile;
  const doReplyText = deps.replyText || replyText;
  const sender = msg.senderNick || '家长';
  logLine(`收到消息：msgtype=${msg.msgtype} 来自 ${sender}`);
  const accessToken = await getToken();
  let parsed;
  try {
    parsed = await parseRobotMessage(msg, {
      getAccessToken: () => accessToken,
      robotCode: msg.robotCode || clientId,
      downloadImage,
    });
    logLine(`解析完成：文字 ${parsed.text.length} 字 / 图片 ${parsed.imageFiles.length} 张`);
  } catch (e) {
    logLine(`消息解析失败：${e.message}`);
    await doReplyText(msg, `图片没能下载到：${e.message}`);
    return;
  }
  if (!parsed.text && !parsed.imageFiles.length) {
    logLine('消息里没有可处理的文字或图片');
    await doReplyText(msg, '请把老师发的作业消息整条转发给我（支持文字+图片）。');
    return;
  }
  try {
    log(`收到 ${sender} 的作业（文字 ${parsed.text.length} 字 / 图片 ${parsed.imageFiles.length} 张），开始生成…`);
    const job = await createJob({ text: parsed.text, imageItems: parsed.imageFiles, date: null });
    const result = await exportPdf(job.id);
    const pdfFile = path.join(store.dataDir(), 'jobs', `${job.id}.pdf`);
    if (!fs.existsSync(pdfFile)) throw new Error('PDF 没有生成');
    const fileName = `${job.date}_语文_任务单.pdf`;
    await doReplyFile(
      msg,
      accessToken,
      pdfFile,
      fileName,
      `任务单已生成（${result.pages} 页）：${store.exportFilename(job)}。请在电脑上打开任务单工具查看/打印。`
    );
    log(`已回传 ${fileName}`);
  } catch (e) {
    log(`生成失败：${e.message}`);
    await doReplyText(msg, `任务单生成失败：${e.message}`);
  }
}

// 运行状态与最近日志（供设置页诊断展示）
const botLogs = [];
const botState = { started: false, client: null };

function logLine(msg) {
  const line = `[${new Date().toLocaleTimeString('zh-CN', { hour12: false })}] ${msg}`;
  botLogs.push(line);
  if (botLogs.length > 60) botLogs.shift();
  try {
    const dir = store.dataDir();
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(path.join(dir, 'bot.log'), line + '\n', 'utf8');
  } catch (e) { /* ignore */ }
}

function status() {
  return {
    started: botState.started,
    connected: Boolean(botState.client && botState.client.connected),
    logs: botLogs.slice(-30),
    logFile: path.join(store.dataDir(), 'bot.log'),
  };
}

// 启动机器人长连接。返回 client（未启用/SDK 缺失时返回 null）
function startBot({ clientId, clientSecret, createJob, exportPdf, log }) {
  if (!sdk) throw new Error('缺少 dingtalk-stream 依赖，无法启动机器人');
  const logger = (m) => { logLine(m); if (log) log(m); };
  const client = new sdk.DWClient({ clientId, clientSecret, autoReconnect: true, keepAlive: true });
  botState.started = true;
  botState.client = client;
  client.registerCallbackListener(sdk.TOPIC_ROBOT, (down) => {
    let msg = null;
    try { msg = JSON.parse(down.data); } catch (e) { msg = null; }
    logLine(`收到回调 topic=${down.headers && down.headers.topic} 数据 ${down.data ? down.data.length : 0} 字节`);
    if (msg) {
      // 立即响应 ACK，避免钉钉因 60 秒无响应而重推；生成在后台异步进行
      client.socketCallBackResponse(down.headers.messageId, { status: 'SUCCESS', message: 'OK' });
      handleRobotMessage(msg, { clientId, clientSecret, createJob, exportPdf, downloadImage: downloadRobotFile, log: logger })
        .catch(e => {
          logLine(`机器人消息处理异常：${e.message}`);
          logger(`机器人消息处理异常：${e.message}`);
        });
    } else {
      client.socketCallBackResponse(down.headers.messageId, { status: 'SUCCESS', message: 'OK' });
    }
    return { status: 'SUCCESS', message: 'OK' };
  });
  client.connect().catch(e => logger(`钉钉 Stream 连接失败：${e.message}`));
  logger(`钉钉机器人已启动（Stream 模式，应用 ${clientId}）`);
  return client;
}

function markStopped() {
  botState.started = false;
  botState.client = null;
}

module.exports = { startBot, parseRobotMessage, handleRobotMessage, status, markStopped };
