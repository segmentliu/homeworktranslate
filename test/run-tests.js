'use strict';

/* 自动化测试：
 * 1) 拼音注音单元测试
 * 2) 忠实性校验单元测试
 * 3) mock 多模态模型 + 真实服务接口 + 真实 Edge 打印 PDF 的端到端测试
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const http = require('http');
const sharp = require('sharp');

const { annotate, annotateData } = require('../server/lib/pinyin');
const { checkFaithfulness } = require('../server/lib/rulecheck');
const { extractJson, normalizeAiResult } = require('../server/lib/ai');
const { sampleText, sampleAiResult } = require('./fixtures');

const ROOT = path.resolve(__dirname, '..');
const DATA_DIR = path.join(__dirname, 'tmp-data');

let passed = 0;
function ok(name, cond, extra = '') {
  if (cond) {
    passed++;
    console.log(`  PASS  ${name}`);
  } else {
    console.error(`  FAIL  ${name}${extra ? ' :: ' + extra : ''}`);
    throw new Error('assert failed: ' + name);
  }
}

function section(t) { console.log(`\n== ${t} ==`); }

function rmDir(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { /* ignore */ }
}

async function makeSampleImage(file, color, label) {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="600" height="800">
    <rect width="100%" height="100%" fill="#ffffff"/>
    <rect x="20" y="20" width="560" height="760" fill="${color}" stroke="#111" stroke-width="6"/>
    <text x="300" y="400" font-size="48" text-anchor="middle" fill="#111" font-family="Microsoft YaHei">${label}</text>
  </svg>`;
  await sharp(Buffer.from(svg)).png().toFile(file);
}

function startMockAi() {
  const state = { calls: 0, lastPayload: null };
  // 1x1 PNG，用于模拟远端图片
  const tinyPng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', d => { body += d; });
    req.on('end', () => {
      try {
        // 模拟远端图床：GET 路由用于 /api/fetch-image 测试
        if (req.method === 'GET') {
          if (req.url === '/hotlink.png') {
            // 严格的防盗链：只要带了 Referer 就拒绝
            if (req.headers.referer) {
              res.writeHead(403); res.end(); return;
            }
            res.writeHead(200, { 'Content-Type': 'image/png' }); res.end(tinyPng); return;
          }
          if (req.url === '/loginpage.png') {
            // 需要登录的站点：返回的是 HTML 而不是图片
            res.writeHead(200, { 'Content-Type': 'text/html' }); res.end('<html>请登录</html>'); return;
          }
          res.writeHead(404); res.end(); return;
        }
        const payload = JSON.parse(body);
        state.calls++;
        state.lastPayload = payload;
        const sys = payload.messages?.[0]?.content || '';
        let content;
        if (String(sys).includes('连通性测试')) {
          content = 'OK';
        } else {
          // 故意包一层 Markdown 代码块，验证 JSON 解析的健壮性
          content = '```json\n' + JSON.stringify(sampleAiResult) + '\n```';
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          id: 'mock-1',
          choices: [{ index: 0, message: { role: 'assistant', content } }],
          usage: { prompt_tokens: 100, completion_tokens: 200, total_tokens: 300 },
        }));
      } catch (e) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: e.message } }));
      }
    });
  });
  return new Promise(resolve => {
    server.listen(0, '127.0.0.1', () => resolve({ server, state, port: server.address().port }));
  });
}

async function main() {
  section('单元测试：全篇注音');
  const data = annotateData('读一读第7单元词语，盖住拼音！A3');
  const byCh = (ch) => data.find(x => x.ch === ch);
  ok('汉字“读”注音为 dú', byCh('读') && byCh('读').py === 'dú');
  ok('汉字“盖”注音带声调 gài', byCh('盖') && byCh('盖').py === 'gài');
  ok('汉字“词”注音为 cí', byCh('词') && byCh('词').py === 'cí');
  ok('数字 7 不注音', byCh('7') && byCh('7').py === '' && byCh('7').isZh === false);
  ok('字母 A 不注音', byCh('A') && byCh('A').py === '');
  const html = annotate('第7单元，盖住拼音！\n下一行');
  ok('注音 HTML 包含拼音节点和汉字', html.includes('class="py"') && html.includes('gài') && html.includes('zhù'));
  ok('换行转成 <br>', html.includes('<br>'));
  ok('HTML 转义生效', (() => {
    const h = annotate('<b>&');
    return h.includes('&lt;') && h.includes('&gt;') && h.includes('&amp;') && !h.includes('<b>');
  })());

  section('单元测试：忠实性校验');
  ok('全部保留时无缺失', checkFaithfulness('读课文3遍，盖住拼音读。', '读课文3遍，盖住拼音读一读。').length === 0);
  ok('少了“3遍”能检出', checkFaithfulness('读课文3遍。', '读课文。').includes('3遍'));
  ok('少了“盖住拼音”能检出', checkFaithfulness('盖住拼音读认读字。', '读认读字。').includes('盖住拼音'));
  ok('少了《书名》能检出', checkFaithfulness('预习《乌鸦喝水》。', '预习课文。').includes('《乌鸦喝水》'));
  ok('少了“第七单元”能检出', checkFaithfulness('复习第七单元。', '复习词语。').includes('第7单元'));
  ok('中文数字与阿拉伯数字等价', checkFaithfulness('读三遍。', '读3遍。').length === 0);
  ok('“第七单元”写成“第7单元”也算保留', checkFaithfulness('复习第七单元。', '复习第7单元。').length === 0);
  ok('原句为空不报错', checkFaithfulness('', '随便').length === 0);

  section('单元测试：AI 返回解析');
  const parsed = extractJson('```json\n{"a":1,}\n```');
  ok('能去掉代码块与尾逗号', parsed.a === 1);
  const norm = normalizeAiResult(sampleAiResult, ['img1', 'img2', 'img3'], sampleText);
  ok('规范化后保留 5 条任务', norm.tasks.length === 5);
  ok('规范化后保留 3 条图片决策', norm.images.length === 3);
  ok('决策表：枚举角色/处理方式/引文校验通过',
    norm.images[0].imageRole === 'reference_table' && norm.images[0].decision === 'full_page'
    && norm.images[0].quoteValid === true && norm.images[2].decision === 'full_page');
  ok('截断/补全：未返回的图片有默认值', normalizeAiResult({ tasks: [{ instruction: '读' }] }, ['img1']).images[0].decision === 'full_page');
  ok('引文防幻觉：编造的引文被判为无效', normalizeAiResult(
    { tasks: [{ instruction: '读' }], images: [{ img: 'img1', print_decision: 'thumbnail_inline', source_quote: '这句话原文里根本没有' }] },
    ['img1'], '老师只说了读课文').images[0].quoteValid === false);

  section('端到端：启动 mock 模型与本地服务');
  rmDir(DATA_DIR);
  fs.mkdirSync(DATA_DIR, { recursive: true });
  process.env.DATA_DIR = DATA_DIR;
  // 必须在设置 DATA_DIR 之后加载服务端模块
  const store = require('../server/lib/store');
  const { createServer } = require('../server/index');
  void store;

  const mock = await startMockAi();
  const appServer = createServer();
  await new Promise(resolve => appServer.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${appServer.address().port}`;

  async function call(pathname, opts = {}) {
    const resp = await fetch(base + pathname, {
      method: opts.method || 'GET',
      headers: opts.body !== undefined ? { 'Content-Type': 'application/json' } : {},
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    });
    const ct = resp.headers.get('content-type') || '';
    const data = ct.includes('json') ? await resp.json() : await resp.text();
    return { status: resp.status, headers: resp.headers, data };
  }

  // 设置
  let r = await call('/api/settings');
  ok('初始设置未配置 Key', r.status === 200 && r.data.hasApiKey === false);
  r = await call('/api/settings', {
    method: 'PUT',
    body: {
      baseUrl: `http://127.0.0.1:${mock.port}/v1`,
      model: 'mock-vl',
      apiKey: 'sk-test-1234567890',
      childName: '小满',
      defaultImageMode: 'follow',
    },
  });
  ok('保存设置后返回脱敏信息', r.status === 200 && r.data.hasApiKey === true && r.data.apiKeyMask === 'sk-****7890' && r.data.apiKey === undefined);
  r = await call('/api/settings/test', { method: 'POST', body: {} });
  ok('测试模型连接成功', r.status === 200 && r.data.ok === true && r.data.message.includes('连接成功'));
  ok('mock 模型收到了测试请求', mock.state.calls >= 1);

  section('端到端：远端图片抓取（防盗链 Referer 回退 / 非图片内容识别）');
  r = await call('/api/fetch-image', { method: 'POST', body: { url: `http://127.0.0.1:${mock.port}/hotlink.png` } });
  ok('防盗链图片：带 Referer 被拒后自动回退到不带 Referer 读取成功',
    r.status === 200 && r.data.dataUrl.startsWith('data:image/png;base64,'), JSON.stringify(r.data).slice(0, 200));
  r = await call('/api/fetch-image', { method: 'POST', body: { url: `http://127.0.0.1:${mock.port}/loginpage.png` } });
  ok('站点返回登录页而非图片时给出明确错误', r.status === 400 && String(r.data.error || '').includes('登录'), JSON.stringify(r.data).slice(0, 200));

  section('单元测试：钉钉机器人消息解析与处理');
  const bot = require('../server/lib/dingtalk-bot');
  const richMsg = {
    msgtype: 'richText',
    senderNick: '妈妈',
    robotCode: 'robot-x',
    sessionWebhook: 'http://127.0.0.1/hook',
    content: { richText: [
      { type: 'text', text: '@任务单助手 ' },
      { type: 'text', text: '读课文三遍；' },
      { type: 'picture', downloadCode: 'dc1' },
      { type: 'text', text: '把练习贴书上' },
      { type: 'picture', downloadCode: 'dc2' },
    ] },
  };
  const botParsed = await bot.parseRobotMessage(richMsg, {
    getAccessToken: async () => 'tok',
    robotCode: 'robot-x',
    downloadImage: async (code) => Buffer.from(`jpeg-${code}`),
  });
  ok('richText 解析：@前缀去除、图片按位插入占位', botParsed.text === '读课文三遍；\n[图片1]\n把练习贴书上\n[图片2]', JSON.stringify(botParsed));
  ok('机器人图片转为 dataUrl', botParsed.imageFiles.length === 2 && botParsed.imageFiles[0].dataUrl.startsWith('data:image/jpeg;base64,'));
  const botCalls = { createJob: 0, exportPdf: 0, replies: [] };
  let botPdfFile = null;
  await bot.handleRobotMessage(richMsg, {
    clientId: 'cid',
    clientSecret: 'csec',
    getAccessToken: async () => 'tok',
    downloadImage: async (code) => Buffer.from(`jpeg-${code}`),
    createJob: async ({ text, imageItems }) => {
      botCalls.createJob++;
      botCalls.jobText = text;
      botCalls.jobImages = imageItems.length;
      return { id: 'botjob-1', date: '2026-12-21' };
    },
    exportPdf: async (id) => {
      botCalls.exportPdf++;
      botPdfFile = path.join(DATA_DIR, 'jobs', `${id}.pdf`);
      fs.mkdirSync(path.dirname(botPdfFile), { recursive: true });
      fs.writeFileSync(botPdfFile, '%PDF-fake');
      return { pages: 2 };
    },
    replyFile: async (msg, token, pdfFile, fileName) => {
      botCalls.replies.push({ kind: 'file', fileName, token, pdfFile });
    },
    replyText: async (msg, content) => {
      botCalls.replies.push({ kind: 'text', content });
    },
    log: () => {},
  });
  ok('机器人完整流程：建单→导出→回传 PDF 文件', botCalls.createJob === 1 && botCalls.exportPdf === 1
    && botCalls.replies.length === 1 && botCalls.replies[0].kind === 'file'
    && botCalls.replies[0].fileName === '2026-12-21_语文_任务单.pdf'
    && botCalls.replies[0].pdfFile === botPdfFile, JSON.stringify(botCalls));
  ok('机器人建单收到占位文本与 2 张图', botCalls.jobText.includes('[图片1]') && botCalls.jobText.includes('[图片2]') && botCalls.jobImages === 2);
  await bot.handleRobotMessage({ msgtype: 'text', text: { content: ' @任务单助手' }, sessionWebhook: '' }, {
    clientId: 'cid', clientSecret: 'csec',
    getAccessToken: async () => 'tok',
    createJob: async () => { throw new Error('不应建单'); },
    exportPdf: async () => { throw new Error('不应导出'); },
    replyFile: async () => { throw new Error('不应回文件'); },
    replyText: async (msg, content) => { botCalls.replies.push({ kind: 'text', content }); },
    log: () => {},
  });
  ok('空消息提示转发作业', botCalls.replies[botCalls.replies.length - 1].content.includes('转发'));

  // 准备图片
  const uploadDir = path.join(__dirname, 'tmp-uploads');
  rmDir(uploadDir);
  fs.mkdirSync(uploadDir, { recursive: true });
  const imgs = [];
  const specs = [
    ['img1.png', '#f7e7c6', '词语纸'],
    ['img2.png', '#dcefe2', '第七单元词语'],
    ['img3.png', '#e3e6f7', '笔画名称表'],
  ];
  for (const [name, color, label] of specs) {
    const file = path.join(uploadDir, name);
    await makeSampleImage(file, color, label);
    imgs.push({ name, dataUrl: 'data:image/png;base64,' + fs.readFileSync(file).toString('base64') });
  }

  section('端到端：创建任务单（AI 拆分 + 图片绑定 + 规则校验）');
  r = await call('/api/jobs', { method: 'POST', body: { text: sampleText, date: '2026-12-20', images: imgs } });
  ok('创建任务单返回 201', r.status === 201, JSON.stringify(r.data).slice(0, 300));
  const job = r.data;
  ok('拆分出 5 条任务（“今天学习/完成了”没有混进任务）', job.tasks.length === 5 && job.learned.length === 2);
  ok('任务带老师原句和不确定项', job.tasks[0].originalText.includes('词语纸') && job.tasks[0].uncertain.length === 1);
  ok('决策表落盘：角色/处理方式/任务归属/引文正确',
    job.images.length === 3
    && job.images[0].decision === 'full_page' && job.images[0].taskId === 't1' && job.images[0].quoteValid === true
    && job.images[1].decision === 'full_page' && job.images[1].taskId === 't2'
    && job.images[2].decision === 'full_page' && job.images[2].taskId === 't3');
  ok('图片保留整张（不再裁剪）', job.images.every(im => im.crop.x === 0 && im.crop.y === 0 && im.crop.w === 1 && im.crop.h === 1));
  ok('规则校验通过（样例改写保留了所有要求）', job.tasks.every(t => t.issues.length === 0), JSON.stringify(job.tasks.map(t => t.issues)));
  ok('mock 模型收到了 3 张图（image_url part）', (mock.state.lastPayload.messages[1].content || []).filter(p => p.type === 'image_url').length === 3);
  ok('数据落盘到 DATA_DIR', fs.existsSync(path.join(DATA_DIR, 'jobs', `${job.id}.json`)) && fs.existsSync(path.join(DATA_DIR, 'uploads', job.id, 'img1.png')));

  section('端到端：批准决策表（弹窗修改）与规则校验');
  const edited = JSON.parse(JSON.stringify(job));
  edited.tasks[1].criteria = edited.tasks[1].criteria.replace('盖住拼音读认读字；', '');
  edited.tasks[0].uncertain = [];
  edited.images = [{ id: 'img1', decision: 'omit', caption: '' }, { id: 'img2', decision: 'thumbnail_inline', caption: '词语表：妈妈念你来圈', itemsSpec: '1-2' }];
  r = await call(`/api/jobs/${job.id}`, { method: 'PUT', body: edited });
  ok('保存编辑成功', r.status === 200);
  ok('删掉“盖住拼音”后规则校验提示缺少', r.data.tasks[1].issues.includes('盖住拼音'), JSON.stringify(r.data.tasks[1].issues));
  ok('家长批准：img1 改为不印、img2 图注与覆盖项已更新', r.data.images[0].decision === 'omit' && r.data.images[1].caption.includes('妈妈念') && r.data.images[1].itemsSpec === '1-2' && r.data.images[2].decision === 'full_page');
  ok('弹窗修正：已确认的待确认项被移除', r.data.tasks[0].uncertain.length === 0, JSON.stringify(r.data.tasks[0].uncertain));
  const restored = JSON.parse(JSON.stringify((await call(`/api/jobs/${job.id}`)).data));
  restored.tasks[1].criteria = job.tasks[1].criteria;
  restored.images = job.images;
  r = await call(`/api/jobs/${job.id}`, { method: 'PUT', body: restored });
  ok('恢复后规则校验无缺失项', r.data.tasks.every(t => t.issues.length === 0));

  section('端到端：纸质已发（不打）的锚点渲染');
  const plainHtml = (h) => h.replace(/<span class="py"[^>]*>[^<]*<\/span>/g, '').replace(/<[^>]*>/g, '');
  const skipEdited = JSON.parse(JSON.stringify(job));
  skipEdited.images = job.images.map(im => im.id === 'img3' ? { ...im, decision: 'text_anchor_only' } : im);
  r = await call(`/api/jobs/${job.id}`, { method: 'PUT', body: skipEdited });
  ok('img3 改为不打成功', r.status === 200 && r.data.images[2].decision === 'text_anchor_only');
  r = await call(`/api/jobs/${job.id}/preview`);
  ok('不打附页：清单只留文字指认行、无该附页', r.status === 200
    && (r.data.split('class="fullpage-fig"').length - 1) === 2
    && plainHtml(r.data).includes('已发纸质版'));
  r = await call(`/api/jobs/${job.id}`, { method: 'PUT', body: job });
  ok('恢复 img3 打印', r.status === 200 && r.data.images[2].decision === 'full_page');

  section('端到端：预览（每图一页附页）与 PDF 导出');
  r = await call(`/api/jobs/${job.id}/preview`);
  ok('预览：清单页不放图，3 张图全部成附页', r.status === 200
    && (r.data.split('class="task-fig ').length - 1) === 0
    && (r.data.split('class="fullpage-fig"').length - 1) === 3);
  ok('清单：作业带边框、锚点为指令式短句（翻开第2/3/4页 看图片）', r.data.includes('class="task"') && plainHtml(r.data).includes('翻开第2页') && plainHtml(r.data).includes('翻开第3页') && plainHtml(r.data).includes('翻开第4页'));
  ok('附页标头按“第X个作业 第Y项的图片”只写定位', plainHtml(r.data).includes('第1个作业') && plainHtml(r.data).includes('第2个作业') && plainHtml(r.data).includes('第3个作业') && plainHtml(r.data).includes('第1~3项的图片'));
  ok('星星签名移到页眉，页脚提示已移除', plainHtml(r.data).includes('每完成一项，涂一颗星') && plainHtml(r.data).includes('爸爸妈妈签字') && !plainHtml(r.data).includes('给爸爸妈妈'));
  ok('清单两列布局生效', r.data.includes('grid-template-columns: 1fr 1fr'));
  ok('每一页都印页码（清单第1页 + 附页第2/3/4页）', plainHtml(r.data).includes('第 1 页') && plainHtml(r.data).includes('第 2 页') && plainHtml(r.data).includes('第 3 页') && plainHtml(r.data).includes('第 4 页'));
  ok('材料页图注用孩子能执行的句子', plainHtml(r.data).includes('词语纸：找到对应课文那一页'));
  ok('预览包含注音与页面标题', r.data.includes('class="py"') && plainHtml(r.data).includes('我的今日任务'));
  ok('题目“乌鸦”已注音', r.data.includes('wū') && r.data.includes('yā'));
  ok('预览没有旧的看图区/清晰大图区域', !r.data.includes('class="pool"') && !r.data.includes('clear-fig'));

  // 无图纯文字任务单：应自动排成单页 A4
  r = await call('/api/jobs', { method: 'POST', body: { text: sampleText, date: '2026-12-20', images: [] } });
  ok('无图任务单创建成功', r.status === 201 && r.data.images.length === 0);
  const plainJobId = r.data.id;
  r = await call(`/api/jobs/${plainJobId}/export`, { method: 'POST', body: {} });
  ok('无图任务单导出为单页 A4', r.status === 200 && r.data.pages === 1, JSON.stringify(r.data).slice(0, 300));
  ok('无图任务单没有多余的缩图警告', !(r.data.warnings || []).some(w => w.includes('排到')));
  await call(`/api/jobs/${plainJobId}`, { method: 'DELETE' });

  r = await call(`/api/jobs/${job.id}/export`, { method: 'POST', body: {} });
  ok('导出 PDF 成功', r.status === 200 && r.data.ok === true, JSON.stringify(r.data).slice(0, 300));
  ok('页数预算 = 清单 1 页 + 附页 3 页', r.data.pages >= 4 && r.data.pages <= 4, `pages=${r.data.pages}, fontPt=${r.data.fontPt}`);
  ok('导出返回决策表（含附页、覆盖项和引文）', Array.isArray(r.data.plan) && r.data.plan.length === 3
    && r.data.plan[2].decision === 'full_page' && r.data.plan[2].itemsSpec === '1-3' && typeof r.data.plan[0].quoteValid === 'boolean');
  if (r.data.pages > 4) {
    ok('多页时给出明确提示', (r.data.warnings || []).some(w => w.includes('页')));
  }
  ok('返回了 PDF 链接与中文文件名', r.data.pdfUrl.includes('/pdf') && r.data.filename === '2026-12-20_语文_任务单.pdf');
  ok('待确认项在导出警告中提示', Array.isArray(r.data.warnings) && r.data.warnings.some(w => w.includes('待确认')));
  const pdfFile = path.join(DATA_DIR, 'jobs', `${job.id}.pdf`);
  ok('PDF 文件存在且大小合理', fs.existsSync(pdfFile) && fs.statSync(pdfFile).size > 15000, fs.existsSync(pdfFile) ? `size=${fs.statSync(pdfFile).size}` : 'missing');

  const pdfResp = await fetch(base + r.data.downloadUrl);
  const pdfBuf = Buffer.from(await pdfResp.arrayBuffer());
  ok('下载 PDF：状态 200、类型 application/pdf', pdfResp.status === 200 && pdfResp.headers.get('content-type') === 'application/pdf');
  ok('PDF 文件头正确', pdfBuf.slice(0, 5).toString() === '%PDF-');
  ok('下载响应带 UTF-8 文件名', (pdfResp.headers.get('content-disposition') || '').includes("filename*=UTF-8''"));

  section('端到端：历史 / 复制 / 删除');
  r = await call('/api/jobs');
  ok('历史列表包含刚生成的任务单', r.data.jobs.length === 1 && r.data.jobs[0].id === job.id && r.data.jobs[0].taskCount === 5);
  r = await call(`/api/jobs/${job.id}/copy`, { method: 'POST', body: {} });
  ok('复制任务单成功且生成新 id', r.status === 201 && r.data.id !== job.id);
  const copyId = r.data.id;
  ok('复制后图片文件一并复制', fs.existsSync(path.join(DATA_DIR, 'uploads', copyId, 'img1.png')));
  r = await call(`/api/jobs/${copyId}`, { method: 'DELETE' });
  ok('删除复制件成功', r.status === 200 && r.data.ok === true);
  ok('删除后本地文件被清理', !fs.existsSync(path.join(DATA_DIR, 'jobs', `${copyId}.json`)) && !fs.existsSync(path.join(DATA_DIR, 'uploads', copyId)));

  // 关闭服务并清理测试临时文件
  await new Promise(resolve => appServer.close(resolve));
  await new Promise(resolve => mock.server.close(resolve));
  rmDir(uploadDir);
  rmDir(DATA_DIR);
  console.log(`\n全部通过：${passed} 项`);
}

main().catch(e => {
  console.error('\n测试失败：', e);
  process.exit(1);
});
