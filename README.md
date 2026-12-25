# 一年级语文任务单工具

把老师发在钉钉群里的图文作业，转成一年级孩子能**自己看懂、可打印**的任务单 PDF，**减少家长口述次数和培养孩子自主学习能力**：全篇注音、大字、勾选框、黑白打印友好。

- 面向家庭自用，运行在本机，数据不出本地
- 零前端框架（原生 HTML/JS）+ 零后端框架（Python 标准库 `http.server`）
- 打印使用本机 Edge/Chrome 无头模式

## 动机

家里小孩现在上一年级，每天的作业需要家长口述题目、全程陪同才能完成，孩子很难自己把控作业节奏，自主安排和独立完成的能力培养得比较慢。因此做了这个小工具，把"口述 + 陪同"这部分尽量交给程序，让孩子能自己按步骤完成作业，家长只在需要时介入，慢慢把自主把控的能力练起来。

## 功能一览

### 输入：图文混排粘贴
- 钉钉整段复制的图文直接粘进"老师原文"编辑器，图片自动插到原文对应位置
- 图片来源三级兜底：钉钉本机缓存匹配（按 URL MD5 / 按 HTML 宽高尺寸索引）→ 服务端带智能 Referer 抓取（防盗链回退）→ 系统剪贴板位图
- 也支持：图片文件拖拽、「＋ 选择图片」从相册/文件夹选、右键"复制图片"后 Ctrl+V
- 生成后原文保留不清空，方便改字重生成

### AI：先规划后执行
- 第 1 轮 AI 只做拆解与判定：任务拆分（含子项）、**学科识别（chinese/math/unknown）**、逐图枚举决策（image_role / print_decision / 绑定任务与覆盖项范围 / source_quote 引文防幻觉 / 孩子能执行的图注）
- **改写与生成分离**：网页端「AI 整理层级」按钮先只整理层级（可一键「还原原文」）；钉钉机器人首轮只回整理稿，家长修改后再次发送才生成
- **提示词外置**：`data\prompt.md`（排版决策）与 `data\rewrite-prompt.md`（整理层级）为当前生效提示词，缺省用 `server/default-*.md`；设置页可直接编辑，保存即生效
- 页面由本地模板确定性渲染，导出不再调 AI；模型偶发返回空结果自动重试一次
- 忠实性规则校验（rulecheck）：数字、遍数、页码、单元、书名、方法动词（贴/书空/盖住拼音…）必须出现在孩子版文字里，缺失则在弹窗中提示
- AI 改写自检约束：不确定项只允许"原文没写 / 原文矛盾"，禁止把明确内容变成疑问

### 清单页版式
- **按学科分组**：语文、数学各成一组（黑底学科标签），学科只做标签不分页，清单固定单页
- **行式布局**：任务卡按行排布——长任务独占整行、短任务两两并排（并排卡不等高、各自收缩）；行宽铺满 A4，黑白打印边框清晰
- 作业内子项编号「第1项 / 第2项」，勾选框勾在项上；≥5 条子项自动内部双列
- 作业级图片锚点：指令式短句「翻开第 2、3 页 看图片」；纸质已发的图显示「已发纸质版，不用翻页」
- 页眉单行：我的今日任务 + 姓名 + 日期周几 + 爸爸妈妈签字（同一基线，顶部贴边）；底部居中印页码
- 全篇注音（pypinyin + jieba 分词，词级注音、词整体不折行）；任务特别多时字号 18→17→16pt 自动降级
- 给家长的备注区贴底显示（notes/parentNotes 合并去重），不跨页

### 附页（每张图独占一页）
- 每张要打印的图按原始比例放大到整页，图注保留
- 页首标头反向标注：「第X个作业 第Y项的图片」（跨项合并为「第1~3项」）
- 清单锚点页码与附页页码一一对应（附页从最后一个清单页之后接着编号）

### 导出弹窗（家长审批）
- 「需要处理的任务」修正区：忠实性缺失/待确认项可直接改正文、✓ 划掉已确认项
- 图片决策表：每张图 **打（附页）/ 不打（纸质已发）** 开关、图注编辑、覆盖项范围手改
- 「应用修改并重新导出」保存 + 重校验 + 重出 PDF，不调 AI

### 其他
- 家庭访问码鉴权；历史任务单（打开/复制/删除）；PDF 在线预览与下载
- 弹窗只能通过弹窗内按钮关闭，防误触丢内容
- **统一日志**：全部写入项目根 `logs\`（与代码/数据解耦）；AI 输入输出日志受设置页「记录 AI 调试日志」开关控制，超 2MB 轮转，图片只记占位符；未预期异常带堆栈落 `logs\error.log`
- **钉钉机器人（Stream 模式）**：手机钉钉里把作业消息转发给机器人 → 先回 AI 整理稿 → 确认后自动生成 PDF → 回传钉钉群/私聊；支持 richText 图文混排、图片 downloadCode 下载；可跑在家电脑（0 元）或云端（见 [`docs/钉钉机器人与云端部署.md`](docs/钉钉机器人与云端部署.md)，含 Dockerfile）
- **版式复现 Skill**：`.trae/skills/task-sheet-pdf/`（SKILL.md + 自包含 Python 渲染脚本），任何 AI 会话加载后按同一版式产出任务单
- **可安装分发包**（`dist/`）：
  - `task-sheet-pdf-plugin-1.0.0.zip` —— TRAE 插件包（`.trae-plugin/plugin.json` + `skills/`），解压安装后其他 AI 会话即可使用该 skill
  - `task-sheet-pdf-skill-1.0.0.zip` —— 通用 Agent Skill 包（`task-sheet-pdf/SKILL.md + scripts/`），解压到任意支持 SKILL.md 约定的 AI 工具的 skills 目录
  - 插件源码在 `plugin/`；修改 `.trae/skills/task-sheet-pdf/` 后需同步到 `plugin/skills/` 再重新打包

## 目录结构

```
task-sheet/
├── server/                # Python 服务
│   ├── __main__.py        # 入口（python server\__main__.py）
│   ├── app.py             # 路由与接口（jobs/settings/prompt/rewrite/fetch-image/clipboard/bot）
│   ├── default-prompt.md        # 内置排版决策提示词（data\prompt.md 可覆盖）
│   ├── default-rewrite-prompt.md# 内置整理层级提示词（data\rewrite-prompt.md 可覆盖）
│   └── lib/
│           ├── errors.py        # 统一异常定义（AppError 基类，HTTP 层单点出口）
│           ├── logs.py          # 统一日志（logs\ 目录；AI 调试日志受 debugLog 开关控制）
│           ├── ai.py            # 多模态 AI 调用、外置提示词加载、返回规范化
│           ├── template.py      # 清单页（学科分组）+ 附页 HTML 模板
│           ├── pdf.py           # Edge 无头打印、页数预算、字号降级、警告收集
│           ├── rulecheck.py     # 忠实性校验（关键词必须保留）
│           ├── pinyin.py        # 全篇注音（pypinyin + jieba 词级）
│           ├── bindimages.py    # [图片n] 占位与任务的位置绑定兜底
│           ├── dingtalk_bot.py  # 钉钉机器人（Stream 模式 WebSocket 实现 + 两轮确认状态机）
│           ├── clipboard.ps1    # PowerShell 直读系统剪贴板（文字/HTML/位图/文件）
│           └── store.py         # data/ 目录存储（jobs/settings/uploads）
├── public/                # 前端（index.html / app.js / styles.css，原生 JS）
├── test/run_tests.py      # 自动化测试（67 项）
├── launcher/Launcher.cs   # 托盘客户端源码（build-release.ps1 编译为 TaskSheet.exe）
├── build-release.ps1      # 打包脚本（产出 release\TaskSheet\，自动备份保护 data）
├── .trae/skills/task-sheet-pdf/  # 版式复现 skill（SKILL.md + render.py）
├── plugin/                # 可安装插件源码（打包到 dist/）
├── dist/                  # skill / 插件分发包（zip）
├── docs/使用说明.md        # 面向家长的中文使用说明
├── docs/钉钉机器人与云端部署.md
├── requirements.txt       # Python 依赖（pypinyin/jieba/Pillow/websocket-client/pypdf）
├── Dockerfile             # 云端部署镜像（python:3.12-slim + Chromium + Noto CJK）
├── data/                  # 运行数据（settings.json、jobs、uploads；日志在此外的 logs\）
└── logs/                  # 运行日志（ai.log / bot.log / error.log，不随备份迁移）
```

## 运行

### 本机运行（推荐用便携 Python，免安装）

仓库自带便携运行时：`.tools/python/`（Python 3.12 + 依赖已装好）。

```
start.cmd            # 控制台方式：关掉窗口 = 停止服务
# 或后台常驻：.tools\python\python.exe server\__main__.py
# 打开 http://localhost:3123
```

### 托盘客户端（打包版，推荐家庭日常使用）

`build-release.ps1` 打包出 `release\TaskSheet\`，双击 **TaskSheet.exe**：

- 服务后台静默启动，缩到**系统托盘**（彩色圆点 = 运行中，灰点 = 已停止），并自动打开浏览器页面
- **关闭浏览器后服务保持后台运行**，手机钉钉机器人随时可用
- 托盘图标：双击打开任务单页面；右键菜单 =「打开任务单页面 / 启动·停止服务 / 开机自启 / 退出」
- 「开机自启」勾选后写入注册表 HKCU Run（默认不开启）；「退出」= 停止服务并关闭托盘

用系统 Python 也可以：`pip install -r requirements.txt` 后 `python server\__main__.py`。打印需要本机装有 Edge 或 Chrome。

### 配置

`data\settings.json` 即配置文件，页面设置弹窗是它的编辑器；直接改文件**保存即生效**，无需重启。排版提示词在设置页文本框编辑（存到 `data\prompt.md`，清空保存=恢复默认）。

## 测试

```
.tools\python\python.exe test\run_tests.py
```

67 项：全篇注音、忠实性校验、AI 归一化（防幻觉引文/枚举决策/subject 与 layout 兜底/notes 合并）、行式布局、学科分组与页码、锚点句三句式、附页标头、图片位置绑定、钉钉机器人两轮确认状态机、AI 日志（目录/占位符/开关）、统一异常。

## 使用说明

面向家长的完整使用说明见 [`docs/使用说明.md`](docs/使用说明.md)（含手机访问、防火墙放行、钉钉图片粘贴技巧、备份迁移）。
