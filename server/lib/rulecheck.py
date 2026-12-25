# -*- coding: utf-8 -*-
"""忠实性校验：老师原句里的数量、遍数、页码/课文/单元引用、书名、方法关键词，
必须出现在孩子版文案里；缺失则提示家长，不静默通过。
与 Node 版 rulecheck.js 逻辑一致。"""

import re

CN_DIGITS = {'零': 0, '〇': 0, '一': 1, '二': 2, '两': 2, '三': 3, '四': 4,
             '五': 5, '六': 6, '七': 7, '八': 8, '九': 9}

METHOD_KEYWORDS = ['盖住拼音', '打乱顺序', '书空', '田字格', '笔顺', '听写', '背诵',
                   '认读', '预习', '默写', '朗读', '签字', '圈出', '标出', '自然段', '贴']


def parse_num_token(s):
    if re.fullmatch(r'\d+', s):
        return int(s)
    if len(s) == 1:
        return CN_DIGITS.get(s)
    m = re.fullmatch(r'十([一二三四五六七八九])', s)
    if m:
        return 10 + CN_DIGITS[m.group(1)]
    m = re.fullmatch(r'([一二三四五六七八九])十([一二三四五六七八九])?', s)
    if m:
        return CN_DIGITS[m.group(1)] * 10 + (CN_DIGITS.get(m.group(2), 0) if m.group(2) else 0)
    return None


def to_chinese(n):
    if n is None or n < 0 or n > 99:
        return None
    d = ['零', '一', '二', '三', '四', '五', '六', '七', '八', '九']
    if n < 10:
        return d[n]
    if n == 10:
        return '十'
    if n < 20:
        return '十' + d[n - 10]
    tens = n // 10
    ones = n % 10
    return d[tens] + '十' + (d[ones] if ones else '')


def num_pattern(n):
    cn = to_chinese(n)
    return '(?:%d|%s)' % (n, cn) if cn else '%d' % n


def extract_requirements(original_text):
    text = str(original_text or '').replace('\u3000', ' ')
    reqs = []
    seen = set()

    def add(label, test):
        if label in seen:
            return
        seen.add(label)
        reqs.append({'label': label, 'test': test})

    # 1) 数字 + 量词（排除"第七单元"这类已在引用里处理的）
    for m in re.finditer(r'(?<!第)(\d+|[一二两三四五六七八九十]+)\s*(遍|页|次|个|行|课|单元|分钟|字|题)', text):
        n = parse_num_token(m.group(1))
        unit = m.group(2)
        if n is None:
            continue
        pat = num_pattern(n)
        add('%d%s' % (n, unit), lambda child, p=pat, u=unit: re.search(r'%s\s*%s' % (p, u), child) is not None)

    # 2) 第X课/第X单元/第X页/园地X/《书名》
    for m in re.finditer(r'第\s*([一二三四五六七八九十\d]+)\s*(课|单元|页|节)|园地\s*([一二三四五六七八九十\d]+)|《([^》]{1,20})》', text):
        if m.group(1):
            n = parse_num_token(m.group(1))
            if n is None:
                continue
            unit = m.group(2)
            pat = num_pattern(n)
            add('第%d%s' % (n, unit),
                lambda child, p=pat, u=unit: re.search(r'第\s*%s\s*%s' % (p, u), child) is not None)
        elif m.group(3):
            n = parse_num_token(m.group(3))
            if n is None:
                continue
            pat = num_pattern(n)
            add('园地%d' % n, lambda child, p=pat: re.search(r'园地\s*%s' % p, child) is not None)
        elif m.group(4):
            title = m.group(4)
            add('《%s》' % title, lambda child, t=title: t in child)

    # 3) 方法关键词
    for kw in METHOD_KEYWORDS:
        if kw in text:
            add(kw, lambda child, k=kw: k in child)

    return reqs


def check_faithfulness(original_text, child_text):
    original = str(original_text or '').replace('\u3000', ' ')
    if not original.strip():
        return []
    child = str(child_text or '').replace('\u3000', ' ')
    return [req['label'] for req in extract_requirements(original) if not req['test'](child)]


def child_corpus(task):
    steps = task.get('steps') or []
    parts = [task.get('instruction', ''), *steps, task.get('criteria', ''),
             task.get('materials', ''), task.get('needParent', '')]
    return '；'.join(p for p in parts if p)


def attach_issues(job):
    for task in job.get('tasks') or []:
        task['issues'] = check_faithfulness(task.get('originalText', ''), child_corpus(task))
    return job
