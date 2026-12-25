---
name: task-sheet-pdf
description: 根据结构化作业数据生成"全篇注音、大字、黑白友好、清单纯文字（按学科分组、一页最多两个学科）+ 每图独占附页"的一年级 A4 任务单 PDF。附 Python 脚本 render.py 负责全部渲染（注音、页码、锚点句、排版），你只负责产出 input.json（版式决策）并执行脚本与打印命令。需要把作业原文/结构化数据转成可打印任务单时使用。
---

# 任务单版式生成 Skill（结构化数据 → A4 PDF）

分工：**你（大模型）做决策和组装输入；脚本做渲染**。注音、页码、锚点句、学科分组、排版全部由 `scripts/render.py` 程序化完成，不许手写 HTML——注音逐字标注手写必漏。

## 0. 环境准备（首次使用一次）

需要 Python ≥3.8 与 `pypinyin` 依赖：

```bash
pip install pypinyin        # 本仓库内可直接用 .tools/python/python.exe（已装好）
```

## 1. 你的核心工作：产出 input.json

把老师作业原文（可含图片）按**服务端外置提示词**（`data/prompt.md`，缺省 `server/default-prompt.md`）的规则拆解成下面格式：

```json
{
  "date": "2026-12-25",
  "subject": "语文",
  "childName": "孩子姓名（可空）",
  "fontPt": 18,
  "tasks": [
    { "id": "t1", "subject": "chinese", "category": "复习巩固", "instruction": "作业说明一句话", "steps": ["子步骤1", "子步骤2"] }
  ],
  "images": [
    {
      "id": "img1",
      "taskId": "t1",
      "stepIndex": 0,
      "itemsSpec": "2 或 1-3 或 1,3（可空）",
      "decision": "full_page | text_anchor_only | omit",
      "caption": "给孩子看的图注（可空）",
      "dataUrl": "data:image/jpeg;base64,…",
      "file": "或用本地图片路径（与 dataUrl 二选一，相对 input.json 解析）"
    }
  ]
}
```

要点：

- `task.subject` 枚举 `chinese | math | unknown`（新版提示词要求 AI 识别学科）；`unknown` 归入"其他"组
- `tasks[].id` 用 t1/t2…；无子步骤的作业 `steps: []`（不显示项编号）
- `instruction` 和 `steps` 是**面向孩子的指令**，要保留老师原文中的全部要求（遍数、页码、圈画要求一个都不能丢；方法关键词"书空、盖住拼音、打乱顺序、田字格、笔顺、听写、认读、预习、背诵、朗读、签字"必须逐字保留）
- 待确认信息写进任务卡旁的说明，不猜测（"贴在对应课文"但没说哪课 → 要问家长）
- 图片顺序 = 附页顺序，按作业题号先后排

## 2. 版式决策规则（你判断，脚本执行）

### 2.1 decision 三选一（thumbnail_inline 已废弃）

| 值 | 什么时候选 |
|---|---|
| `full_page` | 图上有题目/表格/范例，孩子做作业要对照（worksheet_blank / reference_table / example_photo 默认） |
| `text_anchor_only` | 老师明确说"已发纸质版"，或图只是装饰说明 |
| `omit` | 纯装饰图（decorative 默认）；完全不出现，不算页码 |

### 2.2 图片归属与跨项标注

- 绑定到具体项：填 `taskId` + `stepIndex`（0 起）或 `itemsSpec`
- 一张综合练习图覆盖多项：`itemsSpec: "1-3"`；只覆盖一项：`"2"`；不确定跨哪几项：留空，脚本按 stepIndex 或只标作业号

## 3. 执行渲染

```bash
python <skill目录>/scripts/render.py input.json 任务单.html
```

脚本自动完成：全篇注音（带声调、数字字母不注）、**按学科分组（语文、数学在前，其他按出现顺序；一页最多两个学科）**、页码分配（清单第 1 页起，附页接着排）、锚点句（「翻开第 2、3 页 看图片」等三句式）、附页标头（「第X个作业 第1~3项的图片」）。

## 4. 打印 PDF 与降级重试

```bash
# Windows（Edge/Chrome 任一）
"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe" \
  --headless --disable-gpu --no-pdf-header-footer \
  --print-to-pdf="任务单.pdf" "file:///<绝对路径>/任务单.html"
# Linux
chromium --headless --no-sandbox --no-pdf-header-footer \
  --print-to-pdf=任务单.pdf 任务单.html
```

- 根字号由 input.json 的 `fontPt` 控制（默认 18）；**清单页溢出到下一页**时依次改 17、16 重渲染；16pt 仍溢出才报告失败（不许删内容、不许缩图）
- 检查 PDF 页数：应为 清单页数 + 附页数；不符就调 fontPt 重试

## 5. 生成后自检清单

- [ ] 清单页无图片；任务卡两列、带边框、黑签「第N个作业」
- [ ] 所有中文上方有带声调拼音（脚本保证，目检抽查即可）
- [ ] 有 steps 的作业显示「第N项」勾选行；无子项不显示编号
- [ ] 多学科时每个学科组有黑底学科标题；一页不超过两个学科
- [ ] 锚点句页码与附页实际页码一致；`omit` 图无痕迹
- [ ] 附页标头以「的图片」结尾（有 fp-title 时）；跨项图显示合并范围（第1~3项）
- [ ] 顶部单行：标题 + 姓名 + 日期周几 + 签字（无星星）；页码从「第 1 页」连续编号

## 6. 版式红线（脚本已固化，别试图绕过）

- 不把图片塞回清单页（"清单纯文字+每图独占附页"是定案）
- 锚点句、附页标头措辞是用户逐字确认的，脚本写死，不要在 caption 或 instruction 里另造类似句子
- 附页每图独占一页，不合并
- 改提示词不要在会话里临时改：编辑 `data\prompt.md`（或设置页文本框），改完保存即生效
