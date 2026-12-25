'use strict';

const { annotate, escapeHtml } = require('./pinyin');

const FIG_NUMS = ['①', '②', '③', '④', '⑤', '⑥', '⑦', '⑧', '⑨', '⑩', '⑪', '⑫'];

const WEEKDAYS = ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'];

function dateLabel(dateStr) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateStr || ''));
  if (!m) return escapeHtml(dateStr || '');
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  const wd = WEEKDAYS[d.getDay()];
  return annotate(`${Number(m[2])}月${Number(m[3])}日 ${wd}`);
}

function metaItem(label, value) {
  if (!value) return '';
  return `<span class="meta-item"><span class="chip-k">${annotate(label)}</span><span class="chip-v">${annotate(value)}</span></span>`;
}

function buildTaskCard(task, idx, ctx) {
  const { materialByTask, materialPageById } = ctx;
  const steps = Array.isArray(task.steps) ? task.steps.filter(Boolean) : [];
  const list = materialByTask[task.id] || [];

  const stepsHtml = steps.length
    ? `<div class="steps">${steps.map((s, i) =>
        `<div class="step"><span class="step-box" aria-hidden="true"></span><span class="step-no">${annotate(`第${i + 1}项`)}</span><span class="step-text">${annotate(s)}</span></div>`
      ).join('')}</div>`
    : '';

  // 作业级图片定位锚点：给孩子的指令式短句，直接说翻到第几页看图；纸质已发的图不打附页
  const pages = [...new Set(list.filter(im => im.__printed).map(im => materialPageById[im.id]).filter(Boolean))].sort((a, b) => a - b);
  const skipped = list.filter(im => !im.__printed);
  let anchorLine = '';
  if (pages.length && skipped.length) anchorLine = `翻开第${pages.join('、')}页 看图片；另一张图片已发纸质版`;
  else if (pages.length) anchorLine = `翻开第${pages.join('、')}页 看图片`;
  else if (skipped.length) anchorLine = `这个作业的图片老师已发纸质版，不用翻页`;
  const anchorHtml = anchorLine
    ? `<div class="anchor-line">${annotate(anchorLine)}</div>`
    : '';

  return `
  <article class="task">
    <div class="task-head">
      <span class="t-label">${annotate(`第${idx + 1}个作业`)}</span>
      <div class="inst-text">${annotate(task.instruction)}</div>
    </div>
    ${stepsHtml}
    ${anchorHtml}
  </article>`;
}

function buildHeaderRight(ctx) {
  const childName = ctx.childName || '';
  return `
  <div class="head-right">
    <div class="name-line"><span>${annotate('姓名')}</span><span class="name-blank">${escapeHtml(childName)}</span></div>
    <div class="stars-line"><span class="foot-title-inline">${annotate('每完成一项，涂一颗星')}</span><span class="stars-row">${'☆'.repeat(8)}</span></div>
    <div class="sign-line">${annotate('爸爸妈妈签字：____________')}</div>
  </div>`;
}

// 把覆盖项范围规格（"2" / "1-3" / "1,3,5"）合成“第1~3项”“第1、3、5项”式标注
function itemsLabel(spec) {
  const nums = [...new Set(String(spec || '').split(/[,，]/).flatMap(s => {
    s = s.trim();
    const m = /^(\d+)(?:[-~](\d+))?$/.exec(s);
    if (!m) return [];
    let a = Number(m[1]);
    let b = m[2] ? Number(m[2]) : a;
    if (b < a) [a, b] = [b, a];
    const out = [];
    for (let i = a; i <= b && out.length < 30; i++) out.push(i);
    return out;
  }))].filter(n => n > 0).sort((x, y) => x - y);
  if (!nums.length) return '';
  const segs = [];
  let start = nums[0];
  let end = nums[0];
  for (let i = 1; i < nums.length; i++) {
    if (nums[i] === end + 1) end = nums[i];
    else { segs.push([start, end]); start = end = nums[i]; }
  }
  segs.push([start, end]);
  return `第${segs.map(([a, b]) => (a === b ? `${a}` : `${a}~${b}`)).join('、')}项`;
}

function buildCss() {
  return `
  @page { size: A4; margin: 12mm; }
  * { box-sizing: border-box; }
  html, body { margin: 0; padding: 0; }
  body {
    background: #fff; color: #111;
    font-family: "KaiTi", "楷体", "STKaiti", "Microsoft YaHei", "SimSun", sans-serif;
    -webkit-print-color-adjust: exact; print-color-adjust: exact;
  }
  .sheet { font-size: var(--fs, 18pt); line-height: 1.3; color: #111; }
  .tok-unit { display: inline-flex; align-items: flex-end; vertical-align: bottom; break-inside: avoid; }
  .tok { display: inline-flex; flex-direction: column; align-items: center; vertical-align: bottom; line-height: 1.05; margin: 0 0.012em; break-inside: avoid; }
  .tok .py { font-family: Arial, "Microsoft YaHei", sans-serif; font-size: 0.55em; font-weight: 700; line-height: 1.1; height: 1.12em; white-space: nowrap; }
  .tok .ch { line-height: 1.08; white-space: pre; }
  .tok.plain .py { visibility: hidden; }
  .sheet-head { display: flex; justify-content: space-between; align-items: flex-end; border-bottom: 3px solid #111; padding-bottom: 1.8mm; margin-bottom: 2.6mm; }
  .sheet-title { font-size: 1.32em; font-weight: 800; letter-spacing: .02em; line-height: 1.1; }
  .sheet-sub { font-size: .74em; margin-top: 1mm; font-weight: 700; }
  .head-right { text-align: right; font-size: .72em; font-weight: 700; white-space: nowrap; }
  .name-line { display: flex; align-items: flex-end; justify-content: flex-end; gap: 1mm; }
  .name-blank { display: inline-block; min-width: 26mm; border-bottom: 1.5px solid #111; text-align: center; line-height: 1.1; padding: 0 1mm; font-family: "Microsoft YaHei", sans-serif; font-weight: 600; font-size: .9em; }
  .stars-line { display: flex; align-items: baseline; justify-content: flex-end; gap: 2mm; margin-top: 1.4mm; white-space: nowrap; }
  .foot-title-inline { font-weight: 800; }
  .stars-row { font-family: "Segoe UI Symbol", "Arial", sans-serif; letter-spacing: .5mm; white-space: nowrap; }
  .sign-line { margin-top: 1mm; white-space: nowrap; font-family: "KaiTi", "Microsoft YaHei", sans-serif; }
  .tasks { display: grid; grid-template-columns: 1fr 1fr; gap: 0 4.2mm; align-items: start; }
  .task { border: 2px solid #111; border-radius: 3mm; padding: 2.6mm 3.4mm 2.4mm; margin: 0 0 4.2mm; break-inside: avoid; background: #fff; }
  .task-head { display: block; }
  .t-label { display: inline-block; background: #111; color: #fff; border-radius: 1.5mm; padding: .35mm 2.2mm; font-weight: 800; line-height: 1.35; white-space: nowrap; margin-bottom: 1.4mm; }
  .t-label .tok .py { font-size: .55em; }
  .inst-text { display: block; font-weight: 800; line-height: 1.25; }
  .steps { margin: 1.6mm 0 0 1.2mm; }
  .step { display: flex; align-items: flex-start; gap: 1.8mm; margin-top: 1.6mm; line-height: 1.3; break-inside: avoid; }
  .step-box { flex: 0 0 auto; width: 5mm; height: 5mm; border: 1.8px solid #111; border-radius: 1.2mm; margin-top: .5em; }
  .step-no { flex: 0 0 auto; font-weight: 800; white-space: nowrap; }
  .step-no .tok .py { font-size: .6em; }
  .step-text { flex: 1 1 auto; min-width: 0; font-weight: 400; }
  .anchor-line { margin: 1.8mm 0 0 2mm; font-size: .8em; font-weight: 700; color: #444; line-height: 1.3; }
  .anchor-line .tok .py { font-size: .6em; }
  .fullpages { break-before: page; page-break-before: always; }
  .fullpage-fig { margin: 0; text-align: center; break-inside: avoid; }
  .fp-head {
    display: flex; align-items: center; gap: 2.5mm;
    border: 2.2px solid #111; border-radius: 2mm;
    padding: 2mm 3mm; margin-bottom: 3mm; text-align: left;
  }
  .fp-tag { flex: 0 0 auto; background: #111; color: #fff; border-radius: 1.5mm; padding: .35mm 2.2mm; font-weight: 800; line-height: 1.35; white-space: nowrap; }
  .fp-tag .tok .py { font-size: .55em; }
  .fp-title { flex: 1 1 auto; min-width: 0; font-weight: 800; }
  .fp-title .tok .py { font-size: .55em; }
  .fullpage-fig img { display: block; margin: 0 auto; max-width: 100%; max-height: 228mm; width: auto; height: auto; }
  .fp-cap { margin-top: 1.5mm; font-size: .8em; font-weight: 700; text-align: center; }
  .fp-cap .tok .py { font-size: .6em; }
  .page-no { font-size: .7em; color: #555; text-align: right; font-family: Arial, "Microsoft YaHei", sans-serif; font-weight: 700; }
  .page-no .tok { vertical-align: baseline; }
  .page-no .tok .py { font-size: .55em; }
  .list-sheet > .page-no { margin-top: auto; padding-top: 3mm; }
  .fullpage-fig .page-no { margin-top: 1.5mm; text-align: center; }
  .list-sheet { display: flex; flex-direction: column; }
  @media screen {
    body { background: #d9d9d9; padding: 6mm 0; }
    .sheet { width: 100%; max-width: 210mm; min-height: 0; margin: 0 auto; padding: 9mm 8mm; background: #fff; box-shadow: 0 2mm 8mm rgba(0,0,0,.25); }
  }
  @media print {
    body { background: #fff; }
    .sheet { width: auto; min-height: 0; margin: 0; padding: 0; box-shadow: none; }
    .list-sheet { min-height: 262mm; }
  }
  `;
}

/**
 * @param {object} job
 * @param {Record<string,{dataUrl:string,width:number,height:number}>} imageData
 * @param {{fontPt?: number}} options
 */
function renderSheetHtml(job, imageData, options = {}) {
  const fontPt = options.fontPt || 18;
  const tasks = job.tasks || [];
  const imgs = (job.images || []).map((im, i) => ({ ...im, _order: i }));
  const taskIds = new Set(tasks.map(t => t.id));
  // 每张非 omit 的图都独占一个附页（材料N），清单页只留带页码的锚点；
  // text_anchor_only = 纸质版已发，不打印，只在清单里留文字指认
  const printed = im => {
    const d = im.decision || 'thumbnail_inline';
    return d === 'full_page' || d === 'thumbnail_inline';
  };
  const pageImgs = imgs.filter(im => imageData[im.id] && printed(im));
  const materialPageById = {};
  pageImgs.forEach((im, i) => {
    materialPageById[im.id] = i + 2; // 第 1 页是清单，附页从第 2 页起
  });
  const printedIds = new Set(pageImgs.map(im => im.id));
  const materialByTask = {};
  imgs.filter(im => imageData[im.id] && im.decision !== 'omit')
    .forEach(im => {
      let tid = im.taskId;
      if (!tid || !taskIds.has(tid)) tid = tasks[0] ? tasks[0].id : null;
      if (!tid) return;
      if (!materialByTask[tid]) materialByTask[tid] = [];
      materialByTask[tid].push({ ...im, __printed: printedIds.has(im.id) });
    });

  const ctx = {
    imageData,
    materialByTask,
    materialPageById,
  };

  const childName = options.childName || '';
  const cards = tasks.map((t, i) => buildTaskCard(t, i, ctx)).join('');
  const dateStr = options.dateLabel !== undefined ? options.dateLabel : dateLabel(job.date);
  const taskNoById = {};
  tasks.forEach((t, i) => { taskNoById[t.id] = i + 1; });
  const fullPagesHtml = pageImgs.length
    ? `<section class="fullpages">${pageImgs.map(im => {
        let tid = im.taskId;
        if (!tid || !taskIds.has(tid)) tid = tasks[0] ? tasks[0].id : null;
        const t = tasks.find(x => x.id === tid);
        const taskNo = tid ? taskNoById[tid] : null;
        // 标头只写定位：“第X个作业 第Y项的图片”或“第X个作业 第1~3项的图片”（跨项时按范围合并）
        const itemLabel = im.itemsSpec ? itemsLabel(im.itemsSpec) : null;
        if (!itemLabel && t) {
          const stepCount = Array.isArray(t.steps) ? t.steps.filter(Boolean).length : 0;
          const si = Number.isInteger(im.stepIndex) ? im.stepIndex : -1;
          if (si >= 0 && si < stepCount) itemLabel = `第${si + 1}项`;
        }
        return `<figure class="fullpage-fig">
          <figcaption class="fp-head">
            <span class="fp-tag">${annotate(taskNo ? `第${taskNo}个作业` : '配套材料')}</span>
            ${itemLabel ? `<span class="fp-title">${annotate(`${itemLabel}的图片`)}</span>` : ''}
          </figcaption>
          <img src="${imageData[im.id].dataUrl}" alt="">
          <div class="fp-cap">${annotate(im.caption || '')}</div>
          <div class="page-no">${annotate(`第 ${materialPageById[im.id] || ''} 页`)}</div>
        </figure>`;
      }).join('')}</section>`
    : '';

  const html = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(`${job.date || ''}_${job.subject || '语文'}_任务单`)}</title>
<style>${buildCss()}</style>
</head>
<body>
<div class="sheet" style="--fs:${fontPt}pt">
  <div class="list-sheet">
    <header class="sheet-head">
      <div class="head-left">
        <div class="sheet-title">${annotate('我的今日任务')}</div>
        <div class="sheet-sub">${annotate('一年级语文')} · ${dateStr}</div>
      </div>
      ${buildHeaderRight({ childName })}
    </header>
    <main class="tasks">${cards}</main>
    <div class="page-no">${annotate('第 1 页')}</div>
  </div>
  ${fullPagesHtml}
</div>
</body>
</html>`;
  return html;
}

module.exports = { renderSheetHtml, dateLabel };
