# -*- coding: utf-8 -*-
"""自动化测试（Python 版）：注音、忠实性校验、AI 归一化、学科分组排版、锚点句、附页页码、
图片位置绑定。运行：./.tools/python/python.exe test/run_tests.py"""

import io
import json
import os
import re
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, 'server'))

from lib.pinyin import annotate, annotate_data           # noqa: E402
from lib.rulecheck import check_faithfulness             # noqa: E402
from lib import ai                                       # noqa: E402
from lib import template                                 # noqa: E402
from lib import bindimages                               # noqa: E402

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
    groups = template.subject_groups(job4)
    ok('分组标签顺序 语文/数学/其他', [g['label'] for g in groups] == ['语文', '数学', '其他'])
    ok('语文组合并两任务', groups[0]['tasks'][0]['id'] == 't1' and groups[0]['tasks'][1]['id'] == 't3')
    ok('一页最多两个学科 → 2 页清单', template.list_page_count(job4) == 2)
    ok('单学科 1 页清单',
       template.list_page_count({'tasks': [{'id': 't1', 'subject': 'chinese', 'instruction': 'a', 'steps': []}]}) == 1)
    ok('itemsLabel 范围合并', template.items_label('1-3') == '第1~3项')
    ok('itemsLabel 离散项', template.items_label('1,3') == '第1、3项')
    ok('itemsLabel 混合', template.items_label('1-2,4') == '第1~2、4项')

    section('渲染断言：清单页 + 锚点 + 附页')
    img_px = 'data:image/png;base64,iVBORw0KGgo='
    html_multi = template.render_sheet_html(job4, {'img1': {'dataUrl': img_px}}, {'fontPt': 18})
    ok('多学科显示学科标题', html_multi.count('<span class="subj-label">') == 3)
    ok('多学科页码 = 清单页数+1', '第3页' in flat(html_multi))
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
