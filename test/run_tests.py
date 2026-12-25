# -*- coding: utf-8 -*-
"""自动化测试（Python 版）：注音、忠实性校验、AI 归一化、学科分组排版、锚点句、附页页码、
图片位置绑定。运行：./.tools/python/python.exe test/run_tests.py"""

import io
import json
import os
import re
import sys
import time

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, 'server'))

from lib.pinyin import annotate, annotate_data           # noqa: E402
from lib.rulecheck import check_faithfulness             # noqa: E402
from lib import ai                                       # noqa: E402
from lib import logs                                     # noqa: E402
from lib import template                                 # noqa: E402
from lib import bindimages                               # noqa: E402
from lib import store                                    # noqa: E402

# 日志目录跟随测试 DATA_DIR，避免污染仓库根
os.environ.setdefault('LOGS_DIR', os.path.join(store.data_dir(), 'logs'))

passed = 0


def ok(name, cond, extra=''):
    global passed
    if cond:
        passed += 1
        print('  PASS  %s' % name)
    else:
        print('  FAIL  %s%s' % (name, (' :: ' + str(extra)) if extra else ''))
        raise AssertionError(name)


def flat(html):
    t = re.sub(r'<span class="py"[^>]*>.*?</span>', '', html, flags=re.S)
    return re.sub(r'\s+', '', re.sub(r'<[^>]+>', '', t))


def section(t):
    print('\n== %s ==' % t)


def main():
    section('单元测试：全篇注音')
    data = annotate_data('读一读第7单元词语，盖住拼音！A3')
    by_ch = lambda ch: next((x for x in data if x['ch'] == ch), None)
    ok('汉字“读”注音为 dú', by_ch('读') and by_ch('读')['py'] == 'dú')
    ok('汉字“盖”注音带声调 gài', by_ch('盖') and by_ch('盖')['py'] == 'gài')
    ok('汉字“词”注音为 cí', by_ch('词') and by_ch('词')['py'] == 'cí')
    ok('数字 7 不注音', by_ch('7') and by_ch('7')['py'] == '' and not by_ch('7')['isZh'])
    ok('字母 A 不注音', by_ch('A') and by_ch('A')['py'] == '')
    html = annotate('第7单元，盖住拼音！\n下一行')
    ok('注音 HTML 包含拼音节点和汉字', 'class="py"' in html and 'gài' in html)
    ok('换行转成 <br>', '<br>' in html)
    ok('HTML 转义生效', '<b>' not in annotate('<b>&') and '&lt;' in annotate('<b>&'))

    section('单元测试：忠实性校验')
    ok('全部保留时无缺失', check_faithfulness('读课文3遍，盖住拼音读。', '读课文3遍，盖住拼音读一读。') == [])
    ok('少了“3遍”能检出', '3遍' in check_faithfulness('读课文3遍。', '读课文。'))
    ok('少了方法关键词能检出', '盖住拼音' in check_faithfulness('盖住拼音读。', '读。'))
    ok('书名号引用能检出', '《乌鸦喝水》' in check_faithfulness('读《乌鸦喝水》。', '读课文。'))
    ok('单元引用能检出', '第7单元' in check_faithfulness('读第7单元。', '读第七单元。') is False
       or '第7单元' in check_faithfulness('读第7单元。', '读课文。'))

    section('单元测试：AI 归一化')
    raw = {
        'tasks': [{'subject': 'math', 'category': '复习巩固', 'instruction': '口算10题',
                   'steps': [], 'originalText': '口算10题'}],
        'images': [{'img': 'img1', 'image_role': 'worksheet_blank', 'print_decision': 'full_page',
                    'attach_to_task': 't1', 'attach_items': '1-3', 'source_quote': '口算10题'}],
    }
    norm = ai.normalize_ai_result(raw, ['img1'], '口算10题')
    ok('subject 归一化', norm['tasks'][0]['subject'] == 'math')
    ok('非法 subject 兜底 unknown',
       ai.normalize_ai_result({'tasks': [{'subject': 'xx', 'instruction': 'a'}], 'images': []}, [], 'a')['tasks'][0]['subject'] == 'unknown')
    ok('决策归一化 full_page', norm['images'][0]['decision'] == 'full_page')
    ok('thumbnail_inline 映射 full_page',
       ai.normalize_ai_result({'tasks': [{'instruction': 'a'}],
                               'images': [{'img': 'img1', 'print_decision': 'thumbnail_inline'}]},
                              ['img1'], 'a')['images'][0]['decision'] == 'full_page')
    ok('decorative 强制 omit',
       ai.normalize_ai_result({'tasks': [{'instruction': 'a'}],
                               'images': [{'img': 'img1', 'image_role': 'decorative'}]},
                              ['img1'], 'a')['images'][0]['decision'] == 'omit')
    ok('itemsSpec 清洗', norm['images'][0]['itemsSpec'] == '1-3')
    ok('引文防幻觉通过', norm['images'][0]['quoteValid'] is True)
    ok('引文编造被标记', ai.normalize_ai_result(
        {'tasks': [{'instruction': 'a'}], 'images': [{'img': 'img1', 'source_quote': '原文没有的句子'}]},
        ['img1'], 'a')['images'][0]['quoteValid'] is False)
    ok('空任务报错', _expect_ai_empty({'tasks': [], 'images': []}))
    ok('extractJson 剥离 markdown 包裹',
       ai.extract_json('```json\n{"tasks":[{"instruction":"读"}]}\n```')['tasks'][0]['instruction'] == '读')

    section('单元测试：学科分组与页码')
    job4 = {'tasks': [
        {'id': 't1', 'subject': 'chinese', 'instruction': '读课文', 'steps': []},
        {'id': 't2', 'subject': 'math', 'instruction': '口算', 'steps': []},
        {'id': 't3', 'subject': 'chinese', 'instruction': '读二', 'steps': []},
        {'id': 't4', 'subject': 'unknown', 'instruction': '其他', 'steps': []},
    ], 'images': [{'id': 'img1', 'taskId': 't1', 'decision': 'full_page', 'itemsSpec': '1-3'}]}
    section('单元测试：行布局与页码')
    # layout 字段驱动行布局：full 独占一行；half 两两并排；剩单只整行
    lt = [{'id': 't1', 'subject': 'chinese', 'layout': 'full', 'instruction': '长任务', 'steps': ['1', '2', '3']},
          {'id': 't2', 'subject': 'chinese', 'layout': 'half', 'instruction': '短一', 'steps': []},
          {'id': 't3', 'subject': 'math', 'layout': 'half', 'instruction': '短二', 'steps': []},
          {'id': 't4', 'subject': 'math', 'layout': 'half', 'instruction': '短三', 'steps': []}]
    rows = template.layout_rows(lt)
    ok('full 独占一行', [t['id'] for t in rows[0]] == ['t1'])
    ok('half 两两配对', [t['id'] for t in rows[1]] == ['t2', 't3'])
    ok('剩单只整行', [t['id'] for t in rows[2]] == ['t4'])
    ok('itemsLabel 范围合并', template.items_label('1-3') == '第1~3项')
    ok('itemsLabel 离散项', template.items_label('1,3') == '第1、3项')
    ok('itemsLabel 混合', template.items_label('1-2,4') == '第1~2、4项')
    ok('AI layout 归一化：无字段兜底推导',
       ai.normalize_ai_result({'tasks': [{'instruction': '短任务'}, {'instruction': '长任务', 'steps': ['一', '二']}], 'images': []}, [], 'a')['tasks'][0]['layout'] == 'half')
    ok('AI notes 字段并入 parentNotes',
       ai.normalize_ai_result({'tasks': [{'instruction': 'a'}], 'notes': ['校内安排'], 'learned': ['已完成']},
                              [], 'a')['parentNotes'] == ['已完成', '校内安排'])

    section('单元测试：钉钉机器人改写→确认状态机')
    from lib import dingtalk_bot as bot
    sent_text, sent_files, jobs_created = [], [], []
    bot_msg = {'msgtype': 'text', 'text': {'content': '1️⃣读课文3遍'},
               'sessionWebhook': 'http://wh', 'conversationId': 'conv-1', 'robotCode': 'rb'}
    def fake_export_pdf(job_id):
        d = os.path.join(store.data_dir(), 'jobs')
        os.makedirs(d, exist_ok=True)
        with open(os.path.join(d, job_id + '.pdf'), 'wb') as f:
            f.write(b'%PDF-')
        return {'pages': 2}

    bot_deps = {
        'client_id': 'cid', 'client_secret': 'sec',
        'get_access_token': lambda: 'tok',
        'rewrite': lambda t: '【今日作业】\n1. 读课文3遍',
        'reply_text': lambda m, c: sent_text.append(c),
        'reply_file': lambda m, t, f, n, fb: sent_files.append(n),
        'create_job': lambda text, image_items, date: jobs_created.append(text) or {'id': 'tjob', 'date': '2026-12-25'},
        'export_pdf': fake_export_pdf,
        'log': None,
    }
    bot.handle_robot_message(bot_msg, bot_deps)
    ok('第一次发送：回复整理稿不生成', len(sent_text) == 1 and '已整理作业层级' in sent_text[0] and not sent_files and not jobs_created)
    ok('进入待确认态', bot._confirm_pending(bot_msg))
    bot.handle_robot_message(dict(bot_msg, text={'content': '1. 读课文3遍'}), bot_deps)
    ok('第二次发送：视为确认直接生成', len(jobs_created) == 1 and len(sent_files) == 1 and sent_files[0].endswith('.pdf'))
    ok('确认态已清除', not bot._confirm_pending(bot_msg))
    bot._set_confirm(bot_msg)
    bot._pending_confirm['conv-1']['ts'] = time.time() - bot.CONFIRM_TTL - 1
    ok('超时后确认态失效', not bot._confirm_pending(bot_msg))
    bot_deps2 = dict(bot_deps, rewrite=lambda t: (_ for _ in ()).throw(RuntimeError('未配置')))
    bot.handle_robot_message(dict(bot_msg, text={'content': '原文'}), bot_deps2)
    ok('改写失败回退为直接生成', len(jobs_created) == 2)

    section('单元测试：AI 输入输出日志（logs 目录统一管理）')
    logs.log_ai('拆解', payload={'model': 'm1', 'messages': [
        {'role': 'system', 'content': '# 作业清单的排版决策器'},
        {'role': 'user', 'content': [{'type': 'text', 'text': '老师原文'},
                                     {'type': 'image_url', 'image_url': {'url': 'data:image/png;base64,AAAA'}}]}]},
        content='{"tasks":[]}', usage={'prompt_tokens': 10, 'completion_tokens': 5}, elapsed=1.2)
    log_path = logs.log_file('ai.log')
    ok('logs 目录下 ai.log 已生成', os.path.exists(log_path)
       and os.path.dirname(log_path) == logs.logs_dir()
       and os.path.basename(os.path.dirname(log_path)) == 'logs')
    log_text = open(log_path, encoding='utf-8').read()
    ok('记录请求与图片占位', '▶ 拆解 请求' in log_text and '[图片' in log_text and 'AAAA' not in log_text)
    ok('记录响应与耗时', '◀ 拆解 响应' in log_text and 'tokens 10/5' in log_text)
    logs.log_ai('改写', elapsed=0.5, error='HTTP 429 限流')
    ok('记录失败', '✗ 改写 失败' in open(log_path, encoding='utf-8').read())

    section('单元测试：AI 调试日志开关')
    store.write_settings({'debugLog': False})
    before = os.path.getsize(log_path) if os.path.exists(log_path) else 0
    logs.log_ai('拆解', payload={'model': 'm1', 'messages': [{'role': 'user', 'content': '开关关闭'}]},
                content='不应记录', elapsed=0.1)
    after = os.path.getsize(log_path) if os.path.exists(log_path) else 0
    ok('开关关闭时不写日志', after == before)
    store.write_settings({'debugLog': True})
    logs.log_ai('拆解', payload={'model': 'm1', 'messages': [{'role': 'user', 'content': '开关打开'}]},
                content='应记录', elapsed=0.1)
    ok('开关打开时恢复记录', os.path.getsize(log_path) > after)

    section('单元测试：统一异常')
    from lib.errors import AppError, HttpError, AIError, BotError, PDFError
    ok('AIError/BotError/PDFError 均继承 AppError',
       issubclass(AIError, AppError) and issubclass(BotError, AppError) and issubclass(PDFError, AppError))
    ok('HttpError 使用指定状态码', HttpError(413, '太大').status == 413)
    ok('AIError 默认 502，带 code/detail',
       AIError('接口报错', 'AI_HTTP', '详情').status == 502 and AIError('接口报错', 'AI_HTTP', '详情').code == 'AI_HTTP')
    ok('业务异常不再依赖各自模块定义', ai.AIError is AIError)
    logs.log_error('测试场景', ValueError('示例未预期错误'))
    ok('未预期异常写入 logs/error.log', '示例未预期错误' in open(logs.log_file('error.log'), encoding='utf-8').read())

    section('渲染断言：清单页 + 锚点 + 附页')
    img_px = 'data:image/png;base64,iVBORw0KGgo='
    job_multi = {'tasks': [
        {'id': 't1', 'subject': 'chinese', 'layout': 'full', 'instruction': '读课文', 'steps': ['圈生字']},
        {'id': 't2', 'subject': 'math', 'layout': 'half', 'instruction': '口算10题', 'steps': []},
        {'id': 't3', 'subject': 'math', 'layout': 'half', 'instruction': '数数20以内', 'steps': []},
    ], 'parentNotes': ['明天带田字格本'],
        'images': [{'id': 'img1', 'taskId': 't1', 'decision': 'full_page', 'itemsSpec': '1-3'}]}
    html_multi = template.render_sheet_html(job_multi, {'img1': {'dataUrl': img_px}}, {'fontPt': 18})
    ok('多学科按原文顺序显示学科标签', html_multi.count('<span class="subj-label">') == 2
       and flat(html_multi).find('语文') < flat(html_multi).find('数学'))
    ok('多学科单页（附页页码=2）', '第2页' in flat(html_multi))
    ok('底部备注区渲染', '给爸爸妈妈的备注' in flat(html_multi) and '明天带田字格本' in flat(html_multi))
    ok('并排卡 repeat(2,1fr)', 'repeat(2,1fr)' in html_multi)
    job1 = {'tasks': [{'id': 't1', 'subject': 'chinese', 'instruction': '读课文', 'steps': ['圈生字']}],
            'images': [{'id': 'img1', 'taskId': 't1', 'decision': 'full_page', 'itemsSpec': '1-3',
                        'caption': '课文页'}]}
    html1 = template.render_sheet_html(job1, {'img1': {'dataUrl': img_px}}, {'fontPt': 18})
    t1 = flat(html1)
    ok('作业卡渲染', '读课文' in t1 and '第1个作业' in t1)
    ok('单学科不显示学科标题', '<span class="subj-label">' not in html1)
    ok('项编号渲染', '第1项' in t1)
    ok('附页页码 = 清单页数+1', '第2页' in t1)
    ok('跨项附页标头', '第1~3项的图片' in t1)
    ok('附页图注', '课文页' in t1)
    ok('锚点句', '翻开第2页看图片' in t1)
    ok('顶部无星星（已移除）', '☆' not in html1)
    ok('顶部单行含姓名与签字', all(c in html1 for c in
       ['sheet-title', 'name-blank', 'date-line', 'sign-line']))
    ok('附页 img 标签', '<img' in html1)

    job_mix = {'tasks': [{'id': 't1', 'subject': 'chinese', 'instruction': '读课文', 'steps': []}],
               'images': [
                   {'id': 'img1', 'taskId': 't1', 'decision': 'full_page'},
                   {'id': 'img2', 'taskId': 't1', 'decision': 'text_anchor_only'},
                   {'id': 'img3', 'taskId': 't1', 'decision': 'omit', 'caption': '装饰'}]}
    html_mix = template.render_sheet_html(job_mix, {
        'img1': {'dataUrl': img_px}, 'img2': {'dataUrl': ''}, 'img3': {'dataUrl': ''}}, {'fontPt': 18})
    tm = flat(html_mix)
    ok('混合锚点句（部分纸质）', '翻开第2页看图片；另一张图片已发纸质版' in tm)
    ok('纸质图不占附页页码', '第3页' not in tm)
    ok('omit 图无痕迹', '装饰' not in tm)
    job_paper = {'tasks': [{'id': 't1', 'subject': 'chinese', 'instruction': '读课文', 'steps': []}],
                 'images': [{'id': 'img1', 'taskId': 't1', 'decision': 'text_anchor_only'}]}
    tp = flat(template.render_sheet_html(job_paper, {'img1': {'dataUrl': ''}}, {'fontPt': 18}))
    ok('纯纸质锚点句', '这个作业的图片老师已发纸质版，不用翻页' in tp)

    section('单元测试：图片位置绑定')
    b = bindimages.bind_images_by_position('1.读课文\n[[IMG1]]', 1,
                                           [{'id': 't1', 'instruction': '读课文', 'steps': [], 'originalText': '读课文'}])
    ok('按位置绑定任务', b[0]['taskId'] == 't1')

    print('\n全部通过：%d 项' % passed)


def _expect_ai_empty(raw):
    try:
        ai.normalize_ai_result(raw, [], '')
        return False
    except ai.AIError as e:
        return e.code == 'AI_EMPTY_TASKS'


if __name__ == '__main__':
    main()
