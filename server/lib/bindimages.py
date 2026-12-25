# -*- coding: utf-8 -*-
"""根据原文里图片标记 [[IMG1]] 所在的位置，把图片绑定到对应的任务 / 子项，
不依赖 AI 识别图片内容。与 Node 版 bindimages.js 一致。"""

import re

MARKER_RE = re.compile(r'\[\[IMG(\d+)\]\]')

_NORM_STRIP = re.compile(r'[\s，。；：、,.;:!?（）()《》""\'‘’\-—_·]')


def strip_markers(s):
    return MARKER_RE.sub('', str(s or '')).replace('[图片]', '')


def norm_text(s):
    return _NORM_STRIP.sub('', str(s or ''))


def bigrams(s):
    return {s[i:i + 2] for i in range(len(s) - 1)}


def dice_sim(a, b):
    na, nb = norm_text(a), norm_text(b)
    if not na or not nb:
        return 0
    if na == nb:
        return 1
    if na in nb or nb in na:
        return 0.5 + 0.5 * min(len(na), len(nb)) / max(len(na), len(nb))
    ba, bb = bigrams(na), bigrams(nb)
    if not ba or not bb:
        return 0
    inter = sum(1 for g in ba if g in bb)
    return 2 * inter / (len(ba) + len(bb))


def parse_marked_lines(marked_text):
    text = str(marked_text or '').replace('\r\n', '\n')
    markers = []
    last_non_empty = ''
    for line_idx, line in enumerate(text.split('\n')):
        cleaned = MARKER_RE.sub('', line).replace('[图片]', '').strip()
        for m in MARKER_RE.finditer(line):
            markers.append({'num': int(m.group(1)), 'lineIdx': line_idx,
                            'ctx': cleaned or last_non_empty})
        if cleaned:
            last_non_empty = cleaned
    return markers


def bind_images_by_position(marked_text, image_count, tasks):
    result = []
    task_list = tasks if isinstance(tasks, list) else []
    markers = parse_marked_lines(marked_text)
    for i in range(1, image_count + 1):
        marker = next((x for x in markers if x['num'] == i), None)
        if marker is None and len(markers) == image_count:
            marker = markers[i - 1]
        best_task, best_task_score, best_step = None, 0, -1
        if marker and marker['ctx']:
            for t in task_list:
                inst = strip_markers(t.get('instruction') or '')
                orig = strip_markers(t.get('originalText') or '')
                steps = [strip_markers(s) for s in (t.get('steps') or [])]
                corpus = norm_text(inst + ''.join(steps) + orig)
                scores = [dice_sim(marker['ctx'], orig), dice_sim(marker['ctx'], inst)]
                scores += [dice_sim(marker['ctx'], s) for s in steps]
                scores.append(dice_sim(marker['ctx'], corpus))
                score = max(scores)
                if score > best_task_score:
                    best_task_score, best_task = score, t
            if best_task:
                steps = [strip_markers(s) for s in (best_task.get('steps') or [])]
                if steps:
                    best_step_score, best_step_idx = 0, -1
                    for idx, s in enumerate(steps):
                        sc = dice_sim(marker['ctx'], s)
                        if sc > best_step_score:
                            best_step_score, best_step_idx = sc, idx
                    first_line = strip_markers(str(best_task.get('originalText') or '').split('\n')[0])
                    main_score = max(
                        dice_sim(marker['ctx'], strip_markers(best_task.get('instruction') or '')),
                        dice_sim(marker['ctx'], first_line))
                    best_step = best_step_idx if best_step_score >= 0.45 and best_step_score >= main_score - 0.05 else -1
        if best_task is None and task_list:
            best_task = task_list[0]
        result.append({
            'imageId': 'img%d' % i,
            'taskId': best_task['id'] if best_task else None,
            'stepIndex': best_step,
        })
    return result
