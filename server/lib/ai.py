# -*- coding: utf-8 -*-
"""大模型调用：提示词外置为 data/prompt.md（缺省用 server/default-prompt.md），
调用 OpenAI 兼容 /chat/completions 接口，解析并归一化模型返回的结构化 JSON。
与 Node 版 ai.js 逻辑一致，另按新提示词支持 task.subject 字段。"""

import json
import time
import os
import re
import urllib.error
import urllib.request

from lib import logs
from lib.errors import AIError
from lib.store import data_dir

ICONS = ['read', 'write', 'recite', 'dictation', 'preview', 'reading', 'stick', 'parent']
IMAGE_ROLES = ['worksheet_blank', 'reference_table', 'example_photo', 'decorative']
PRINT_DECISIONS = ['full_page', 'thumbnail_inline', 'text_anchor_only', 'omit']
SUBJECTS = ['chinese', 'math', 'unknown']

DEFAULT_PROMPT_PATH = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'default-prompt.md')
_prompt_cache = {'mtime': None, 'content': ''}


def str_field(v, max_len=400):
    if v is None:
        return ''
    return re.sub(r'\r\n', '\n', str(v)).strip()[:max_len]


def system_prompt_path():
    return os.path.join(data_dir(), 'prompt.md')


def load_system_prompt():
    """提示词外置：data/prompt.md 优先，缺省用 server/default-prompt.md；按修改时间刷新缓存"""
    path = system_prompt_path()
    try:
        mtime = os.path.getmtime(path)
    except OSError:
        path = DEFAULT_PROMPT_PATH
        try:
            mtime = os.path.getmtime(path)
        except OSError:
            return ''
    if _prompt_cache['mtime'] != mtime:
        with open(path, 'r', encoding='utf-8-sig') as f:
            _prompt_cache['content'] = f.read()
        _prompt_cache['mtime'] = mtime
    return _prompt_cache['content']


DEFAULT_REWRITE_PROMPT_PATH = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'default-rewrite-prompt.md')
_rewrite_prompt_cache = {'mtime': None, 'content': ''}


def load_rewrite_prompt():
    """改写提示词外置：data/rewrite-prompt.md 优先，缺省用 server/default-rewrite-prompt.md"""
    path = os.path.join(data_dir(), 'rewrite-prompt.md')
    try:
        mtime = os.path.getmtime(path)
    except OSError:
        path = DEFAULT_REWRITE_PROMPT_PATH
        try:
            mtime = os.path.getmtime(path)
        except OSError:
            return ''
    if _rewrite_prompt_cache['mtime'] != mtime:
        with open(path, 'r', encoding='utf-8-sig') as f:
            _rewrite_prompt_cache['content'] = f.read()
        _rewrite_prompt_cache['mtime'] = mtime
    return _rewrite_prompt_cache['content']


def rewrite_text(settings, text):
    """AI 改写原文：只做层级整理（编号任务+缩进子项+备注节），输出纯文本供人工确认。
    与生成流程分离：改写结果必须经人工确认才进入生成。"""
    src = str_field(text, 8000)
    if not src:
        raise AIError('没有可改写的内容')
    payload = {
        'model': settings.get('model'),
        'temperature': 0,
        'messages': [
            {'role': 'system', 'content': load_rewrite_prompt()},
            {'role': 'user', 'content': src},
        ],
    }
    result = post_chat(settings, payload, 120000)
    out = str_field(result['content'], 12000)
    if not out:
        raise AIError('模型没有返回改写内容，请重试。')
    return out


def clamp_crop(crop):
    c = crop if isinstance(crop, dict) else {}

    def num(key, default):
        try:
            v = float(c.get(key, default))
            return v if v == v else default
        except (TypeError, ValueError):
            return default

    x = num('x', 0)
    y = num('y', 0)
    w = num('w', 1)
    h = num('h', 1)
    x = min(1, max(0, x))
    y = min(1, max(0, y))
    w = min(1 - x, max(0.02, w))
    h = min(1 - y, max(0.02, h))
    return {k: round(v, 4) for k, v in {'x': x, 'y': y, 'w': w, 'h': h}.items()}


def build_user_content(text, date_str, images):
    if images:
        listing = '\n'.join('%s：%s' % (img['id'], img.get('originalName') or '图片%d' % (i + 1))
                            for i, img in enumerate(images))
    else:
        listing = '（没有图片）'
    parts = [{'type': 'text', 'text': '【日期】%s\n【老师原文】\n%s\n\n【图片清单（按顺序附在后面）】\n%s'
              % (date_str, text, listing)}]
    for img in images:
        parts.append({'type': 'text', 'text': '图片 %s：' % img['id']})
        parts.append({'type': 'image_url', 'image_url': {'url': img['dataUrl']}})
    return parts


def post_chat(settings, payload, timeout_ms=120000):
    base_url = str(settings.get('baseUrl') or '').strip().rstrip('/')
    if not base_url:
        raise AIError('还没有配置模型接口地址（Base URL）', 'NO_AI_CONFIG')
    if not settings.get('apiKey'):
        raise AIError('还没有配置模型 API Key，请先到“设置”里填写。', 'NO_AI_CONFIG')
    kind = '拆解' if '排版决策器' in str((payload.get('messages') or [{}])[0].get('content', '')) else \
           '改写' if '整理助手' in str((payload.get('messages') or [{}])[0].get('content', '')) else '连通测试'
    logs.log_ai(kind, payload=payload)
    t0 = time.time()
    url = base_url + '/chat/completions'
    body = json.dumps(payload, ensure_ascii=False).encode('utf-8')
    req = urllib.request.Request(url, data=body, method='POST', headers={
        'Content-Type': 'application/json',
        'Authorization': 'Bearer %s' % settings.get('apiKey'),
    })
    try:
        with urllib.request.urlopen(req, timeout=timeout_ms / 1000) as resp:
            raw_text = resp.read().decode('utf-8', errors='replace')
            status = resp.status
    except urllib.error.HTTPError as e:
        raw_text = e.read().decode('utf-8', errors='replace')
        status = e.code
        logs.log_ai(kind, elapsed=time.time() - t0, error='HTTP %s %s' % (status, raw_text[:200]))
    except (urllib.error.URLError, TimeoutError, OSError) as e:
        msg = getattr(e, 'reason', None) or str(e)
        logs.log_ai(kind, elapsed=time.time() - t0, error='网络错误 %s' % msg)
        raise AIError('无法连接模型接口：%s' % msg, 'AI_NETWORK', str(e))
    try:
        data = json.loads(raw_text)
    except ValueError:
        logs.log_ai(kind, elapsed=time.time() - t0, error='返回无法解析 ' + raw_text[:200])
        raise AIError('模型接口返回了无法解析的内容（HTTP %s）' % status, 'AI_BAD_RESPONSE', raw_text[:800])
    if status >= 400:
        msg = (data.get('error') or {}).get('message') if isinstance(data, dict) else None
        msg = msg or (data.get('message') if isinstance(data, dict) else None) or raw_text[:300]
        logs.log_ai(kind, elapsed=time.time() - t0, error='HTTP %s %s' % (status, msg))
        raise AIError('模型接口报错（HTTP %s）：%s' % (status, msg), 'AI_HTTP', raw_text[:800])
    message = (data.get('choices') or [{}])[0].get('message') or {}
    content = message.get('content')
    if isinstance(content, list):
        content = ''.join(p if isinstance(p, str) else (p.get('text') or '') for p in content)
    if not isinstance(content, str) or not content.strip():
        logs.log_ai(kind, elapsed=time.time() - t0, error='空响应 ' + raw_text[:200])
        raise AIError('模型没有返回内容，请重试或更换模型。', 'AI_EMPTY', raw_text[:800])
    logs.log_ai(kind, content=content, usage=data.get('usage'), elapsed=time.time() - t0)
    return {'content': content, 'usage': data.get('usage')}


def extract_json(content):
    s = str(content or '').strip()
    s = re.sub(r'^```(?:json)?\s*', '', s, flags=re.I).strip()
    s = re.sub(r'```\s*$', '', s).strip()
    start = s.find('{')
    end = s.rfind('}')
    if start == -1 or end == -1 or end <= start:
        raise AIError('模型返回的不是 JSON，请重试。', 'AI_PARSE', s[:800])
    candidate = s[start:end + 1]
    try:
        return json.loads(candidate)
    except ValueError:
        try:
            return json.loads(re.sub(r',\s*([}\]])', r'\1', candidate))
        except ValueError:
            raise AIError('模型返回的 JSON 格式有误，请重试。', 'AI_PARSE', candidate[:800])


def normalize_steps(v):
    if not isinstance(v, list):
        return []
    out = []
    for s in v:
        if isinstance(s, str):
            t = str_field(s, 240)
        elif isinstance(s, dict):
            t = str_field(s.get('instruction') or s.get('text') or s.get('title') or s.get('content') or '', 240)
        else:
            t = ''
        if t:
            out.append(t)
    return out[:12]


def dedupe_steps(steps, instruction):
    if not steps:
        return []
    def norm(s):
        return re.sub(r'[，。；：、！？,.;:!?\s（）()""“”\u201c\u201d]', '', str(s or ''))
    inst = norm(instruction)
    if not inst:
        return steps
    kept = []
    for s in steps:
        n = norm(s)
        if not n or n == inst:
            continue
        shorter, longer = min(len(n), len(inst)), max(len(n), len(inst))
        if (inst in n or n in inst) and shorter / longer > 0.7:
            continue
        kept.append(s)
    if len(kept) == 1:
        bare = norm(kept[0])
        inst_set = set(inst)
        covered = sum(1 for ch in inst_set if ch in bare)
        ratio = covered / len(inst_set) if inst_set else 0
        if ratio >= 0.8 and len(bare) <= len(inst) * 3 + 6:
            return []
    return kept


def merge_pending_into_uncertain(pending, tasks):
    if not pending:
        return []

    def norm(s):
        return re.sub(r'[\s，。；：、,.;:!?（）()“”"\']', '', str(s or ''))

    def bigrams(s):
        return {s[i:i + 2] for i in range(len(s) - 1)}

    existing = [norm(u) for t in tasks for u in (t.get('uncertain') or [])]
    extras = []
    for p in pending:
        n = norm(p)
        if not n:
            continue
        if any(u and (u == n or u in n or n in u) for u in existing):
            continue
        pb = bigrams(n)
        best, best_score = None, 0
        for t in tasks:
            corpus = norm(''.join([t.get('instruction', ''), *(t.get('steps') or []),
                                   ''.join(t.get('uncertain') or []), t.get('originalText', '')]))
            tb = bigrams(corpus)
            score = sum(1 for b in pb if b in tb)
            if score > best_score:
                best_score, best = score, t
        if best is not None and best_score >= 2:
            best.setdefault('uncertain', []).append(p)
            existing.append(n)
        else:
            extras.append(p)
    return extras


def check_source_quote(source_quote, raw_text):
    quote = str_field(source_quote, 200)
    if not quote:
        return {'quote': '', 'quoteValid': None}

    def norm(s):
        s = re.sub(r'\[\[IMG\d+\]\]', '', str(s or ''))
        s = re.sub(r'\[图片\d*\]', '', s)
        return re.sub(r'\s+', '', s)

    valid = norm(raw_text).find(norm(quote)) != -1
    return {'quote': quote, 'quoteValid': valid}


def clean_items_spec(spec):
    s = str_field(spec, 40)
    s = s.replace('～', '-').replace('，', ',')
    s = re.sub(r'\s+', '', s)
    if re.fullmatch(r'\d+(?:-\d+)?(?:,\d+(?:-\d+)?)*', s):
        return s[:40]
    return ''


def normalize_ai_result(raw, image_ids, raw_text=''):
    if not isinstance(raw, dict):
        raise AIError('模型返回的内容无法识别。', 'AI_PARSE')
    raw_tasks = raw.get('tasks') if isinstance(raw.get('tasks'), list) else []
    tasks = []
    for t in raw_tasks:
        if not isinstance(t, dict):
            continue
        if not (t.get('instruction') or t.get('originalText') or t.get('title') or t.get('steps')):
            continue
        instruction = str_field(t.get('instruction') or t.get('title') or t.get('originalText'), 240)
        steps = dedupe_steps(normalize_steps(t.get('steps')), instruction)
        # 布局权重：模型输出 layout（full/half）；缺省时兜底推导——有子项或文字长用 full
        layout = t.get('layout') if t.get('layout') in ('full', 'half') else None
        if layout is None:
            text_len = len(instruction) + sum(len(s) for s in steps)
            layout = 'half' if not steps and text_len <= 16 else 'full'
        tasks.append({
            'id': 't%d' % (len(tasks) + 1),
            'subject': t.get('subject') if t.get('subject') in SUBJECTS else 'unknown',
            'category': str_field(t.get('category'), 24),
            'icon': t.get('icon') if t.get('icon') in ICONS else 'read',
            'layout': layout,
            'instruction': instruction,
            'steps': steps,
            'materials': str_field(t.get('materials'), 160),
            'criteria': str_field(t.get('criteria'), 240),
            'needParent': str_field(t.get('needParent'), 120),
            'originalText': str_field(t.get('originalText'), 400),
            'uncertain': [str_field(x, 160) for x in (t.get('uncertain') or []) if str_field(x, 160)] if isinstance(t.get('uncertain'), list) else [],
            'issues': [],
        })
    if not tasks:
        raise AIError('模型没有识别出任何可执行的作业任务，请检查输入内容或重试。',
                      'AI_EMPTY_TASKS', json.dumps(raw, ensure_ascii=False)[:800])
    valid_ids = {t['id'] for t in tasks}
    raw_images = raw.get('images') if isinstance(raw.get('images'), list) else []
    named = [x for x in raw_images if isinstance(x, dict) and (x.get('imageId') or x.get('img'))]
    bindings = []
    for idx, image_id in enumerate(image_ids):
        b = next((x for x in named if str(x.get('imageId')) == image_id or str(x.get('img')) == image_id), None)
        # 有些模型会省略 imageId/img，只按顺序返回：仅在没有同名匹配且数量一致时按顺序兜底
        if b is None and not named and idx < len(raw_images) and isinstance(raw_images[idx], dict):
            b = raw_images[idx]
        if b is None:
            bindings.append({
                'imageId': image_id, 'taskId': None, 'stepIndex': -1, 'itemsSpec': '',
                'imageRole': 'reference_table', 'decision': 'full_page',
                'sourceQuote': '', 'quoteValid': None, 'caption': '',
                'reason': 'AI 没有给出这张图的判断，可手动设置。',
            })
            continue
        image_role = b.get('image_role') if b.get('image_role') in IMAGE_ROLES else 'reference_table'
        decision = b.get('print_decision') if b.get('print_decision') in PRINT_DECISIONS else 'full_page'
        if decision == 'thumbnail_inline':
            decision = 'full_page'
        if image_role == 'decorative' and decision != 'omit':
            decision = 'omit'
        task_id = b.get('attach_to_task') if isinstance(b.get('attach_to_task'), str) and b.get('attach_to_task') in valid_ids else None
        quote = check_source_quote(b.get('source_quote'), raw_text)
        bindings.append({
            'imageId': image_id,
            'taskId': task_id,
            'stepIndex': -1,
            'imageRole': image_role,
            'decision': decision,
            'itemsSpec': clean_items_spec(b.get('attach_items')),
            'sourceQuote': quote['quote'],
            'quoteValid': quote['quoteValid'],
            'caption': str_field(b.get('caption_for_child'), 120),
            'reason': str_field(b.get('reason'), 200),
        })
    raw_pending = [str_field(x, 200) for x in (raw.get('pending') or []) if str_field(x, 200)] if isinstance(raw.get('pending'), list) else []
    # notes = 校内安排/家长备注（新字段）；兼容旧字段 parentNotes；learned+notes 合并去重
    notes_raw = raw.get('notes') if isinstance(raw.get('notes'), list) else (raw.get('parentNotes') or [])
    notes = [str_field(x, 300) for x in notes_raw if str_field(x, 300)] if isinstance(notes_raw, list) else []
    learned = [str_field(x, 300) for x in (raw.get('learned') or []) if str_field(x, 300)] if isinstance(raw.get('learned'), list) else []
    merged, seen = [], set()
    for x in learned + notes:
        if x not in seen:
            seen.add(x)
            merged.append(x)
    return {
        'learned': learned,
        'tasks': tasks,
        # 兼容旧结构：notes 与 learned 合并去重进 parentNotes（页面底部备注区统一展示）
        'parentNotes': merged,
        'pending': merge_pending_into_uncertain(raw_pending, tasks),
        'images': bindings,
    }


def generate_draft(settings, text, date_str, images=None):
    images = images or []
    payload = {
        'model': settings.get('model'),
        'temperature': 0,
        'messages': [
            {'role': 'system', 'content': load_system_prompt()},
            {'role': 'user', 'content': build_user_content(text, date_str, images)},
        ],
    }
    normalized = None
    usage = None
    last_err = None
    for _ in range(2):  # 模型偶发返回空/坏 JSON，自动重试一次
        result = post_chat(settings, payload, 150000)
        usage = result['usage']
        try:
            raw = extract_json(result['content'])
            normalized = normalize_ai_result(raw, [i['id'] for i in images], text)
            break
        except AIError as e:
            last_err = e
    if normalized is None:
        raise last_err or AIError('模型没有返回有效内容，请重试。')
    normalized['model'] = settings.get('model')
    normalized['usage'] = usage
    return normalized


def test_connection(settings):
    payload = {
        'model': settings.get('model'),
        'temperature': 0,
        'max_tokens': 16,
        'messages': [
            {'role': 'system', 'content': '你是连通性测试助手。'},
            {'role': 'user', 'content': '请只回复两个字母：OK'},
        ],
    }
    post_chat(settings, payload, 30000)
