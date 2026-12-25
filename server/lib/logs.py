# -*- coding: utf-8 -*-
"""统一日志模块：所有日志文件集中写入独立 logs 目录，与运行代码/数据目录解耦。
- logs 目录：LOGS_DIR 环境变量优先，缺省项目根 logs\\；旧版写在 data\\ 的日志自动迁移
- 调试开关：settings.json 的 debugLog（默认开），控制 AI 输入输出日志（ai.log）
- 机器人运行日志 bot.log 始终记录（设置页状态展示依赖）
"""

import os

from lib.store import PROJECT_ROOT, data_dir, read_settings

LOG_MAX = 2 * 1024 * 1024  # 单个日志文件超过 2MB 轮转为 .1
_migrated = False

OLD_LOG_NAMES = ('ai.log', 'ai.log.1', 'bot.log')


def logs_dir():
    global _migrated
    env = os.environ.get('LOGS_DIR')
    d = os.path.abspath(env) if env else os.path.join(PROJECT_ROOT, 'logs')
    os.makedirs(d, exist_ok=True)
    if not _migrated:
        _migrated = True
        _migrate_old(d)
    return d


def _migrate_old(d):
    """旧版本日志写在 data 目录，首次使用时挪到 logs 目录"""
    for name in OLD_LOG_NAMES:
        src = os.path.join(data_dir(), name)
        dst = os.path.join(d, name)
        try:
            if os.path.exists(src) and not os.path.exists(dst):
                os.replace(src, dst)
        except OSError:
            pass


def log_file(name):
    return os.path.join(logs_dir(), name)


def debug_enabled():
    """调试日志开关：settings.json 的 debugLog，缺省开"""
    return bool(read_settings().get('debugLog', True))


def _append(path, text):
    try:
        if os.path.exists(path) and os.path.getsize(path) > LOG_MAX:
            os.replace(path, path + '.1')
    except OSError:
        pass
    try:
        with open(path, 'a', encoding='utf-8') as f:
            f.write(text)
    except OSError:
        pass  # 日志失败不影响主流程


def log_bot(msg):
    """机器人运行日志（bot.log）：始终记录"""
    _append(log_file('bot.log'), msg.rstrip('\n') + '\n')


def log_error(scope, exc):
    """未预期异常日志（error.log）：始终记录，含堆栈"""
    import traceback
    from datetime import datetime
    ts = datetime.now().strftime('%Y-%m-%d %H:%M:%S')
    try:
        stack = ''.join(traceback.format_exception(type(exc), exc, exc.__traceback__))
    except Exception:
        stack = ''
    _append(log_file('error.log'), '[%s] %s\n%s\n%s\n' % (ts, scope, exc, stack))


def _render_messages(messages):
    """把 messages 拍成可读文本；图片只记占位符不落 base64"""
    out = []
    for m in messages or []:
        c = m.get('content')
        if isinstance(c, list):
            parts = []
            for seg in c:
                if isinstance(seg, str):
                    parts.append(seg)
                elif seg.get('type') == 'text':
                    parts.append(seg.get('text') or '')
                elif seg.get('type') == 'image_url':
                    u = str((seg.get('image_url') or {}).get('url') or '')
                    parts.append('[图片 %s，%d KB]' % (u[:24], len(u) // 1400))
                else:
                    parts.append('[%s]' % seg.get('type'))
            c = '\n'.join(parts)
        out.append('────── %s ──────\n%s' % (m.get('role'), c))
    return '\n'.join(out)


def log_ai(kind, payload=None, content=None, usage=None, elapsed=None, error=None):
    """AI 输入输出调试日志（ai.log）：受 settings.debugLog 开关控制"""
    if not debug_enabled():
        return
    from datetime import datetime
    ts = datetime.now().strftime('%Y-%m-%d %H:%M:%S')
    text = ''
    if payload is not None:
        msgs = _render_messages(payload.get('messages'))
        text += '\n[%s] ▶ %s 请求（model=%s）\n%s\n' % (ts, kind, payload.get('model'), msgs)
    if error is not None:
        text += '[%s] ✗ %s 失败（耗时 %.1fs）：%s\n' % (ts, kind, elapsed or 0, error)
    elif content is not None:
        u = usage or {}
        text += '[%s] ◀ %s 响应（耗时 %.1fs，tokens %s/%s）\n%s\n' % (
            ts, kind, elapsed or 0, u.get('prompt_tokens'), u.get('completion_tokens'), content)
    if text:
        _append(log_file('ai.log'), text)
