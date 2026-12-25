'use strict';

// 根据原文里图片标记 [[IMG1]] 所在的位置，把图片绑定到对应的任务 / 子项，
// 不依赖 AI 识别图片内容。

const MARKER_RE = /\[\[IMG(\d+)\]\]/g;

function stripMarkers(s) {
  return String(s || '')
    .replace(MARKER_RE, '')
    .replace(/\[图片\]/g, '');
}

function normText(s) {
  return String(s || '').replace(/[\s，。；：、,.;:!?（）()《》“”"'’‘\-—_·]/g, '');
}

function bigrams(s) {
  const set = new Set();
  for (let i = 0; i < s.length - 1; i++) set.add(s.slice(i, i + 2));
  return set;
}

function diceSim(a, b) {
  const na = normText(a);
  const nb = normText(b);
  if (!na || !nb) return 0;
  if (na === nb) return 1;
  if (na.includes(nb) || nb.includes(na)) {
    const ratio = Math.min(na.length, nb.length) / Math.max(na.length, nb.length);
    return 0.5 + 0.5 * ratio;
  }
  const ba = bigrams(na);
  const bb = bigrams(nb);
  if (!ba.size || !bb.size) return 0;
  let inter = 0;
  for (const g of ba) if (bb.has(g)) inter++;
  return (2 * inter) / (ba.size + bb.size);
}

// 解析带标记的原文，得到每个图片标记所在行的上下文文字
function parseMarkedLines(markedText) {
  const text = String(markedText || '').replace(/\r\n/g, '\n');
  const lines = text.split('\n');
  const markers = [];
  let lastNonEmpty = '';
  lines.forEach((line, lineIdx) => {
    const re = new RegExp(MARKER_RE.source, 'g');
    const cleaned = line.replace(re, '').replace(/\[图片\]/g, '').trim();
    let m;
    while ((m = re.exec(line))) {
      markers.push({
        num: Number(m[1]),
        lineIdx,
        ctx: cleaned || lastNonEmpty,
      });
    }
    if (cleaned) lastNonEmpty = cleaned;
  });
  return markers;
}

function effectiveStep(im, stepsLen) {
  const idx = Number.isInteger(im.stepIndex) ? im.stepIndex : -1;
  return idx >= 0 && idx < stepsLen ? idx : -1;
}

/**
 * @param {string} markedText 含 [[IMG1]] 标记的老师原文
 * @param {number} imageCount 图片数量
 * @param {Array} tasks AI 输出的任务数组（含 instruction/steps/originalText）
 * @returns {Array<{imageId:string, taskId:string|null, stepIndex:number}>}
 */
function bindImagesByPosition(markedText, imageCount, tasks) {
  const result = [];
  const list = Array.isArray(tasks) ? tasks : [];
  const markers = parseMarkedLines(markedText);
  for (let i = 1; i <= imageCount; i++) {
    const marker = markers.find(x => x.num === i)
      || (markers.length === imageCount ? markers[i - 1] : null);
    let bestTask = null;
    let bestTaskScore = 0;
    let bestStep = -1;
    if (marker && marker.ctx) {
      for (const t of list) {
        const inst = stripMarkers(t.instruction || '');
        const orig = stripMarkers(t.originalText || '');
        const steps = (t.steps || []).map(stripMarkers);
        const corpus = normText(`${inst}${steps.join('')}${orig}`);
        const scores = [
          diceSim(marker.ctx, orig),
          diceSim(marker.ctx, inst),
          ...steps.map(s => diceSim(marker.ctx, s)),
          diceSim(marker.ctx, corpus),
        ];
        const score = Math.max(...scores);
        if (score > bestTaskScore) {
          bestTaskScore = score;
          bestTask = t;
        }
      }
      if (bestTask) {
        const steps = (bestTask.steps || []).map(stripMarkers);
        if (steps.length) {
          let bestStepScore = 0;
          let bestStepIdx = -1;
          steps.forEach((s, idx) => {
            const sc = diceSim(marker.ctx, s);
            if (sc > bestStepScore) {
              bestStepScore = sc;
              bestStepIdx = idx;
            }
          });
          const firstLine = stripMarkers(String(bestTask.originalText || '').split(/\n/)[0] || '');
          const mainScore = Math.max(
            diceSim(marker.ctx, stripMarkers(bestTask.instruction || '')),
            diceSim(marker.ctx, firstLine)
          );
          if (bestStepScore >= 0.45 && bestStepScore >= mainScore - 0.05) {
            bestStep = bestStepIdx;
          } else {
            bestStep = -1;
          }
        }
      }
    }
    if (!bestTask && list.length) bestTask = list[0];
    result.push({
      imageId: `img${i}`,
      taskId: bestTask ? bestTask.id : null,
      stepIndex: bestStep,
    });
  }
  return result;
}

module.exports = {
  MARKER_RE,
  stripMarkers,
  parseMarkedLines,
  bindImagesByPosition,
  diceSim,
  effectiveStep,
};
