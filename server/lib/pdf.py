# -*- coding: utf-8 -*-
"""PDF 生成：浏览器 headless 打印 + 图片裁剪（Pillow）+ 页数统计（pypdf）。
与 Node 版 pdf.js 逻辑一致；学科分组后页数预算 = 清单页数 + 附页数。"""

import base64
import glob
import io
import os
import re
import subprocess
import urllib.parse
import urllib.request

from PIL import Image, ImageOps
from pypdf import PdfReader

from lib.errors import PDFError

from lib import store
from lib.store import clamp01
from lib.template import render_sheet_html, list_page_count

BROWSER_CANDIDATES = [
    os.environ.get('EDGE_PATH'),
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    # Linux 云端部署（Docker）：chromium / chrome
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/google-chrome',
]


def find_browser():
    for p in BROWSER_CANDIDATES:
        if p and os.path.exists(p):
            return p
    return None


def cropped_image(job, img):
    file = store.image_absolute_path(job, img)
    if not os.path.exists(file):
        return None
    img_obj = Image.open(file)
    img_obj = ImageOps.exif_transpose(img_obj)
    W, H = img_obj.size
    c = img.get('crop') or {}
    cx = clamp01(c.get('x', 0))
    cy = clamp01(c.get('y', 0))
    try:
        cw = float(c.get('w', 1))
    except (TypeError, ValueError):
        cw = 1
    try:
        ch = float(c.get('h', 1))
    except (TypeError, ValueError):
        ch = 1
    cw = min(1 - cx, max(0.02, cw))
    ch = min(1 - cy, max(0.02, ch))
    left = min(W - 1, max(0, round(cx * W)))
    top = min(H - 1, max(0, round(cy * H)))
    width = max(8, min(W - left, round(cw * W)))
    height = max(8, min(H - top, round(ch * H)))
    crop = img_obj.crop((left, top, left + width, top + height))
    # 统一按缩略图输出：限制长边尺寸，避免 PDF 过大
    crop.thumbnail((900, 900))
    is_png = bool(re.search(r'\.png$', img.get('filename') or '', re.I))
    out = io.BytesIO()
    if is_png:
        crop.save(out, 'PNG', optimize=True)
    else:
        if crop.mode != 'RGB':
            crop = crop.convert('RGB')
        crop.save(out, 'JPEG', quality=88)
    return {
        'dataUrl': 'data:%s;base64,%s' % ('image/png' if is_png else 'image/jpeg',
                                          base64.b64encode(out.getvalue()).decode()),
        'width': width,
        'height': height,
    }


def build_image_data(job):
    out = {}
    for img in job.get('images') or []:
        # omit 的图不进 PDF；其余（整页/锚点备用）都构建
        if (img.get('decision') or 'thumbnail_inline') == 'omit':
            continue
        data = cropped_image(job, img)
        if data:
            out[img['id']] = data
    return out


def count_appendix_images(job):
    return sum(1 for im in job.get('images') or []
               if (im.get('decision') or 'thumbnail_inline') in ('full_page', 'thumbnail_inline'))


def collect_warnings(job):
    warnings = []
    tasks = job.get('tasks') or []
    bad_tasks = [t for t in tasks if (t.get('issues') or [])]
    if bad_tasks:
        detail = '；'.join('第%d项缺少：%s' % (tasks.index(t) + 1, '、'.join(t['issues'])) for t in bad_tasks)
        warnings.append('有 %d 项任务可能没有完整保留老师的要求（%s），打印前请核对老师原话。'
                        % (len(bad_tasks), detail))
    pending_texts = [p for p in (job.get('pending') or [])]
    for idx, t in enumerate(tasks):
        for u in t.get('uncertain') or []:
            pending_texts.append('第%d项：%s' % (idx + 1, u))
    if pending_texts:
        shown = '；'.join(pending_texts[:5])
        warnings.append('还有 %d 条待确认信息：%s%s，打印前请核对一下。'
                        % (len(pending_texts), shown, '…' if len(pending_texts) > 5 else ''))
    for i, im in enumerate(job.get('images') or []):
        if im.get('sourceQuote') and im.get('quoteValid') is False:
            warnings.append('第 %d 张图的原文引文对不上老师原话，AI 的图片判定可能不可靠，请在下方决策表里人工确认。' % (i + 1))
    unbound = [im for im in job.get('images') or []
               if (im.get('decision') or 'thumbnail_inline') != 'omit'
               and not any(t['id'] == im.get('taskId') for t in tasks)]
    if unbound:
        warnings.append('有 %d 张图片没有匹配到具体任务，已默认放在第 1 项任务下面。' % len(unbound))
    return warnings


def print_html_to_pdf(browser, html_file, pdf_file):
    try:
        os.remove(pdf_file)
    except OSError:
        pass
    profile_dir = os.path.join(store.data_dir(), '.edge-profile')
    os.makedirs(profile_dir, exist_ok=True)
    args = [
        '--headless=new',
        '--disable-gpu',
        '--no-pdf-header-footer',
        '--disable-extensions',
        '--disable-background-networking',
        '--no-first-run',
        '--disable-sync',
        '--user-data-dir=%s' % profile_dir,
        '--print-to-pdf=%s' % pdf_file,
        'file:///' + urllib.parse.quote(os.path.abspath(html_file).replace('\\', '/')),
    ]
    flags = getattr(subprocess, 'CREATE_NO_WINDOW', 0) if os.name == 'nt' else 0
    try:
        proc = subprocess.Popen([browser] + args, stdout=subprocess.DEVNULL,
                                stderr=subprocess.PIPE, creationflags=flags)
    except OSError as e:
        raise PDFError('无法启动浏览器生成 PDF：%s' % e)
    try:
        _, stderr = proc.communicate(timeout=60)
    except subprocess.TimeoutExpired:
        proc.kill()
        raise PDFError('生成 PDF 超时，请重试。')
    stderr_text = (stderr or b'').decode('utf-8', errors='replace')[-300:]
    if os.path.exists(pdf_file) and os.path.getsize(pdf_file) > 500:
        return
    raise PDFError('PDF 生成失败（退出码 %s）%s' % (proc.returncode, ('：' + stderr_text) if stderr_text else ''))


def count_pdf_pages(pdf_file):
    reader = PdfReader(pdf_file)
    return len(reader.pages)


def render_preview_html(job):
    data = build_image_data(job)
    settings = store.read_settings()
    return render_sheet_html(job, data, {'fontPt': 18, 'childName': settings.get('childName')})


def generate_pdf(job):
    browser = find_browser()
    if not browser:
        err = RuntimeError('没有找到 Microsoft Edge 或 Chrome 浏览器，无法生成 PDF。请在环境变量 EDGE_PATH 中指定浏览器路径。')
        err.status = 500
        raise err
    data = build_image_data(job)
    settings = store.read_settings()
    warnings = collect_warnings(job)
    # 页数预算 = 清单页数（按学科分组）+ 附页数量（每张要打印的图独占一页）
    appendix_count = count_appendix_images(job)
    target_pages = list_page_count(job) + appendix_count
    pdf_file = store.pdf_path(job['id'])
    html_file = store.html_path(job['id'])
    # 清单页不放图，只按字号降级（16pt 下限）
    attempts = [18, 17, 16]
    final = None
    for font_pt in attempts:
        html = render_sheet_html(job, data, {'fontPt': font_pt, 'childName': settings.get('childName')})
        with open(html_file, 'w', encoding='utf-8') as f:
            f.write(html)
        print_html_to_pdf(browser, html_file, pdf_file)
        pages = count_pdf_pages(pdf_file)
        final = {'fontPt': font_pt, 'pages': pages}
        if pages <= target_pages:
            break
    if final['pages'] > target_pages:
        warnings.append('任务比较多，清单排到了 %d 页（另含材料附页 %d 页）。想压缩可以在下方任务修正区里精简文字。'
                        % (final['pages'] - appendix_count, appendix_count))
    return {'pdfPath': pdf_file, 'pages': final['pages'], 'fontPt': final['fontPt'],
            'warnings': warnings, 'browser': browser}
