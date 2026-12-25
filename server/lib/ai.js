'use strict';

const ICONS = ['read', 'write', 'recite', 'dictation', 'preview', 'reading', 'stick', 'parent'];
const ROLES = ['point', 'reference', 'none'];
const LEVELS = ['none', 'thumbnail', 'clear'];

class AIError extends Error {
  constructor(message, code = 'AI_ERROR', detail = '') {
    super(message);
    this.name = 'AIError';
    this.code = code;
    this.detail = detail;
    this.status = 502;
  }
}

function str(v, max = 400) {
  if (v == null) return '';
  return String(v).replace(/\r\n/g, '\n').trim().slice(0, max);
}

function clampCrop(crop) {
  const c = crop && typeof crop === 'object' ? crop : {};
  let x = Number.isFinite(Number(c.x)) ? Number(c.x) : 0;
  let y = Number.isFinite(Number(c.y)) ? Number(c.y) : 0;
  let w = Number.isFinite(Number(c.w)) ? Number(c.w) : 1;
  let h = Number.isFinite(Number(c.h)) ? Number(c.h) : 1;
  x = Math.min(1, Math.max(0, x));
  y = Math.min(1, Math.max(0, y));
  w = Math.min(1 - x, Math.max(0.02, w));
  h = Math.min(1 - y, Math.max(0.02, h));
  return {
    x: Math.round(x * 10000) / 10000,
    y: Math.round(y * 10000) / 10000,
    w: Math.round(w * 10000) / 10000,
    h: Math.round(h * 10000) / 10000,
  };
}

const SYSTEM_PROMPT = `# 角色
你是“作业清单的排版决策器”。输入是老师/家长发来的作业通知文字（常含 emoji 序号、口语化表述，以及 [图片n] 占位符）和按顺序附后的图片。本轮只做内容拆解与逐图决策，不生成任何页面；输出是结构化 JSON（供程序排版出一年级孩子能看懂、可打印的任务单），严格只输出 JSON，不要输出解释文字，不要输出 Markdown 代码块。

# 工作流程
1. 先通读全文，识别其中包含的几类信息：已完成事项、待办事项、资料位置、时间节点、材料附件。
2. 先看懂老师原文的层级关系，再按下方字段重排，不改变原意。
3. 若信息缺失或存在矛盾，写进对应任务的 uncertain 数组，逐条说明“缺什么信息”和“如何快速确认”；不要自行填补或猜测。

# 硬性规则（最重要）
1. 原话优先：凡带具体编号、页码、方位、书名号、表格、图示指向的指令，必须原样保留，禁止概括成“贴到对应位置”“按图完成”这类空话。原文里的 [图片] 只是图片占位符（图片由程序直接附在对应任务下面），不需要识别、描述或猜测图片里有什么，不要为图片编造说明，也不要把 [图片] 写进 instruction 或 steps（originalText 可保留）。如果原文只说“贴在对应课文”而没有写明具体课次/页码，不要替它猜，写进对应任务的 uncertain（说明缺什么、怎么确认）。
2. 不猜不补：不得推测原文中没有的信息，不得替用户判断“应该是哪一篇/哪一页”。只陈述文字中确实存在的内容。
3. 矛盾要指出：若原文前后不一致（如单元号与课文名对不上、页码体系不同），不要择一采用，而是写进对应任务的 uncertain，说明冲突点，并给出一个用户能自行核验的动作（如“翻到课本目录页核对”）。
4. 一条一动作：把“复习A、B、C”这类长句拆成独立、可勾选的步骤（放进 steps），每条只做一个动作、动词开头；拆分时不得丢失任何限定条件（“盖住拼音”“打乱顺序”“按笔顺书空”“准备听写”等必须保留）。拆分出的步骤都留在同一主任务下，不能升级为顶层任务。
5. 不加料：不添加原文没有的建议、鼓励语、方法论或额外任务，也不要编造原文没有的完成标准（如“不歪斜”“读3遍”）。
6. 风格简洁、中性、可执行；不使用“根据材料”“如图所示”等指代性表述；全文控制在原文长度的 1.2 倍以内，宁短勿长。
7. 改写为孩子版文字时，老师的方法关键词要原样保留：书空、盖住拼音、打乱顺序、田字格、笔顺、听写、认读、预习、背诵、朗读、签字等。
8. 严格不改原意：改写只允许做两件事——把长句按动作拆成短句、把成人化表述换成一年级能懂的口语；不得改变动作的对象、数量、遍数、页码、单元、课文、书名、方法、顺序和完成标准，不得合并不同任务，不得把要求换一种说法（“书空”不能写成“空写练习”、“盖住拼音”不能写成“遮住拼音”）。拿不准或原文已经很具体时，直接保留老师原话，宁可少改写也不改错。
9. 改写后自检（最重要）：逐条对照老师原句，原句中的数字、遍数、页码、单元、课次、书名、方法动词（贴、书空、盖住拼音、打乱顺序、听写、背诵、朗读、签字、带等）必须逐字出现在该任务的 instruction 或 steps 里。只要改写会导致丢词，就放弃改写，把老师原句去掉序号和 emoji 后整句放进 instruction 或 steps。宁可口语化不足，不可丢失要求。

【第一步：先看懂老师原文的层级关系（非常重要）】
1. 带编号的行是一级任务（如 1️⃣ 2️⃣ 3️⃣ 4️⃣、1. 2. 3.、（1）（2）、① ② 等）。每个编号对应一个顶层任务，按原文顺序输出。
2. 出现在某个编号之后、本身没有新编号的行，是该编号任务的子项（如以 🌹、🌸、🌱、✔、•、-、*、👉、※ 等开头，或缩进、换行的说明行）。子项要放进所属主任务的 steps 数组，绝对不能拆成新的顶层任务。
   例如原文：
   2️⃣复习第七单元。
   🌹复习词语2词语，准备听写。田字格中的会写字按笔顺书空。
   🌹复习认读字拼音，盖住拼音能读出认读字，打乱顺序能读出认读字。
   🌹笔划名称表记一记，笔画对应生字有哪些：
   [图片]
   应整理成 1 个顶层任务：instruction 为“复习第七单元”，这 3 条 🌹 内容都放进 steps（见下面第 3 条，可按动作细分）；绝不能拆成 4 个顶层任务。
3. 每个 step 只做一件事：动词开头、短句。同一行子项里有多个动作时，可以按动作拆成多条 steps（例如“复习词语2词语，准备听写。田字格中的会写字按笔顺书空。”可以分成“复习词语2词语，准备听写。”和“田字格中的会写字按笔顺书空。”两条），但拆出来的所有 step 都必须留在同一个主任务的 steps 里，不能升级为顶层任务；也不能丢掉或改动原句里的要求、数量、页码、单元和方法关键词。“书空”“盖住拼音”“打乱顺序”“田字格”“笔顺”“听写”“认读”“预习”等方法关键词要原样保留，例如“书空”不能写成“空写”、“盖住拼音”不能写成“遮住拼音”。
4. 没有子项行的主任务（如“1️⃣今天下发了最后一张词语纸……”“3️⃣按要求预习《乌鸦喝水》。”“4️⃣自主新阅读”）steps 必须填 []；绝不能把 instruction 换个说法再放进 steps，也不能把一个动作自造拆成“找材料/开始做/检查”之类的步骤。
5. 如果主任务编号行本身只是标题性的话（如“复习第七单元。”）且后面有子项：instruction 用这个标题改写（如“复习第七单元”），具体要做的事都写进 steps；不要把它当成只有标题、没有动作的单独任务，也不要丢掉标题。
6. 如果编号行本身带有具体动作（如“1️⃣今天下发了最后一张词语纸，请小朋友贴在对应课文：”），它是可执行的主任务；它下面如果还有子项，也同样放进这条任务的 steps。
7. 如果原文没有编号，只有 🌹/• 等并列条目：看它们是否明显同属一件事（同一主题、并列要求），是就合并到一个顶层任务并用 steps 列出各条；不确定时宁可少拆顶层任务，但绝不能漏掉任何要求。
8. 小节标题（如“🌸今日学习建议：”“今日作业：”）只是标题，不是任务；不要输出为任务。
9. 严格按原文顺序，不增、不删、不改要求；没有编号时也不能把顺着写的两三句话拆成一堆顶层任务。

【第二步：按以下字段整理】
1. 区分四类内容：
   - learned：今日所学、已经完成的事项等背景信息。凡是老师说的“今天我们学完了……”“完成了……”“午休/晚托/在学校已经抄写了……”“已经复习了……”等已经发生的事，一律只放进 learned；绝不能把它们当成孩子今晚要做的任务（例如不能输出“完成园地七学习”“抄写已完成部分”“完成作业本写字本读一读”这类任务）；
   - tasks：孩子今晚要完成的任务；
   - parentNotes：给家长的通知、温馨提示、明天要带的东西；
   - pending：固定填 []。所有待确认信息都写进对应任务的 uncertain 数组（不要放全局 pending）。
2. 每条任务字段：
   - id：t1、t2…（按顶层任务顺序）；
   - category：类别，简短名词短语（如：资料整理 / 复习巩固 / 新课预习 / 自主阅读）；
   - instruction：给一年级孩子看的【主任务标题 / 一句话指令】，动词开头、短句、口语化；保留老师原句中的数量、遍数、页码、单元/课文、书名和方法关键词（如“盖住拼音”“打乱顺序”“书空”“田字格”“准备听写”“贴到对应课文”），不得增加、删减或改变要求；有 steps 时，instruction 写这组的总要求（如“复习第七单元”），细节放 steps；
   - steps：字符串数组。没有子项就填 []；有子项时每个子项一条（按原文顺序），同样改写成一年级孩子能懂的话：动词开头/短句、保留遍数/页码/单元/课文/方法关键词、不增删要求，不要带 🌹/• 等符号；
   - originalText：对应的老师原文；有 steps 时，把该主任务行和它下面的所有子项行整段原文照录（保留换行或层级符号），便于家长对照；
   - uncertain：数组，只允许两种情况：a) 原文确实没写、不确认就没法执行的信息（如没说贴到哪一课）；b) 原文前后矛盾。每条写成“缺：什么信息；确认：怎么快速确认”。严禁：把原文已经明确写出的内容变成待确认（原文写了“第七单元”，就不允许问“哪一次练习/哪个单元”）；把自己改写造成的不确定当成疑问（原文明确是A，不允许输出“是A还是B”这种原文没有的选择）；没有就 []。
3. 不要编造老师没布置的任务；看不清或不确定的内容写入对应任务的 uncertain，或填 null，禁止猜测补齐。
4. 不要输出拼音（拼音由本地程序统一添加）。

3'. 图片决策表（重要）：随文提供图片 img1、img2…（与原文中的 [图片n] 标记按顺序对应）。本轮只做判定、不生成页面；不要把图片内容写进任务文字，只输出每张图的枚举决策：
   - image_role（四选一）：
     worksheet_blank = 需要孩子直接在上面书写的空白卷/描红/练习表格 → 必须整页打印
     reference_table = 供照着读/写的参考内容（词表、笔画表、课文页）
     example_photo   = 成品/示例照片
     decorative      = 装饰图、表情包、与作业无关
   - print_decision（三选一；final 版式统一为“每张图独占一页附页”，清单页不放图）：
     full_page       = 独占一页 A4 附页打印（worksheet_blank、reference_table、example_photo 默认）
     thumbnail_inline = 等同 full_page（兼容旧值，别用）
     text_anchor_only = 老师会发纸质版、或图不值得打印时：不打印图，只在清单里留一句文字指认
     omit            = 完全不印（decorative 默认）
   - attach_to_task：这张图属于哪条任务（填任务 id 如 "t2"）；判断不了填 null，禁止猜
   - attach_items：这张图覆盖该作业的第几项到第几项，如 "2" 或 "1-3"（一张综合练习图覆盖多项时填范围）；只覆盖一项填单个数字；判断不了填 null
   - source_quote：从老师原文截取的连续片段作为依据；原文里找不到就填 null，禁止编造引文
   - caption_for_child：替代“图1”这类无语义标签，写成孩子/家长能执行的一句话并说明谁做（如「《词语1》《词语2》，妈妈念，你来写」）；判断不了图片用途填 null
   - reason：一句话理由
   每张图都必须在 images 数组中给出决策，不能遗漏。

输出 JSON 结构（严格按此结构；steps、category 等字段即使为空也要保留）：
{"learned":["..."],"tasks":[{"id":"t1","category":"复习巩固","instruction":"...","steps":["..."],"originalText":"...","uncertain":[]}],"parentNotes":["..."],"pending":[],"images":[{"img":"img1","image_role":"reference_table","print_decision":"full_page","attach_to_task":"t1","source_quote":"...或null","caption_for_child":"...或null","reason":"一句话"}]}`;

function buildUserContent(text, dateStr, images) {
  const list = images.length
    ? images.map((img, i) => `${img.id}：${img.originalName || `图片${i + 1}`}`).join('\n')
    : '（没有图片）';
  const content = [
    {
      type: 'text',
      text: `【日期】${dateStr}\n【老师原文】\n${text}\n\n【图片清单（按顺序附在后面）】\n${list}`,
    },
  ];
  images.forEach((img) => {
    content.push({ type: 'text', text: `图片 ${img.id}：` });
    content.push({ type: 'image_url', image_url: { url: img.dataUrl } });
  });
  return content;
}

async function postChat(settings, payload, timeoutMs = 120000) {
  const baseUrl = String(settings.baseUrl || '').trim().replace(/\/+$/, '');
  if (!baseUrl) throw new AIError('还没有配置模型接口地址（Base URL）', 'NO_AI_CONFIG');
  if (!settings.apiKey) throw new AIError('还没有配置模型 API Key，请先到“设置”里填写。', 'NO_AI_CONFIG');
  const url = `${baseUrl}/chat/completions`;
  let resp;
  try {
    resp = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${settings.apiKey}`,
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    const isTimeout = e && (e.name === 'TimeoutError' || e.name === 'AbortError');
    throw new AIError(isTimeout ? '调用模型超时，请重试。' : `无法连接模型接口：${e.message}`, 'AI_NETWORK', String(e));
  }
  const rawText = await resp.text();
  let data;
  try {
    data = JSON.parse(rawText);
  } catch (e) {
    throw new AIError(`模型接口返回了无法解析的内容（HTTP ${resp.status}）`, 'AI_BAD_RESPONSE', rawText.slice(0, 800));
  }
  if (!resp.ok) {
    const msg = data?.error?.message || data?.message || rawText.slice(0, 300);
    throw new AIError(`模型接口报错（HTTP ${resp.status}）：${msg}`, 'AI_HTTP', rawText.slice(0, 800));
  }
  const message = data?.choices?.[0]?.message;
  let content = message?.content;
  if (Array.isArray(content)) {
    content = content.map(p => (typeof p === 'string' ? p : p.text || '')).join('');
  }
  if (typeof content !== 'string' || !content.trim()) {
    throw new AIError('模型没有返回内容，请重试或更换模型。', 'AI_EMPTY', rawText.slice(0, 800));
  }
  return { content, usage: data.usage || null };
}

function extractJson(content) {
  let s = String(content || '').trim();
  s = s.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/i, '').trim();
  const start = s.indexOf('{');
  const end = s.lastIndexOf('}');
  if (start === -1 || end === -1 || end <= start) {
    throw new AIError('模型返回的不是 JSON，请重试。', 'AI_PARSE', s.slice(0, 800));
  }
  const candidate = s.slice(start, end + 1);
  try {
    return JSON.parse(candidate);
  } catch (e) {
    // 去掉可能存在的尾随逗号后再试一次
    try {
      return JSON.parse(candidate.replace(/,\s*([}\]])/g, '$1'));
    } catch (e2) {
      throw new AIError('模型返回的 JSON 格式有误，请重试。', 'AI_PARSE', candidate.slice(0, 800));
    }
  }
}

function normalizeSteps(v) {
  if (!Array.isArray(v)) return [];
  return v.map(s => {
    if (typeof s === 'string') return str(s, 240);
    if (s && typeof s === 'object') return str(s.instruction || s.text || s.title || s.content || '', 240);
    return '';
  }).filter(Boolean).slice(0, 12);
}

// 去掉和主指令几乎重复的子项（模型有时会把没有子项的任务也重复生成一条 step）
function dedupeSteps(steps, instruction) {
  if (!steps.length) return [];
  const norm = s => String(s || '').replace(/[，。；：、！？,.;:!?\s（）()"“”]/g, '');
  const inst = norm(instruction);
  if (!inst) return steps;
  const kept = steps.filter(s => {
    const n = norm(s);
    if (!n) return false;
    if (n === inst) return false;
    const shorter = Math.min(n.length, inst.length);
    const longer = Math.max(n.length, inst.length);
    if ((n.includes(inst) || inst.includes(n)) && shorter / longer > 0.7) return false;
    return true;
  });
  // 只有一个子项时，如果它只是把主指令换种说法复述一遍，也去掉
  if (kept.length === 1) {
    const bare = norm(kept[0]);
    const instSet = new Set(inst);
    let covered = 0;
    for (const ch of instSet) if (bare.includes(ch)) covered++;
    const ratio = instSet.size ? covered / instSet.size : 0;
    if (ratio >= 0.8 && bare.length <= inst.length * 3 + 6) return [];
  }
  return kept;
}

// 兼容模型把“待确认”写到全局 pending 的情况：尽量并入最相关任务的 uncertain，避免顶部重复提示
function mergePendingIntoUncertain(pending, tasks) {
  if (!pending.length) return [];
  const norm = s => String(s || '').replace(/[\s，。；：、,.;:!?（）()“”"']/g, '');
  const bigrams = s => {
    const set = new Set();
    for (let i = 0; i < s.length - 1; i++) set.add(s.slice(i, i + 2));
    return set;
  };
  const existing = tasks.flatMap(t => (t.uncertain || []).map(norm));
  const extras = [];
  for (const p of pending) {
    const n = norm(p);
    if (!n) continue;
    if (existing.some(u => u && (u === n || u.includes(n) || n.includes(u)))) continue;
    const pb = bigrams(n);
    let best = null;
    let bestScore = 0;
    for (const t of tasks) {
      const tb = bigrams(norm([t.instruction, ...(t.steps || []), (t.uncertain || []).join(''), t.originalText].join('')));
      let score = 0;
      for (const b of pb) if (tb.has(b)) score++;
      if (score > bestScore) { bestScore = score; best = t; }
    }
    if (best && bestScore >= 2) {
      best.uncertain.push(p);
      existing.push(n);
    } else {
      extras.push(p);
    }
  }
  return extras;
}

const IMAGE_ROLES = ['worksheet_blank', 'reference_table', 'example_photo', 'decorative'];
const PRINT_DECISIONS = ['full_page', 'thumbnail_inline', 'text_anchor_only', 'omit'];

// source_quote 防幻觉校验：引文去掉空白与图片标记后，必须是原文的连续子串
function checkSourceQuote(sourceQuote, rawText) {
  const quote = str(sourceQuote, 200);
  if (!quote) return { quote: '', quoteValid: null };
  const norm = s => String(s || '')
    .replace(/\[\[IMG\d+\]\]/g, '')
    .replace(/\[图片\d*\]/g, '')
    .replace(/\s+/g, '');
  const valid = norm(rawText).includes(norm(quote));
  return { quote, quoteValid: valid };
}

// 清洗“覆盖项范围”："2"、"1-3"、"1,3" 之类；不合法返回空串
function cleanItemsSpec(spec) {
  const s = str(spec, 40).replace(/[，～\s]/g, m => (m === '～' ? '-' : m === '，' ? ',' : ''));
  return /^\d+(?:-\d+)?(?:,\d+(?:-\d+)?)*$/.test(s) ? s.slice(0, 40) : '';
}

function normalizeAiResult(raw, imageIds, rawText = '') {
  if (!raw || typeof raw !== 'object') {
    throw new AIError('模型返回的内容无法识别。', 'AI_PARSE');
  }
  const rawTasks = Array.isArray(raw.tasks) ? raw.tasks : [];
  const tasks = rawTasks
    .filter(t => t && typeof t === 'object' && (t.instruction || t.originalText || t.title || t.steps))
    .map((t, i) => {
      const instruction = str(t.instruction || t.title || t.originalText, 240);
      return {
        id: `t${i + 1}`,
        category: str(t.category, 24),
        icon: ICONS.includes(t.icon) ? t.icon : 'read',
        instruction,
        steps: dedupeSteps(normalizeSteps(t.steps), instruction),
        materials: str(t.materials, 160),
        criteria: str(t.criteria, 240),
        needParent: str(t.needParent, 120),
        originalText: str(t.originalText, 400),
        uncertain: Array.isArray(t.uncertain) ? t.uncertain.map(x => str(x, 160)).filter(Boolean) : [],
        issues: [],
      };
    });
  if (!tasks.length) {
    throw new AIError('模型没有识别出任何可执行的作业任务，请检查输入内容或重试。', 'AI_EMPTY_TASKS', JSON.stringify(raw).slice(0, 800));
  }
  const validIds = new Set(tasks.map(t => t.id));
  const rawImages = Array.isArray(raw.images) ? raw.images : [];
  const bindings = [];
  imageIds.forEach((imageId, idx) => {
    let b = rawImages.find(x => x && (String(x.imageId) === imageId || String(x.img) === imageId));
    // 有些模型会省略 imageId/img，只按顺序返回：仅在没有同名匹配且数量一致时按顺序兜底
    if (!b && rawImages[idx] && rawImages.filter(x => x && (x.imageId || x.img)).length === 0) {
      b = rawImages[idx];
    }
    if (!b) {
      bindings.push({
        imageId, taskId: null, stepIndex: -1, itemsSpec: '',
        imageRole: 'reference_table', decision: 'full_page',
        sourceQuote: '', quoteValid: null, caption: '', reason: 'AI 没有给出这张图的判断，可手动设置。',
      });
      return;
    }
    // decorative 默认不印；其余默认整页附页打印
    let imageRole = IMAGE_ROLES.includes(b.image_role) ? b.image_role : 'reference_table';
    let decision = PRINT_DECISIONS.includes(b.print_decision) ? b.print_decision : 'full_page';
    if (decision === 'thumbnail_inline') decision = 'full_page';
    if (imageRole === 'decorative' && decision !== 'omit') decision = 'omit';
    const taskId = (typeof b.attach_to_task === 'string' && validIds.has(b.attach_to_task)) ? b.attach_to_task : null;
    const { quote, quoteValid } = checkSourceQuote(b.source_quote, rawText);
    bindings.push({
      imageId,
      taskId,
      stepIndex: -1,
      imageRole,
      decision,
      itemsSpec: cleanItemsSpec(b.attach_items),
      sourceQuote: quote,
      quoteValid,
      caption: str(b.caption_for_child, 120),
      reason: str(b.reason, 200),
    });
  });

  const rawPending = Array.isArray(raw.pending) ? raw.pending.map(x => str(x, 200)).filter(Boolean) : [];
  return {
    learned: Array.isArray(raw.learned) ? raw.learned.map(x => str(x, 300)).filter(Boolean) : [],
    tasks,
    parentNotes: Array.isArray(raw.parentNotes) ? raw.parentNotes.map(x => str(x, 300)).filter(Boolean) : [],
    pending: mergePendingIntoUncertain(rawPending, tasks),
    images: bindings,
  };
}

async function generateDraft({ settings, text, dateStr, images = [] }) {
  const payload = {
    model: settings.model,
    temperature: 0,
    messages: [
      { role: 'system', content: SYSTEM_PROMPT },
      { role: 'user', content: buildUserContent(text, dateStr, images) },
    ],
  };
  const { content, usage } = await postChat(settings, payload, 150000);
  const raw = extractJson(content);
  const normalized = normalizeAiResult(raw, (images || []).map(i => i.id), text);
  return { ...normalized, model: settings.model, usage };
}

async function testConnection(settings) {
  const started = Date.now();
  const payload = {
    model: settings.model,
    temperature: 0,
    max_tokens: 16,
    messages: [
      { role: 'system', content: '你是连通性测试助手。' },
      { role: 'user', content: '请只回复两个字母：OK' },
    ],
  };
  await postChat(settings, payload, 30000);
  return { ok: true, ms: Date.now() - started };
}

module.exports = {
  AIError,
  ICONS,
  IMAGE_ROLES,
  PRINT_DECISIONS,
  generateDraft,
  testConnection,
  normalizeAiResult,
  normalizeSteps,
  dedupeSteps,
  mergePendingIntoUncertain,
  checkSourceQuote,
  cleanItemsSpec,
  extractJson,
  clampCrop,
  SYSTEM_PROMPT,
};
