# -*- coding: utf-8 -*-
"""任务单版式：清单纯文字（按学科分组，一页最多两个学科）+ 每图独占一页附页。
与 Node 版 template.js 一致，新增：subject 分组、多清单页页码、学科小节标题。"""

import re

_ZH_RE = re.compile(r'[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]')

from lib.pinyin import annotate, escape_html

WEEKDAYS = ['星期一', '星期二', '星期三', '星期四', '星期五', '星期六', '星期日']

SUBJECT_LABELS = {'chinese': '语文', 'math': '数学', 'unknown': '其他'}


def date_label(date_str):
    m = re.fullmatch(r'(\d{4})-(\d{2})-(\d{2})', str(date_str or ''))
    if not m:
        return annotate(str(date_str or ''))
    import datetime
    d = datetime.date(int(m.group(1)), int(m.group(2)), int(m.group(3)))
    wd = WEEKDAYS[d.weekday()]
    return annotate('%d月%d日 %s' % (int(m.group(2)), int(m.group(3)), wd))


def items_label(spec):
    """把覆盖项范围规格（"2" / "1-3" / "1,3,5"）合成“第1~3项”“第1、3、5项”式标注"""
    nums = set()
    for seg in re.split(r'[,，]', str(spec or '')):
        m = re.fullmatch(r'\s*(\d+)(?:[-~](\d+))?\s*', seg)
        if not m:
            continue
        a = int(m.group(1))
        b = int(m.group(2)) if m.group(2) else a
        if b < a:
            a, b = b, a
        for i in range(a, min(b, a + 29) + 1):
            nums.add(i)
    nums = sorted(n for n in nums if n > 0)
    if not nums:
        return ''
    segs = []
    start = end = nums[0]
    for n in nums[1:]:
        if n == end + 1:
            end = n
        else:
            segs.append((start, end))
            start = end = n
    segs.append((start, end))
    return '第%s项' % '、'.join('%d' % a if a == b else '%d~%d' % (a, b) for a, b in segs)


def printed(im):
    d = im.get('decision') or 'thumbnail_inline'
    return d in ('full_page', 'thumbnail_inline')


def subject_of(task):
    return task.get('subject') if task.get('subject') in SUBJECT_LABELS else 'unknown'


def subject_groups(job):
    """任务按学科分组，组顺序：语文、数学优先，其余按出现顺序。返回 [{key,label,tasks}]"""
    order, buckets = [], {}
    for t in job.get('tasks') or []:
        key = subject_of(t)
        if key not in buckets:
            buckets[key] = []
            order.append(key)
        buckets[key].append(t)
    # 排序：语文、数学在前，其余按出现顺序
    priority = {'chinese': 0, 'math': 1}
    original_order = list(order)

    def rank(key):
        return priority.get(key, 2)
    order.sort(key=lambda k: (rank(k), original_order.index(k)))
    return [{'key': k, 'label': SUBJECT_LABELS[k], 'tasks': buckets[k]} for k in order]


def list_pages(job):
    """清单页拆分：每页最多两个学科组。返回 [{groups:[{key,label,tasks}]}]"""
    groups = subject_groups(job)
    if not groups:
        return [{'groups': []}]
    pages = [groups[i:i + 2] for i in range(0, len(groups), 2)]
    return [{'groups': g} for g in pages]


def list_page_count(job):
    return max(1, len(list_pages(job)))


def build_task_card(task, idx, ctx):
    steps = [s for s in (task.get('steps') or []) if s]
    material_list = ctx['material_by_task'].get(task['id'], [])

    steps_html = ''
    if steps:
        items = [
            '<div class="step"><span class="step-box" aria-hidden="true"></span>'
            '<span class="step-no">%s</span><span class="step-text">%s</span></div>'
            % (annotate('第%d项' % (i + 1)), annotate(s))
            for i, s in enumerate(steps)]
        # 条目多（≥5）时内部双列：左列放前一半，右列放后一半，长卡高度减半
        if len(items) >= 5:
            half = (len(items) + 1) // 2
            steps_html = ('<div class="steps two-col">'
                          '<div class="step-col">%s</div><div class="step-col">%s</div></div>'
                          % (''.join(items[:half]), ''.join(items[half:])))
        else:
            steps_html = '<div class="steps">%s</div>' % ''.join(items)

    # 作业级图片定位锚点：直接说翻到第几页看图；纸质已发的图不打附页
    pages = sorted({ctx['material_page_by_id'][im['id']]
                    for im in material_list if im['__printed'] and ctx['material_page_by_id'].get(im['id'])})
    skipped = [im for im in material_list if not im['__printed']]
    if pages and skipped:
        anchor_line = '翻开第%s页 看图片；另一张图片已发纸质版' % '、'.join(str(p) for p in pages)
    elif pages:
        anchor_line = '翻开第%s页 看图片' % '、'.join(str(p) for p in pages)
    elif skipped:
        anchor_line = '这个作业的图片老师已发纸质版，不用翻页'
    else:
        anchor_line = ''
    anchor_html = '<div class="anchor-line">%s</div>' % annotate(anchor_line) if anchor_line else ''

    return ('<article class="task">'
            '<div class="task-head">'
            '<span class="t-label">%s</span>'
            '<div class="inst-text">%s</div>'
            '</div>%s%s</article>') % (
        annotate('第%d个作业' % (idx + 1)),
        annotate(task.get('instruction') or ''),
        steps_html,
        anchor_html,
    )


def _est_width_units(task):
    """估算任务卡内容宽度（字符当量），用于两列按内容比例瓜分页宽"""
    def w(s):
        return sum(1.0 if _ZH_RE.match(ch) else 0.62 for ch in s)
    lines = [task.get('instruction') or ''] + [s for s in (task.get('steps') or []) if s]
    m = max((w(x) for x in lines), default=1.0)
    return m + 5  # 勾选框 + 编号 + 卡片内边距开销


def build_css():
    return '''
  @page { size: A4; margin: 9mm; }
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
  .tasks { display: block; }
  .task-row { display: grid; gap: 0 4.2mm; align-items: start; } /* 并排卡各自收缩，不拉等高 */
  .steps.two-col { display: grid; grid-template-columns: 1fr 1fr; gap: 0 5mm; align-items: start; }
  .step-col { min-width: 0; }
  .notes-box { border: 2px solid #111; border-radius: 3mm; padding: 2.2mm 3.4mm; margin-top: auto; } /* 贴底填充 */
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
  .fp-head {
    display: flex; align-items: center; gap: 2.5mm;
    border: 2.2px solid #111; border-radius: 2mm;
    padding: 2mm 3mm; margin-bottom: 3mm; text-align: left;
  }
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


def layout_rows(all_tasks):
    """行布局由 layout 字段驱动：full 独占一行；half 两两并排（不跨行凑数，
    剩单只整行）。返回 [[task,...],...]"""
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


def render_sheet_html(job, image_data, options=None):
    options = options or {}
    font_pt = options.get('fontPt', 18)
    child_name = options.get('childName') or ''
    tasks = job.get('tasks') or []
    imgs = [dict(im, _order=i) for i, im in enumerate(job.get('images') or [])]
    task_ids = {t['id'] for t in tasks}
    # 每张非 omit 的图都独占一个附页（材料N），清单页只留带页码的锚点；
    # text_anchor_only = 纸质版已发，不打印，只在清单里留文字指认
    page_imgs = [im for im in imgs if image_data.get(im['id']) and printed(im)]
    material_page_by_id = {}
    list_count = 1  # 清单固定单页（学科只做标签不分页）
    for i, im in enumerate(page_imgs):
        material_page_by_id[im['id']] = list_count + 1 + i  # 清单页占 1..list_count，附页接着排
    printed_ids = {im['id'] for im in page_imgs}
    material_by_task = {}
    for im in imgs:
        if not image_data.get(im['id']) or im.get('decision') == 'omit':
            continue
        tid = im.get('taskId')
        if not tid or tid not in task_ids:
            tid = tasks[0]['id'] if tasks else None
        if not tid:
            continue
        material_by_task.setdefault(tid, []).append(dict(im, __printed=im['id'] in printed_ids))

    ctx = {'material_by_task': material_by_task, 'material_page_by_id': material_page_by_id}
    task_no_by_id = {t['id']: i + 1 for i, t in enumerate(tasks)}

    # 清单页：所有任务按原文顺序单流排列（layout 字段驱动行布局），学科只做标签
    dl = options.get('dateLabel')
    dl = date_label(job.get('date')) if dl is None else dl

    def sheet_head_html():
        # 顶部单行：标题 + 姓名 + 日期周几 + 签字（星星已移除）；
        # 姓名与姓名标签同走注音结构，基线一致
        return ('<header class="sheet-head">'
                '<span class="sheet-title">%s</span>'
                '<span class="name-line">%s<span class="name-blank">%s</span></span>'
                '<span class="date-line">%s</span>'
                '<span class="sign-line">%s</span>'
                '</header>') % (
            annotate('我的今日任务'),
            annotate('姓名'), annotate(child_name or ' '),
            dl, annotate('爸爸妈妈签字：____________'))

    # 清单页：所有任务按原文顺序单流排列，学科只做标签不做分页
    single_subject = len({subject_of(t) for t in tasks if subject_of(t)}) <= 1
    body_html = []
    last_subject = None
    for row in layout_rows(tasks):
        if not single_subject:
            subj = subject_of(row[0])
            if subj != last_subject:
                body_html.append('<div class="subj-head"><span class="subj-label">%s</span></div>'
                                 % annotate(SUBJECT_LABELS[subj]))
                last_subject = subj
        cards = ''.join(build_task_card(t, tasks.index(t), ctx) for t in row)
        body_html.append('<div class="task-row" style="grid-template-columns:repeat(%d,1fr)">%s</div>'
                         % (len(row), cards))

    # 底部备注区：校内安排 / 已完成事项（给家长看的备注）
    notes = job.get('parentNotes') or []
    notes_html = ''
    if notes:
        items = ''.join('<div class="note-item">%s</div>' % annotate(n) for n in notes)
        notes_html = ('<div class="notes-box"><div class="notes-title">%s</div>%s</div>'
                      % (annotate('给爸爸妈妈的备注'), items))

    pages_html = ['<div class="list-page">%s<main class="tasks">%s</main>%s<div class="page-no">%s</div></div>'
                  % (sheet_head_html(), ''.join(body_html), notes_html, annotate('第 1 页'))]

    # 附页：每张图独占一页，标头只写定位（“第X个作业 第Y项的图片”或“第X个作业 第1~3项的图片”）
    full_pages_html = ''
    if page_imgs:
        figures = []
        for im in page_imgs:
            tid = im.get('taskId')
            if not tid or tid not in task_ids:
                tid = tasks[0]['id'] if tasks else None
            task = next((x for x in tasks if x['id'] == tid), None)
            task_no = task_no_by_id.get(tid) if tid else None
            item_label = items_label(im.get('itemsSpec') or '') or None
            if not item_label and task:
                step_count = len([s for s in (task.get('steps') or []) if s])
                si = im.get('stepIndex')
                si = si if isinstance(si, int) and si >= 0 else -1
                if 0 <= si < step_count:
                    item_label = '第%d项' % (si + 1)
            fp_tag = annotate('第%d个作业' % task_no) if task_no else annotate('配套材料')
            fp_title = '<span class="fp-title">%s</span>' % annotate('%s的图片' % item_label) if item_label else ''
            figures.append((
                '<figure class="fullpage-fig">'
                '<figcaption class="fp-head"><span class="fp-tag">%s</span>%s</figcaption>'
                '<img src="%s" alt="">'
                '<div class="fp-cap">%s</div>'
                '<div class="page-no">%s</div>'
                '</figure>') % (
                fp_tag, fp_title,
                image_data[im['id']]['dataUrl'],
                annotate(im.get('caption') or ''),
                annotate('第 %d 页' % material_page_by_id.get(im['id'], ''))))
        full_pages_html = '<section class="fullpages">%s</section>' % ''.join(figures)

    html = '''<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>%s</title>
<style>%s</style>
</head>
<body>
<div class="sheet" style="--fs:%dpt">
%s
%s
</div>
</body>
</html>''' % (
        escape_html('%s_%s_任务单' % (job.get('date') or '', job.get('subject') or '语文')),
        build_css(), font_pt,
        ''.join(pages_html),
        full_pages_html,
    )
    return html
