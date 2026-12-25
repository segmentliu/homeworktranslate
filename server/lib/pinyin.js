'use strict';

const { pinyin } = require('pinyin-pro');

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, c => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

// 中文排版避头尾：这些标点跟前面的字粘在一起，开括号/开引号跟后面的字粘在一起
const CLOSE_PUNCT = new Set(['，', '。', '、', '；', '：', '！', '？', '）', '》', '」', '』', '”', '’', '…', '—', '～', '·', ',', '.', ';', ':', '!', '?', ')']);
const OPEN_PUNCT = new Set(['（', '《', '「', '『', '“', '‘', '(', '【']);

function tokZh(ch, py) {
  return `<span class="tok"><span class="py">${escapeHtml(py)}</span><span class="ch">${escapeHtml(ch)}</span></span>`;
}

function tokPlain(ch, isSpace) {
  const cls = isSpace ? 'tok plain space' : 'tok plain';
  return `<span class="${cls}"><span class="py" aria-hidden="true">&nbsp;</span><span class="ch">${escapeHtml(ch)}</span></span>`;
}

/**
 * 全篇注音：每个汉字上方显示带声调拼音，数字/字母/标点不注音。
 * 用 inline-flex 的两行小格子代替 <ruby>，打印时基线更稳、不会错位。
 * 标点会与相邻汉字编成不可拆的小组，避免行首出现孤立的句号/逗号。
 */
function annotate(text) {
  const src = String(text == null ? '' : text);
  if (!src) return '';
  const lines = src.split(/\r?\n/);
  return lines.map(line => {
    if (!line) return '<br>';
    const items = pinyin(line, { type: 'all', toneType: 'symbol' });
    const units = [];
    let pendingOpen = [];

    const pushUnit = (tokHtml) => {
      units.push([...pendingOpen, tokHtml]);
      pendingOpen = [];
    };

    for (const item of items) {
      const origin = item.origin;
      if (item.isZh && item.pinyin) {
        pushUnit(tokZh(origin, item.result || item.pinyin));
        continue;
      }
      for (const ch of Array.from(origin)) {
        const isSpace = /\s/.test(ch);
        const html = tokPlain(ch, isSpace);
        if (!isSpace && CLOSE_PUNCT.has(ch) && units.length && !pendingOpen.length) {
          units[units.length - 1].push(html);
        } else if (!isSpace && OPEN_PUNCT.has(ch)) {
          pendingOpen.push(html);
        } else {
          pushUnit(html);
        }
      }
    }
    if (pendingOpen.length) units.push(pendingOpen);
    return units.map(u => `<span class="tok-unit">${u.join('')}</span>`).join('');
  }).join('<br>');
}

/** 纯文本注音数据：返回 [{ch, py, isZh}]，供测试与检查 */
function annotateData(text) {
  const items = pinyin(String(text || ''), { type: 'all', toneType: 'symbol' });
  return items.map(it => ({
    ch: it.origin,
    py: it.isZh ? (it.result || it.pinyin || '') : '',
    isZh: Boolean(it.isZh),
  }));
}

module.exports = { annotate, annotateData, escapeHtml };
