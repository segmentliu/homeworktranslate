# -*- coding: utf-8 -*-
"""HTTP 服务：静态托管 public/ + 全部 API。与 Node 版 index.js 的接口契约一致。
提示词外置：/api/prompt GET/PUT 读写 data/prompt.md。"""

import base64
import hashlib
import json
import os
import re
import struct
import subprocess
import sys
import threading
import urllib.parse
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse, parse_qs

_SERVER_DIR = os.path.dirname(os.path.abspath(__file__))
if _SERVER_DIR not in sys.path:
    sys.path.insert(0, _SERVER_DIR)

from lib import ai, pdf, store
from lib import logs
from lib.errors import AppError, HttpError, AIError
from lib.bindimages import bind_images_by_position, strip_markers
from lib.rulecheck import attach_issues
from lib import dingtalk_bot as bot

PUBLIC_DIR = os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'public'))
MAX_BODY = 60 * 1024 * 1024

MIME = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.ico': 'image/x-icon',
    '.json': 'application/json; charset=utf-8',
}

ICON_SET = {'read', 'write', 'recite', 'dictation', 'preview', 'reading', 'stick', 'parent'}


def clean_str(v, max_len=400):
    if v is None:
        return ''
    return re.sub(r'\r\n', '\n', str(v)).strip()[:max_len]


def today_local():
    from datetime import datetime
    return datetime.now().strftime('%Y-%m-%d')


def load_dotenv():
    try:
        file = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '.env')
        if not os.path.exists(file):
            return
        with open(file, 'r', encoding='utf-8-sig') as f:
            for line in f.read().splitlines():
                m = re.fullmatch(r'\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*', line)
                if not m or line.strip().startswith('#'):
                    continue
                val = m.group(2).strip().strip('"').strip("'")
                os.environ.setdefault(m.group(1), val)
    except OSError:
        pass


def authorized(headers, query):
    expected = os.environ.get('ACCESS_CODE')
    if not expected:
        return True
    got = headers.get('X-Access-Code') or (query.get('code', [None])[0])
    return got == expected


def sanitize_tasks(tasks_in):
    out, used, auto = [], set(), 1
    for raw in (tasks_in or []):
        if not isinstance(raw, dict):
            continue
        tid = raw.get('id') if isinstance(raw.get('id'), str) and re.fullmatch(r't[0-9a-zA-Z_-]{1,20}', raw['id']) else ''
        if not tid or tid in used:
            while ('t%d' % auto) in used:
                auto += 1
            tid = 't%d' % auto
            auto += 1
        used.add(tid)
        steps = []
        if isinstance(raw.get('steps'), list):
            for s in raw['steps']:
                if isinstance(s, str):
                    t = clean_str(s, 240)
                elif isinstance(s, dict):
                    t = clean_str((s.get('instruction') or s.get('text') or s.get('title')) or '', 240)
                else:
                    t = ''
                if t:
                    steps.append(t)
        out.append({
            'id': tid,
            'subject': raw.get('subject') if raw.get('subject') in ai.SUBJECTS else 'unknown',
            'category': clean_str(raw.get('category'), 24),
            'icon': raw.get('icon') if raw.get('icon') in ICON_SET else 'read',
            'instruction': clean_str(raw.get('instruction'), 240),
            'steps': steps[:12],
            'materials': clean_str(raw.get('materials'), 160),
            'criteria': clean_str(raw.get('criteria'), 240),
            'needParent': clean_str(raw.get('needParent'), 120),
            'originalText': clean_str(raw.get('originalText'), 400),
            'uncertain': [clean_str(s, 160) for s in (raw.get('uncertain') or []) if clean_str(s, 160)][:12],
            'issues': [],
        })
    return out


def sanitize_images(existing_images, incoming, task_ids):
    """家长在导出弹窗里批准/修改决策表：只允许改 decision、caption、taskId、itemsSpec（覆盖项范围）"""
    out = []
    for img in existing_images or []:
        nxt = next((x for x in (incoming or []) if isinstance(x, dict) and x.get('id') == img.get('id')), {})
        if nxt.get('decision') in ai.PRINT_DECISIONS:
            decision = nxt['decision']
        elif img.get('decision'):
            decision = img['decision']
        elif img.get('level') == 'none':
            decision = 'omit'
        else:
            decision = 'thumbnail_inline'
        task_id = nxt.get('taskId') if 'taskId' in nxt else img.get('taskId')
        if task_id not in task_ids:
            task_id = None
        caption = nxt.get('caption') if 'caption' in nxt else (img.get('caption') or '')
        items = ai.clean_items_spec(nxt.get('itemsSpec')) if 'itemsSpec' in nxt else (img.get('itemsSpec') or '')
        im = dict(img)
        im.update({'decision': decision, 'taskId': task_id,
                   'caption': clean_str(caption, 120), 'itemsSpec': items})
        out.append(im)
    return out


def create_job_core(text, image_items=None, date=None):
    image_items = image_items or []
    text = clean_str(text, 6000)
    raw_images = list(image_items)[:10]
    if not text and not raw_images:
        raise HttpError(400, '请先把老师发的作业内容粘贴到“老师原文”里')
    settings = store.read_settings()
    if not settings.get('baseUrl') or not settings.get('apiKey'):
        raise HttpError(400, '还没有配置模型 API Key，请先点右上角“设置”填写模型接口和 Key。', 'NO_AI_CONFIG')
    date = date if re.fullmatch(r'\d{4}-\d{2}-\d{2}', str(date or '')) else today_local()
    job_id = store.new_job_id(date)
    try:
        saved = []
        for i, item in enumerate(raw_images):
            item = item or {}
            img = store.save_uploaded_image(job_id, i, item.get('dataUrl'), clean_str(item.get('name'), 120))
            saved.append(img)
        # 先规划后执行：第 1 轮 AI 只出内容拆解 + 逐图枚举决策表，页面由本地模板渲染
        ai_text = re.sub(r'\[\[IMG(\d+)\]\]', r'[图片\1]', text)
        ai_images = []
        for img in saved:
            file = store.image_absolute_path({'id': job_id}, img)
            ai_images.append({'id': img['id'], 'dataUrl': store.make_ai_image(file),
                              'originalName': img['originalName']})
        draft = ai.generate_draft(settings, ai_text, date, ai_images)
        tasks = draft['tasks']
        task_ids = {t['id'] for t in tasks}
        # 位置绑定兜底：AI 决策缺 attach_to_task 时用原文位置；stepIndex 始终按原文位置推
        pos_bindings = bind_images_by_position(strip_markers(text), len(saved), tasks)
        ai_map = {b['imageId']: b for b in draft['images']}
        images = []
        for idx, img in enumerate(saved):
            ai_b = ai_map.get(img['id'], {})
            pos = pos_bindings[idx] if idx < len(pos_bindings) else {'taskId': None, 'stepIndex': -1}
            task_id = ai_b.get('taskId') if ai_b.get('taskId') in task_ids else pos.get('taskId')
            step_index = pos.get('stepIndex', -1) if (pos.get('taskId') and pos.get('taskId') == task_id) else -1
            images.append({
                'id': img['id'],
                'filename': img['filename'],
                'originalName': img['originalName'],
                'width': img['width'],
                'height': img['height'],
                'imageRole': ai_b.get('imageRole') or 'reference_table',
                'decision': ai_b.get('decision') or 'thumbnail_inline',
                'taskId': task_id,
                'stepIndex': step_index,
                'itemsSpec': ai_b.get('itemsSpec') or '',
                'crop': {'x': 0, 'y': 0, 'w': 1, 'h': 1},
                'sourceQuote': ai_b.get('sourceQuote') or '',
                'quoteValid': ai_b.get('quoteValid'),
                'caption': clean_str(ai_b.get('caption'), 120),
                'aiReason': clean_str(ai_b.get('reason'), 200),
            })
        job = {
            'id': job_id,
            'createdAt': _iso_now(),
            'updatedAt': _iso_now(),
            'date': date,
            'rawText': strip_markers(text) or '（作业内容见图片）',
            'learned': draft.get('learned', []),
            'parentNotes': draft.get('parentNotes', []),
            'pending': draft.get('pending', []),
            'tasks': tasks,
            'images': images,
            'meta': {'model': draft.get('model'), 'generatedAt': _iso_now()},
        }
        attach_issues(job)
        store.save_job(job)
        return job
    except Exception:
        # 生成失败时清理已落盘的图片，避免留下半成品
        try:
            store.delete_job(job_id)
        except OSError:
            pass
        raise


def _iso_now():
    from datetime import datetime, timezone, timedelta
    return datetime.now(timezone(timedelta(hours=8))).isoformat(timespec='seconds').replace('+08:00', 'Z')


# ---------- 钉钉本机缓存匹配 ----------

def dingtalk_cache_roots():
    roots = []
    appdata = os.environ.get('APPDATA')
    localappdata = os.environ.get('LOCALAPPDATA')
    if appdata:
        roots.append(os.path.join(appdata, 'DingTalk'))
    if localappdata:
        roots.append(os.path.join(localappdata, 'DingTalk'))
        roots.append(os.path.join(localappdata, 'DingTalkCN'))
    return [r for r in roots if os.path.isdir(r)]


def dingtalk_resource_cache_dirs():
    dirs = []
    for root in dingtalk_cache_roots():
        dirs.append(os.path.join(root, 'resource_cache'))
        try:
            for name in os.listdir(root):
                p = os.path.join(root, name, 'resource_cache')
                if os.path.isdir(p):
                    dirs.append(p)
        except OSError:
            pass
    return [d for d in dirs if os.path.isdir(d)]


def read_image_size_quick(file_path):
    """只读必要的文件头字节快速取图片宽高（避免对上百个缓存文件逐个跑 PIL）"""
    try:
        size = os.path.getsize(file_path)
        with open(file_path, 'rb') as f:
            head = f.read(33)
        if len(head) < 26:
            return None
        if head[:4] == b'\x89PNG':
            return {'width': struct.unpack('>I', head[16:20])[0], 'height': struct.unpack('>I', head[20:24])[0]}
        if head[:3] == b'GIF':
            return {'width': struct.unpack('<H', head[6:8])[0], 'height': struct.unpack('<H', head[8:10])[0]}
        if head[:2] == b'BM':
            return {'width': abs(struct.unpack('<i', head[18:22])[0]), 'height': abs(struct.unpack('<i', head[22:26])[0])}
        if len(head) >= 30 and head[:4] == b'RIFF' and head[8:12] == b'WEBP':
            fmt = head[12:16]
            if fmt == b'VP8X':
                return {'width': 1 + int.from_bytes(head[24:27], 'little'),
                        'height': 1 + int.from_bytes(head[27:30], 'little')}
            if fmt == b'VP8 ':
                return {'width': struct.unpack('<H', head[26:28])[0] & 0x3fff,
                        'height': struct.unpack('<H', head[28:30])[0] & 0x3fff}
            if fmt == b'VP8L':
                bits = struct.unpack('<I', head[21:25])[0]
                return {'width': (bits & 0x3fff) + 1, 'height': ((bits >> 14) & 0x3fff) + 1}
            return None
        if head[:2] == b'\xff\xd8':
            # JPEG 的 EXIF/ICC 段可能很大，按段跳着读
            with open(file_path, 'rb') as f:
                pos = 2
                for _ in range(120):
                    if pos + 2 > size:
                        return None
                    f.seek(pos)
                    two = f.read(2)
                    if len(two) < 2 or two[0] != 0xff:
                        pos += 1
                        continue
                    marker = two[1]
                    if marker == 0xff or marker in (0xd8, 0xd9, 0x01) or 0xd0 <= marker <= 0xd7:
                        pos += 2
                        continue
                    if marker == 0xda:
                        return None
                    f.seek(pos + 2)
                    len_b = f.read(2)
                    if len(len_b) < 2:
                        return None
                    seg_len = struct.unpack('>H', len_b)[0]
                    if seg_len < 2:
                        return None
                    if 0xc0 <= marker <= 0xcf and marker not in (0xc4, 0xc8, 0xcc):
                        sof = f.read(7)
                        if len(sof) < 7:
                            return None
                        return {'width': struct.unpack('>H', sof[5:7])[0],
                                'height': struct.unpack('>H', sof[3:5])[0]}
                    pos += 2 + seg_len
    except OSError:
        return None
    return None


_dt_cache_index = []
_dt_cache_at = 0
_dt_lock = __import__('threading').Lock()


def build_dingtalk_cache_index():
    import time as _t
    candidates = []
    cutoff = _t.time() - 90 * 24 * 3600
    for cache_dir in dingtalk_resource_cache_dirs():
        for bucket in os.listdir(cache_dir):
            bucket_path = os.path.join(cache_dir, bucket)
            if not os.path.isdir(bucket_path):
                continue
            try:
                names = os.listdir(bucket_path)
            except OSError:
                continue
            for name in names:
                if not re.search(r'\.(jpe?g|png|webp|bmp|gif)$', name, re.I):
                    continue
                p = os.path.join(bucket_path, name)
                try:
                    st = os.stat(p)
                    if st.st_size < 12000 or st.st_mtime < cutoff:
                        continue
                    candidates.append({'p': p, 'mtime': st.st_mtime, 'w': 0, 'h': 0})
                except OSError:
                    pass
    candidates.sort(key=lambda c: -c['mtime'])
    for c in candidates:
        s = read_image_size_quick(c['p'])
        if s:
            c['w'], c['h'] = s['width'], s['height']
    return candidates


def ensure_dingtalk_cache_index(force=False):
    global _dt_cache_index, _dt_cache_at
    import time as _t
    with _dt_lock:
        if not force and _dt_cache_index and _t.time() - _dt_cache_at < 5 * 60:
            return _dt_cache_index
        try:
            _dt_cache_index = build_dingtalk_cache_index()
        except OSError:
            _dt_cache_index = []
        _dt_cache_at = _t.time()
        return _dt_cache_index


def find_dingtalk_cache_file(url):
    try:
        u = urlparse(url)
    except ValueError:
        return None
    if not re.search(r'(^|\.)dingtalk\.com$', u.hostname or '', re.I):
        return None
    h = hashlib.md5(url.encode('utf-8')).hexdigest()
    prefix, root_candidates = h[:2], []
    for root in dingtalk_cache_roots():
        root_candidates.append(os.path.join(root, 'resource_cache'))
        try:
            for name in os.listdir(root):
                p = os.path.join(root, name, 'resource_cache')
                if os.path.isdir(p):
                    root_candidates.append(p)
        except OSError:
            pass
    for cache_dir in root_candidates:
        bucket = os.path.join(cache_dir, prefix)
        if not os.path.isdir(bucket):
            continue
        try:
            for name in os.listdir(bucket):
                if name.lower().startswith(h):
                    return os.path.join(bucket, name)
        except OSError:
            continue
    return None


def find_dingtalk_cache_by_size(width, height):
    if not width or not height:
        return None

    def match(candidates):
        for c in candidates:
            if c['w'] and ((c['w'] == width and c['h'] == height) or (c['w'] == height and c['h'] == width)):
                return c
        return None

    import time as _t
    hit = match(ensure_dingtalk_cache_index(False))
    if not hit and _t.time() - _dt_cache_at > 15:
        hit = match(ensure_dingtalk_cache_index(True))
    return hit['p'] if hit else None


# ---------- 图片代取 ----------

def resolve_image_buffer(src, want_w=0, want_h=0):
    max_bytes = 20 * 1024 * 1024
    buf = None
    if src.startswith('data:image/'):
        m = re.fullmatch(r'data:image/[a-zA-Z0-9.+-]+;base64,(.+)', src, re.S)
        if not m:
            raise HttpError(400, '图片数据格式不正确')
        buf = base64.b64decode(m.group(1))
    elif re.match(r'^https?://', src, re.I):
        cached = find_dingtalk_cache_file(src)
        if cached:
            try:
                if os.path.getsize(cached) <= max_bytes:
                    with open(cached, 'rb') as f:
                        buf = f.read()
            except OSError:
                buf = None
        if buf is None:
            # 防盗链：钉钉域名用钉钉 Referer；其他站点先带自身站点 Referer，再试不带
            try:
                u = urlparse(src)
                referers = ['https://www.dingtalk.com/'] if re.search(r'dingtalk', u.hostname or '', re.I) \
                    else ['%s://%s/' % (u.scheme, u.netloc), None]
            except ValueError:
                referers = [None]
            last_err = ''
            for ref in referers:
                try:
                    headers = {'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 '
                                             '(KHTML, like Gecko) Chrome/124.0 Safari/537.36',
                               'Accept': 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8'}
                    if ref:
                        headers['Referer'] = ref
                    req = urllib.request.Request(src, headers=headers)
                    with urllib.request.urlopen(req, timeout=20) as resp:
                        ct = (resp.headers.get('Content-Type') or '').lower()
                        if ct and not ct.startswith('image/') and 'octet-stream' not in ct:
                            last_err = '站点返回的是 %s 而不是图片（可能需要登录）' % ct.split(';')[0]
                            continue
                        ab = resp.read()
                    if len(ab) > max_bytes:
                        raise HttpError(413, '图片太大，无法读取')
                    buf = ab
                    break
                except HttpError:
                    raise
                except Exception as e:
                    last_err = getattr(e, 'reason', None) or str(e)
            if buf is None:
                raise HttpError(400, '读取图片失败（%s）。如果需要登录才能看到这张图，请先在原应用里点开图片加载一次，'
                                     '再重新复制整段内容' % last_err)
    elif src.startswith('@') or src.startswith('$iwEc'):
        # 钉钉短令牌（@lQDP... / $iwEc...）：按宽高去本地缓存匹配，或还原成 ddmedia 链接查缓存
        cached = None
        if src.startswith('$iwEc'):
            cached = find_dingtalk_cache_file('https://down.dingtalk.com/ddmedia/%s.jpg' % src[1:])
        if not cached:
            cached = find_dingtalk_cache_by_size(want_w, want_h)
        if not cached:
            raise HttpError(400, '钉钉图片没有在本机缓存中找到：请先在钉钉聊天里点开图片加载一下，再重新复制整段内容')
        if os.path.getsize(cached) > max_bytes:
            raise HttpError(413, '图片太大，无法读取')
        with open(cached, 'rb') as f:
            buf = f.read()
    elif re.match(r'^file:///', src, re.I) or re.match(r'^[a-zA-Z]:[\\/]', src):
        if re.match(r'^file:///', src, re.I):
            p = urllib.parse.unquote(urlparse(src).path).lstrip('/')
            if os.name == 'nt' and not p[1:2] == ':':
                p = p if re.match(r'^[a-zA-Z]:', p) else p
            p = p.replace('/', '\\') if re.match(r'^[a-zA-Z]:', p) else p
        else:
            p = src
        p = os.path.abspath(p)
        low = p.lower()
        home = os.path.expanduser('~').lower()
        tmp = os.environ.get('TEMP', os.path.join(home, 'AppData', 'Local', 'Temp')).lower()
        if not (low.startswith(home) or low.startswith(tmp)):
            raise HttpError(403, '只允许读取本机用户目录下的图片')
        if not re.search(r'\.(png|jpe?g|webp|bmp|gif)$', p, re.I):
            raise HttpError(400, '只支持读取图片文件')
        if not os.path.exists(p):
            raise HttpError(404, '本机缓存图片不存在')
        if os.path.getsize(p) > max_bytes:
            raise HttpError(413, '图片太大，无法读取')
        with open(p, 'rb') as f:
            buf = f.read()
    else:
        raise HttpError(400, '不支持的图片地址格式')
    if not buf:
        raise HttpError(400, '图片内容为空')
    if len(buf) > max_bytes:
        raise HttpError(413, '图片太大，无法读取')
    return buf


def normalize_image_buffer(buf):
    import io as _io
    from PIL import Image, ImageOps
    try:
        img = Image.open(_io.BytesIO(buf))
        img = ImageOps.exif_transpose(img)
        w, h = img.size
        if not w or not h:
            raise ValueError('invalid image')
        is_png = img.mode in ('RGBA', 'LA', 'P') and (img.format == 'PNG')
        if img.mode == 'P':
            img = img.convert('RGBA')
        if max(w, h) > 2200:
            img.thumbnail((2200, 2200))
        out = _io.BytesIO()
        if is_png:
            img.save(out, 'PNG')
        else:
            if img.mode != 'RGB':
                img = img.convert('RGB')
            img.save(out, 'JPEG', quality=90)
        return {'dataUrl': 'data:%s;base64,%s' % ('image/png' if is_png else 'image/jpeg',
                                                  base64.b64encode(out.getvalue()).decode()),
                'width': w, 'height': h}
    except Exception:
        raise HttpError(400, '这个地址不是有效的图片')


# ---------- 剪贴板 ----------

def read_windows_clipboard():
    if os.name != 'nt':
        raise HttpError(400, '直接读取剪贴板只支持 Windows，请使用输入框里的 Ctrl+V 粘贴')
    script = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'lib', 'clipboard.ps1')
    try:
        proc = subprocess.run(
            ['powershell.exe', '-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-File', script],
            capture_output=True, timeout=15,
            creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
    except (OSError, subprocess.TimeoutExpired) as e:
        raise HttpError(500, '读取系统剪贴板失败：%s' % e)
    if proc.returncode != 0:
        msg = proc.stderr.decode('utf-8', errors='replace')[-200:]
        raise HttpError(500, '读取系统剪贴板失败：%s' % msg)
    txt = proc.stdout.decode('utf-8', errors='replace').lstrip('﻿').strip()
    lines = [ln for ln in txt.splitlines() if ln.strip()]
    try:
        return json.loads(lines[-1] if lines else '{}')
    except ValueError:
        raise HttpError(500, '解析剪贴板内容失败')


def attr_from_tag(tag, name):
    m = re.search(r'%s\s*=\s*(?:"([^"]*)"|\'([^\']*)\'|([^\s>]+))' % name, tag, re.I)
    if not m:
        return ''
    return m.group(1) or m.group(2) or m.group(3) or ''


def extract_clipboard_image_specs(clip):
    specs = []
    html = str(clip.get('html') or '')
    for m in re.finditer(r'<img\b[^>]*>', html, re.I):
        tag = m.group(0)
        src = attr_from_tag(tag, 'src').replace('&amp;', '&').strip()
        if not src:
            continue
        if src.startswith('//'):
            src = 'https:' + src
        if not re.match(r'^(data:image/|https?://|file://|[a-zA-Z]:[\\/]|@|\$iwEc)', src, re.I):
            continue
        if re.search(r'emoji|emoticon|emotion|face|avatar|icon', src, re.I):
            continue
        try:
            w = round(float(attr_from_tag(tag, 'width')) or 0)
            h = round(float(attr_from_tag(tag, 'height')) or 0)
        except ValueError:
            w = h = 0
        if w and h and (w < 48 or h < 48):
            continue
        specs.append({'src': src, 'width': w, 'height': h})
    if not specs and clip.get('json'):
        try:
            j = json.loads(str(clip['json']).strip())
            for c in (j.get('contents') or []):
                items = ((c or {}).get('text') or {}).get('items') or []
                for it in items:
                    if isinstance(it, dict) and it.get('type') == 'image' and it.get('data'):
                        src = str(it['data'].get('url') or it['data'].get('authMediaId')
                                  or it['data'].get('path') or '').strip()
                        if not src:
                            continue
                        style = it.get('style') or {}
                        try:
                            w = round(float(style.get('width')) or 0)
                            h = round(float(style.get('height')) or 0)
                        except (TypeError, ValueError):
                            w = h = 0
                        specs.append({'src': src, 'width': w, 'height': h})
        except (ValueError, AttributeError):
            pass
    return specs


# ---------- 请求处理 ----------

class Handler(BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'

    def log_message(self, fmt, *args):  # 安静模式
        pass

    # 工具方法
    def _read_body(self, limit=MAX_BODY):
        length = int(self.headers.get('Content-Length') or 0)
        if length > limit:
            raise HttpError(413, '上传内容太大，请减少图片数量或压缩后再试')
        return self.rfile.read(length) if length else b''

    def _read_json(self):
        buf = self._read_body()
        if not buf:
            return {}
        try:
            return json.loads(buf.decode('utf-8'))
        except ValueError:
            raise HttpError(400, '请求内容不是合法的 JSON')

    def send_json(self, status, obj):
        body = json.dumps(obj, ensure_ascii=False).encode('utf-8')
        self.send_response(status)
        self.send_header('Content-Type', 'application/json; charset=utf-8')
        self.send_header('Content-Length', str(len(body)))
        self.send_header('Cache-Control', 'no-store')
        self.end_headers()
        self.wfile.write(body)

    # API 路由
    def route_api(self, method, pathname, query, body):
        if method == 'GET' and pathname == '/api/health':
            return self.send_json(200, {'ok': True, 'name': 'grade1-task-sheet'})

        if method == 'GET' and pathname == '/api/settings':
            return self.send_json(200, store.public_settings())

        if method == 'PUT' and pathname == '/api/settings':
            patch = {}
            if isinstance(body.get('baseUrl'), str):
                patch['baseUrl'] = clean_str(body['baseUrl'], 300)
            if isinstance(body.get('model'), str):
                patch['model'] = clean_str(body['model'], 100)
            if isinstance(body.get('childName'), str):
                patch['childName'] = clean_str(body['childName'], 20)
            if body.get('defaultImageMode') in ('follow', 'pool'):
                patch['defaultImageMode'] = body['defaultImageMode']
            if isinstance(body.get('apiKey'), str) and body['apiKey'].strip():
                patch['apiKey'] = body['apiKey'].strip()[:400]
            if body.get('clearApiKey') is True:
                patch['apiKey'] = ''
            if isinstance(body.get('dingtalkClientId'), str):
                patch['dingtalkClientId'] = clean_str(body['dingtalkClientId'], 100)
            if isinstance(body.get('dingtalkClientSecret'), str) and body['dingtalkClientSecret'].strip():
                patch['dingtalkClientSecret'] = body['dingtalkClientSecret'].strip()[:200]
            if body.get('dingtalkBotEnabled') in (True, False):
                patch['dingtalkBotEnabled'] = body['dingtalkBotEnabled']
            if body.get('debugLog') in (True, False):
                patch['debugLog'] = body['debugLog']
            store.write_settings(patch)
            ensure_bot(store.read_settings())
            return self.send_json(200, store.public_settings())

        # 提示词外置配置：GET/PUT /api/prompt
        if method == 'GET' and pathname == '/api/prompt':
            path = ai.system_prompt_path()
            if os.path.exists(path):
                with open(path, 'r', encoding='utf-8-sig') as f:
                    content = f.read()
                return self.send_json(200, {'content': content, 'path': path, 'custom': True})
            with open(ai.DEFAULT_PROMPT_PATH, 'r', encoding='utf-8') as f:
                content = f.read()
            return self.send_json(200, {'content': content, 'path': ai.DEFAULT_PROMPT_PATH, 'custom': False})

        if method == 'PUT' and pathname == '/api/prompt':
            content = body.get('content')
            if not isinstance(content, str):
                raise HttpError(400, '提示词内容格式不正确')
            if not content.strip():
                # 清空 = 恢复内置默认：删除自定义文件
                try:
                    os.remove(ai.system_prompt_path())
                except OSError:
                    pass
                ai.load_system_prompt()
                return self.send_json(200, {'ok': True, 'reset': True})
            store.ensure_dir(store.data_dir())
            with open(ai.system_prompt_path(), 'w', encoding='utf-8') as f:
                f.write(content)
            ai.load_system_prompt()  # 立即刷新缓存
            return self.send_json(200, {'ok': True, 'path': ai.system_prompt_path()})

        # 托盘客户端「停止服务」用：优雅退出（给在途请求 0.5 秒收尾时间）
        if method == 'POST' and pathname == '/api/shutdown':
            threading.Timer(0.5, os._exit, args=(0,)).start()
            return self.send_json(200, {'ok': True})

        if method == 'POST' and pathname == '/api/settings/test':
            saved = store.read_settings()
            cfg = {
                'baseUrl': clean_str(body.get('baseUrl'), 300) or saved.get('baseUrl'),
                'model': clean_str(body.get('model'), 100) or saved.get('model'),
                'apiKey': clean_str(body.get('apiKey'), 400) or saved.get('apiKey'),
            }
            if not cfg['baseUrl']:
                raise HttpError(400, '请填写模型接口地址（Base URL）')
            if not cfg['apiKey']:
                raise HttpError(400, '请填写模型 API Key')
            try:
                ai.test_connection(cfg)
                return self.send_json(200, {'ok': True, 'message': '连接成功'})
            except AIError as e:
                return self.send_json(200, {'ok': False, 'message': str(e), 'detail': e.detail})

        if method == 'POST' and pathname == '/api/fetch-image':
            src = clean_str(body.get('url'), 4000)
            if not src:
                raise HttpError(400, '缺少图片地址')
            try:
                want_w = round(float(body.get('width') or 0))
                want_h = round(float(body.get('height') or 0))
            except (TypeError, ValueError):
                want_w = want_h = 0
            buf = resolve_image_buffer(src, want_w, want_h)
            return self.send_json(200, normalize_image_buffer(buf))

        if method == 'POST' and pathname == '/api/rewrite':
            # AI 改写原文：只做层级整理，结果回填文本框，经人工确认后才生成
            text = clean_str(body.get('text'), 8000)
            if not text:
                raise HttpError(400, '没有可改写的内容')
            s = store.read_settings()
            if not s.get('baseUrl') or not s.get('apiKey'):
                raise HttpError(400, '还没有配置模型 API Key，请先点右上角“设置”填写模型接口和 Key。', 'NO_AI_CONFIG')
            out = ai.rewrite_text(s, text)
            return self.send_json(200, {'text': out})

        if method == 'POST' and pathname == '/api/clipboard/read':
            clip = read_windows_clipboard()
            if not clip or clip.get('empty'):
                return self.send_json(200, {'ok': True, 'text': '', 'images': [], 'failed': 0})
            text = clean_str(clip.get('text'), 12000) or ''
            specs = extract_clipboard_image_specs(clip)
            images, failed = [], 0
            if specs:
                for sp in specs[:10]:
                    try:
                        out = normalize_image_buffer(resolve_image_buffer(sp['src'], sp['width'], sp['height']))
                        images.append(out['dataUrl'])
                    except (HttpError, Exception):
                        failed += 1
            else:
                bmps = clip.get('images') or []
                if not isinstance(bmps, list):
                    bmps = [bmps]
                for b64 in bmps[:10]:
                    try:
                        buf = base64.b64decode(str(b64))
                        if not buf:
                            continue
                        images.append(normalize_image_buffer(buf)['dataUrl'])
                    except (HttpError, Exception):
                        failed += 1
            files = clip.get('files') or []
            if not isinstance(files, list):
                files = [files]
            for fname in files[:10]:
                if images and len(images) >= 10:
                    break
                if not re.search(r'\.(png|jpe?g|webp|bmp|gif)$', str(fname), re.I):
                    continue
                try:
                    images.append(normalize_image_buffer(resolve_image_buffer(fname))['dataUrl'])
                except (HttpError, Exception):
                    failed += 1
            return self.send_json(200, {'ok': True, 'text': text, 'images': images, 'failed': failed})

        if method == 'GET' and pathname == '/api/bot/status':
            settings = store.read_settings()
            st = bot.status()
            return self.send_json(200, {
                'configured': bool(settings.get('dingtalkClientId') and settings.get('dingtalkClientSecret')),
                'enabled': bool(settings.get('dingtalkBotEnabled')),
                **st,
            })

        if method == 'POST' and pathname == '/api/jobs':
            date = body.get('date') if re.fullmatch(r'\d{4}-\d{2}-\d{2}', str(body.get('date') or '')) else today_local()
            image_items = [{'name': im.get('name') if isinstance(im, dict) else None,
                            'dataUrl': im.get('dataUrl') if isinstance(im, dict) else None}
                           for im in (body.get('images') or [])[:10] if isinstance(im, dict)]
            job = create_job_core(text=body.get('text'), image_items=image_items, date=date)
            return self.send_json(201, job)

        if method == 'GET' and pathname == '/api/jobs':
            return self.send_json(200, {'jobs': store.list_jobs()})

        m = re.fullmatch(r'/api/jobs/([^/]+)', pathname)
        if m:
            job_id = urllib.parse.unquote(m.group(1))
            if method == 'GET':
                job = store.get_job(job_id)
                if not job:
                    raise HttpError(404, '没有找到这份任务单，可能已被删除')
                return self.send_json(200, job)
            if method == 'PUT':
                return self.handle_update_job(job_id, body)
            if method == 'DELETE':
                if not store.get_job(job_id):
                    raise HttpError(404, '没有找到这份任务单，可能已被删除')
                store.delete_job(job_id)
                return self.send_json(200, {'ok': True})

        m = re.fullmatch(r'/api/jobs/([^/]+)/(copy|export|preview|pdf)', pathname)
        if m:
            job_id = urllib.parse.unquote(m.group(1))
            action = m.group(2)
            if action == 'copy' and method == 'POST':
                copy = store.copy_job(job_id)
                if not copy:
                    raise HttpError(404, '没有找到这份任务单')
                return self.send_json(201, copy)
            if action == 'export' and method == 'POST':
                return self.handle_export(job_id)
            if action == 'preview' and method == 'GET':
                job = store.get_job(job_id)
                if not job:
                    raise HttpError(404, '没有找到这份任务单')
                html = pdf.render_preview_html(job).encode('utf-8')
                self.send_response(200)
                self.send_header('Content-Type', 'text/html; charset=utf-8')
                self.send_header('Content-Length', str(len(html)))
                self.send_header('Cache-Control', 'no-store')
                self.end_headers()
                self.wfile.write(html)
                return
            if action == 'pdf' and method == 'GET':
                return self.handle_pdf(job_id, query)

        m = re.fullmatch(r'/api/jobs/([^/]+)/image/([^/]+)', pathname)
        if m and method == 'GET':
            return self.handle_image(urllib.parse.unquote(m.group(1)), urllib.parse.unquote(m.group(2)))

        raise HttpError(404, '接口不存在')

    def handle_update_job(self, job_id, body):
        existing = store.get_job(job_id)
        if not existing:
            raise HttpError(404, '没有找到这份任务单，可能已被删除')
        job = dict(existing)
        if isinstance(body.get('date'), str) and re.fullmatch(r'\d{4}-\d{2}-\d{2}', body['date']):
            job['date'] = body['date']
        if isinstance(body.get('learned'), list):
            job['learned'] = [clean_str(s, 300) for s in body['learned'] if clean_str(s, 300)]
        if isinstance(body.get('parentNotes'), list):
            job['parentNotes'] = [clean_str(s, 300) for s in body['parentNotes'] if clean_str(s, 300)]
        if isinstance(body.get('pending'), list):
            job['pending'] = [clean_str(s, 200) for s in body['pending'] if clean_str(s, 200)]
        if body.get('imageMode') in ('follow', 'pool'):
            job['imageMode'] = body['imageMode']
        if isinstance(body.get('tasks'), list):
            job['tasks'] = sanitize_tasks(body['tasks'])
        task_ids = {t['id'] for t in job.get('tasks') or []}
        if isinstance(body.get('images'), list):
            job['images'] = sanitize_images(existing.get('images') or [], body['images'], task_ids)
        else:
            job['images'] = [im if im.get('taskId') in task_ids else dict(im, taskId=None)
                             for im in existing.get('images') or []]
        attach_issues(job)
        store.save_job(job)
        return self.send_json(200, job)

    def handle_export(self, job_id):
        job = store.get_job(job_id)
        if not job:
            raise HttpError(404, '没有找到这份任务单')
        result = pdf.generate_pdf(job)
        # 决策表：供导出弹窗内嵌批准/修改（第 1 轮 AI 的规划结果 + 家长可覆盖）
        task_no = {t['id']: i + 1 for i, t in enumerate(job.get('tasks') or [])}
        plan = []
        for i, im in enumerate(job.get('images') or []):
            plan.append({
                'id': im['id'],
                'idx': i + 1,
                'imageRole': im.get('imageRole') or 'reference_table',
                'decision': im.get('decision') or 'thumbnail_inline',
                'taskId': im.get('taskId'),
                'taskNo': task_no.get(im.get('taskId')),
                'itemsSpec': im.get('itemsSpec') or '',
                'caption': im.get('caption') or '',
                'sourceQuote': im.get('sourceQuote') or '',
                'quoteValid': im.get('quoteValid'),
                'thumbUrl': '/api/jobs/%s/image/%s' % (urllib.parse.quote(job_id), urllib.parse.quote(im['id'])),
                'aiReason': im.get('aiReason') or '',
            })
        token = _iso_now().replace(':', '').replace('-', '')
        return self.send_json(200, {
            'ok': True,
            'pages': result['pages'],
            'fontPt': result['fontPt'],
            'warnings': result['warnings'],
            'plan': plan,
            'filename': store.export_filename(job),
            'pdfUrl': '/api/jobs/%s/pdf?t=%s' % (urllib.parse.quote(job_id), token),
            'downloadUrl': '/api/jobs/%s/pdf?download=1&t=%s' % (urllib.parse.quote(job_id), token),
        })

    def handle_pdf(self, job_id, query):
        job = store.get_job(job_id)
        if not job:
            raise HttpError(404, '没有找到这份任务单')
        file = store.pdf_path(job_id)
        if not os.path.exists(file):
            raise HttpError(404, '还没有导出 PDF，请先点“导出 PDF”')
        filename = store.export_filename(job)
        download = query.get('download', ['0'])[0] == '1'
        try:
            with open(file, 'rb') as f:
                data = f.read()
        except OSError:
            raise HttpError(404, '还没有导出 PDF，请先点“导出 PDF”')
        self.send_response(200)
        self.send_header('Content-Type', 'application/pdf')
        self.send_header('Content-Length', str(len(data)))
        self.send_header('Content-Disposition',
                         '%s; filename*=UTF-8\'\'%s'
                         % ('attachment' if download else 'inline', urllib.parse.quote(filename)))
        self.send_header('Cache-Control', 'no-store')
        self.end_headers()
        self.wfile.write(data)

    def handle_image(self, job_id, img_id):
        job = store.get_job(job_id)
        if not job:
            raise HttpError(404, '没有找到这份任务单')
        img = next((x for x in job.get('images') or [] if x['id'] == img_id), None)
        if not img:
            raise HttpError(404, '没有找到这张图片')
        file = store.image_absolute_path(job, img)
        if not os.path.exists(file):
            raise HttpError(404, '图片文件不存在')
        ctype = 'image/png' if re.search(r'\.png$', img['filename'], re.I) else 'image/jpeg'
        try:
            with open(file, 'rb') as f:
                data = f.read()
        except OSError:
            raise HttpError(404, '图片文件不存在')
        self.send_response(200)
        self.send_header('Content-Type', ctype)
        self.send_header('Content-Length', str(len(data)))
        self.send_header('Cache-Control', 'private, max-age=3600')
        self.end_headers()
        self.wfile.write(data)

    # HTTP 方法入口
    def do_GET(self):
        self._dispatch('GET')

    def do_HEAD(self):
        self._dispatch('GET')

    def do_POST(self):
        self._dispatch('POST')

    def do_PUT(self):
        self._dispatch('PUT')

    def do_DELETE(self):
        self._dispatch('DELETE')

    def _dispatch(self, method):
        url = urlparse(self.path)
        query = parse_qs(url.query)
        try:
            if url.path.startswith('/api/'):
                if not authorized(self.headers, query):
                    return self.send_json(401, {'error': '需要访问码', 'code': 'AUTH_REQUIRED'})
                body = self._read_json() if method in ('POST', 'PUT') else {}
                self.route_api(method, url.path, query, body)
            elif method in ('GET', 'HEAD'):
                self.serve_static(url.path)
            else:
                self.send_response(405)
                self.end_headers()
        except AppError as e:
            # 统一异常出口：业务异常（HttpError/AIError/BotError/PDFError）一处转 JSON
            if not getattr(self, '_headers_sent', False):
                self.send_json(e.status, {'error': e.message, 'code': e.code or 'SERVER_ERROR',
                                          'detail': e.detail or ''})
        except (BrokenPipeError, ConnectionResetError):
            pass
        except Exception as e:  # noqa
            logs.log_error('%s %s' % (method, url.path), e)
            self.send_json(500, {'error': str(e) or '服务器错误', 'code': 'SERVER_ERROR'})

    def send_response(self, status, *args, **kwargs):
        self._headers_sent = True
        super().send_response(status, *args, **kwargs)

    def serve_static(self, pathname):
        try:
            rel = urllib.parse.unquote(pathname)
        except ValueError:
            rel = pathname
        if rel == '/':
            rel = '/index.html'
        file = os.path.abspath(os.path.join(PUBLIC_DIR, rel.lstrip('/')))
        if not file.startswith(PUBLIC_DIR):
            self.send_response(403)
            self.end_headers()
            self.wfile.write(b'Forbidden')
            return
        if not os.path.exists(file) or os.path.isdir(file):
            body = b'Not Found'
            self.send_response(404)
            self.send_header('Content-Type', 'text/plain; charset=utf-8')
            self.send_header('Content-Length', str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        ext = os.path.splitext(file)[1].lower()
        with open(file, 'rb') as f:
            data = f.read()
        self.send_response(200)
        self.send_header('Content-Type', MIME.get(ext, 'application/octet-stream'))
        self.send_header('Content-Length', str(len(data)))
        self.send_header('Cache-Control', 'no-cache')
        self.end_headers()
        if self.command != 'HEAD':
            self.wfile.write(data)


# ---------- 机器人启停 ----------

_bot_client_lock = __import__('threading').Lock()


def ensure_bot(settings):
    with _bot_client_lock:
        bot.mark_stopped()
        if os.environ.get('TASK_SHEET_DISABLE_BOT') == '1':
            return
        enabled = settings.get('dingtalkBotEnabled') and settings.get('dingtalkClientId') and settings.get('dingtalkClientSecret')
        if not enabled:
            return
        try:
            bot.start_bot(
                settings['dingtalkClientId'], settings['dingtalkClientSecret'],
                create_job=lambda text, image_items=None, date=None: create_job_core(text, image_items, date),
                export_pdf=lambda job_id: pdf.generate_pdf(store.get_job(job_id)),
                log=lambda m: print('[bot]', m),
            )
        except Exception as e:
            print('[bot] 启动失败：', e)


def create_server():
    # 启动后后台预热钉钉本地图片缓存索引
    import threading
    threading.Thread(target=lambda: ensure_dingtalk_cache_index(False), daemon=True).start()
    return ThreadingHTTPServer(('0.0.0.0', int(os.environ.get('PORT') or 3123)), Handler)


def main():
    load_dotenv()
    port = int(os.environ.get('PORT') or 3123)
    server = ThreadingHTTPServer(('0.0.0.0', port), Handler)
    settings = store.read_settings()
    browser = pdf.find_browser()
    print('[task-sheet] 打开地址: http://localhost:%d' % port)
    print('[task-sheet] 数据目录: %s' % store.data_dir())
    print('[task-sheet] PDF 浏览器: %s' % (browser or '未找到（请设置环境变量 EDGE_PATH）'))
    print('[task-sheet] 模型配置: %s' % ('%s（已配置 API Key）' % settings.get('model') if settings.get('apiKey')
                                        else '未配置 API Key，请在“设置”里填写'))
    prompt_path = ai.system_prompt_path()
    print('[task-sheet] 排版提示词: %s' % (prompt_path if os.path.exists(prompt_path)
                                           else os.path.normpath(ai.DEFAULT_PROMPT_PATH) + '（默认，可在 data/prompt.md 覆盖）'))
    ensure_bot(settings)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == '__main__':
    main()
