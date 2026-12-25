# -*- coding: utf-8 -*-
"""钉钉机器人（Stream 模式，Python 实现）：
- 收到群/单聊里转发的作业消息（text / picture / richText 图文混排）
- 图片用 downloadCode 换取临时下载链接并下载
- 复用 create_job_core 生成任务单 → 导出 PDF → 回传钉钉（文件消息，失败则回文本链接）
Stream 协议：POST /v1.0/gateway/connections/open 换 endpoint+ticket，再 WebSocket 长连接；
CALLBACK 消息需立即 ACK，SYSTEM ping 需原样回应。依赖 websocket-client。
"""

import base64
import json
import os
import threading
import time
import urllib.parse
import urllib.request

import websocket

from lib import store
from lib.errors import BotError
from lib import logs
from lib import ai as ai_mod

GET_TOKEN_URL = 'https://oapi.dingtalk.com/gettoken'
MEDIA_UPLOAD_URL = 'https://oapi.dingtalk.com/media/upload'
ROBOT_FILE_DOWNLOAD_URL = 'https://api.dingtalk.com/v1.0/robot/messageFiles/download'
GATEWAY_URL = 'https://api.dingtalk.com/v1.0/gateway/connections/open'
TOPIC_ROBOT = '/v1.0/im/bot/messages/get'

_bot_state = {'started': False, 'thread': None, 'stop': False}
_bot_logs = []
_logs_lock = threading.Lock()

_UA = ('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 '
       '(KHTML, like Gecko) Chrome/124.0 Safari/537.36')


def log_line(msg):
    line = '[%s] %s' % (time.strftime('%H:%M:%S'), msg)
    with _logs_lock:
        _bot_logs.append(line)
        if len(_bot_logs) > 60:
            _bot_logs.pop(0)
    try:
        logs.log_bot(line)
    except OSError:
        pass


def http_json(url, payload=None, headers=None, timeout=20):
    data = json.dumps(payload, ensure_ascii=False).encode('utf-8') if payload is not None else None
    # 钉钉网关要求 JSON 请求头：urllib 默认 form-urlencoded 会 400
    merged = {'Content-Type': 'application/json', 'Accept': 'application/json'}
    if headers:
        merged.update(headers)
    req = urllib.request.Request(url, data=data, method='POST' if data else 'GET',
                                 headers=merged)
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return json.loads(resp.read().decode('utf-8'))


def get_robot_access_token(client_id, client_secret):
    u = '%s?appkey=%s&appsecret=%s' % (GET_TOKEN_URL, urllib.parse.quote(client_id),
                                       urllib.parse.quote(client_secret))
    data = http_json(u, timeout=15)
    if not data.get('access_token'):
        raise BotError('获取钉钉 access_token 失败：%s' % data.get('errmsg'))
    return data['access_token']


def download_robot_file(download_code, robot_code, access_token):
    log_line('下载机器人文件：token %d 字符，downloadCode %d 字符'
             % (len(access_token or ''), len(download_code or '')))
    data = http_json(ROBOT_FILE_DOWNLOAD_URL,
                     {'downloadCode': download_code, 'robotCode': robot_code},
                     headers={'Content-Type': 'application/json',
                              'x-acs-dingtalk-access-token': access_token}, timeout=20)
    if not data.get('downloadUrl'):
        raise BotError('获取图片下载链接失败：%s（若提示 access_token 相关，请到钉钉开发者后台 → 权限管理，'
                           '开通「机器人」相关权限）' % json.dumps(data, ensure_ascii=False)[:200])
    req = urllib.request.Request(data['downloadUrl'], headers={'User-Agent': _UA})
    with urllib.request.urlopen(req, timeout=30) as resp:
        buf = resp.read()
    if len(buf) > 20 * 1024 * 1024:
        raise BotError('图片太大，无法处理')
    return buf


def upload_media_pdf(access_token, pdf_file, file_name):
    # 旧版媒体上传接口：multipart/form-data，字段名必须是 media，type=file
    with open(pdf_file, 'rb') as f:
        buf = f.read()
    boundary = '----task-sheet-%d-%s' % (int(time.time() * 1000), os.urandom(4).hex())
    head = ('--%s\r\nContent-Disposition: form-data; name="media"; filename="%s"\r\n'
            'Content-Type: application/pdf\r\n\r\n'
            % (boundary, urllib.parse.quote(file_name))).encode('utf-8')
    tail = ('\r\n--%s--\r\n' % boundary).encode('utf-8')
    req = urllib.request.Request(
        '%s?access_token=%s&type=file' % (MEDIA_UPLOAD_URL, urllib.parse.quote(access_token)),
        data=head + buf + tail, method='POST',
        headers={'Content-Type': 'multipart/form-data; boundary=%s' % boundary})
    with urllib.request.urlopen(req, timeout=60) as resp:
        data = json.loads(resp.read().decode('utf-8'))
    if not data.get('media_id'):
        raise BotError('上传 PDF 到钉钉失败：%s' % data.get('errmsg'))
    return data['media_id']


def post_webhook(url, payload, label):
    # 钉钉 webhook 的坑：HTTP 200 不代表成功，成败在响应体的 errcode
    req = urllib.request.Request(url, data=json.dumps(payload, ensure_ascii=False).encode('utf-8'),
                                 method='POST', headers={'Content-Type': 'application/json'})
    with urllib.request.urlopen(req, timeout=30) as resp:
        text = resp.read().decode('utf-8', errors='replace')
    try:
        body = json.loads(text)
    except ValueError:
        body = None
    if isinstance(body, dict) and body.get('errcode') not in (None, 0):
        raise BotError('钉钉返回 errcode=%s errmsg=%s' % (body.get('errcode'), body.get('errmsg') or text[:120]))
    log_line('%s 成功' % label)


def strip_at_prefix(s):
    # 群里 @机器人 的文本会带 "@机器人xxx " 前缀（昵称不含空格），去掉它
    import re
    return re.sub(r'^\s*@\S+\s*', '', str(s or ''), count=1).strip()


def to_data_url(buf):
    is_png = len(buf) > 8 and buf[0] == 0x89 and buf[1] == 0x50
    return 'data:image/%s;base64,%s' % ('png' if is_png else 'jpeg', base64.b64encode(buf).decode())


def parse_robot_message(msg, access_token, robot_code, download_file=download_robot_file):
    parts = []
    image_files = []

    def push_images(download_code, name=None):
        idx = len(image_files) + 1
        parts.append('[图片%d]' % idx)
        buf = download_file(download_code, robot_code, access_token)
        image_files.append({'name': name or '钉钉图片%d' % idx, 'dataUrl': to_data_url(buf)})

    if msg.get('msgtype') == 'text' and (msg.get('text') or {}).get('content'):
        parts.append(strip_at_prefix(msg['text']['content']))
    elif msg.get('msgtype') == 'picture' and (msg.get('content') or {}).get('downloadCode'):
        push_images(msg['content']['downloadCode'])
    elif msg.get('msgtype') == 'richText' and isinstance((msg.get('content') or {}).get('richText'), list):
        for seg in msg['content']['richText']:
            if seg.get('type') == 'text' and seg.get('text'):
                parts.append(strip_at_prefix(seg['text']))
            elif seg.get('type') == 'picture' and seg.get('downloadCode'):
                push_images(seg['downloadCode'])
    text = '\n'.join(p for p in parts if isinstance(p, str)).strip()
    return {'text': text, 'imageFiles': image_files}


def reply_file(msg, access_token, pdf_file, file_name, fallback_text):
    # 回传优先级：文件消息 → 失败则文本链接
    try:
        media_id = upload_media_pdf(access_token, pdf_file, file_name)
        # webhook 文件消息格式：{"msgtype":"file","file":{"mediaId","fileName","fileType"}}
        # 缺 file -> 401101，缺 file->fileType -> 401104
        post_webhook(msg['sessionWebhook'],
                     {'msgtype': 'file',
                      'file': {'mediaId': media_id, 'fileName': file_name, 'fileType': 'pdf'}},
                     '已回复文件消息（%s）' % file_name)
        return
    except Exception as e:
        log_line('文件消息回复失败，改用文本回复：%s' % e)
    try:
        post_webhook(msg['sessionWebhook'], {'msgtype': 'text', 'text': {'content': fallback_text}},
                     '已回复文本消息（附生成信息）')
    except Exception as e:
        log_line('文本回复也失败：%s' % e)


def reply_text(msg, content):
    try:
        post_webhook(msg['sessionWebhook'], {'msgtype': 'text', 'text': {'content': content}}, '已回复文本消息')
    except Exception as e:
        log_line('回复钉钉失败：%s' % e)


# 会话状态机：第一次发 → AI 整理层级（不生成）；再次发 → 视为确认，用新内容生成
# {chat_key: {'ts': float}}，仅记录"该会话处于待确认态"，改写稿以用户第二次发送为准
CONFIRM_TTL = 30 * 60  # 30 分钟过期，过期后重新走改写
_pending_confirm = {}


def _chat_key(msg):
    return msg.get('conversationId') or msg.get('senderStaffId') or msg.get('senderNick') or ''


def _confirm_pending(msg):
    st = _pending_confirm.get(_chat_key(msg))
    return bool(st) and (time.time() - st['ts']) < CONFIRM_TTL


def _set_confirm(msg):
    _pending_confirm[_chat_key(msg)] = {'ts': time.time()}


def _clear_confirm(msg):
    _pending_confirm.pop(_chat_key(msg), None)


def ai_rewrite(text):
    """用当前 AI 配置对原文做层级整理（改写提示词外置：data/rewrite-prompt.md 可覆盖）"""
    settings = store.read_settings()
    return ai_mod.rewrite_text(settings, text)


def handle_robot_message(msg, deps):
    """处理一条机器人消息。改写与生成分离：
    - 第一次发送：AI 整理层级后回复（不生成任务单），进入待确认态
    - 再次发送：视为确认，以第二次消息正文（可人工修改过）+ 图片走生成流程
    deps 可注入便于测试：
    {client_id, client_secret, create_job, export_pdf, download_file?, get_access_token?,
     reply_file?, reply_text?, rewrite?, log}"""
    client_id = deps['client_id']
    client_secret = deps['client_secret']
    create_job = deps['create_job']
    export_pdf = deps['export_pdf']
    download_file = deps.get('download_file', download_robot_file)
    get_token = deps.get('get_access_token') or (lambda: get_robot_access_token(client_id, client_secret))
    do_reply_file = deps.get('reply_file', reply_file)
    do_reply_text = deps.get('reply_text', reply_text)
    do_rewrite = deps.get('rewrite') or ai_rewrite
    log = deps.get('log')
    sender = msg.get('senderNick') or '家长'
    log_line('收到消息：msgtype=%s 来自 %s' % (msg.get('msgtype'), sender))
    try:
        access_token = get_token()
    except Exception as e:
        log_line('获取 access_token 失败：%s' % e)
        do_reply_text(msg, '钉钉凭证校验失败：%s' % e)
        return
    try:
        parsed = parse_robot_message(msg, access_token, msg.get('robotCode') or client_id, download_file)
        log_line('解析完成：文字 %d 字 / 图片 %d 张' % (len(parsed['text']), len(parsed['imageFiles'])))
    except Exception as e:
        log_line('消息解析失败：%s' % e)
        do_reply_text(msg, '图片没能下载到：%s' % e)
        return
    if not parsed['text'] and not parsed['imageFiles']:
        log_line('消息里没有可处理的文字或图片')
        do_reply_text(msg, '请把老师发的作业消息整条转发给我（支持文字+图片）。')
        return
    # 待确认态：这次发送视为确认 → 直接生成；否则先改写
    if _confirm_pending(msg):
        _clear_confirm(msg)
        log_line('会话处于待确认态，本次发送视为确认，直接生成')
    else:
        try:
            rewritten = do_rewrite(parsed['text'])
        except Exception as e:
            log_line('AI 整理失败，回退为直接生成：%s' % e)
            rewritten = None
        if rewritten:
            _set_confirm(msg)
            do_reply_text(msg, '已整理作业层级，请检查：\n─────\n%s\n─────\n直接修改后再次发送给我（或原样再发一次），即生成任务单。30 分钟内有效。' % rewritten)
            if log:
                log('已回复整理稿给 %s，等待确认' % sender)
            return
        # 改写不可用（未配置 AI/失败）→ 回退为直接生成
    _generate_and_reply(msg, parsed, sender, access_token, create_job, export_pdf, do_reply_file, do_reply_text, log)


def _generate_and_reply(msg, parsed, sender, access_token, create_job, export_pdf, do_reply_file, do_reply_text, log):
    try:
        if log:
            log('收到 %s 的作业（文字 %d 字 / 图片 %d 张），开始生成…'
                % (sender, len(parsed['text']), len(parsed['imageFiles'])))
        job = create_job(text=parsed['text'], image_items=parsed['imageFiles'], date=None)
        result = export_pdf(job['id'])
        pdf_file = os.path.join(store.data_dir(), 'jobs', '%s.pdf' % job['id'])
        if not os.path.exists(pdf_file):
            raise BotError('PDF 没有生成')
        file_name = '%s_语文_任务单.pdf' % job['date']
        do_reply_file(msg, access_token, pdf_file, file_name,
                      '任务单已生成（%d 页）：%s。请在电脑上打开任务单工具查看/打印。'
                      % (result['pages'], store.export_filename(job)))
        if log:
            log('已回传 %s' % file_name)
    except Exception as e:
        if log:
            log('生成失败：%s' % e)
        do_reply_text(msg, '任务单生成失败：%s' % e)


def status():
    return {
        'started': _bot_state['started'],
        'connected': bool(_bot_state.get('connected')),
        'logs': list(_bot_logs[-30:]),
        'logFile': logs.log_file('bot.log'),
    }


def mark_stopped():
    _bot_state['started'] = False
    _bot_state['stop'] = True


def _connection_loop(client_id, client_secret, deps):
    deps['client_id'] = client_id
    deps['client_secret'] = client_secret
    attempt = 0
    while not _bot_state['stop']:
        try:
            gw = http_json(GATEWAY_URL, {
                'clientId': client_id, 'clientSecret': client_secret, 'ua': '',
                'subscriptions': [
                    {'type': 'CALLBACK', 'topic': TOPIC_ROBOT},
                    {'type': 'EVENT', 'topic': '*'},  # SDK 默认订阅，缺省会 400
                ],
            }, timeout=15)
            endpoint = gw.get('endpoint')
            ticket = gw.get('ticket')
            if not endpoint or not ticket:
                raise BotError('gateway 未返回 endpoint/ticket')
            ws = websocket.create_connection('%s?ticket=%s' % (endpoint, ticket), timeout=10)
            ws.settimeout(None)
            log_line('已连接钉钉（Stream 长连接建立）')
            _bot_state['connected'] = True
            attempt = 0
            try:
                _pump(ws, deps)
            finally:
                _bot_state['connected'] = False
                try:
                    ws.close()
                except Exception:
                    pass
        except Exception as e:
            _bot_state['connected'] = False
            log_line('连接断开：%s，%d 秒后重连' % (e, min(60, 3 + attempt * 3)))
        attempt += 1
        for _ in range(min(60, 3 + attempt * 3)):
            if _bot_state['stop']:
                return
            time.sleep(1)


def _pump(ws, deps):
    while not _bot_state['stop']:
        raw = ws.recv()
        if not raw:
            continue
        try:
            msg = json.loads(raw)
        except ValueError:
            continue
        mtype = msg.get('type')
        headers = msg.get('headers') or {}
        topic = headers.get('topic')
        if mtype == 'SYSTEM':
            if topic == 'ping':
                ws.send(json.dumps({'code': 200, 'headers': headers, 'message': 'OK',
                                    'data': msg.get('data')}))
            elif topic == 'CONNECTED' or topic == 'REGISTERED':
                log_line('钉钉确认订阅成功（%s）' % topic)
            elif topic == 'KEEPALIVE':
                pass
            elif topic == 'disconnect':
                log_line('钉钉下发 disconnect')
            continue
        if mtype == 'CALLBACK':
            # 立即 ACK，避免钉钉 60 秒无响应重推；生成在后台异步进行
            ws.send(json.dumps({
                'code': 200,
                'headers': {'contentType': 'application/json', 'messageId': headers.get('messageId')},
                'message': 'OK',
                'data': json.dumps({'status': 'SUCCESS', 'message': 'OK'}),
            }))
            log_line('收到回调 topic=%s 数据 %d 字节' % (topic, len(raw)))
            try:
                payload = json.loads(msg.get('data') or '{}')
            except ValueError:
                payload = None
            if payload:
                threading.Thread(target=_safe_handle, args=(payload, deps), daemon=True).start()


def _safe_handle(payload, deps):
    try:
        handle_robot_message(payload, deps)
    except Exception as e:
        log_line('机器人消息处理异常：%s' % e)


def start_bot(client_id, client_secret, create_job, export_pdf, log=None):
    if _bot_state.get('thread') and _bot_state['thread'].is_alive():
        _bot_state['stop'] = True
        _bot_state['thread'].join(timeout=3)
    _bot_state['stop'] = False
    _bot_state['started'] = True
    deps = {'create_job': create_job, 'export_pdf': export_pdf, 'log': log}
    t = threading.Thread(target=_connection_loop, args=(client_id, client_secret, deps), daemon=True)
    _bot_state['thread'] = t
    t.start()
    log_line('钉钉机器人已启动（Stream 模式，应用 %s）' % client_id)
    return True
