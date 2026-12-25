'use strict';

// 根据用户上传的第二张样例（12 月某日语文学习建议）整理的测试输入与 mock AI 输出

const sampleText = `今天我们学完了园地七，完成了作业本写字本读一读。午休晚托抄写了第七单元生字拼音和园地四及秋天的词语2。
今日学习建议：
1. 今天发下了最后一张词语纸，请小朋友贴在对应课文：
[[IMG1]]
2. 复习第七单元。
[[IMG2]]
复习词语2词语，准备听写。田字格中的会写字按笔顺书空。
复习认读字拼音，盖住拼音能读出认读字，打乱顺序能读出认字。
笔划名称表记一记，笔画对应生字有哪些：
[[IMG3]]
3. 按要求预习《乌鸦喝水》。
4. 自主新阅读
温馨提示：明天请带田字格本。`;

const sampleAiResult = {
  learned: [
    '今天我们学完了园地七，完成了作业本写字本读一读。',
    '午休晚托抄写了第七单元生字拼音和园地四及秋天的词语2。',
  ],
  tasks: [
    {
      id: 't1',
      icon: 'stick',
      instruction: '把最后一张词语纸贴到对应的课文。',
      materials: '最后一张词语纸、语文书',
      criteria: '贴在对应课文里',
      needParent: '帮忙确认贴在哪一课',
      originalText: '今天发下了最后一张词语纸，请小朋友贴在对应课文：',
      uncertain: ['贴到哪一课（对应课文）'],
    },
    {
      id: 't2',
      icon: 'read',
      instruction: '复习第七单元词语，准备听写。',
      materials: '语文书 第七单元',
      criteria: '读2遍；盖住拼音读认读字；打乱顺序读认字；田字格会写字按笔顺书空',
      needParent: '听写',
      originalText: '复习第七单元。复习词语2词语，准备听写。田字格中的会写字按笔顺书空。复习认读字拼音，盖住拼音能读出认读字，打乱顺序能读出认字。',
      uncertain: [],
    },
    {
      id: 't3',
      icon: 'write',
      instruction: '记一记笔画名称表，说一说笔画对应的生字。',
      materials: '笔画名称表',
      criteria: '记住笔画名称，能说出对应生字',
      needParent: '',
      originalText: '笔划名称表记一记，笔画对应生字有哪些：',
      uncertain: [],
    },
    {
      id: 't4',
      icon: 'preview',
      instruction: '按要求预习《乌鸦喝水》。',
      materials: '语文书《乌鸦喝水》',
      criteria: '读课文，圈出生字',
      needParent: '帮忙确认预习要求',
      originalText: '按要求预习《乌鸦喝水》。',
      uncertain: ['“按要求”具体指哪些预习步骤'],
    },
    {
      id: 't5',
      icon: 'reading',
      instruction: '自己读一本喜欢的课外书。',
      materials: '课外书',
      criteria: '自己读',
      needParent: '',
      originalText: '自主新阅读',
      uncertain: [],
    },
  ],
  parentNotes: ['明天请带田字格本。'],
  pending: ['“按要求预习”的具体要求未写明'],
  images: [
    {
      img: 'img1',
      image_role: 'reference_table',
      print_decision: 'thumbnail_inline',
      attach_to_task: 't1',
      source_quote: '今天发下了最后一张词语纸，请小朋友贴在对应课文：',
      caption_for_child: '词语纸：找到对应课文那一页，贴上去',
      reason: '词语纸是任务指向的材料，缩略图即可辨认。',
    },
    {
      img: 'img2',
      image_role: 'reference_table',
      print_decision: 'thumbnail_inline',
      attach_to_task: 't2',
      source_quote: '复习词语2词语，准备听写。',
      caption_for_child: '词语表：妈妈念词语，你来圈出来',
      reason: '第七单元词语表，孩子要照着读。',
    },
    {
      img: 'img3',
      image_role: 'worksheet_blank',
      print_decision: 'full_page',
      attach_to_task: 't3',
      attach_items: '1-3',
      source_quote: null,
      caption_for_child: '注音练习表（已单独打印，放在桌上）',
      reason: '空白练习卷需要孩子直接书写，整页打印。',
    },
  ],
};

module.exports = { sampleText, sampleAiResult };
