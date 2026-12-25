# -*- coding: utf-8 -*-
"""数据目录与任务单持久化：settings.json、jobs、uploads。与 Node 版 store.js 一致。"""

import base64
import json
import os
import re
import secrets
import shutil
import io

from PIL import Image, ImageOps

PROJECT_ROOT = os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..'))


def data_dir():
    env = os.environ.get('DATA_DIR')
    return os.path.abspath(env) if env else os.path.join(PROJECT_ROOT, 'data')


def ensure_dir(d):
    os.makedirs(d, exist_ok=True)


def settings_path():
    return os.path.join(data_dir(), 'settings.json')


DEFAULT_SETTINGS = {
    'baseUrl': 'https://api.openai.com/v1',
    'model': 'gpt-4o-mini',
    'apiKey': '',
    'childName': '',
    'defaultImageMode': 'pool',
    'dingtalkClientId': '',
    'dingtalkClientSecret': '',
    'dingtalkBotEnabled': False,
    'debugLog': True,
}


def read_settings():
    try:
        with open(settings_path(), 'r', encoding='utf-8-sig') as f:
            raw = json.load(f)
        out = dict(DEFAULT_SETTINGS)
        out.update(raw)
        return out
    except (OSError, ValueError):
        return dict(DEFAULT_SETTINGS)


def write_settings(patch):
    current = read_settings()
    current.update(patch)
    ensure_dir(data_dir())
    with open(settings_path(), 'w', encoding='utf-8') as f:
        json.dump(current, f, ensure_ascii=False, indent=2)
    return current


def public_settings():
    s = read_settings()
    key = s.get('apiKey') or ''
    return {
        'baseUrl': s.get('baseUrl'),
        'model': s.get('model'),
        'hasApiKey': bool(key),
        'apiKeyMask': '%s****%s' % (key[:3], key[-4:]) if key else '',
        'childName': s.get('childName'),
        'defaultImageMode': 'pool' if s.get('defaultImageMode') == 'pool' else 'follow',
        'dingtalkClientId': s.get('dingtalkClientId') or '',
        'hasBotSecret': bool(s.get('dingtalkClientSecret')),
        'dingtalkBotEnabled': bool(s.get('dingtalkBotEnabled')),
        'debugLog': bool(s.get('debugLog')),
    }


def jobs_dir():
    d = os.path.join(data_dir(), 'jobs')
    ensure_dir(d)
    return d


def uploads_dir():
    d = os.path.join(data_dir(), 'uploads')
    ensure_dir(d)
    return d


def job_path(job_id):
    return os.path.join(jobs_dir(), '%s.json' % job_id)


def job_upload_dir(job_id):
    return os.path.join(uploads_dir(), job_id)


def pdf_path(job_id):
    return os.path.join(jobs_dir(), '%s.pdf' % job_id)


def html_path(job_id):
    return os.path.join(jobs_dir(), '%s.html' % job_id)


def get_job(job_id):
    try:
        with open(job_path(job_id), 'r', encoding='utf-8') as f:
            return json.load(f)
    except (OSError, ValueError):
        return None


def save_job(job):
    job['updatedAt'] = _iso_now()
    with open(job_path(job['id']), 'w', encoding='utf-8') as f:
        json.dump(job, f, ensure_ascii=False, indent=2)
    return job


def delete_job(job_id):
    for p in [job_path(job_id), pdf_path(job_id), html_path(job_id)]:
        try:
            os.remove(p)
        except OSError:
            pass
    shutil.rmtree(job_upload_dir(job_id), ignore_errors=True)


def new_job_id(date_str):
    d = re.sub(r'-', '', date_str or _iso_now()[:10])
    return '%s-%s' % (d, secrets.token_hex(3))


def subject_label(subject):
    return {'chinese': '语文', 'math': '数学'}.get(subject, '其他')


def job_subject_label(job):
    """按任务 subject 派生任务单学科标签：单学科直出，多学科用 + 连接"""
    seen = []
    for t in job.get('tasks') or []:
        label = subject_label(t.get('subject', 'unknown'))
        if label not in seen:
            seen.append(label)
    if not seen:
        return '语文'
    return '+'.join(seen)


def list_jobs():
    ensure_dir(jobs_dir())
    jobs = []
    for name in os.listdir(jobs_dir()):
        if not name.endswith('.json'):
            continue
        try:
            with open(os.path.join(jobs_dir(), name), 'r', encoding='utf-8') as f:
                job = json.load(f)
            tasks = job.get('tasks') or []
            raw_text = job.get('rawText') or ''
            jobs.append({
                'id': job.get('id'),
                'date': job.get('date'),
                'subject': job_subject_label(job),
                'taskCount': len(tasks),
                'imageCount': len(job.get('images') or []),
                'updatedAt': job.get('updatedAt'),
                'createdAt': job.get('createdAt'),
                'previewText': (tasks[0].get('instruction') if tasks else '') or raw_text[:40] or '',
            })
        except (OSError, ValueError, KeyError, AttributeError):
            continue  # 跳过损坏文件
    jobs.sort(key=lambda x: str(x.get('updatedAt')), reverse=True)
    return jobs


def _save_image_bytes(buf, file_path, keep_png):
    img = Image.open(io.BytesIO(buf))
    img = ImageOps.exif_transpose(img)
    if keep_png:
        img.save(file_path, 'PNG')
    else:
        if img.mode != 'RGB':
            img = img.convert('RGB')
        img.save(file_path, 'JPEG', quality=92)
    return img


def save_uploaded_image(job_id, index, data_url, original_name):
    m = re.fullmatch(r'data:(image/[a-zA-Z0-9.+-]+);base64,(.+)', str(data_url or '').replace('\n', ''), re.S)
    if not m:
        err = ValueError('图片数据格式不正确')
        err.status = 400
        raise err
    buf = base64.b64decode(m.group(2))
    if not buf:
        err = ValueError('图片内容为空')
        err.status = 400
        raise err
    d = os.path.join(uploads_dir(), job_id)
    ensure_dir(d)
    keep_png = m.group(1).lower() == 'image/png'
    filename = 'img%d.%s' % (index + 1, 'png' if keep_png else 'jpg')
    file = os.path.join(d, filename)
    img = _save_image_bytes(buf, file, keep_png)
    return {
        'id': 'img%d' % (index + 1),
        'filename': filename,
        'originalName': original_name or filename,
        'width': img.width,
        'height': img.height,
    }


def clamp01(v):
    try:
        n = float(v)
    except (TypeError, ValueError):
        return 0.0
    return min(1.0, max(0.0, n))


def image_absolute_path(job, img):
    return os.path.join(job_upload_dir(job['id']), img['filename'])


def make_ai_image(file):
    """压缩一份适合发给多模态模型的图片（避免请求体过大）"""
    img = Image.open(file)
    img = ImageOps.exif_transpose(img)
    img.thumbnail((1400, 1400))
    if img.mode != 'RGB':
        img = img.convert('RGB')
    out = io.BytesIO()
    img.save(out, 'JPEG', quality=80)
    return 'data:image/jpeg;base64,%s' % base64.b64encode(out.getvalue()).decode()


def export_filename(job):
    return '%s_%s_任务单.pdf' % (job.get('date') or '未填日期', job_subject_label(job))


def copy_job(job_id):
    job = get_job(job_id)
    if not job:
        return None
    new_id = new_job_id(job.get('date'))
    copy = json.loads(json.dumps(job, ensure_ascii=False))
    copy['id'] = new_id
    copy['createdAt'] = _iso_now()
    copy['updatedAt'] = copy['createdAt']
    src = job_upload_dir(job_id)
    dst = job_upload_dir(new_id)
    if os.path.isdir(src):
        ensure_dir(dst)
        for name in os.listdir(src):
            shutil.copyfile(os.path.join(src, name), os.path.join(dst, name))
    save_job(copy)
    return copy


def _iso_now():
    from datetime import datetime, timezone, timedelta
    return datetime.now(timezone(timedelta(hours=8))).isoformat(timespec='seconds').replace('+08:00', 'Z')
