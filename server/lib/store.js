'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const sharp = require('sharp');

const PROJECT_ROOT = path.resolve(__dirname, '..', '..');

function dataDir() {
  return process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(PROJECT_ROOT, 'data');
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function settingsPath() {
  return path.join(dataDir(), 'settings.json');
}

const DEFAULT_SETTINGS = {
  baseUrl: 'https://api.openai.com/v1',
  model: 'gpt-4o-mini',
  apiKey: '',
  childName: '',
  defaultImageMode: 'pool',
  dingtalkClientId: '',
  dingtalkClientSecret: '',
  dingtalkBotEnabled: false,
};

function readSettings() {
  try {
    const raw = JSON.parse(fs.readFileSync(settingsPath(), 'utf8'));
    return { ...DEFAULT_SETTINGS, ...raw };
  } catch (e) {
    return { ...DEFAULT_SETTINGS };
  }
}

function writeSettings(patch) {
  const current = readSettings();
  const next = { ...current, ...patch };
  ensureDir(dataDir());
  fs.writeFileSync(settingsPath(), JSON.stringify(next, null, 2), 'utf8');
  return next;
}

function publicSettings() {
  const s = readSettings();
  const key = s.apiKey || '';
  return {
    baseUrl: s.baseUrl,
    model: s.model,
    hasApiKey: Boolean(key),
    apiKeyMask: key ? `${key.slice(0, 3)}****${key.slice(-4)}` : '',
    childName: s.childName,
    defaultImageMode: s.defaultImageMode === 'pool' ? 'pool' : 'follow',
    dingtalkClientId: s.dingtalkClientId || '',
    hasBotSecret: Boolean(s.dingtalkClientSecret),
    dingtalkBotEnabled: Boolean(s.dingtalkBotEnabled),
  };
}

function jobsDir() {
  const dir = path.join(dataDir(), 'jobs');
  ensureDir(dir);
  return dir;
}

function uploadsDir() {
  const dir = path.join(dataDir(), 'uploads');
  ensureDir(dir);
  return dir;
}

function jobPath(id) {
  return path.join(jobsDir(), `${id}.json`);
}

function jobUploadDir(id) {
  return path.join(uploadsDir(), id);
}

function pdfPath(id) {
  return path.join(jobsDir(), `${id}.pdf`);
}

function htmlPath(id) {
  return path.join(jobsDir(), `${id}.html`);
}

function getJob(id) {
  try {
    return JSON.parse(fs.readFileSync(jobPath(id), 'utf8'));
  } catch (e) {
    return null;
  }
}

function saveJob(job) {
  job.updatedAt = new Date().toISOString();
  fs.writeFileSync(jobPath(job.id), JSON.stringify(job, null, 2), 'utf8');
  return job;
}

function deleteJob(id) {
  for (const p of [jobPath(id), pdfPath(id), htmlPath(id)]) {
    try { fs.rmSync(p, { force: true }); } catch (e) { /* ignore */ }
  }
  try { fs.rmSync(jobUploadDir(id), { recursive: true, force: true }); } catch (e) { /* ignore */ }
}

function newJobId(dateStr) {
  const d = (dateStr || new Date().toISOString().slice(0, 10)).replace(/-/g, '');
  return `${d}-${crypto.randomBytes(3).toString('hex')}`;
}

function listJobs() {
  const dir = jobsDir();
  const files = fs.readdirSync(dir).filter(f => f.endsWith('.json'));
  const jobs = [];
  for (const f of files) {
    try {
      const job = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
      jobs.push({
        id: job.id,
        date: job.date,
        subject: job.subject || '语文',
        taskCount: (job.tasks || []).length,
        imageCount: (job.images || []).length,
        updatedAt: job.updatedAt,
        createdAt: job.createdAt,
        previewText: (job.tasks || [])[0]?.instruction || job.rawText?.slice(0, 40) || '',
      });
    } catch (e) { /* skip broken file */ }
  }
  jobs.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
  return jobs;
}

async function saveUploadedImage(jobId, index, dataUrl, originalName) {
  const m = /^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/s.exec(String(dataUrl || ''));
  if (!m) {
    const err = new Error('图片数据格式不正确');
    err.status = 400;
    throw err;
  }
  const mime = m[1].toLowerCase();
  const buf = Buffer.from(m[2], 'base64');
  if (!buf.length) {
    const err = new Error('图片内容为空');
    err.status = 400;
    throw err;
  }
  const dir = path.join(uploadsDir(), jobId);
  ensureDir(dir);
  const keepPng = mime === 'image/png';
  const filename = `img${index + 1}.${keepPng ? 'png' : 'jpg'}`;
  const file = path.join(dir, filename);
  const pipeline = sharp(buf).rotate();
  if (keepPng) {
    await pipeline.png().toFile(file);
  } else {
    await pipeline.flatten({ background: '#ffffff' }).jpeg({ quality: 92 }).toFile(file);
  }
  const meta = await sharp(file).metadata();
  return {
    id: `img${index + 1}`,
    filename,
    originalName: originalName || filename,
    width: meta.width,
    height: meta.height,
  };
}

function clamp01(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return 0;
  return Math.min(1, Math.max(0, n));
}

function imageAbsolutePath(job, img) {
  return path.join(jobUploadDir(job.id), img.filename);
}

// 压缩一份适合发给多模态模型的图片（避免请求体过大）
async function makeAiImage(file) {
  const buf = await sharp(file)
    .rotate()
    .resize({ width: 1400, height: 1400, fit: 'inside', withoutEnlargement: true })
    .flatten({ background: '#ffffff' })
    .jpeg({ quality: 80 })
    .toBuffer();
  return `data:image/jpeg;base64,${buf.toString('base64')}`;
}

function exportFilename(job) {
  return `${job.date || '未填日期'}_${job.subject || '语文'}_任务单.pdf`;
}

function copyJob(id) {
  const job = getJob(id);
  if (!job) return null;
  const newId = newJobId(job.date);
  const copy = JSON.parse(JSON.stringify(job));
  copy.id = newId;
  copy.createdAt = new Date().toISOString();
  copy.updatedAt = copy.createdAt;
  const srcDir = jobUploadDir(id);
  const dstDir = jobUploadDir(newId);
  if (fs.existsSync(srcDir)) {
    ensureDir(dstDir);
    for (const f of fs.readdirSync(srcDir)) {
      fs.copyFileSync(path.join(srcDir, f), path.join(dstDir, f));
    }
  }
  saveJob(copy);
  return copy;
}

module.exports = {
  dataDir,
  readSettings,
  writeSettings,
  publicSettings,
  getJob,
  saveJob,
  deleteJob,
  listJobs,
  newJobId,
  saveUploadedImage,
  imageAbsolutePath,
  makeAiImage,
  exportFilename,
  jobUploadDir,
  pdfPath,
  htmlPath,
  copyJob,
  clamp01,
};
