'use strict';

// 忠实性校验：老师原句里的数量、遍数、页码/课文/单元引用、书名、方法关键词，
// 必须出现在孩子版文案里；缺失则提示家长，不静默通过。

const CN_DIGITS = { 零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };

function parseNumToken(str) {
  if (/^\d+$/.test(str)) return parseInt(str, 10);
  if (str.length === 1) return CN_DIGITS[str] !== undefined ? CN_DIGITS[str] : null;
  let m = str.match(/^十([一二三四五六七八九])$/);
  if (m) return 10 + CN_DIGITS[m[1]];
  m = str.match(/^([一二三四五六七八九])十([一二三四五六七八九])?$/);
  if (m) return CN_DIGITS[m[1]] * 10 + (m[2] ? CN_DIGITS[m[2]] : 0);
  return null;
}

function toChinese(n) {
  if (!Number.isFinite(n) || n < 0 || n > 99) return null;
  const d = ['零', '一', '二', '三', '四', '五', '六', '七', '八', '九'];
  if (n < 10) return d[n];
  if (n === 10) return '十';
  if (n < 20) return '十' + d[n - 10];
  const tens = Math.floor(n / 10);
  const ones = n % 10;
  return d[tens] + '十' + (ones ? d[ones] : '');
}

function numPattern(n) {
  const cn = toChinese(n);
  return cn ? `(?:${n}|${cn})` : `${n}`;
}

// 老师原句中要求孩子照做的具体方法关键词，改写时不能丢
const METHOD_KEYWORDS = [
  '盖住拼音', '打乱顺序', '书空', '田字格', '笔顺', '听写', '背诵',
  '认读', '预习', '默写', '朗读', '签字', '圈出', '标出', '自然段', '贴',
];

function extractRequirements(originalText) {
  const text = String(originalText || '').replace(/\u3000/g, ' ');
  const reqs = [];
  const seen = new Set();
  const add = (label, test) => {
    if (seen.has(label)) return;
    seen.add(label);
    reqs.push({ label, test });
  };

  // 1) 数字 + 量词（排除“第七单元”这类已在引用里处理的）
  const numRe = /(?<!第)(\d+|[一二两三四五六七八九十]+)\s*(遍|页|次|个|行|课|单元|分钟|字|题)/g;
  for (const m of text.matchAll(numRe)) {
    const n = parseNumToken(m[1]);
    const unit = m[2];
    if (n === null) continue;
    const pat = numPattern(n);
    add(`${n}${unit}`, child => new RegExp(`${pat}\\s*${unit}`).test(child));
  }

  // 2) 第X课/第X单元/第X页/园地X/《书名》
  const refRe = /第\s*([一二三四五六七八九十\d]+)\s*(课|单元|页|节)|园地\s*([一二三四五六七八九十\d]+)|《([^》]{1,20})》/g;
  for (const m of text.matchAll(refRe)) {
    if (m[1]) {
      const n = parseNumToken(m[1]);
      if (n === null) continue;
      const unit = m[2];
      const pat = numPattern(n);
      add(`第${n}${unit}`, child => new RegExp(`第\\s*${pat}\\s*${unit}`).test(child));
    } else if (m[3]) {
      const n = parseNumToken(m[3]);
      if (n === null) continue;
      const pat = numPattern(n);
      add(`园地${n}`, child => new RegExp(`园地\\s*${pat}`).test(child));
    } else if (m[4]) {
      const title = m[4];
      add(`《${title}》`, child => child.includes(title));
    }
  }

  // 3) 方法关键词
  for (const kw of METHOD_KEYWORDS) {
    if (text.includes(kw)) {
      add(kw, child => child.includes(kw));
    }
  }

  return reqs;
}

function checkFaithfulness(originalText, childText) {
  const original = String(originalText || '').replace(/\u3000/g, ' ');
  if (!original.trim()) return [];
  const child = String(childText || '').replace(/\u3000/g, ' ');
  const missing = [];
  for (const req of extractRequirements(original)) {
    if (!req.test(child)) missing.push(req.label);
  }
  return missing;
}

function childCorpus(task) {
  const steps = Array.isArray(task.steps) ? task.steps : [];
  return [task.instruction, ...steps, task.criteria, task.materials, task.needParent]
    .filter(Boolean)
    .join('；');
}

function attachIssues(job) {
  for (const task of job.tasks || []) {
    task.issues = checkFaithfulness(task.originalText, childCorpus(task));
  }
  return job;
}

module.exports = { extractRequirements, checkFaithfulness, attachIssues, childCorpus, toChinese, parseNumToken };
