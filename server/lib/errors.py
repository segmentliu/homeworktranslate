# -*- coding: utf-8 -*-
"""统一异常定义：所有业务异常继承 AppError，由 HTTP 层一处统一捕获并转成 JSON 响应。
异常类型与具体模块解耦——lib 层只依赖本模块，不反向依赖调用方。
字段约定：message 给用户看；code 机器识别（前端判断用）；status HTTP 状态码；detail 内部细节。"""


class AppError(Exception):
    """业务异常基类"""
    status = 500

    def __init__(self, message, code='', detail=''):
        super().__init__(message)
        self.message = message
        self.code = code
        self.detail = detail
        self.status = type(self).status


class HttpError(AppError):
    """HTTP 请求错误（参数校验、资源不存在、权限等）"""
    status = 400

    def __init__(self, status, message, code=''):
        super().__init__(message, code=code)
        self.status = int(status)


class AIError(AppError):
    """大模型调用错误（未配置、网络、HTTP 报错、解析失败等）"""
    status = 502


class BotError(AppError):
    """钉钉机器人链路错误（token、上传、回传等）"""
    status = 502


class PDFError(AppError):
    """PDF 渲染错误"""
    status = 500
