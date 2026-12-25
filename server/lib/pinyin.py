# -*- coding: utf-8 -*-
"""全篇注音：每个汉字上方显示带声调拼音，数字/字母/标点不注音。
用 inline-flex 的两行小格子代替 <ruby>，打印时基线更稳、不会错位。
词级分组：连续中文按 jieba 分词编成不可拆的词单元（词内逐字注音），
避免"生字注音"这类词被拆行；标点与相邻词编组，避头尾。"""

import re
from pypinyin import pinyin as _py, Style

try:
    import jieba
    _JIEBA = True
except Exception:
    _JIEBA = False

_ZH_RE = re.compile(r'[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]')

_ESCAPE_MAP = {'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}


def escape_html(s):
    return ''.join(_ESCAPE_MAP.get(c, c) for c in str(s if s is not None else ''))


# 中文排版避头尾：这些标点跟前面的字粘在一起，开括号/开引号跟后面的字粘在一起
CLOSE_PUNCT = set('，。、；：！？）》」』”’…—～·,.;:!?)]')
OPEN_PUNCT = set('（《「『“‘([【')


def _char_pinyin(ch):
    try:
        res = _py(ch, style=Style.TONE, heteronym=False, strict=False, errors='default')
        if res and res[0] and res[0][0]:
            return res[0][0]
    except Exception:
        pass
    return ''


def _tok_zh(ch, py):
    return '<span class="tok"><span class="py">%s</span><span class="ch">%s</span></span>' % (
        escape_html(py), escape_html(ch))


def _tok_plain(ch, is_space):
    cls = 'tok plain space' if is_space else 'tok plain'
    return '<span class="%s"><span class="py" aria-hidden="true">&nbsp;</span><span class="ch">%s</span></span>' % (
        cls, escape_html(ch))


def _zh_words(line):
    """把一行中的连续中文段按词切分（jieba），返回 [(word, kind)] 列表，
    kind: zh=中文词段 other=非中文段。无 jieba 时逐字返回（保持旧行为）。"""
    out = []
    for seg in re.split(r'([^\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]+)', line):
        if not seg:
            continue
        if _ZH_RE.match(seg[0]):
            if _JIEBA:
                out.extend((w, 'zh') for w in jieba.cut(seg) if w)
            else:
                out.extend((ch, 'zh') for ch in seg)
        else:
            out.append((seg, 'other'))
    return out


def annotate(text):
    src = '' if text is None else str(text)
    if not src:
        return ''
    out_lines = []
    for line in src.split('\n'):
        if not line:
            out_lines.append('<br>')
            continue
        units = []
        pending_open = []

        def push_unit(tok_html):
            units.append(pending_open + [tok_html])
            pending_open.clear()

        for word, kind in _zh_words(line):
            if kind == 'zh':
                # 词单元：词内逐字注音，整体不折行
                toks = ''.join(_tok_zh(ch, _char_pinyin(ch)) for ch in word)
                push_unit(toks)
                continue
            for ch in word:
                is_space = bool(re.match(r'\s', ch))
                html = _tok_plain(ch, is_space)
                if not is_space and ch in CLOSE_PUNCT and units and not pending_open:
                    units[-1].append(html)
                elif not is_space and ch in OPEN_PUNCT:
                    pending_open.append(html)
                else:
                    push_unit(html)
        if pending_open:
            units.append(list(pending_open))
            pending_open.clear()
        out_lines.append(''.join('<span class="tok-unit">%s</span>' % ''.join(u) for u in units))
    return '<br>'.join(out_lines)


def annotate_data(text):
    """纯文本注音数据：返回 [{ch, py, isZh}]，供测试与检查"""
    src = str(text or '')
    out = []
    for ch in src:
        if _ZH_RE.match(ch):
            out.append({'ch': ch, 'py': _char_pinyin(ch), 'isZh': True})
        else:
            out.append({'ch': ch, 'py': '', 'isZh': False})
    return out
