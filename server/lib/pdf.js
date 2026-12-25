'use strict';

const fsp = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { pathToFileURL } = require('url');
const sharp = require('sharp');
const { PDFDocument } = require('pdf-lib');
const store = require('./store');
const { renderSheetHtml } = require('./template');
const { clamp01 } = require('./store');

const BROWSER_CANDIDATES = [
  process.env.EDGE_PATH,
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  // Linux 云端部署（Docker）：chromium / chrome
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/usr/bin/google-chrome',
].filter(Boolean);

function findBrowser() {
  return BROWSER_CANDIDATES.find(p => fsp.existsSync(p)) || null;
}

async function croppedImage(job, img) {
  const file = store.imageAbsolutePath(job, img);
  if (!fsp.existsSync(file)) return null;
  const meta = await sharp(file).metadata();
  const W = meta.width;
  const H = meta.height;
  const c = img.crop || {};
  const cx = clamp01(c.x === undefined ? 0 : c.x);
  const cy = clamp01(c.y === undefined ? 0 : c.y);
  const cw = Math.min(1 - cx, Math.max(0.02, Number.isFinite(Number(c.w)) ? Number(c.w) : 1));
  const ch = Math.min(1 - cy, Math.max(0.02, Number.isFinite(Number(c.h)) ? Number(c.h) : 1));
  const left = Math.min(W - 1, Math.max(0, Math.round(cx * W)));
  const top = Math.min(H - 1, Math.max(0, Math.round(cy * H)));
  const width = Math.max(8, Math.min(W - left, Math.round(cw * W)));
  const height = Math.max(8, Math.min(H - top, Math.round(ch * H)));

  // 统一按缩略图输出：限制长边尺寸，避免 PDF 过大
  let pipeline = sharp(file).extract({ left, top, width, height });
  pipeline = pipeline.resize({ width: 900, height: 900, fit: 'inside', withoutEnlargement: true });
  const isPng = /\.png$/i.test(img.filename || '');
  const buf = isPng
    ? await pipeline.png({ compressionLevel: 9 }).toBuffer()
    : await pipeline.jpeg({ quality: 88 }).toBuffer();
  return {
    dataUrl: `data:${isPng ? 'image/png' : 'image/jpeg'};base64,${buf.toString('base64')}`,
    width,
    height,
  };
}

async function buildImageData(job) {
  const map = {};
  for (const img of job.images || []) {
    // omit 的图不进 PDF；其余（缩略图/整页/锚点备用）都构建
    if ((img.decision || 'thumbnail_inline') === 'omit') continue;
    const data = await croppedImage(job, img);
    if (data) map[img.id] = data;
  }
  return map;
}

function countAppendixImages(job) {
  return (job.images || []).filter(im => {
    const d = im.decision || 'thumbnail_inline';
    return d === 'full_page' || d === 'thumbnail_inline';
  }).length;
}

function collectWarnings(job) {
  const warnings = [];
  const tasks = job.tasks || [];
  const badTasks = tasks.filter(t => (t.issues || []).length);
  if (badTasks.length) {
    const detail = badTasks.map(t => `第${tasks.indexOf(t) + 1}项缺少：${t.issues.join('、')}`).join('；');
    warnings.push(`有 ${badTasks.length} 项任务可能没有完整保留老师的要求（${detail}），打印前请核对老师原话。`);
  }
  const pendingTexts = [];
  (job.pending || []).forEach(p => pendingTexts.push(p));
  tasks.forEach((t, idx) => (t.uncertain || []).forEach(u => pendingTexts.push(`第${idx + 1}项：${u}`)));
  if (pendingTexts.length) {
    const shown = pendingTexts.slice(0, 5).join('；');
    warnings.push(`还有 ${pendingTexts.length} 条待确认信息：${shown}${pendingTexts.length > 5 ? '…' : ''}，打印前请核对一下。`);
  }
  // source_quote 防幻觉校验：引文对不上原文的图片决策需要人工复核
  (job.images || []).forEach((im, i) => {
    if (im.sourceQuote && im.quoteValid === false) {
      warnings.push(`第 ${i + 1} 张图的原文引文对不上老师原话，AI 的图片判定可能不可靠，请在下方决策表里人工确认。`);
    }
  });
  const unbound = (job.images || []).filter(im =>
    (im.decision || 'thumbnail_inline') !== 'omit' && !tasks.some(t => t.id === im.taskId));
  if (unbound.length) {
    warnings.push(`有 ${unbound.length} 张图片没有匹配到具体任务，已默认放在第 1 项任务下面。`);
  }
  return warnings;
}

function printHtmlToPdf(browser, htmlFile, pdfFile) {
  return new Promise((resolve, reject) => {
    try { fsp.rmSync(pdfFile, { force: true }); } catch (e) { /* ignore */ }
    const profileDir = path.join(store.dataDir(), '.edge-profile');
    fsp.mkdirSync(profileDir, { recursive: true });
    const args = [
      '--headless=new',
      '--disable-gpu',
      '--no-pdf-header-footer',
      '--disable-extensions',
      '--disable-background-networking',
      '--no-first-run',
      '--disable-sync',
      `--user-data-dir=${profileDir}`,
      `--print-to-pdf=${pdfFile}`,
      pathToFileURL(htmlFile).href,
    ];
    const child = spawn(browser, args, { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
    let stderr = '';
    child.stderr.on('data', d => { stderr += d.toString(); if (stderr.length > 4000) stderr = stderr.slice(-2000); });
    const timer = setTimeout(() => {
      try { child.kill(); } catch (e) { /* ignore */ }
      reject(new Error('生成 PDF 超时，请重试。'));
    }, 60000);
    child.on('error', err => {
      clearTimeout(timer);
      reject(new Error(`无法启动浏览器生成 PDF：${err.message}`));
    });
    child.on('close', code => {
      clearTimeout(timer);
      if (fsp.existsSync(pdfFile) && fsp.statSync(pdfFile).size > 500) {
        resolve();
      } else {
        reject(new Error(`PDF 生成失败（退出码 ${code}）${stderr ? '：' + stderr.slice(-300) : ''}`));
      }
    });
  });
}

async function countPdfPages(pdfFile) {
  const bytes = fsp.readFileSync(pdfFile);
  const doc = await PDFDocument.load(bytes, { ignoreEncryption: true });
  return doc.getPageCount();
}

async function renderPreviewHtml(job) {
  const data = await buildImageData(job);
  const settings = store.readSettings();
  return renderSheetHtml(job, data, { fontPt: 18, childName: settings.childName });
}

async function generatePdf(job) {
  const browser = findBrowser();
  if (!browser) {
    const err = new Error('没有找到 Microsoft Edge 或 Chrome 浏览器，无法生成 PDF。请在环境变量 EDGE_PATH 中指定浏览器路径。');
    err.status = 500;
    throw err;
  }
  const data = await buildImageData(job);
  const settings = store.readSettings();
  const warnings = collectWarnings(job);
  // 页数预算 = 清单 1 页 + 附页数量（每张要打印的图独占一页）
  const appendixCount = countAppendixImages(job);
  const targetPages = 1 + appendixCount;
  const pdfFile = store.pdfPath(job.id);
  const htmlFile = store.htmlPath(job.id);
  // 清单页不再放图，只按字号降级（16pt 下限）
  const attempts = [
    { fontPt: 18 },
    { fontPt: 17 },
    { fontPt: 16 },
  ];
  let final = null;

  for (const layout of attempts) {
    const html = renderSheetHtml(job, data, { ...layout, childName: settings.childName });
    fsp.writeFileSync(htmlFile, html, 'utf8');
    await printHtmlToPdf(browser, htmlFile, pdfFile);
    const pages = await countPdfPages(pdfFile);
    final = { ...layout, pages };
    if (pages <= targetPages) break;
  }
  if (final.pages > targetPages) {
    warnings.push(`任务比较多，清单排到了 ${final.pages - appendixCount} 页（另含材料附页 ${appendixCount} 页）。想压缩可以在下方任务修正区里精简文字。`);
  }
  return {
    pdfPath: pdfFile,
    pages: final.pages,
    fontPt: final.fontPt,
    warnings,
    browser,
  };
}

module.exports = { generatePdf, renderPreviewHtml, buildImageData, findBrowser, collectWarnings, countPdfPages };
