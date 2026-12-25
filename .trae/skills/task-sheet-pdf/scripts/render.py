# -*- coding: utf-8 -*-
"""任务单渲染脚本（skill 附带，自包含，唯一依赖 pypinyin）：
    python render.py <input.json> [output.html]
输入格式见 SKILL.md。渲染逻辑与服务端 template.py 完全一致：
全篇注音、清单纯文字（按学科分组，一页最多两个学科）、每图独占一页附页。"""

import base64
import datetime
import json
import os
import re
import sys

from pypinyin import pinyin as _py, Style

try:
    import jieba
    _JIEBA = True
except Exception:
    _JIEBA = False

_ZH_RE = re.compile(r'[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]')
ESCAPE_MAP = {'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}
CLOSE_PUNCT = set('，。、；：！？）》」』”’…—～·,.;:!?)]')
OPEN_PUNCT = set('（《「『“‘([【')
WEEKDAYS = ['星期一', '星期二', '星期三', '星期四', '星期五', '星期六', '星期日']
SUBJECT_LABELS = {'chinese': '语文', 'math': '数学', 'unknown': '其他'}


def escape_html(s):
    return ''.join(ESCAPE_MAP.get(c, c) for c in str(s if s is not None else ''))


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
        units, pending_open = [], []

        def push_unit(tok):
            units.append(pending_open + [tok])
            pending_open.clear()

        for word, kind in _zh_words(line):
            if kind == 'zh':
                push_unit(''.join(_tok_zh(ch, _char_pinyin(ch)) for ch in word))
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
        out_lines.append(''.join('<span class="tok-unit">%s</span>' % ''.join(u) for u in units))
    return '<br>'.join(out_lines)


def items_label(spec):
    nums = set()
    for seg in re.split(r'[,，]', str(spec or '')):
        m = re.fullmatch(r'\s*(\d+)(?:[-~](\d+))?\s*', seg)
        if not m:
            continue
        a = int(m.group(1))
        b = int(m.group(2)) if m.group(2) else a
        if b < a:
            a, b = b, a
        nums.update(range(a, min(b, a + 29) + 1))
    nums = sorted(n for n in nums if n > 0)
    if not nums:
        return ''
    segs, start, end = [], nums[0], nums[0]
    for n in nums[1:]:
        if n == end + 1:
            end = n
        else:
            segs.append((start, end))
            start = end = n
    segs.append((start, end))
    return '第%s项' % '、'.join('%d' % a if a == b else '%d~%d' % (a, b) for a, b in segs)


def printed(im):
    return (im.get('decision') or 'thumbnail_inline') in ('full_page', 'thumbnail_inline')


def subject_of(task):
    return task.get('subject') if task.get('subject') in SUBJECT_LABELS else 'unknown'


def subject_groups(tasks):
    order, buckets = [], {}
    for t in tasks:
        k = subject_of(t)
        if k not in buckets:
            buckets[k] = []
            order.append(k)
        buckets[k].append(t)
    original = list(order)
    order.sort(key=lambda k: ({'chinese': 0, 'math': 1}.get(k, 2), original.index(k)))
    return [{'key': k, 'label': SUBJECT_LABELS[k], 'tasks': buckets[k]} for k in order]


def list_page_count(tasks):
    groups = subject_groups(tasks)
    return max(1, (len(groups) + 1) // 2)


def layout_rows(all_tasks):
    """layout 字段驱动：full 独占一行；half 两两并排，剩单只整行"""
    rows, buf = [], []
    for t in all_tasks:
        if t.get('layout') == 'half':
            buf.append(t)
            if len(buf) == 2:
                rows.append(buf)
                buf = []
        else:
            if buf:
                rows.append(buf)
                buf = []
            rows.append([t])
    if buf:
        rows.append(buf)
    return rows


def _est_width_units(task):
    def w(s):
        return sum(1.0 if _ZH_RE.match(ch) else 0.62 for ch in s)
    lines = [task.get('instruction') or ''] + [s for s in (task.get('steps') or []) if s]
    m = max((w(x) for x in lines), default=1.0)
    return m + 5


def date_label(date_str):
    m = re.fullmatch(r'(\d{4})-(\d{2})-(\d{2})', str(date_str or ''))
    if not m:
        return annotate(str(date_str or ''))
    d = datetime.date(int(m.group(1)), int(m.group(2)), int(m.group(3)))
    return annotate('%d月%d日 %s' % (int(m.group(2)), int(m.group(3)), WEEKDAYS[d.weekday()]))


def build_task_card(task, idx, material_by_task, material_page_by_id):
    steps = [s for s in (task.get('steps') or []) if s]
    mats = material_by_task.get(task['id'], [])
    steps_html = ''
    if steps:
        items = ['<div class="step"><span class="step-box" aria-hidden="true"></span>'
                 '<span class="step-no">%s</span><span class="step-text">%s</span></div>'
                 % (annotate('第%d项' % (i + 1)), annotate(s)) for i, s in enumerate(steps)]
        if len(items) >= 5:  # 条目多时内部双列，长卡高度减半
            half = (len(items) + 1) // 2
            steps_html = ('<div class="steps two-col">'
                          '<div class="step-col">%s</div><div class="step-col">%s</div></div>'
                          % (''.join(items[:half]), ''.join(items[half:])))
        else:
            steps_html = '<div class="steps">%s</div>' % ''.join(items)
    pages = sorted({material_page_by_id[im['id']] for im in mats
                    if im['__printed'] and material_page_by_id.get(im['id'])})
    skipped = [im for im in mats if not im['__printed']]
    if pages and skipped:
        anchor = '翻开第%s页 看图片；另一张图片已发纸质版' % '、'.join(map(str, pages))
    elif pages:
        anchor = '翻开第%s页 看图片' % '、'.join(map(str, pages))
    elif skipped:
        anchor = '这个作业的图片老师已发纸质版，不用翻页'
    else:
        anchor = ''
    return ('<article class="task"><div class="task-head">'
            '<span class="t-label">%s</span><div class="inst-text">%s</div></div>%s%s</article>'
            ) % (annotate('第%d个作业' % (idx + 1)), annotate(task.get('instruction') or ''),
                 steps_html, '<div class="anchor-line">%s</div>' % annotate(anchor) if anchor else '')


def build_css():
    return open(os.path.join(os.path.dirname(os.path.abspath(__file__)), 'layout.css'),
                encoding='utf-8').read() if os.path.exists(
        os.path.join(os.path.dirname(os.path.abspath(__file__)), 'layout.css')) else DEFAULT_CSS


def render(data):
    tasks = data.get('tasks') or []
    images = data.get('images') or []
    font_pt = data.get('fontPt') or 18
    child_name = data.get('childName') or ''
    image_data = {}
    base_dir = os.path.dirname(os.path.abspath(sys.argv[1]))
    for im in images:
        url = im.get('dataUrl')
        if not url and im.get('file'):
            path = im['file'] if os.path.isabs(im['file']) else os.path.join(base_dir, im['file'])
            buf = open(path, 'rb').read()
            is_png = buf[:2] == b'\x89P'
            url = 'data:image/%s;base64,%s' % ('png' if is_png else 'jpeg', base64.b64encode(buf).decode())
        image_data[im['id']] = {'dataUrl': url or ''}

    task_ids = {t['id'] for t in tasks}
    page_imgs = [im for im in images if image_data.get(im['id']) and printed(im)]
    list_count = 1  # 清单固定单页
    material_page_by_id = {im['id']: list_count + 1 + i for i, im in enumerate(page_imgs)}
    printed_ids = {im['id'] for im in page_imgs}
    material_by_task = {}
    for im in images:
        if not image_data.get(im['id']) or im.get('decision') == 'omit':
            continue
        tid = im.get('taskId') if im.get('taskId') in task_ids else (tasks[0]['id'] if tasks else None)
        if tid:
            material_by_task.setdefault(tid, []).append(dict(im, __printed=im['id'] in printed_ids))

    single = len({subject_of(t) for t in tasks}) <= 1
    dl = date_label(data.get('date'))
    head = ('<header class="sheet-head">'
            '<span class="sheet-title">%s</span>'
            '<span class="name-line">%s<span class="name-blank">%s</span></span>'
            '<span class="date-line">%s</span>'
            '<span class="sign-line">%s</span></header>') % (
        annotate('我的今日任务'),
        annotate('姓名'), annotate(child_name or ' '),
        dl, annotate('爸爸妈妈签字：____________'))

    body_html, last_subject = [], None
    for row in layout_rows(tasks):
        if not single:
            subj = subject_of(row[0])
            if subj != last_subject:
                body_html.append('<div class="subj-head"><span class="subj-label">%s</span></div>'
                                 % annotate(SUBJECT_LABELS[subj]))
                last_subject = subj
        cards = ''.join(build_task_card(t, tasks.index(t), material_by_task, material_page_by_id)
                        for t in row)
        body_html.append('<div class="task-row" style="grid-template-columns:repeat(%d,1fr)">%s</div>'
                         % (len(row), cards))
    notes = data.get('notes') or data.get('parentNotes') or []
    notes_html = ''
    if notes:
        items = ''.join('<div class="note-item">%s</div>' % annotate(n) for n in notes)
        notes_html = ('<div class="notes-box"><div class="notes-title">%s</div>%s</div>'
                      % (annotate('给爸爸妈妈的备注'), items))
    page_html = ('<div class="list-page">%s<main class="tasks">%s</main>%s<div class="page-no">%s</div></div>'
                 % (head, ''.join(body_html), notes_html, annotate('第 1 页')))

    appendix = ''
    if page_imgs:
        figs = []
        for im in page_imgs:
            tid = im.get('taskId') if im.get('taskId') in task_ids else (tasks[0]['id'] if tasks else None)
            task = next((t for t in tasks if t['id'] == tid), None)
            task_no = tasks.index(task) + 1 if task else None
            label = items_label(im.get('itemsSpec') or '') or None
            if not label and task:
                n = len([s for s in task.get('steps') or [] if s])
                si = im.get('stepIndex')
                si = si if isinstance(si, int) and si >= 0 else -1
                if 0 <= si < n:
                    label = '第%d项' % (si + 1)
            tag = annotate('第%d个作业' % task_no) if task_no else annotate('配套材料')
            title = '<span class="fp-title">%s</span>' % annotate('%s的图片' % label) if label else ''
            figs.append(('<figure class="fullpage-fig">'
                         '<figcaption class="fp-head"><span class="fp-tag">%s</span>%s</figcaption>'
                         '<img src="%s" alt=""><div class="fp-cap">%s</div>'
                         '<div class="page-no">%s</div></figure>') % (
                tag, title, image_data[im['id']]['dataUrl'],
                annotate(im.get('caption') or ''),
                annotate('第 %d 页' % material_page_by_id.get(im['id'], ''))))
        appendix = '<section class="fullpages">%s</section>' % ''.join(figs)

    return '''<!DOCTYPE html>
<html lang="zh-CN">
<head><meta charset="utf-8"><title>%s</title><style>%s</style></head>
<body><div class="sheet" style="--fs:%dpt">
%s
%s
</div></body>
</html>''' % (escape_html('%s_%s_任务单' % (data.get('date') or '', data.get('subject') or '语文')),
              build_css(), font_pt, page_html, appendix)


DEFAULT_CSS = '''
@page { size: A4; margin: 9mm; }
* { box-sizing: border-box; }
html, body { margin: 0; padding: 0; }
body { background: #fff; color: #111; font-family: "KaiTi", "楷体", "STKaiti", "Microsoft YaHei", "SimSun", sans-serif; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
.sheet { font-size: var(--fs, 18pt); line-height: 1.3; color: #111; }
.tok-unit { display: inline-flex; align-items: flex-end; vertical-align: bottom; break-inside: avoid; }
.tok { display: inline-flex; flex-direction: column; align-items: center; vertical-align: bottom; line-height: 1.05; margin: 0 0.012em; break-inside: avoid; }
.tok .py { font-family: Arial, "Microsoft YaHei", sans-serif; font-size: 0.55em; font-weight: 700; line-height: 1.1; height: 1.12em; white-space: nowrap; }
.tok .ch { line-height: 1.08; white-space: pre; }
.tok.plain .py { visibility: hidden; }
.sheet-head { display: flex; align-items: baseline; gap: 3mm; border-bottom: 3px solid #111; padding-bottom: 1.2mm; margin-bottom: 2mm; }
.sheet-title { font-size: 1.25em; font-weight: 800; letter-spacing: .02em; line-height: 1.1; white-space: nowrap; }
.name-line { display: inline-flex; align-items: baseline; gap: 1mm; font-size: .75em; font-weight: 700; white-space: nowrap; }
.name-blank { display: inline-block; min-width: 24mm; border-bottom: 1.5px solid #111; text-align: center; line-height: 1.35; padding: 0 1mm; font-family: "Microsoft YaHei", sans-serif; font-weight: 600; }
.date-line { font-size: .75em; font-weight: 700; white-space: nowrap; }
.sign-line { margin-left: auto; font-size: .75em; font-weight: 700; white-space: nowrap; font-family: "KaiTi", "Microsoft YaHei", sans-serif; }
.subject-group { margin-bottom: 4.2mm; }
.subj-head { margin-bottom: 2.2mm; }
.subj-label { display: inline-block; background: #111; color: #fff; border-radius: 1.5mm; padding: .5mm 3mm; font-weight: 800; line-height: 1.4; letter-spacing: .05em; }
.subj-label .tok .py { font-size: .55em; }
.task-row { display: grid; gap: 0 4.2mm; align-items: start; }
.steps.two-col { display: grid; grid-template-columns: 1fr 1fr; gap: 0 5mm; align-items: start; }
.step-col { min-width: 0; }
.notes-box { border: 2px solid #111; border-radius: 3mm; padding: 2.2mm 3.4mm; margin-top: auto; }
.notes-title { font-weight: 800; margin-bottom: 1mm; }
.notes-title .tok .py { font-size: .55em; }
.note-item { font-size: .78em; font-weight: 400; line-height: 1.35; }
.note-item .tok .py { font-size: .6em; }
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
.list-page { break-after: page; page-break-after: always; }
.list-page:last-of-type { break-after: auto; page-break-after: auto; }
.fullpages { break-before: page; page-break-before: always; }
.fullpage-fig { margin: 0; text-align: center; break-inside: avoid; }
.fp-head { display: flex; align-items: center; gap: 2.5mm; border: 2.2px solid #111; border-radius: 2mm; padding: 2mm 3mm; margin-bottom: 3mm; text-align: left; }
.fp-tag { flex: 0 0 auto; background: #111; color: #fff; border-radius: 1.5mm; padding: .35mm 2.2mm; font-weight: 800; line-height: 1.35; white-space: nowrap; }
.fp-tag .tok .py { font-size: .55em; }
.fp-title { flex: 1 1 auto; min-width: 0; font-weight: 800; }
.fp-title .tok .py { font-size: .55em; }
.fullpage-fig img { display: block; margin: 0 auto; max-width: 100%; max-height: 244mm; width: auto; height: auto; }
.fp-cap { margin-top: 1.5mm; font-size: .8em; font-weight: 700; text-align: center; }
.fp-cap .tok .py { font-size: .6em; }
.page-no { font-size: .7em; color: #555; text-align: center; font-family: Arial, "Microsoft YaHei", sans-serif; font-weight: 700; }
.page-no .tok { vertical-align: baseline; }
.page-no .tok .py { font-size: .55em; }
.list-page > .page-no { margin-top: auto; padding-top: 3mm; }
.fullpage-fig .page-no { margin-top: 1.5mm; }
.list-page { display: flex; flex-direction: column; min-height: 100%; }
@media screen {
  body { background: #d9d9d9; padding: 6mm 0; }
  .sheet { width: 100%; max-width: 210mm; min-height: 0; margin: 0 auto; padding: 9mm 8mm; background: #fff; box-shadow: 0 2mm 8mm rgba(0,0,0,.25); }
  .list-page { min-height: 0; }
}
@media print {
  body { background: #fff; }
  .sheet { width: auto; min-height: 0; margin: 0; padding: 0; box-shadow: none; }
  .list-page { min-height: 277mm; }
}
'''


def main():
    if len(sys.argv) < 2:
        print('用法：python render.py <input.json> [output.html]')
        sys.exit(1)
    with open(sys.argv[1], 'r', encoding='utf-8-sig') as f:
        data = json.load(f)
    html = render(data)
    out = sys.argv[2] if len(sys.argv) > 2 else re.sub(r'\.json$', '', sys.argv[1], flags=re.I) + '.html'
    with open(out, 'w', encoding='utf-8') as f:
        f.write(html)
    n_appendix = sum(1 for im in data.get('images') or [] if printed(im))
    print('已生成：%s' % out)
    print('清单页数：1，附页数：%d' % n_appendix)


if __name__ == '__main__':
    main()
