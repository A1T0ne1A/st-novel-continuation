/*
 * 太监小说续写 (Novel Continuation) — SillyTavern third-party extension
 *
 * 工作流：
 *   1. 导入原文（txt，自动识别 UTF-8 / GBK）
 *   2. 分段摘要：按章节把原文切成若干段，逐段让模型写摘要（可中断、可续跑）
 *   3. 生成故事档案（人物 / 设定 / 主线 / 未回收伏笔）+ 分析文风
 *   4. 填写后续大纲，逐章续写；每章写完自动摘要，保证长程记忆
 *   5. 导出 txt
 *
 * 设置存在 extensionSettings 里；小说正文体积大，存在浏览器 IndexedDB 里。
 */

const MODULE = 'novel_continuation';
const DB_NAME = 'st_novel_continuation';
const STORE = 'projects';

const DEFAULT_SETTINGS = {
    chunkChars: 60000,          // 分段摘要时每段原文的最大字数
    summaryLength: 1000,        // 每段摘要的目标字数
    recentTextChars: 6000,      // 续写时直接贴给模型的最近正文字数
    summaryBudgetChars: 6000,   // 续写时附带的前情摘要最大字数
    bibleInputChars: 40000,     // 生成档案时单次输入摘要的上限，超了先分层压缩
    targetChapterLength: 3000,  // 每章目标字数
    responseTokens: 4096,       // 续写单次回复的最大 token
    utilityResponseTokens: 3072,// 摘要 / 档案等辅助任务的最大 token
    apiMode: 'st',              // 'st' (跟随酒馆) | 'profile' (酒馆连接配置) | 'custom' (独立 OpenAI 兼容 API)
    apiProfileId: '',           // 酒馆 Connection Manager 配置 ID
    customApiUrl: '',           // 独立 API Base URL（如 http://127.0.0.1:18080/v1）
    customApiKey: '',           // 独立 API Key / 代理密码（不随项目备份导出）
    customApiModel: '',         // 独立 API 模型名
    customApiTemp: 0.7,         // 独立 API 温度（0 ~ 2）
    lastProjectId: null,
    systemPrompt: `你是一位经验丰富的网络小说作者，现在接手一部原作者断更（"太监"）的小说，负责把它续写下去。
要求：
1. 严格保持原作的文风、叙述视角、人称、用词习惯和节奏。
2. 人物性格、说话方式、能力设定、世界观规则必须与原作和故事档案一致，不得前后矛盾。
3. 自然承接最近正文的最后一个场景，不要重复已经写过的内容。
4. 推进剧情时优先回收原作埋下的伏笔，参考给出的后续大纲。
5. 只输出小说正文，不要写任何说明、总结、作者的话或 markdown 标记。`,
};

const PROMPTS = {
    chunkSummary: (title, text, len) =>
        `下面是小说《${title}》的一段原文。请写一份约 ${len} 字的剧情摘要，按时间顺序写清：发生了什么事、涉及哪些人物、人物关系或状态的变化、新出现的设定/道具/地点、埋下的伏笔。只输出摘要本身。\n\n【原文】\n${text}`,

    compressSummaries: (title, text) =>
        `下面是小说《${title}》连续若干段的剧情摘要。请把它们合并压缩成一份更精炼的阶段摘要（约原长度的三分之一），保留主线事件、关键人物变化和所有未解决的伏笔。只输出摘要。\n\n${text}`,

    bible: (title, text) =>
        `下面是小说《${title}》按顺序排列的剧情摘要。请据此整理一份"故事档案"，供续写作者参考，格式如下：

【主要人物】每人一条：姓名｜身份｜性格与说话特点｜能力/实力｜目前状态与处境｜与主角关系
【世界观与设定】力量体系、势力、地理、规则等
【主线进展】到目前为止的主线脉络，以及原作停在了哪里
【未回收的伏笔与悬念】逐条列出
【故事基调】

只输出档案内容。

【剧情摘要】
${text}`,

    style: (title, sample) =>
        `下面是小说《${title}》的原文节选。请分析它的写作风格，供续写作者模仿，包括：叙述人称与视角、句式长短与节奏、对话与描写的比例、常用词汇和口头禅、幽默/严肃程度、章节结构习惯（开头怎么起、结尾是否留钩子）、每章大致字数。用条目列出，简明具体，只输出分析。\n\n【原文节选】\n${sample}`,

    outline: (title, bible, recent, n) =>
        `你是小说《${title}》的续写策划。原作者已经断更。请根据故事档案和最近剧情，为后续 ${n} 章设计一份章节大纲，要求合理回收伏笔、符合人物动机，并朝一个令人满意的方向推进。每章一行：第X章 标题：主要情节（50~100字）。只输出大纲。

【故事档案】
${bible || '（无）'}

【最近剧情】
${recent}`,

    continuationSummary: (title, text, len) =>
        `下面是小说《${title}》续写的一章。请写一份约 ${len} 字的剧情摘要，写清发生的事、人物状态变化和新埋的伏笔。只输出摘要。\n\n${text}`,

    rpCard: ({ title, mode, target, userRole, entryTitle, bible, style, recent, outline }) =>
        `你是 SillyTavern 顶级角色卡与世界观设计师。请根据小说《${title}》的资料，设计一张高质量、极具生命力的 Character Card V2，让玩家能沉浸式展开角色扮演（RP）。
模式：${mode === 'character'
    ? `指定人物卡（深度扮演核心角色：${target || '主角'}，保留其完整记忆、性格棱角与说话习惯）`
    : `整本小说世界卡（将整部《${title}》整合为一个活着的沙盒世界：你同时扮演世界环境、因果演进与所有原作角色群像，各势力与人物有独立日程与意志，世界会随时间与玩家选择真实运转）`}
切入时间点：${entryTitle ? `【指定章节：${entryTitle}】——场景、人物关系与开场白必须严格落在该章节时间线上，严禁剧透该章节之后尚未发生的剧情！` : '原作断更处 / 最新进度结尾'}
${userRole ? `玩家（{{user}}）切入身份与开场要求：${userRole}\n` : ''}
请严格只输出一个合法 JSON 对象（不要输出 markdown 代码块外的任何说明），字段如下：
{
  "name": "${mode === 'character' ? (target || '主角名') : `${title}·小说世界`}",
  "description": "结构化核心设定：涵盖世界总览、核心法则/力量体系、主要势力格局、关键角色群像（姓名/身份/当前立场与动机）以及世界运行机制",
  "personality": "叙事基调、群像互动风格、人物性格底色与防 OOC 准则",
  "scenario": "当前切入时间点的局势、时间地点、暗流冲突、正在推进的事件与未回收伏笔",
  "first_mes": "紧接当前切入章节正文的沉浸式高质感开场白（有画面、声音、人物微表情与张力），自然留出给 {{user}} 互动的切入点，严禁替 {{user}} 决定行动或台词",
  "alternate_greetings": ["不同切入点或视角的备用开场白1", "不同切入点或视角的备用开场白2"],
  "mes_example": "<START>\\n{{user}}: 示例互动\\n{{char}}: 贴合原作笔触与人物口吻的高质量群像/角色回复示例",
  "system_prompt": "基于原作风格说明整理的 RP 系统指令（叙述视角、句式节奏、用词习惯、描写与对话比例、世界因果一致、禁止替 {{user}} 行动）",
  "post_history_instructions": "强效尾注锚点（200~400字）：每次回复前强制检查——保持原作笔触去 AI 套话、角色各自有独立动机与口吻不脸谱化、尊重世界观规则与伏笔、绝不代写 {{user}} 言行",
  "tags": ["小说世界", "小说RP", "${title}"]
}

【故事档案】
${bible || '（无，请参考正文）'}

【文风说明】
${style || '（无，请参考正文）'}

【后续大纲】
${entryTitle ? '（当前为指定章节切入，忽略后续大纲以防剧透）' : (outline || '（无）')}

【当前切入点前情与正文】
${recent}`,

    rpExtractChars: (title, bible, summaries) =>
        `你是网络小说人物梳理专家。请根据小说《${title}》的故事档案与剧情摘要，提取全书最重要的 6~15 位主要角色（主角、核心女主/男配、重要反派与关键配角），并为每人列出在原文中可能出现的**所有称呼、别称、简称、绰号或头衔**（用于全文精准检索）。
注意：不要列出过于宽泛的代词（如“他”“少女”“老人”），只列能明确指向该角色的称呼。

请严格只输出一个合法 JSON 数组（不要输出任何额外说明）：
[
  { "name": "角色正式名", "aliases": ["正式名", "简称/小名", "称号/头衔"] }
]

【故事档案】
${bible || '（无）'}

【剧情摘要】
${summaries || '（无）'}`,

    rpExtractPlaces: (title, bible, summaries) =>
        `你是网络小说世界地理与势力梳理专家。请根据小说《${title}》的故事档案与剧情摘要，提取全书最重要的 5~12 个核心地点或势力据点（如城池、宗门、酒馆、黑市、学院、禁地、组织总部等），并为每个地点列出原文中可能出现的**所有称呼或简称**（用于全文检索）。

请严格只输出一个合法 JSON 数组（不要输出任何额外说明）：
[
  { "name": "地点/势力正式名", "aliases": ["正式名", "简称/别称"] }
]

【故事档案】
${bible || '（无）'}

【剧情摘要】
${summaries || '（无）'}`,

    rpPlaceLore: ({ title, placeName, aliases, snippets }) =>
        `你是网络小说场景与风土设定专家。下面是从小说《${title}》中检索出的地点/势力「${placeName}」（别称：${aliases.join(' / ')}）相关原文片段。
请严格依据这些原文片段，整理一份 300~500 字、可直接放进 SillyTavern 世界书的立体风土条目，有原文细节务必保留，未提及则简要略过、绝不瞎编：

1. 【环境与感官细节】建筑风貌、光线色调、气味声音、标志性地标
2. 【势力归属与常驻人群】管事势力、常见人物阶层、日常氛围
3. 【规矩、物价与禁忌】当地潜规则、交易方式或物价、绝对不能触犯的禁忌
4. 【剧情关联与传闻】原作在此发生过的关键事件与当地流言

只输出整理后的条目正文，不要写客套话或额外说明。

【原文检索片段】
${snippets}`,

    rpChapterGreeting: ({ title, mode, target, userRole, entryTitle, bible, style, recent }) =>
        `你是 SillyTavern 沉浸式 RP 开场白专家。请为小说《${title}》的角色卡写一条【指定章节切入开场白】，作为角色卡的备用开场白（玩家在酒馆里左右滑动开场白即可从这一章开始玩）。
模式：${mode === 'character' ? `指定人物卡（${target || '主角'}）` : '整本小说活世界群像卡'}
切入节点：【${entryTitle || '断更处 / 最新结尾'}】——严禁剧透该节点之后的剧情！
${userRole ? `玩家（{{user}}）切入身份与开场要求：${userRole}\n` : ''}
要求：
1. 第一行用简短标题标明节点，例如：【切入点：${entryTitle || '断更处'}】
2. 紧接该章原文场景、氛围与人物状态展开 300~600 字高质感开场描写与对话，严格还原原作笔触，绝不替 {{user}} 决定行动或台词。
3. 只输出开场白正文，不要写任何说明或 markdown 代码块。

【故事档案】
${bible || '（无）'}

【文风说明】
${style || '（无）'}

【当前切入点前情与正文】
${recent}`,

    rpCharStage: ({ title, mainName, aliases, stageLabel, snippets }) =>
        `你是网络小说角色精细化分析专家。下面是从小说《${title}》【${stageLabel}】中，通过脚本检索出的角色「${mainName}」（含别称：${aliases.join(' / ')}）出场前后原文片段。
请严格依据这些原文片段，为「${mainName}」在【${stageLabel}】整理一份高细节密度、可直接放进 SillyTavern 世界书的立体人设条目（400~700字）。凡是原文出现过的具体细节务必保留，原文未提及的维度简要跳过、绝不瞎编：

1. 【外貌与长相】五官眉眼、发色发型、身形气质、标志性特征
2. 【穿着与衣橱】出现过的具体衣服款式、颜色材质、配饰、随身物品/武器（有几套列几套）
3. 【神态与习惯动作】常见微表情、眼神变化、标志性肢体小动作、不同情绪下的身体反应
4. 【语言风格与原话】说话语气、口癖/自称/称呼习惯、句式节奏，摘录 2~4 句原文原话或极具代表性的台词
5. 【性格与喜好日常】性格底色与反差、平时喜欢做什么/吃什么/去哪里、讨厌或忌讳什么、软肋与底线
6. 【本阶段状态与关系】该阶段的核心处境、目标动机以及对主角/他人的态度变化

只输出整理后的条目正文，不要写客套话或额外说明。

【${stageLabel} 原文检索片段】
${snippets}`,

    rpEnhanceStyle: ({ title, style, sample, card }) =>
        `你是网络小说文风还原专家。请根据《${title}》的文风分析与原文节选，对当前角色卡进行「文风强化」，彻底消除 AI 翻译腔和模板化套话，让回复读起来像原作者亲笔。
请严格只输出一个合法 JSON 对象，字段如下：
{
  "system_prompt": "强化后的系统文风指令（明确人称视角、句式长短节奏、白描/心理/对话比例、高频特色词汇、明确禁止的 AI 套话如'空气仿佛凝固''嘴角勾起一抹不易察觉的弧度'等）",
  "post_history_instructions": "强化后的尾注提醒（每次生成前强制锚定原作笔触与去 AI 味）",
  "first_mes": "按原作笔触深度润色后的开场白（保留原意与场景，但文字质感贴近原作者）",
  "mes_example": "2 组高度还原原作语感与节奏的 <START> 对话示范"
}

【原文文风说明】
${style || '（无，请直接从原文节选归纳）'}

【原文节选】
${sample}

【当前角色卡】
system_prompt: ${card.system_prompt}
post_history_instructions: ${card.post_history_instructions}
first_mes: ${card.first_mes}
mes_example: ${card.mes_example}`,

    rpEnhanceWorld: ({ title, bible, summaries, card }) =>
        `你是沙盒世界观架构师。请根据《${title}》的故事档案与剧情摘要，对当前角色卡进行「世界观强化」，让整部小说的世界真正“活”起来（势力博弈、规则约束、因果反噬、风土日常、暗线推进）。
请严格只输出一个合法 JSON 对象，字段如下：
{
  "description": "强化后的完整核心设定（在保留原有内容基础上，补全世界运行法则、力量/资源代价、势力暗流、社会潜规则与地理氛围）",
  "scenario": "强化后的当前局势（补全时间流逝、各方正在暗中推进的日程、环境细节与即将爆发的危机/伏笔）",
  "extra_lorebook": [
    { "name": "补充的世界观/势力/规则条目名", "keys": ["关键词1", "关键词2"], "content": "150~300字高密度设定与运行规则", "constant": false }
  ]
}
extra_lorebook 输出 3~6 条最有价值的世界观/规则/势力补充条目（全局底层规则可设 constant 为 true）。

【故事档案】
${bible || '（无）'}

【剧情摘要】
${summaries || '（无）'}

【当前角色卡设定】
description: ${card.description}
scenario: ${card.scenario}`,

    rpEnhanceChars: ({ title, mode, target, bible, recent, card }) =>
        `你是角色塑造与群像戏剧专家。请根据《${title}》的资料，对当前角色卡进行「角色强化」，让角色彻底活过来：有独立意志、私心、底线、偏见、语言癖好、肢体小动作、动态好感与真实情绪反应，绝不沦为迎合 {{user}} 的复读机。
模式：${mode === 'character' ? `单人深度角色卡（${target || card.name}）` : '整本小说群像活世界'}
请严格只输出一个合法 JSON 对象，字段如下：
{
  "personality": "强化后的角色/群像性格与行为准则（具体到说话习惯、情绪触发点、立场底线、NPC 独立决策逻辑）",
  "mes_example": "2~3 组极具活人感、有性格张力与潜台词的 <START> 对话/群像互动示范",
  "post_history_instructions": "强化后的尾注防 OOC 锚点（融合已有要求，强调角色独立意志、微表情与口癖、拒绝无脑顺从与降智）",
  "extra_lorebook": [
    { "name": "人物名·深度人设", "keys": ["人物名", "别称/绰号"], "content": "150~300字：说话口吻、内心核心欲望、隐藏秘密、对主角/他人的真实态度与底线", "constant": false }
  ]
}
extra_lorebook 输出 3~6 条核心人物的深度活人设条目。

【故事档案】
${bible || '（无）'}

【最近正文参考】
${recent}

【当前角色卡】
name: ${card.name}
personality: ${card.personality}
mes_example: ${card.mes_example}
post_history_instructions: ${card.post_history_instructions}`,

    rpLorebook: (title, bible, summaries) =>
        `你是 SillyTavern 世界书（Lorebook）设计专家。请根据小说《${title}》的故事档案与剧情摘要，拆分成 8~18 条结构化的世界书条目，供角色扮演时按关键词按需触发。
覆盖维度：主要人物（每人一条，触发词包含姓名、昵称、称号）、重要势力/地点、力量体系与世界规则（可设 constant 为 true）、核心道具/未回收伏笔与主线脉络。

请严格只输出一个合法 JSON 数组（不要输出任何额外说明），每项格式：
[
  {
    "name": "条目名称",
    "keys": ["触发词1", "触发词2"],
    "content": "100~300字的精炼设定或剧情状态说明",
    "constant": false
  }
]

【故事档案】
${bible || '（无）'}

【剧情摘要】
${summaries || '（无）'}`,
};

// ---------------------------------------------------------------- helpers

const ctx = () => SillyTavern.getContext();

function settings() {
    const all = ctx().extensionSettings;
    if (!all[MODULE]) all[MODULE] = {};
    const s = all[MODULE];
    for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) {
        if (s[k] === undefined) s[k] = v;
        if (k === 'customApiTemp') {
            if (typeof s[k] !== 'number' || !Number.isFinite(s[k]) || s[k] < 0 || s[k] > 2) s[k] = v;
        } else if (k === 'apiMode') {
            if (!['st', 'profile', 'custom'].includes(s[k])) s[k] = v;
        } else if (typeof v === 'number' && (!Number.isSafeInteger(s[k]) || s[k] < (k === 'summaryBudgetChars' ? 0 : 1))) {
            s[k] = v;
        }
    }
    return s;
}

function saveSettings() {
    ctx().saveSettingsDebounced();
}

function esc(str) {
    return String(str ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

function uid() {
    return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

function countChars(str) {
    return (str || '').replace(/\s/g, '').length;
}

function tailText(str, n) {
    if (!str) return '';
    if (str.length <= n) return str;
    // 尽量从段落开头截取
    const cut = str.slice(str.length - n);
    const nl = cut.indexOf('\n');
    return nl > 0 && nl < 500 ? cut.slice(nl + 1) : cut;
}

function notify(type, msg) {
    if (window.toastr) window.toastr[type](msg, '小说续写', { escapeHtml: true });
    else console.log(`[${MODULE}] ${type}: ${msg}`);
}

async function decodeFile(file) {
    const buf = await file.arrayBuffer();
    let text;
    try {
        text = new TextDecoder('utf-8', { fatal: true }).decode(buf);
    } catch {
        text = new TextDecoder('gb18030').decode(buf);
    }
    return text.replace(/^﻿/, '').replace(/\r\n?/g, '\n');
}

function download(filename, text, mime = 'text/plain') {
    const blob = new Blob([text], { type: mime + ';charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// ---------------------------------------------------------------- storage (IndexedDB)

let dbPromise = null;
function db() {
    if (!dbPromise) {
        dbPromise = new Promise((resolve, reject) => {
            const req = indexedDB.open(DB_NAME, 2);
            req.onupgradeneeded = event => {
                const d = req.result;
                const projects = event.oldVersion ? req.transaction.objectStore(STORE)
                    : d.createObjectStore(STORE, { keyPath: 'id' });
                const sources = d.createObjectStore('sources');
                const shelf = d.createObjectStore('shelf', { keyPath: 'id' });
                // 同一升级事务内迁移，任何写入失败都会回滚到旧版本。
                if (event.oldVersion === 1) {
                    const scan = projects.openCursor();
                    scan.onsuccess = () => {
                        const cursor = scan.result;
                        if (!cursor) return;
                        const { source, ...p } = cursor.value;
                        if (!Number.isSafeInteger(p.chunkChars) || p.chunkChars < 1) p.chunkChars = DEFAULT_SETTINGS.chunkChars;
                        sources.add(source, p.id);
                        shelf.add({ id: p.id, title: p.title, updatedAt: p.updatedAt });
                        cursor.update(p);
                        cursor.continue();
                    };
                }
            };
            req.onblocked = () => notify('warning', '请关闭其他打开旧版续写插件的标签页，再继续升级');
            req.onsuccess = () => {
                const d = req.result;
                d.onversionchange = () => { d.close(); dbPromise = null; };
                resolve(d);
            };
            req.onerror = () => { dbPromise = null; reject(req.error); };
        });
    }
    return dbPromise;
}

async function idb(names, mode, action) {
    const d = await db();
    return new Promise((resolve, reject) => {
        const tx = d.transaction(names, mode);
        tx.onabort = () => reject(tx.error || new Error('数据库事务已取消'));
        try {
            const result = action(...names.map(name => tx.objectStore(name)));
            tx.oncomplete = () => resolve(result?.());
        } catch (error) {
            tx.abort();
            reject(error);
        }
    });
}

const store = {
    all: () => idb(['shelf'], 'readonly', shelf => {
        const req = shelf.getAll();
        return () => req.result;
    }),
    get: id => idb([STORE, 'sources'], 'readonly', (projects, sources) => {
        const p = projects.get(id);
        const source = sources.get(id);
        return () => p.result && { ...p.result, source: source.result };
    }),
    put(p, { sourceChanged = false, create = false } = {}) {
        p.updatedAt = Date.now();
        const names = [STORE, 'shelf'];
        if (sourceChanged || create) names.push('sources');
        return idb(names, 'readwrite', (projects, shelf, sources) => {
            const { source, ...data } = p;
            const method = create ? 'add' : 'put';
            projects[method](data);
            shelf[method]({ id: p.id, title: p.title, updatedAt: p.updatedAt });
            sources?.[method](source, p.id);
        });
    },
    del: id => idb([STORE, 'shelf', 'sources'], 'readwrite', (...tables) => {
        for (const table of tables) table.delete(id);
    }),
};

let saveTimer;
let revision = 0;
let pendingSave = Promise.resolve();
let dirty = false;
let sourceDirty = false;

function markDirty() {
    dirty = true;
    revision++;
    $('#nc_save_status').text('待保存');
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => flushEdits().catch(reportError), 500);
}

function reportError(error) {
    notify('error', error.message || '操作失败，请重试');
}

async function flushEdits() {
    clearTimeout(saveTimer);
    if (!dirty) return pendingSave;
    const version = revision;
    const p = current;
    dirty = false;
    $('#nc_save_status').text('保存中');
    pendingSave = store.put(p, { sourceChanged: sourceDirty }).then(() => {
        if (revision === version) {
            sourceDirty = false;
            $('#nc_save_status').text('已保存');
        }
    }).catch(error => {
        if (current === p && version === revision) {
            dirty = true;
            $('#nc_save_status').text('保存失败');
        }
        throw error;
    });
    return pendingSave;
}

function saveNow(changed = false) {
    sourceDirty ||= changed;
    markDirty();
    return flushEdits();
}

function newProject(title, source) {
    return {
        id: uid(),
        title: title || '未命名小说',
        source: source || '',
        chunkChars: settings().chunkChars,
        summaries: [],
        bible: '',
        style: '',
        outline: '',
        continuations: [],
        createdAt: Date.now(),
        updatedAt: Date.now(),
    };
}

// ---------------------------------------------------------------- project backup

function defaultRp() {
    return {
        mode: 'world',
        target: '',
        userRole: '',
        entryChapter: -1,
        name: '',
        description: '',
        personality: '',
        scenario: '',
        first_mes: '',
        alternate_greetings: [],
        mes_example: '',
        system_prompt: '',
        post_history_instructions: '',
        creator_notes: '',
        tags: [],
        lorebook: [],
        extractedChars: [],
        extractedPlaces: [],
        realism: { antiCliché: true, antiYesMan: true, hardCost: true },
        versions: [],
        activeVersionId: '',
    };
}

function ensureRp(p) {
    if (!p.rp || typeof p.rp !== 'object') p.rp = defaultRp();
    const rp = p.rp;
    const def = defaultRp();
    for (const [k, v] of Object.entries(def)) {
        if (rp[k] === undefined) rp[k] = Array.isArray(v) ? [] : (v && typeof v === 'object' ? { ...v } : v);
    }
    return rp;
}

const RP_SNAPSHOT_KEYS = [
    'name', 'description', 'personality', 'scenario', 'first_mes',
    'alternate_greetings', 'mes_example', 'system_prompt',
    'post_history_instructions', 'creator_notes', 'tags', 'lorebook',
];

function cloneRpSnapshot(rp) {
    const data = {};
    for (const k of RP_SNAPSHOT_KEYS) {
        data[k] = structuredClone ? structuredClone(rp[k]) : JSON.parse(JSON.stringify(rp[k]));
    }
    return data;
}

function hasRpContent(rp) {
    return Boolean(rp.name || rp.description || rp.first_mes || rp.lorebook?.length);
}

function syncActiveVersion(rp) {
    if (!rp.activeVersionId || !rp.versions?.length) return;
    const active = rp.versions.find(v => v.id === rp.activeVersionId);
    if (active) active.data = cloneRpSnapshot(rp);
}

function preserveCurrentVersion(rp) {
    if (!hasRpContent(rp)) return;
    if (!rp.versions.length) {
        const snap = { id: uid(), label: '原有版本', createdAt: Date.now(), data: cloneRpSnapshot(rp) };
        rp.versions.push(snap);
        rp.activeVersionId = snap.id;
    } else {
        syncActiveVersion(rp);
    }
}

function pushRpVersion(rp, label) {
    const snap = { id: uid(), label, createdAt: Date.now(), data: cloneRpSnapshot(rp) };
    rp.versions.push(snap);
    if (rp.versions.length > 20) rp.versions.shift();
    rp.activeVersionId = snap.id;
    return snap;
}

function loadRpVersion(rp, versionId) {
    syncActiveVersion(rp);
    const target = rp.versions.find(v => v.id === versionId);
    if (!target) return false;
    const copy = structuredClone ? structuredClone(target.data) : JSON.parse(JSON.stringify(target.data));
    for (const k of RP_SNAPSHOT_KEYS) {
        if (copy[k] !== undefined) rp[k] = copy[k];
    }
    rp.activeVersionId = target.id;
    return true;
}

function isValidRp(rp) {
    if (rp === undefined) return true;
    if (!rp || typeof rp !== 'object' || Array.isArray(rp)) return false;
    const strFields = ['mode', 'target', 'userRole', 'name', 'description', 'personality', 'scenario', 'first_mes', 'mes_example', 'system_prompt', 'post_history_instructions', 'creator_notes', 'activeVersionId'];
    if (!strFields.every(k => rp[k] === undefined || typeof rp[k] === 'string')) return false;
    if (rp.entryChapter !== undefined && (!Number.isSafeInteger(rp.entryChapter) || rp.entryChapter < -1)) return false;
    if (rp.alternate_greetings !== undefined && (!Array.isArray(rp.alternate_greetings) || !rp.alternate_greetings.every(x => typeof x === 'string'))) return false;
    if (rp.tags !== undefined && (!Array.isArray(rp.tags) || !rp.tags.every(x => typeof x === 'string'))) return false;
    const validLore = list => Array.isArray(list) && list.every(e =>
        e && typeof e === 'object'
        && typeof e.name === 'string' && typeof e.content === 'string'
        && Array.isArray(e.keys) && e.keys.every(k => typeof k === 'string')
        && (e.constant === undefined || typeof e.constant === 'boolean')
        && (e.enabled === undefined || typeof e.enabled === 'boolean')
        && (e.stageChar === undefined || typeof e.stageChar === 'string')
        && (e.stageStart === undefined || Number.isSafeInteger(e.stageStart))
        && (e.stageEnd === undefined || Number.isSafeInteger(e.stageEnd))
    );
    if (rp.lorebook !== undefined && !validLore(rp.lorebook)) return false;
    const validNamedList = list => Array.isArray(list) && list.every(c =>
        c && typeof c === 'object' && typeof c.name === 'string'
        && Array.isArray(c.aliases) && c.aliases.every(a => typeof a === 'string')
        && (c.selected === undefined || typeof c.selected === 'boolean')
    );
    if (rp.extractedChars !== undefined && !validNamedList(rp.extractedChars)) return false;
    if (rp.extractedPlaces !== undefined && !validNamedList(rp.extractedPlaces)) return false;
    if (rp.realism !== undefined && (!rp.realism || typeof rp.realism !== 'object' || Array.isArray(rp.realism)
        || !['antiCliché', 'antiYesMan', 'hardCost'].every(k => rp.realism[k] === undefined || typeof rp.realism[k] === 'boolean'))) return false;
    if (rp.versions !== undefined && (!Array.isArray(rp.versions) || !rp.versions.every(v =>
        v && typeof v === 'object' && typeof v.id === 'string' && typeof v.label === 'string'
        && Number.isFinite(v.createdAt) && v.data && typeof v.data === 'object'
        && (v.data.lorebook === undefined || validLore(v.data.lorebook))
    ))) return false;
    return true;
}

function parseJsonBlock(raw) {
    const cleaned = String(raw || '').trim().replace(/^```(?:json)?\s*\n?/i, '').replace(/\n?```\s*$/i, '').trim();
    try { return JSON.parse(cleaned); } catch { /* fallthrough */ }
    const startObj = cleaned.indexOf('{');
    const startArr = cleaned.indexOf('[');
    const isArr = startArr !== -1 && (startObj === -1 || startArr < startObj);
    const start = isArr ? startArr : startObj;
    const end = cleaned.lastIndexOf(isArr ? ']' : '}');
    if (start !== -1 && end > start) {
        try { return JSON.parse(cleaned.slice(start, end + 1)); } catch { /* fallthrough */ }
    }
    throw new Error('模型未返回有效 JSON，请重试或更换模型');
}

function readBackup(json) {
    let data;
    try { data = JSON.parse(json); }
    catch { throw new Error('JSON 文件无法解析，请选择完整项目备份'); }
    const p = data?.project;
    const strings = (obj, fields) => fields.every(k => typeof obj?.[k] === 'string');
    if (data?.format !== DB_NAME || data.version !== 1) throw new Error('无法识别备份格式或版本');
    if (!strings(p, ['id', 'title', 'source', 'bible', 'style', 'outline'])
        || !Number.isSafeInteger(p.chunkChars) || p.chunkChars <= 0
        || !Number.isFinite(p.createdAt) || !Number.isFinite(p.updatedAt)
        || (p.draft !== undefined && typeof p.draft !== 'string')
        || !isValidRp(p.rp)
        || !Array.isArray(p.summaries) || !Array.isArray(p.continuations)
        || !p.summaries.every(x => x === null || strings(x, ['title', 'text']))
        || !p.continuations.every(c => strings(c, ['id', 'title', 'text', 'summary', 'direction'])
            && Number.isFinite(c.createdAt) && (c.stale === undefined || typeof c.stale === 'boolean'))) {
        throw new Error('备份数据不完整，未导入');
    }
    // 仅恢复项目字段，不导入任何宿主设置。
    const { title, source, chunkChars, summaries, bible, style, outline, continuations, createdAt, draft, rp } = p;
    const restored = { id: uid(), title: title + '（恢复）', source, chunkChars, summaries, bible, style,
        outline, continuations, createdAt, updatedAt: Date.now(), draft: draft ?? '' };
    if (rp !== undefined) restored.rp = rp;
    return restored;
}

function backupProject(p) {
    const json = JSON.stringify({ format: DB_NAME, version: 1, project: p });
    download(p.title + '_项目.json', json, 'application/json');
}

// ---------------------------------------------------------------- text segmentation

const CHAPTER_RE = /^[ \t　]*(第[0-9零一二三四五六七八九十百千万两〇]+[章回节卷集部篇][^\n]{0,50}|序章[^\n]{0,30}|楔子[^\n]{0,30}|引子[^\n]{0,30}|尾声[^\n]{0,30}|番外[^\n]{0,30}|Chapter\s*\d+[^\n]{0,50})[ \t]*$/gmi;
const NUM_CHAPTER_RE = /^[ \t]*(\d{1,4}[-—–－.、:：]\s*\S[^\n]{0,60})[ \t]*$/gm;

function isLikelyProseSentence(title) {
    // 排除正文里恰好以“第一卷/第一章”开头的普通叙述句子（带逗号且以句号结尾）
    return /[，,]/.test(title) && /[。]$/.test(title) && title.length > 16;
}

function splitChapters(text) {
    const stdMarks = [];
    let m;
    CHAPTER_RE.lastIndex = 0;
    while ((m = CHAPTER_RE.exec(text))) {
        const title = m[1].trim();
        if (!isLikelyProseSentence(title)) stdMarks.push({ index: m.index, title });
    }
    const numMarks = [];
    NUM_CHAPTER_RE.lastIndex = 0;
    while ((m = NUM_CHAPTER_RE.exec(text))) {
        const title = m[1].trim();
        if (!isLikelyProseSentence(title)) numMarks.push({ index: m.index, title });
    }
    const marks = (numMarks.length >= 3 && (stdMarks.length < 3 || numMarks.length > stdMarks.length * 2))
        ? numMarks
        : stdMarks;
    if (!marks.length) return [{ title: '全文', start: 0, end: text.length }];

    const chapters = [];
    if (marks[0].index > 200) chapters.push({ title: '开篇', start: 0, end: marks[0].index });
    marks.forEach((mk, i) => {
        chapters.push({ title: mk.title, start: mk.index, end: i + 1 < marks.length ? marks[i + 1].index : text.length });
    });
    return chapters;
}

/** 把章节打包成不超过 maxChars 的段；超长章节按长度硬切。 */
function buildChunks(text, maxChars, chapters = splitChapters(text)) {
    if (!Number.isSafeInteger(maxChars) || maxChars < 1) throw new Error('分段长度无效');
    const chunks = [];
    let cur = null;
    const flush = () => { if (cur) { chunks.push(cur); cur = null; } };

    for (const ch of chapters) {
        const len = ch.end - ch.start;
        if (len > maxChars) {
            flush();
            for (let s = ch.start, part = 1; s < ch.end; s += maxChars, part++) {
                chunks.push({ start: s, end: Math.min(s + maxChars, ch.end), title: `${ch.title}（${part}）` });
            }
            continue;
        }
        if (cur && cur.end - cur.start + len > maxChars) flush();
        if (!cur) cur = { start: ch.start, end: ch.end, first: ch.title, last: ch.title };
        else { cur.end = ch.end; cur.last = ch.title; }
    }
    flush();
    return chunks.map(c => ({
        start: c.start,
        end: c.end,
        title: c.title || (c.first === c.last ? c.first : `${c.first} ~ ${c.last}`),
    }));
}

const MIN_CHUNK_CHARS = 2000;

function recommendSummaryParams(chunkChars) {
    const summaryLength = Math.min(2500, Math.max(400, Math.round((Math.sqrt(chunkChars) * 4) / 50) * 50));
    const utilityResponseTokens = Math.min(8192, Math.max(1536, Math.ceil((summaryLength * 3) / 256) * 256));
    return { summaryLength, utilityResponseTokens };
}

function syncSummaryParams(chunkChars) {
    const s = settings();
    const { summaryLength, utilityResponseTokens } = recommendSummaryParams(chunkChars);
    s.summaryLength = summaryLength;
    s.utilityResponseTokens = utilityResponseTokens;
    fillSettingsUI();
    saveSettings();
}

function calcChunkCharsForCount(p, targetCount) {
    if (!Number.isSafeInteger(targetCount) || targetCount < 1) throw new Error('目标段数无效');
    const text = p?.source || '';
    if (!text.length) return settings().chunkChars;
    const { chapters } = sourceIndex(p);
    const maxLen = Math.max(MIN_CHUNK_CHARS, text.length);
    if (targetCount === 1) return maxLen;
    let lo = Math.max(MIN_CHUNK_CHARS, Math.ceil(text.length / targetCount));
    let hi = maxLen;
    if (buildChunks(text, lo, chapters).length <= targetCount) {
        return Math.min(maxLen, Math.ceil(lo / 1000) * 1000);
    }
    while (lo < hi) {
        const mid = Math.floor((lo + hi) / 2);
        if (buildChunks(text, mid, chapters).length <= targetCount) hi = mid;
        else lo = mid + 1;
    }
    const rounded = Math.min(maxLen, Math.ceil(lo / 1000) * 1000);
    return buildChunks(text, rounded, chapters).length <= targetCount ? rounded : lo;
}

// ---------------------------------------------------------------- generation

let abortFlag = false;
let busy = false;

function isObjectStyleGenerateRaw(fn) {
    // 新版 ST: generateRaw({ prompt, systemPrompt, responseLength, ... })
    // 旧版 ST: generateRaw(prompt, api, instructOverride, quietToLoud, systemPrompt, responseLength)
    const src = Function.prototype.toString.call(fn);
    return /^\s*(?:async\s+)?(?:function\s*)?(?:[\w$]+\s*)?\(\s*\{/.test(src);
}

let modelPending = false;
let activeAbort = null;

function normalizeChatEndpoint(rawUrl) {
    const u = String(rawUrl || '').trim().replace(/\/+$/, '');
    if (!u) throw new Error('请先在 API 设置中填写独立 API 地址');
    if (/\/chat\/completions$/i.test(u)) return u;
    if (/\/v1(?:beta\/openai)?$/i.test(u) || /\/api\/v\d+$/i.test(u)) return `${u}/chat/completions`;
    return `${u}/v1/chat/completions`;
}

function normalizeModelsEndpoint(rawUrl) {
    return normalizeChatEndpoint(rawUrl).replace(/\/chat\/completions$/i, '/models');
}

function listSTProfiles() {
    const profiles = ctx().extensionSettings?.connectionManager?.profiles;
    return Array.isArray(profiles) ? profiles : [];
}

function extractModelText(data) {
    if (typeof data === 'string') return data.trim();
    if (typeof data?.content === 'string') return data.content.trim();
    const msg = data?.choices?.[0]?.message?.content ?? data?.choices?.[0]?.text;
    if (typeof msg === 'string') return msg.trim();
    if (Array.isArray(msg)) return msg.map(p => (typeof p === 'string' ? p : p?.text || '')).join('').trim();
    return '';
}

async function callCustomApi(prompt, { system = '', responseLength, signal } = {}) {
    const s = settings();
    const endpoint = normalizeChatEndpoint(s.customApiUrl);
    const model = String(s.customApiModel || '').trim();
    if (!model) throw new Error('请先在 API 设置中填写独立 API 模型名称');
    const headers = { 'Content-Type': 'application/json' };
    if (s.customApiKey) headers.Authorization = `Bearer ${s.customApiKey}`;
    const messages = [];
    if (system) messages.push({ role: 'system', content: system });
    messages.push({ role: 'user', content: prompt });
    const body = { model, messages, temperature: s.customApiTemp, stream: false };
    if (Number.isSafeInteger(responseLength) && responseLength > 0) body.max_tokens = responseLength;
    let res;
    try {
        res = await fetch(endpoint, { method: 'POST', headers, body: JSON.stringify(body), signal });
    } catch (e) {
        if (e?.name === 'AbortError' || abortFlag) throw new Error('已中止');
        throw new Error(`独立 API 请求失败（${e.message || '网络或跨域 CORS 被拒，可改用“酒馆连接配置”模式'}）`);
    }
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* non-json error */ }
    if (!res.ok) {
        const msg = json?.error?.message || json?.message || text.slice(0, 200) || `HTTP ${res.status}`;
        throw new Error(`独立 API 错误 (${res.status})：${msg}`);
    }
    const out = extractModelText(json ?? text);
    if (!out) throw new Error('独立 API 返回为空，请检查模型名称或是否被过滤');
    return out;
}

async function callProfileApi(prompt, { system = '', responseLength, signal } = {}) {
    const s = settings();
    const svc = ctx().ConnectionManagerRequestService;
    if (!svc || typeof svc.sendRequest !== 'function') {
        throw new Error('当前 SillyTavern 版本不支持 ConnectionManagerRequestService，请改用“独立 OpenAI 兼容 API”或升级酒馆');
    }
    if (!s.apiProfileId) throw new Error('请先在 API 设置中选择一个酒馆 API 连接配置');
    const messages = [];
    if (system) messages.push({ role: 'system', content: system });
    messages.push({ role: 'user', content: prompt });
    const res = await svc.sendRequest(s.apiProfileId, messages, responseLength || 2048, {
        stream: false,
        signal,
        extractData: true,
        includePreset: false,
        includeInstruct: false,
    });
    const out = extractModelText(res);
    if (!out) throw new Error('所选连接配置返回为空，请检查配置是否可用');
    return out;
}

async function callModel(prompt, { system = '', responseLength } = {}) {
    if (abortFlag) throw new Error('已中止');
    const s = settings();
    modelPending = true;
    activeAbort = new AbortController();
    try {
        if (s.apiMode === 'custom') {
            return await callCustomApi(prompt, { system, responseLength, signal: activeAbort.signal });
        }
        if (s.apiMode === 'profile') {
            return await callProfileApi(prompt, { system, responseLength, signal: activeAbort.signal });
        }
        const { generateRaw, generateRawData } = ctx();
        if (typeof generateRaw !== 'function') throw new Error('当前 SillyTavern 版本没有 generateRaw，请升级');
        // 新版宿主还提供 generateRawData，包装或绑定后的函数无法可靠地检查形参。
        const objectMode = typeof generateRawData === 'function' || isObjectStyleGenerateRaw(generateRaw);
        const raw = objectMode
            ? await generateRaw({ prompt, systemPrompt: system, responseLength })
            : await generateRaw(prompt, null, false, false, system, responseLength);
        const out = String(raw ?? '').trim();
        if (!out) throw new Error('模型返回为空，请检查 API 连接或是否被过滤');
        return out;
    } finally {
        activeAbort = null;
        modelPending = false;
        if (abortFlag) throw new Error('已中止');
    }
}

function stopAll() {
    if (!busy || abortFlag) return;
    abortFlag = true;
    setProgress('正在停止，等待当前请求结束…');
    if (activeAbort) {
        try { activeAbort.abort(); } catch { /* ignore */ }
    }
    if (modelPending && settings().apiMode === 'st') {
        try { ctx().stopGeneration?.(); } catch { /* 旧版宿主可能不支持取消 */ }
    }
}

async function runTask(label, fn) {
    if (busy || switching) return notify('warning', '已有任务在运行');
    busy = true;
    abortFlag = false;
    setBusyUI(true, label);
    try {
        await flushEdits();
        await fn();
    } catch (e) {
        notify(e.message === '已中止' ? 'info' : 'error', `${label}：${e.message}`);
    } finally {
        busy = false;
        abortFlag = false;
        setBusyUI(false);
    }
}

// ---------------------------------------------------------------- core features

let current = null; // 当前打开的项目

let indexCache;
function sourceIndex(p) {
    if (indexCache?.source !== p.source) {
        indexCache = { source: p.source, chapters: splitChapters(p.source), count: countChars(p.source) };
    }
    return indexCache;
}

function getChunks(p) {
    const index = sourceIndex(p);
    const size = p.chunkChars || settings().chunkChars;
    if (index.size !== size) {
        index.chunks = buildChunks(p.source, size, index.chapters);
        index.size = size;
    }
    return index.chunks;
}

function replaceSource(p, text, append) {
    const before = append ? getChunks(p) : [];
    p.source = append ? p.source + '\n\n' + text : text;
    const after = getChunks(p);
    let keep = 0;
    while (keep < before.length && before[keep].start === after[keep]?.start
        && before[keep].end === after[keep].end) keep++;
    p.summaries.length = Math.min(keep, p.summaries.length);
}

async function applyChunkChars(nextChars, { updateDefault = false } = {}) {
    if (!Number.isSafeInteger(nextChars) || nextChars < MIN_CHUNK_CHARS) {
        return notify('warning', `每段字数至少 ${MIN_CHUNK_CHARS} 字`);
    }
    if (!current) {
        if (updateDefault) {
            settings().chunkChars = nextChars;
            syncSummaryParams(nextChars);
        }
        renderChunkControls();
        return;
    }
    if (current.chunkChars !== nextChars && current.summaries.some(x => x?.text)) {
        if (!(await confirmPopup('修改分段会清空当前项目已有分段摘要，确定继续吗？'))) {
            renderChunkControls();
            return;
        }
        current.summaries = [];
    }
    current.chunkChars = nextChars;
    if (updateDefault) settings().chunkChars = nextChars;
    syncSummaryParams(nextChars);
    renderSummaries();
    await saveNow();
}

async function summarizeOriginal() {
    const p = current;
    if (!p?.source) return notify('warning', '请先导入原文');
    const s = settings();
    await runTask('分段摘要', async () => {
        const chunks = getChunks(p);
        let done = p.summaries.filter(x => x?.text).length;
        for (let i = 0; i < chunks.length; i++) {
            if (p.summaries[i]?.text) continue;
            setProgress(`分段摘要 ${i + 1}/${chunks.length}：${chunks[i].title}`);
            const text = p.source.slice(chunks[i].start, chunks[i].end);
            const sum = await callModel(PROMPTS.chunkSummary(p.title, text, s.summaryLength), {
                responseLength: s.utilityResponseTokens,
            });
            p.summaries[i] = { title: chunks[i].title, text: sum };
            $('#nc_summaries .nc_item_block').eq(i).replaceWith(summaryRow(chunks[i], i));
            $('#nc_sum_progress').text(`（${++done}/${chunks.length}）`);
            await saveNow();
        }
        notify('success', `分段摘要完成，共 ${chunks.length} 段`);
    });
}

/** 摘要太多时分层压缩，直到总长度落进 limit。 */
async function compressToLimit(title, items, limit) {
    if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('档案输入上限无效');
    let level = items.map(x => `【${x.title}】\n${x.text}`);
    for (let round = 1; level.join('\n\n').length > limit; round++) {
        const previous = level.join('\n\n').length;
        const groups = [];
        let group = '';
        for (let item of level) {
            if (group && group.length + 2 + item.length > limit) {
                groups.push(group);
                group = '';
            }
            while (item.length > limit) {
                groups.push(item.slice(0, limit));
                item = item.slice(limit);
            }
            group = group ? group + '\n\n' + item : item;
        }
        if (group) groups.push(group);
        const next = [];
        for (const [i, text] of groups.entries()) {
            setProgress(`压缩摘要 第${round}轮 ${i + 1}/${groups.length}`);
            const out = await callModel(PROMPTS.compressSummaries(title, text), {
                responseLength: settings().utilityResponseTokens,
            });
            next.push(`【第${i + 1}阶段】\n${out}`);
        }
        level = next;
        if (level.join('\n\n').length >= previous || (round >= 10 && level.join('\n\n').length > limit)) {
            throw new Error('摘要压缩未达到上限，请缩短摘要或提高档案输入上限');
        }
    }
    return level.join('\n\n');
}

async function buildBible() {
    const p = current;
    if (!p) return notify('warning', '请先导入原文');
    const sums = p.summaries.filter(x => x?.text);
    if (!sums.length) return notify('warning', '请先做分段摘要');
    const total = getChunks(p).length;
    if (sums.length < total) {
        const ok = await confirmPopup(`摘要只完成了 ${sums.length}/${total} 段，确定用现有摘要生成档案吗？`);
        if (!ok || p !== current) return;
    }
    await runTask('生成故事档案', async () => {
        const merged = await compressToLimit(p.title, sums, settings().bibleInputChars);
        setProgress('生成故事档案…');
        p.bible = await callModel(PROMPTS.bible(p.title, merged), { responseLength: Math.min(8192, settings().utilityResponseTokens * 2) });
        $('#nc_bible').val(p.bible);
        await saveNow();
        notify('success', '故事档案已生成，可手动修改');
    });
}

async function analyzeStyle() {
    const p = current;
    if (!p?.source) return notify('warning', '请先导入原文');
    await runTask('分析文风', async () => {
        setProgress('分析文风…');
        // 取开头一段 + 结尾一段，兼顾作者早期和后期的写法
        const len = p.source.length;
        const sample = len <= 12000
            ? p.source
            : p.source.slice(Math.floor(len * 0.1), Math.floor(len * 0.1) + 5000) + '\n……\n' + tailText(p.source, 7000);
        p.style = await callModel(PROMPTS.style(p.title, sample), { responseLength: settings().utilityResponseTokens });
        $('#nc_style').val(p.style);
        await saveNow();
        notify('success', '文风分析完成');
    });
}

function fullText(p) {
    const cont = p.continuations.map(c => c.text).join('\n\n');
    return cont ? `${p.source}\n\n${cont}` : p.source;
}

function recentText(p, n) {
    let result = '';
    for (let i = p.continuations.length - 1; i >= 0 && result.length < n; i--) {
        result = p.continuations[i].text.slice(-n) + (result ? '\n\n' + result : '');
    }
    if (result.length < n) result = p.source.slice(-n) + (result ? '\n\n' + result : '');
    return tailText(result, n);
}

function recentSummaries(p, budget) {
    if (!budget) return '';
    const items = [
        ...p.summaries.filter(x => x?.text).map(x => `【原文·${x.title}】${x.text}`),
        ...p.continuations.filter(c => c.summary && !c.stale).map(c => `【续写·${c.title}】${c.summary}`),
    ];
    const picked = [];
    let used = 0;
    for (let i = items.length - 1; i >= 0; i--) {
        if (used + items[i].length + picked.length > budget) {
            if (!picked.length) picked.push(items[i].slice(0, budget));
            break;
        }
        picked.unshift(items[i]);
        used += items[i].length;
    }
    return picked.join('\n');
}

function buildContinuationPrompt(p, direction) {
    const s = settings();
    const parts = [`【作品】《${p.title}》`];
    if (p.style) parts.push(`【文风说明】\n${p.style}`);
    if (p.bible) parts.push(`【故事档案】\n${p.bible}`);
    const sums = recentSummaries(p, s.summaryBudgetChars);
    if (sums) parts.push(`【前情摘要】\n${sums}`);
    if (p.outline) parts.push(`【后续大纲】\n${p.outline}`);
    parts.push(`【最近正文】\n${recentText(p, s.recentTextChars)}`);
    parts.push(`【本章要求】
${direction ? direction + '\n' : ''}请紧接最近正文，续写下一章，约 ${s.targetChapterLength} 字。第一行写章节标题（格式：第X章 标题，章节序号接着上一章），之后是正文。`);
    return parts.join('\n\n');
}

function chapterTitle(line) {
    const clean = line.trim().replace(/^#+\s*/, '');
    CHAPTER_RE.lastIndex = 0;
    return CHAPTER_RE.test(clean) || /^续写第\d+章/.test(clean) ? clean : '';
}

function parseChapter(raw, number) {
    const text = raw.replace(/^```\w*\n?|```$/g, '').trim();
    const title = text.includes('\n') && chapterTitle(text.split('\n', 1)[0]);
    if (title) return { title, text: text.replace(/^#+\s*/, '') };
    return { title: `续写第${number}章`, text: `续写第${number}章\n\n${text}` };
}

async function continueChapter({ replaceIndex = null } = {}) {
    const p = current;
    if (!p?.source) return notify('warning', '请先导入原文');
    const direction = $('#nc_direction').val().trim();
    const s = settings();
    await runTask('续写', async () => {
        const index = replaceIndex ?? p.continuations.length;
        const prompt = buildContinuationPrompt({ ...p, continuations: p.continuations.slice(0, index) }, direction);
        setProgress(replaceIndex !== null ? `重写第 ${index + 1} 章…` : '续写中…');
        const raw = await callModel(prompt, { system: s.systemPrompt, responseLength: s.responseTokens });
        const ch = parseChapter(raw, index + 1);
        const entry = { id: uid(), ...ch, summary: '', direction, createdAt: Date.now() };
        p.continuations[index] = entry;
        p.draft = '';
        $('#nc_direction').val('');
        renderContinuations(index);
        renderStats();
        await saveNow();
        if (abortFlag) return;
        setProgress('正文已保存，正在生成摘要…');
        try {
            entry.summary = await summarizeChapter(entry);
        } catch (e) {
            notify(e.message === '已中止' ? 'info' : 'warning', '正文已保存，可稍后重做摘要。' + e.message);
            return;
        }
        updateSummaryUI(index);
        await saveNow();
        notify('success', `已完成：${ch.title}（${countChars(ch.text)} 字）`);
    });
}

function summarizeChapter(c) {
    const s = settings();
    const targetLen = Math.min(400, Math.max(150, Math.round(s.summaryLength / 2)));
    return callModel(PROMPTS.continuationSummary(current.title, c.text, targetLen), {
        responseLength: s.utilityResponseTokens,
    });
}

async function generateOutline() {
    const p = current;
    if (!p?.source) return notify('warning', '请先导入原文');
    const answer = await inputPopup('要规划后续多少章？', '10');
    if (answer == null || answer === false || p !== current) return;
    const n = Number(answer);
    if (!Number.isSafeInteger(n) || n < 1) return notify('warning', '请输入正整数章数');
    await runTask('生成大纲', async () => {
        setProgress('生成后续大纲…');
        const recent = recentSummaries(p, settings().summaryBudgetChars) || recentText(p, 6000);
        const outline = await callModel(PROMPTS.outline(p.title, p.bible, recent, n), {
            responseLength: Math.min(8192, settings().utilityResponseTokens * 2),
        });
        p.outline = outline;
        $('#nc_outline').val(p.outline);
        await saveNow();
        notify('success', '大纲已生成，可以手动修改后再续写');
    });
}

// ---------------------------------------------------------------- RP character card & lorebook

function rpWorldName(p) {
    const base = (p?.rp?.name || p?.title || 'novel').trim().replace(/[\\/:*?"<>|]/g, '_');
    return `${base}_世界书`;
}

function buildCharacterBook(title, entries, bookName = `${title}_世界书`) {
    return {
        name: bookName,
        description: `由《${title}》故事档案自动生成`,
        scan_depth: 4,
        token_budget: 2048,
        recursive_scanning: false,
        extensions: {},
        entries: entries.map((e, idx) => ({
            id: idx,
            keys: Array.isArray(e.keys) ? e.keys.filter(Boolean) : [],
            secondary_keys: [],
            comment: e.name || `条目 ${idx + 1}`,
            content: e.content || '',
            constant: !!e.constant,
            selective: false,
            insertion_order: 100 + idx,
            enabled: e.enabled !== false,
            position: 'before_char',
            use_regex: false,
            extensions: {
                position: 0,
                exclude_recursion: false,
                display_index: idx,
                probability: 100,
                useProbability: true,
                depth: 4,
                selectiveLogic: 0,
                group: '',
                group_override: false,
                group_weight: 100,
                prevent_recursion: false,
                delay_until_recursion: false,
                scan_depth: null,
                match_whole_words: null,
                use_group_scoring: false,
                case_sensitive: null,
                automation_id: '',
                role: 0,
                vectorized: false,
            },
        })),
    };
}

const REALISM_RULES = {
    antiCliché: '【去AI套话】严禁使用“空气仿佛凝固”“嘴角勾起一抹不易察觉的弧度”“眼神晦暗不明”“心中五味杂陈”“时间仿佛静止”“如遭雷击”等陈词滥调与翻译腔；用具体感官细节、克制白描与原生口语表现情绪。',
    antiYesMan: '【拒绝无脑顺从】所有NPC拥有独立立场、信息盲区与戒心：面对陌生或不信任的{{user}}会怀疑、敷衍、套话、讨价还价、冷淡拒绝甚至翻脸；严禁无理由倒贴、秒懂潜台词或强行推进好感。',
    hardCost: '【硬性代价与因果】严格遵守世界观限制与现实代价：伤势、体力、力量消耗与钱财物资有限且不会凭空恢复；时间真实流逝；{{user}}的出格言行会留下目击者与风声，并引发势力或人物的真实连锁反应。',
};

function composePostHistory(rp) {
    const base = (rp.post_history_instructions || '').trim();
    const r = rp.realism || {};
    const extras = Object.entries(REALISM_RULES)
        .filter(([k]) => r[k])
        .map(([, text]) => text)
        .filter(text => !base.includes(text.slice(0, 10)));
    if (!extras.length) return base;
    return [base, `【真实度行为约束】\n${extras.join('\n')}`].filter(Boolean).join('\n\n');
}

function buildCharaCardV2(p) {
    const rp = ensureRp(p);
    const name = (rp.name || p.title || '未命名角色').trim();
    const data = {
        name,
        description: rp.description || '',
        personality: rp.personality || '',
        scenario: rp.scenario || '',
        first_mes: rp.first_mes || '',
        mes_example: rp.mes_example || '',
        creator_notes: rp.creator_notes || `由「太监小说续写」从《${p.title}》生成`,
        system_prompt: rp.system_prompt || '',
        post_history_instructions: composePostHistory(rp),
        alternate_greetings: (rp.alternate_greetings || []).filter(Boolean),
        tags: (rp.tags || []).filter(Boolean),
        creator: '太监小说续写',
        character_version: '1.0',
        extensions: {},
    };
    if (rp.lorebook?.length) {
        const worldName = rpWorldName(p);
        data.character_book = buildCharacterBook(p.title, rp.lorebook, worldName);
        data.extensions.world = worldName;
    }
    return {
        spec: 'chara_card_v2',
        spec_version: '2.0',
        name: data.name,
        description: data.description,
        personality: data.personality,
        scenario: data.scenario,
        first_mes: data.first_mes,
        mes_example: data.mes_example,
        data,
    };
}

function buildStandaloneLorebook(p, entriesList = p.rp?.lorebook || []) {
    const entries = {};
    entriesList.forEach((e, idx) => {
        entries[String(idx)] = {
            uid: idx,
            key: Array.isArray(e.keys) ? e.keys.filter(Boolean) : [],
            keysecondary: [],
            comment: e.name || `条目 ${idx + 1}`,
            content: e.content || '',
            constant: !!e.constant,
            selective: false,
            selectiveLogic: 0,
            addMemo: true,
            order: 100 + idx,
            position: 0,
            disable: e.enabled === false,
            excludeRecursion: false,
            preventRecursion: false,
            delayUntilRecursion: false,
            probability: 100,
            useProbability: true,
            depth: 4,
            group: '',
            groupOverride: false,
            groupWeight: 100,
            scanDepth: null,
            caseSensitive: null,
            matchWholeWords: null,
            useGroupScoring: null,
            automationId: '',
            role: null,
            vectorized: false,
            sticky: 0,
            cooldown: 0,
            delay: 0,
        };
    });
    return { entries };
}

function chapterTitleAt(chapters, pos) {
    let lo = 0, hi = chapters.length - 1, ans = 0;
    while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (chapters[mid].start <= pos) { ans = mid; lo = mid + 1; }
        else hi = mid - 1;
    }
    return chapters[ans]?.title || '';
}

const CHAR_DETAIL_RE = /身穿|穿着|一袭|衣袍|长裙|长袍|礼服|衬衫|外套|斗篷|靴|发簪|耳环|项链|佩剑|长发|短发|黑发|白发|眼眸|眸子|眉眼|容貌|脸庞|面容|身材|娇小|修长|轻笑|冷笑|微笑|皱眉|挑眉|抿唇|眼神|目光|瞥|眨|叹气|抱臂|指尖|抬手|转身|喜欢|爱吃|最爱|习惯|讨厌|平时|总是|[“”「」]/g;

function scoreSnippet(text) {
    CHAR_DETAIL_RE.lastIndex = 0;
    let score = 0;
    while (CHAR_DETAIL_RE.exec(text)) score++;
    return score;
}

function countAliasHits(text, aliases) {
    const clean = aliases.map(s => s.trim()).filter(Boolean);
    if (!text || !clean.length) return 0;
    const re = new RegExp(clean.map(s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), 'g');
    let n = 0;
    while (re.exec(text)) n++;
    return n;
}

const PLACE_DETAIL_RE = /街道|城墙|大门|石阶|屋檐|酒馆|客栈|集市|黑市|宗门|殿|塔|院|灯火|油灯|光线|阴暗|气味|酒香|血腥|潮湿|喧闹|寂静|规矩|禁忌|禁止|守卫|掌柜|管事|银子|金币|灵石|价格|交易|传闻|地盘|势力/g;

function scoreRegex(text, re) {
    re.lastIndex = 0;
    let score = 0;
    while (re.exec(text)) score++;
    return score;
}

function extractStyleCorpus(p) {
    const text = p?.source || '';
    if (!text.length) return '';
    const { chapters } = sourceIndex(p);
    // 切成约 350~550 字的自然段窗口，跨全书抽样评估
    const paras = text.split(/\n+/).map(s => s.trim()).filter(s => s.length >= 15 && !chapterTitle(s));
    const windows = [];
    let pos = 0;
    for (let i = 0; i < paras.length; i++) {
        let block = paras[i];
        let j = i;
        while (block.length < 320 && j + 1 < paras.length && block.length + paras[j + 1].length < 560) {
            block += '\n' + paras[++j];
        }
        const idx = text.indexOf(paras[i], pos);
        if (idx >= 0) pos = idx + paras[i].length;
        if (block.length >= 120) windows.push({ start: Math.max(0, idx), text: block });
        i = j;
    }
    if (!windows.length) return tailText(text, 1200);
    const DIALOGUE_RE = /[“”「」]|说道|冷声|笑道|低声|问道|哼了一声/g;
    const ENV_RE = /光|影|风|雨|夜|灯|月|雾|尘|冷|暖|街|屋|石|木|气味|声音|远方|天空/g;
    const ACTION_RE = /拔|挥|退|闪|撞|抓|握|震|血|痛|骤然|猛地|刹那|一步|转身|抬手|目光/g;
    const pickTop = (label, re, used) => {
        let best = null, bestScore = -1;
        for (const w of windows) {
            if (used.some(u => Math.abs(u.start - w.start) < 1200)) continue;
            const sc = scoreRegex(w.text, re);
            if (sc > bestScore) { bestScore = sc; best = w; }
        }
        if (best) {
            used.push(best);
            const ch = chapterTitleAt(chapters, best.start);
            return `【${label}${ch ? ` · ${ch}` : ''}】\n${best.text}`;
        }
        return '';
    };
    const used = [];
    const samples = [
        pickTop('原生对白示范', DIALOGUE_RE, used),
        pickTop('环境白描示范', ENV_RE, used),
        pickTop('动作张力示范', ACTION_RE, used),
    ].filter(Boolean);
    return `以下为《${p.title}》原作真实段落示范。请严格模仿其句式节奏、用词质感、对话口吻与描写密度，绝不要照抄原剧情：\n\n${samples.join('\n\n')}`;
}

async function buildPlotSummaryLorebook() {
    const p = current;
    if (!p?.source) return notify('warning', '请先导入原文');
    const chunks = getChunks(p);
    const items = [];
    for (let i = 0; i < chunks.length; i++) {
        if (p.summaries[i]?.text) {
            items.push({
                title: p.summaries[i].title || chunks[i].title,
                text: p.summaries[i].text.trim(),
                start: chunks[i].start,
                end: chunks[i].end,
            });
        }
    }
    if (!items.length) return notify('warning', '请先在「② 分析」完成分段摘要，再导入剧情走向');
    const rp = ensureRp(p);
    preserveCurrentVersion(rp);
    // 先清理旧的剧情走向条目，避免重复堆叠
    rp.lorebook = rp.lorebook.filter(e => e.stageChar !== '__plot__');
    const MAX_ENTRY_CHARS = 4500;
    const groups = [];
    let cur = null;
    for (const it of items) {
        const block = `【${it.title}】\n${it.text}`;
        if (cur && cur.text.length + block.length + 2 > MAX_ENTRY_CHARS) {
            groups.push(cur);
            cur = null;
        }
        if (!cur) {
            cur = { firstTitle: it.title, lastTitle: it.title, start: it.start, end: it.end, text: block };
        } else {
            cur.lastTitle = it.title;
            cur.end = it.end;
            cur.text += '\n\n' + block;
        }
    }
    if (cur) groups.push(cur);
    const entries = groups.map((g, i) => {
        const range = g.firstTitle === g.lastTitle ? g.firstTitle : `${g.firstTitle.split('~')[0].trim()} ~ ${g.lastTitle.split('~').pop().trim()}`;
        const name = groups.length === 1
            ? '剧情大致走向·全书脉络'
            : `剧情大致走向·第${i + 1}阶段（${range.slice(0, 28)}）`;
        return {
            name,
            keys: [p.title, '剧情', '主线', '走向', `第${i + 1}阶段`],
            content: g.text,
            constant: true,
            enabled: true,
            stageChar: '__plot__',
            stageStart: g.start,
            stageEnd: g.end,
        };
    });
    mergeLoreEntries(rp, entries);
    syncLorebookStages(p);
    pushRpVersion(rp, `剧情走向(${entries.length}条)`);
    renderRp();
    await saveNow();
    notify('success', `已将 ${items.length} 段摘要整理为 ${entries.length} 条常驻「剧情大致走向」世界书条目`);
}

async function addChapterGreetingToCard() {
    const p = current;
    if (!p?.source) return notify('warning', '请先导入原文');
    const rp = ensureRp(p);
    await runTask('生成章节开场白', async () => {
        const { entryTitle, recent } = buildEntryContext(p, rp.entryChapter);
        setProgress(`生成「${entryTitle || '断更处'}」开场白并嵌入角色卡…`);
        preserveCurrentVersion(rp);
        const s = settings();
        const greeting = await callModel(PROMPTS.rpChapterGreeting({
            title: p.title,
            mode: rp.mode,
            target: rp.target.trim(),
            userRole: rp.userRole.trim(),
            entryTitle,
            bible: p.bible,
            style: p.style,
            recent,
        }), { responseLength: Math.min(4096, Math.max(1536, s.utilityResponseTokens)) });
        if (!rp.first_mes.trim()) {
            rp.first_mes = greeting;
        } else {
            rp.alternate_greetings = [...(rp.alternate_greetings || []), greeting];
        }
        pushRpVersion(rp, `嵌入开场·${(entryTitle || '断更处').slice(0, 12)}`);
        renderRp();
        await saveNow();
        notify('success', `已将「${entryTitle || '断更处'}」嵌入角色卡开场白（共 ${1 + rp.alternate_greetings.length} 个开场节点，导入酒馆后左右滑动即可切换）`);
    });
}

async function buildStyleCorpusEntry() {
    const p = current;
    if (!p?.source) return notify('warning', '请先导入原文');
    const rp = ensureRp(p);
    preserveCurrentVersion(rp);
    const content = extractStyleCorpus(p);
    mergeLoreEntries(rp, [{
        name: '原作笔触示范·真实语料',
        keys: [p.title, '文风', '原作语料'],
        content,
        constant: true,
        enabled: true,
    }]);
    pushRpVersion(rp, '注入原作语料示范');
    renderRp();
    await saveNow();
    notify('success', '已从原文精选真实对白/环境/动作片段，写入常驻世界书条目「原作笔触示范·真实语料」');
}

async function extractRpPlaces() {
    const p = current;
    if (!p?.source) return notify('warning', '请先导入原文');
    const sums = p.summaries.filter(x => x?.text);
    if (!p.bible && !sums.length) {
        return notify('warning', '请先在「② 分析」生成故事档案或分段摘要，AI 才能准确提取地点与势力');
    }
    await runTask('提取地点与势力', async () => {
        setProgress('AI 正在梳理全书核心地点与势力…');
        const s = settings();
        const merged = sums.length ? await compressToLimit(p.title, sums, Math.min(s.bibleInputChars, 20000)) : '';
        const raw = await callModel(PROMPTS.rpExtractPlaces(p.title, p.bible, merged), {
            responseLength: Math.min(4096, Math.max(1536, s.utilityResponseTokens)),
        });
        const parsed = parseJsonBlock(raw);
        const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.places) ? parsed.places : null;
        if (!list?.length) throw new Error('未能解析出地点列表，请重试');
        const rp = ensureRp(p);
        rp.extractedPlaces = list.map(c => {
            const name = String(c?.name || '').trim();
            const rawAliases = Array.isArray(c?.aliases) ? c.aliases : [];
            const aliases = [...new Set([name, ...rawAliases.map(a => String(a || '').trim())].filter(Boolean))];
            return { name, aliases, selected: true };
        }).filter(c => c.name);
        renderRpPlaceChips(rp);
        await saveNow();
        notify('success', `已提取 ${rp.extractedPlaces.length} 个核心地点/势力，可勾选后批量生成风土世界书`);
    });
}

async function scanSelectedPlaces() {
    const p = current;
    if (!p?.source) return notify('warning', '请先导入原文');
    const rp = ensureRp(p);
    const selected = (rp.extractedPlaces || []).filter(c => c.selected && c.aliases?.length);
    if (!selected.length) return notify('warning', '请先提取并勾选至少一个地点或势力');
    const radius = Math.min(800, Math.max(80, Number($('#nc_rp_scan_radius').val()) || 200));
    await runTask(`批量检索 ${selected.length} 个地点`, async () => {
        preserveCurrentVersion(rp);
        const s = settings();
        let added = 0;
        for (let i = 0; i < selected.length; i++) {
            const { name: placeName, aliases } = selected[i];
            const scanned = extractCharacterSnippets(p, aliases, {
                radius, stages: 1, maxCharsPerStage: 10000, scorer: t => scoreRegex(t, PLACE_DETAIL_RE),
            });
            const snippets = scanned.stages[0]?.text;
            if (!snippets) continue;
            setProgress(`地点风土检索 [${i + 1}/${selected.length}] ${placeName}（命中 ${scanned.totalHits} 处）`);
            const content = await callModel(PROMPTS.rpPlaceLore({
                title: p.title,
                placeName,
                aliases,
                snippets,
            }), { responseLength: Math.min(4096, Math.max(1536, s.utilityResponseTokens)) });
            mergeLoreEntries(rp, [{ name: `地点·${placeName}`, keys: aliases, content, constant: false, enabled: true }]);
            added++;
            renderRpLorebook();
            await saveNow();
        }
        if (!added) return notify('warning', '选中地点在原文中均未检索到相关描写');
        pushRpVersion(rp, `地点风土(${added}条)`);
        renderRp();
        await saveNow();
        notify('success', `已生成 ${added} 条地点/势力风土世界书条目`);
    });
}

function extractCharacterSnippets(p, aliases, { radius = 200, stages = 3, maxCharsPerStage = 12000, scorer = scoreSnippet } = {}) {
    const text = p.source || '';
    const { chapters } = sourceIndex(p);
    const cleanAliases = aliases.map(s => s.trim()).filter(Boolean);
    if (!text.length || !cleanAliases.length) return { totalHits: 0, stages: [] };

    const escaped = cleanAliases.map(s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    const re = new RegExp(escaped.join('|'), 'g');
    const allHits = [];
    let m;
    while ((m = re.exec(text))) allHits.push([m.index, m.index + m[0].length]);
    if (!allHits.length) return { totalHits: 0, stages: [] };

    // 按该角色自身首次出场到末次出场的跨度划分阶段，避免中后期才登场的角色前期为空
    const spanStart = Math.max(0, allHits[0][0] - radius);
    const spanEnd = Math.min(text.length, allHits[allHits.length - 1][1] + radius);
    const spanLen = Math.max(1, spanEnd - spanStart);
    const stageNames = stages === 1 ? ['全书汇总'] : stages === 2 ? ['前期', '后期'] : ['前期', '中期', '后期'];
    const stageLen = Math.ceil(spanLen / stages);
    const result = [];

    for (let s = 0; s < stages; s++) {
        const sStart = spanStart + s * stageLen;
        const sEnd = Math.min(spanEnd, sStart + stageLen);
        const stageHits = allHits.filter(([a]) => a >= sStart && a < sEnd);
        if (!stageHits.length) {
            result.push({ label: stageNames[s], hits: 0, segments: 0, text: '', startPos: sStart, endPos: sEnd, chapterRange: '' });
            continue;
        }
        const intervals = [];
        for (const [hStart, hEnd] of stageHits) {
            const a = Math.max(sStart, hStart - radius);
            const b = Math.min(sEnd, hEnd + radius);
            if (intervals.length && a <= intervals[intervals.length - 1][1] + 40) {
                intervals[intervals.length - 1][1] = Math.max(intervals[intervals.length - 1][1], b);
                intervals[intervals.length - 1][2]++;
            } else {
                intervals.push([a, b, 1]);
            }
        }
        const estAvg = intervals.reduce((n, [a, b]) => n + (b - a), 0) / intervals.length;
        const maxCount = Math.max(1, Math.floor(maxCharsPerStage / Math.max(200, estAvg + 30)));
        const picked = [];
        if (intervals.length <= maxCount) {
            picked.push(...intervals);
        } else {
            for (let i = 0; i < maxCount; i++) {
                const lo = Math.floor((i * intervals.length) / maxCount);
                const hi = Math.max(lo + 1, Math.floor(((i + 1) * intervals.length) / maxCount));
                let best = intervals[lo];
                let bestScore = -1;
                for (let j = lo; j < hi; j++) {
                    const it = intervals[j];
                    const sc = scorer(text.slice(it[0], it[1])) * 3 + it[2];
                    if (sc > bestScore) { bestScore = sc; best = it; }
                }
                picked.push(best);
            }
        }
        const parts = [];
        let used = 0;
        for (const [a, b] of picked) {
            const chunk = text.slice(a, b).trim();
            const chTitle = chapterTitleAt(chapters, a);
            const block = `【${chTitle || stageNames[s]}】\n${chunk}`;
            if (used + block.length > maxCharsPerStage && parts.length) break;
            parts.push(block);
            used += block.length + 2;
        }
        const firstCh = shortChapterLabel(chapterTitleAt(chapters, stageHits[0][0]));
        const lastCh = shortChapterLabel(chapterTitleAt(chapters, stageHits[stageHits.length - 1][0]));
        const chapterRange = firstCh && lastCh ? (firstCh === lastCh ? firstCh : `${firstCh}~${lastCh}`) : '';
        result.push({
            label: stageNames[s],
            hits: stageHits.length,
            segments: parts.length,
            text: parts.join('\n\n'),
            startPos: stageHits[0][0],
            endPos: stageHits[stageHits.length - 1][1],
            chapterRange,
        });
    }
    return { totalHits: allHits.length, stages: result };
}

async function fetchExtractedChars(p) {
    const sums = p.summaries.filter(x => x?.text);
    const s = settings();
    let merged = '';
    if (sums.length) {
        merged = await compressToLimit(p.title, sums, Math.min(s.bibleInputChars, 20000));
    } else if (!p.bible && p.source) {
        const len = p.source.length;
        merged = len <= 15000
            ? p.source
            : p.source.slice(0, 5000) + '\n……\n' + p.source.slice(Math.floor(len * 0.45), Math.floor(len * 0.45) + 5000) + '\n……\n' + tailText(p.source, 5000);
    }
    const raw = await callModel(PROMPTS.rpExtractChars(p.title, p.bible, merged), {
        responseLength: Math.min(4096, Math.max(1536, s.utilityResponseTokens)),
    });
    const parsed = parseJsonBlock(raw);
    const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.characters) ? parsed.characters : null;
    if (!list?.length) throw new Error('未能解析出角色列表，请重试');
    return list.map(c => {
        const name = String(c?.name || '').trim();
        const rawAliases = Array.isArray(c?.aliases) ? c.aliases : [];
        const aliases = [...new Set([name, ...rawAliases.map(a => String(a || '').trim())].filter(Boolean))];
        return { name, aliases, selected: true };
    }).filter(c => c.name);
}

async function extractRpCharacters() {
    const p = current;
    if (!p?.source) return notify('warning', '请先导入原文');
    await runTask('提取主要角色', async () => {
        setProgress('AI 正在梳理主要角色与别称…');
        const rp = ensureRp(p);
        rp.extractedChars = await fetchExtractedChars(p);
        renderRpCharChips(rp);
        await saveNow();
        notify('success', `已提取 ${rp.extractedChars.length} 位主要角色及别称，可勾选后批量检索或一键生成纯角色世界书`);
    });
}

function getCharOnlyLoreEntries(p) {
    const list = p?.rp?.lorebook || [];
    return list.filter(e => e.stageChar && e.stageChar !== '__plot__');
}

async function buildCharactersOnlyLorebook() {
    const p = current;
    if (!p?.source) return notify('warning', '请先导入原文');
    const radius = Math.min(800, Math.max(80, Number($('#nc_rp_scan_radius').val()) || 200));
    const stages = Math.min(3, Math.max(1, Number($('#nc_rp_scan_stages').val()) || 3));
    await runTask('生成纯角色世界书', async () => {
        const rp = ensureRp(p);
        preserveCurrentVersion(rp);
        if (!rp.extractedChars?.length) {
            setProgress('AI 正在提取全书主要角色与别称…');
            rp.extractedChars = await fetchExtractedChars(p);
            renderRpCharChips(rp);
            await saveNow();
        }
        const selected = rp.extractedChars.filter(c => c.selected && c.aliases?.length);
        if (!selected.length) throw new Error('请至少勾选一位角色');
        // 只保留角色条目，清掉非角色杂项（旧版本已自动归档）
        rp.lorebook = [];
        renderRpLorebook();
        const { totalAdded, totalHitsAll } = await runCharStageScan(p, selected, { radius, stages, versionPrefix: '纯角色世界书' });
        if (!totalAdded) return notify('warning', '选中角色在原文中均未检索到出场记录');
        notify('success', `纯角色世界书已生成：${selected.length} 位角色（共命中 ${totalHitsAll} 处），${totalAdded} 条角色条目`);
    });
}

async function runCharStageScan(p, charList, { radius, stages, versionPrefix = '' }) {
    const rp = ensureRp(p);
    if (!versionPrefix) preserveCurrentVersion(rp);
    const s = settings();
    let totalAdded = 0;
    let totalHitsAll = 0;
    for (let ci = 0; ci < charList.length; ci++) {
        const { name: mainName, aliases } = charList[ci];
        const scanned = extractCharacterSnippets(p, aliases, { radius, stages });
        totalHitsAll += scanned.totalHits;
        const activeStages = scanned.stages.filter(st => st.text);
        for (let si = 0; si < activeStages.length; si++) {
            const st = activeStages[si];
            setProgress(`角色检索 [${ci + 1}/${charList.length}] ${mainName}·${st.label}（命中 ${st.hits} 处，精华 ${st.segments} 段）`);
            const content = await callModel(PROMPTS.rpCharStage({
                title: p.title,
                mainName,
                aliases,
                stageLabel: st.label,
                snippets: st.text,
            }), { responseLength: Math.min(4096, Math.max(1536, s.utilityResponseTokens)) });
            const entryName = `${mainName}·${st.label}${st.chapterRange ? `（${st.chapterRange}）` : ''}`;
            const keys = [...new Set([...aliases, `${mainName}·${st.label}`, `${mainName}${st.label}`])];
            mergeLoreEntries(rp, [{
                name: entryName,
                keys,
                content,
                constant: false,
                enabled: true,
                stageChar: mainName,
                stageStart: st.startPos,
                stageEnd: st.endPos,
            }]);
            totalAdded++;
            renderRpLorebook();
            await saveNow();
        }
        if (activeStages.length) {
            disableCoarserCharEntries(rp, mainName, aliases);
            syncLorebookStages(p);
        }
    }
    if (totalAdded) {
        const tag = versionPrefix
            ? `${versionPrefix}(${charList.length}人/${totalAdded}条)`
            : (charList.length === 1 ? `角色检索·${charList[0].name}(${totalAdded}期)` : `批量角色检索(${charList.length}人/${totalAdded}条)`);
        pushRpVersion(rp, tag);
        renderRp();
        await saveNow();
    }
    return { totalAdded, totalHitsAll };
}

async function scanCharacterStages() {
    const p = current;
    if (!p?.source) return notify('warning', '请先导入原文');
    const rawNames = $('#nc_rp_scan_names').val().trim() || $('#nc_rp_target').val().trim();
    const aliases = rawNames.split(/[,，、/]/).map(s => s.trim()).filter(Boolean);
    if (!aliases.length) return notify('warning', '请填写角色名，或先点「AI 提取角色与别称」');
    const mainName = aliases[0];
    const radius = Math.min(800, Math.max(80, Number($('#nc_rp_scan_radius').val()) || 200));
    const stages = Math.min(3, Math.max(1, Number($('#nc_rp_scan_stages').val()) || 3));
    if (!countAliasHits(p.source, aliases)) {
        return notify('warning', `原文中未检索到「${aliases.join(' / ')}」，请检查名称或别称`);
    }
    await runTask(`检索角色·${mainName}`, async () => {
        const { totalAdded, totalHitsAll } = await runCharStageScan(p, [{ name: mainName, aliases }], { radius, stages });
        notify('success', `「${mainName}」全书命中 ${totalHitsAll} 处，已生成 ${totalAdded} 条分期世界书条目`);
    });
}

async function scanSelectedCharacters() {
    const p = current;
    if (!p?.source) return notify('warning', '请先导入原文');
    const rp = ensureRp(p);
    const selected = (rp.extractedChars || []).filter(c => c.selected && c.aliases?.length);
    if (!selected.length) return notify('warning', '请先提取并勾选至少一位角色');
    const radius = Math.min(800, Math.max(80, Number($('#nc_rp_scan_radius').val()) || 200));
    const stages = Math.min(3, Math.max(1, Number($('#nc_rp_scan_stages').val()) || 3));
    await runTask(`批量检索 ${selected.length} 位角色`, async () => {
        const { totalAdded, totalHitsAll } = await runCharStageScan(p, selected, { radius, stages });
        if (!totalAdded) return notify('warning', '选中角色在原文中均未检索到出场记录');
        notify('success', `已完成 ${selected.length} 位角色全书检索（共命中 ${totalHitsAll} 处），生成 ${totalAdded} 条分期世界书条目`);
    });
}

function buildEntryContext(p, entryChapter) {
    const s = settings();
    const { chapters } = sourceIndex(p);
    if (Number.isSafeInteger(entryChapter) && entryChapter >= 0 && entryChapter < chapters.length) {
        const ch = chapters[entryChapter];
        const chunks = getChunks(p);
        const priorSums = [];
        for (let i = 0; i < chunks.length; i++) {
            if (chunks[i].end <= ch.end && p.summaries[i]?.text) {
                priorSums.push(`【原文·${p.summaries[i].title}】${p.summaries[i].text}`);
            }
        }
        const budget = Math.min(s.summaryBudgetChars || 4000, 5000);
        const pickedSums = [];
        let used = 0;
        for (let i = priorSums.length - 1; i >= 0; i--) {
            if (used + priorSums[i].length > budget && pickedSums.length) break;
            pickedSums.unshift(priorSums[i]);
            used += priorSums[i].length;
        }
        const winStart = Math.max(0, ch.start - 1200);
        const winEnd = Math.min(p.source.length, Math.max(ch.end, ch.start + 4500));
        const chapterExcerpt = p.source.slice(winStart, Math.min(winEnd, winStart + 6000));
        return {
            entryTitle: ch.title,
            recent: [
                pickedSums.length && `【截至该章的前情摘要】\n${pickedSums.join('\n')}`,
                `【切入章节原文：${ch.title}】\n${chapterExcerpt}`,
            ].filter(Boolean).join('\n\n'),
        };
    }
    const sums = recentSummaries(p, Math.min(s.summaryBudgetChars || 4000, 6000));
    const tail = recentText(p, Math.min(s.recentTextChars, 4000));
    return {
        entryTitle: '',
        recent: [sums && `【前情摘要】\n${sums}`, `【最近正文】\n${tail}`].filter(Boolean).join('\n\n'),
    };
}

async function generateRpCard() {
    const p = current;
    if (!p?.source) return notify('warning', '请先导入原文');
    const rp = ensureRp(p);
    if (rp.mode === 'character' && !rp.target.trim()) {
        return notify('warning', '请填写要制作的角色名');
    }
    await runTask('生成角色卡', async () => {
        setProgress('生成角色卡中…');
        const s = settings();
        preserveCurrentVersion(rp);
        const { entryTitle, recent } = buildEntryContext(p, rp.entryChapter);
        const raw = await callModel(PROMPTS.rpCard({
            title: p.title,
            mode: rp.mode,
            target: rp.target.trim(),
            userRole: rp.userRole.trim(),
            entryTitle,
            bible: p.bible,
            style: p.style,
            recent,
            outline: p.outline,
        }), { responseLength: Math.min(8192, Math.max(3072, s.utilityResponseTokens * 2)) });
        const parsed = parseJsonBlock(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            throw new Error('角色卡 JSON 格式不正确，请重试');
        }
        rp.name = String(parsed.name || (rp.mode === 'character' ? rp.target.trim() : `${p.title}·小说世界`)).trim();
        rp.description = String(parsed.description || '').trim();
        rp.personality = String(parsed.personality || '').trim();
        rp.scenario = String(parsed.scenario || '').trim();
        rp.first_mes = String(parsed.first_mes || '').trim();
        rp.alternate_greetings = Array.isArray(parsed.alternate_greetings)
            ? parsed.alternate_greetings.map(x => String(x || '').trim()).filter(Boolean)
            : [];
        rp.mes_example = String(parsed.mes_example || '').trim();
        rp.system_prompt = String(parsed.system_prompt || p.style || '').trim();
        rp.post_history_instructions = String(parsed.post_history_instructions || '').trim();
        rp.tags = Array.isArray(parsed.tags)
            ? parsed.tags.map(x => String(x || '').trim()).filter(Boolean)
            : ['小说世界', '小说RP', p.title];
        const verLabel = `${rp.mode === 'character' ? rp.name : '整本世界'}${entryTitle ? `·${entryTitle.slice(0, 12)}` : ''}`;
        pushRpVersion(rp, verLabel);
        renderRp();
        await saveNow();
        notify('success', `已生成新版本「${verLabel}」（旧版本已保留在版本列表中）`);
    });
}

function mergeLoreEntries(rp, rawList) {
    if (!Array.isArray(rawList) || !rawList.length) return 0;
    const incoming = rawList.map((e, i) => {
        const item = {
            name: String(e?.name || e?.comment || `补充条目 ${i + 1}`).trim(),
            keys: Array.isArray(e?.keys)
                ? e.keys.map(k => String(k || '').trim()).filter(Boolean)
                : String(e?.keys || '').split(/[,，、]/).map(k => k.trim()).filter(Boolean),
            content: String(e?.content || '').trim(),
            constant: !!e?.constant,
            enabled: e?.enabled !== false,
        };
        if (typeof e?.stageChar === 'string') item.stageChar = e.stageChar;
        if (Number.isSafeInteger(e?.stageStart)) item.stageStart = e.stageStart;
        if (Number.isSafeInteger(e?.stageEnd)) item.stageEnd = e.stageEnd;
        return item;
    }).filter(e => e.content);
    for (const item of incoming) {
        const basePrefix = item.stageChar ? item.name.replace(/（[^）]*）$/, '') : '';
        const idx = rp.lorebook.findIndex(x => x.name === item.name
            || (basePrefix && x.stageChar === item.stageChar && x.name.replace(/（[^）]*）$/, '') === basePrefix));
        if (idx >= 0) rp.lorebook[idx] = item;
        else rp.lorebook.push(item);
    }
    return incoming.length;
}

function disableCoarserCharEntries(rp, mainName, aliases) {
    const aliasSet = new Set([mainName, ...(aliases || [])].filter(Boolean));
    for (const entry of rp.lorebook) {
        if (entry.stageChar === mainName) continue;
        if (entry.name === mainName
            || entry.name === `${mainName}·深度人设`
            || aliasSet.has(entry.name)) {
            entry.enabled = false;
        }
    }
}

function entryPositionForProject(p) {
    const rp = p?.rp;
    const { chapters } = sourceIndex(p);
    if (Number.isSafeInteger(rp?.entryChapter) && rp.entryChapter >= 0 && rp.entryChapter < chapters.length) {
        return chapters[rp.entryChapter].end;
    }
    return (p?.source || '').length;
}

function syncLorebookStages(p) {
    const rp = p?.rp;
    if (!rp?.lorebook?.length) return;
    const entryPos = entryPositionForProject(p);
    const byChar = new Map();
    for (const e of rp.lorebook) {
        if (e.stageChar && Number.isSafeInteger(e.stageStart) && Number.isSafeInteger(e.stageEnd)) {
            if (!byChar.has(e.stageChar)) byChar.set(e.stageChar, []);
            byChar.get(e.stageChar).push(e);
        }
    }
    for (const [key, list] of byChar.entries()) {
        list.sort((a, b) => a.stageStart - b.stageStart);
        if (key === '__plot__') {
            // 剧情走向条目：只启用截至当前切入点（含）之前的阶段，防剧透
            let anyEnabled = false;
            for (const e of list) {
                e.enabled = e.stageStart <= entryPos;
                if (e.enabled) anyEnabled = true;
            }
            if (!anyEnabled && list.length) list[0].enabled = true;
            continue;
        }
        if (list.length <= 1) continue;
        let active = list[0];
        for (const e of list) {
            if (e.stageStart <= entryPos) active = e;
        }
        for (const e of list) {
            e.enabled = (e === active);
        }
    }
}

function shortChapterLabel(title) {
    if (!title) return '';
    const m = title.match(/^(第[0-9零一二三四五六七八九十百千万两〇]+[章回节卷集部篇]|Chapter\s*\d+|序章|楔子|引子|尾声|番外)/i);
    if (m) return m[1];
    const num = title.match(/^(\d{1,4})[-—–－.、:：]/);
    if (num) return `第${num[1]}章`;
    return title.slice(0, 10);
}

async function enhanceRp(kind) {
    const p = current;
    if (!p?.source) return notify('warning', '请先导入原文');
    const rp = ensureRp(p);
    if (!rp.name && !rp.description && !rp.first_mes) {
        return notify('warning', '请先点击「一键生成角色卡」，再进行强化');
    }
    const labels = { style: '文风强化', world: '世界观强化', chars: '角色强化' };
    const label = labels[kind] || '角色卡强化';
    await runTask(label, async () => {
        setProgress(`${label}中…`);
        preserveCurrentVersion(rp);
        const s = settings();
        let prompt;
        if (kind === 'style') {
            const len = p.source.length;
            const sample = len <= 8000
                ? p.source
                : p.source.slice(Math.floor(len * 0.15), Math.floor(len * 0.15) + 3500) + '\n……\n' + tailText(p.source, 4500);
            prompt = PROMPTS.rpEnhanceStyle({ title: p.title, style: p.style, sample, card: rp });
        } else if (kind === 'world') {
            const sums = p.summaries.filter(x => x?.text);
            const merged = sums.length ? await compressToLimit(p.title, sums, Math.min(s.bibleInputChars, 20000)) : '';
            prompt = PROMPTS.rpEnhanceWorld({ title: p.title, bible: p.bible, summaries: merged, card: rp });
        } else {
            const recent = recentText(p, Math.min(s.recentTextChars, 4000));
            prompt = PROMPTS.rpEnhanceChars({ title: p.title, mode: rp.mode, target: rp.target.trim(), bible: p.bible, recent, card: rp });
        }
        const raw = await callModel(prompt, {
            responseLength: Math.min(8192, Math.max(3072, s.utilityResponseTokens * 2)),
        });
        const parsed = parseJsonBlock(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            throw new Error(`${label}未返回有效 JSON，请重试`);
        }
        for (const k of ['description', 'personality', 'scenario', 'first_mes', 'mes_example', 'system_prompt', 'post_history_instructions']) {
            if (typeof parsed[k] === 'string' && parsed[k].trim()) rp[k] = parsed[k].trim();
        }
        const mergedCount = mergeLoreEntries(rp, parsed.extra_lorebook);
        pushRpVersion(rp, label);
        renderRp();
        await saveNow();
        notify('success', `${label}完成${mergedCount ? `，并同步更新 ${mergedCount} 条世界书` : ''}（旧版本已保留）`);
    });
}

async function generateRpLorebook() {
    const p = current;
    if (!p?.source) return notify('warning', '请先导入原文');
    const sums = p.summaries.filter(x => x?.text);
    if (!p.bible && !sums.length) return notify('warning', '请先生成故事档案或分段摘要');
    await runTask('生成世界书', async () => {
        const s = settings();
        const merged = sums.length ? await compressToLimit(p.title, sums, Math.min(s.bibleInputChars, 24000)) : '';
        setProgress('生成配套世界书条目…');
        const raw = await callModel(PROMPTS.rpLorebook(p.title, p.bible, merged), {
            responseLength: Math.min(8192, Math.max(3072, s.utilityResponseTokens * 2)),
        });
        const parsed = parseJsonBlock(raw);
        const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.entries) ? parsed.entries : null;
        if (!list?.length) throw new Error('未解析出有效的世界书条目，请重试');
        const rp = ensureRp(p);
        preserveCurrentVersion(rp);
        rp.lorebook = list.map((e, i) => ({
            name: String(e?.name || e?.comment || `条目 ${i + 1}`).trim(),
            keys: Array.isArray(e?.keys)
                ? e.keys.map(k => String(k || '').trim()).filter(Boolean)
                : String(e?.keys || '').split(/[,，、]/).map(k => k.trim()).filter(Boolean),
            content: String(e?.content || '').trim(),
            constant: !!e?.constant,
            enabled: e?.enabled !== false,
        })).filter(e => e.content);
        pushRpVersion(rp, `世界书(${rp.lorebook.length}条)`);
        renderRp();
        await saveNow();
        notify('success', `已生成 ${rp.lorebook.length} 条世界书条目（旧版本已保留）`);
    });
}

async function refreshSTWorldList() {
    const c = ctx();
    if (typeof c.updateWorldInfoList === 'function') {
        await c.updateWorldInfoList();
        return;
    }
    try {
        const mod = await import('../../../world-info.js');
        await mod.updateWorldInfoList?.();
    } catch { /* 非酒馆标准路径或测试环境忽略 */ }
}

async function importLorebookToST({ fallbackDownload = true, charsOnly = false } = {}) {
    const p = current;
    if (!p) return notify('warning', '请先选择项目');
    const list = charsOnly ? getCharOnlyLoreEntries(p) : (p.rp?.lorebook || []);
    if (!list.length) {
        return notify('warning', charsOnly ? '暂无角色世界书条目，请先点「一键纯角色世界书」或检索角色' : '暂无世界书条目，请先生成或新增');
    }
    const baseTitle = (p.title || 'novel').trim().replace(/[\\/:*?"<>|]/g, '_');
    const name = charsOnly ? `${baseTitle}_角色世界书` : rpWorldName(p);
    const data = buildStandaloneLorebook(p, list);
    try {
        const c = ctx();
        if (typeof c.saveWorldInfo === 'function') {
            await c.saveWorldInfo(name, data, true);
        } else {
            const headers = { 'Content-Type': 'application/json', ...(c.getRequestHeaders?.() || {}) };
            const res = await fetch('/api/worldinfo/edit', {
                method: 'POST',
                headers,
                body: JSON.stringify({ name, data }),
            });
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
        }
        await refreshSTWorldList();
        if (fallbackDownload) notify('success', `世界书「${name}」已导入酒馆（共 ${list.length} 条），可在世界书下拉框中选择`);
        return name;
    } catch (e) {
        if (!fallbackDownload) throw e;
        download(`${name}.json`, JSON.stringify(data, null, 2), 'application/json');
        notify('warning', `世界书直连导入失败（${e.message}），已自动下载 JSON，请在酒馆世界书面板手动导入`);
        return '';
    }
}

async function importCardToST() {
    const p = current;
    if (!p) return notify('warning', '请先选择项目');
    const rp = ensureRp(p);
    if (!rp.name && !rp.description && !rp.first_mes) {
        return notify('warning', '请先生成或填写角色卡内容');
    }
    const card = buildCharaCardV2(p);
    const json = JSON.stringify(card, null, 2);
    const safeName = (card.data.name || p.title || 'character').replace(/[\\/:*?"<>|]/g, '_');
    let worldImported = false;
    if (rp.lorebook?.length) {
        try {
            await importLorebookToST({ fallbackDownload: false });
            worldImported = true;
        } catch { /* 角色卡仍继续导入，下面提示用户 */ }
    }
    try {
        const headers = { ...(ctx().getRequestHeaders?.() || {}) };
        delete headers['Content-Type'];
        delete headers['content-type'];
        const form = new FormData();
        form.append('avatar', new Blob([json], { type: 'application/json' }), `${safeName}.json`);
        form.append('file_type', 'json');
        const res = await fetch('/api/characters/import', { method: 'POST', headers, body: form });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        await ctx().getCharacters?.();
        await refreshSTWorldList();
        const extra = worldImported
            ? `，配套世界书「${rpWorldName(p)}」已自动导入并绑定`
            : rp.lorebook?.length
                ? '（世界书直连导入失败，请点「导出世界书」手动导入）'
                : '';
        notify('success', `角色卡「${card.data.name}」已导入到酒馆角色列表${extra}`);
    } catch (e) {
        download(`${safeName}_角色卡.json`, json, 'application/json');
        notify('warning', `直连导入失败（${e.message}），已自动下载 V2 角色卡 JSON，请在酒馆角色列表手动导入`);
    }
}

// ---------------------------------------------------------------- popups

async function confirmPopup(text) {
    const c = ctx();
    if (c.callGenericPopup && c.POPUP_TYPE) {
        const r = await c.callGenericPopup(esc(text), c.POPUP_TYPE.CONFIRM);
        return !!r;
    }
    return window.confirm(text);
}

async function inputPopup(text, def = '') {
    const c = ctx();
    if (c.callGenericPopup && c.POPUP_TYPE) {
        return await c.callGenericPopup(esc(text), c.POPUP_TYPE.INPUT, def);
    }
    return window.prompt(text, def);
}

async function showTextPopup(title, text) {
    const c = ctx();
    const html = `<h3>${esc(title)}</h3><pre class="nc_pre">${esc(text)}</pre>`;
    if (c.callGenericPopup && c.POPUP_TYPE) {
        await c.callGenericPopup(html, c.POPUP_TYPE.TEXT, '', { wide: true, large: true, allowVerticalScrolling: true });
    } else {
        alert(text);
    }
}

// ---------------------------------------------------------------- UI

const PANEL_HTML = `
<div id="nc_overlay" style="display:none">
  <div id="nc_panel" role="dialog" aria-modal="true" aria-label="小说续写工作台">
    <div class="nc_header">
      <b class="nc_logo"><i class="fa-solid fa-feather-pointed"></i> 太监小说续写</b>
      <select id="nc_project" class="text_pole" aria-label="当前项目"></select>
      <button type="button" class="menu_button" id="nc_tools" aria-controls="nc_actions" aria-expanded="false">项目 <i class="fa-solid fa-chevron-down"></i></button>
      <button type="button" class="menu_button" id="nc_close" aria-label="关闭工作台">关闭</button>
    </div>
    <div id="nc_actions" hidden>
      <div class="menu_button" id="nc_new" title="新建项目（导入 txt）"><i class="fa-solid fa-file-import"></i> 导入</div>
      <div class="menu_button" id="nc_rename"><i class="fa-solid fa-pen"></i> 重命名</div>
      <div class="menu_button" id="nc_open_api"><i class="fa-solid fa-plug"></i> 独立 API</div>
      <div class="menu_button" id="nc_export"><i class="fa-solid fa-download"></i> 续写 TXT</div>
      <div class="menu_button" id="nc_export_full"><i class="fa-solid fa-download"></i> 全文 TXT</div>
      <div class="menu_button" id="nc_backup">备份 JSON</div>
      <div class="menu_button" id="nc_restore">恢复 JSON</div>
      <div class="menu_button" id="nc_delete"><i class="fa-solid fa-trash"></i> 删除项目</div>
      <input type="file" id="nc_file" accept=".txt,text/plain" hidden>
      <input type="file" id="nc_backup_file" accept=".json,application/json" hidden>
    </div>

    <div id="nc_busy" role="status" style="display:none">
      <i class="fa-solid fa-spinner fa-spin"></i> <span id="nc_progress"></span>
      <div class="menu_button" id="nc_stop"><i class="fa-solid fa-stop"></i> 停止</div>
    </div>

    <div class="nc_tabs">
      <div class="nc_tab active" data-tab="source">① 原文</div>
      <div class="nc_tab" data-tab="analysis">② 分析</div>
      <div class="nc_tab" data-tab="write">③ 续写</div>
      <div class="nc_tab" data-tab="rp">④ 角色卡</div>
      <small id="nc_save_status" role="status"></small>
    </div>

    <div class="nc_body">
      <div id="nc_api_panel" class="nc_chunk_bar" hidden>
        <div class="nc_row nc_rp_lore_head">
          <b><i class="fa-solid fa-plug"></i> 插件独立 API 设置（不影响酒馆主聊天）</b>
          <div class="menu_button" id="nc_close_api">收起</div>
        </div>
        <div class="nc_row nc_chunk_custom">
          <select class="text_pole" data-nc-setting="apiMode" aria-label="API 模式">
            <option value="st">跟随酒馆当前 API（默认）</option>
            <option value="profile">使用酒馆「API 连接配置」（推荐·无跨域）</option>
            <option value="custom">独立 OpenAI 兼容 API（直连反代/接口）</option>
          </select>
        </div>
        <div class="nc_api_profile_fields" style="display:none">
          <div class="nc_row nc_chunk_custom">
            <select class="text_pole nc_profile_select" data-nc-setting="apiProfileId" aria-label="酒馆连接配置"></select>
            <div class="menu_button nc_refresh_profiles">刷新配置</div>
          </div>
          <div class="nc_note">直接调用你在酒馆「API 连接配置」里保存的任意配置，不切换当前聊天模型，也走酒馆后端无跨域限制。</div>
        </div>
        <div class="nc_api_custom_fields" style="display:none">
          <input type="text" class="text_pole" data-nc-setting="customApiUrl" placeholder="API 地址（如 http://127.0.0.1:18080 或 https://xxx/v1）">
          <input type="password" class="text_pole" data-nc-setting="customApiKey" placeholder="API Key / 代理密码（不随项目备份导出）" autocomplete="off">
          <div class="nc_row nc_chunk_custom">
            <input type="text" class="text_pole" data-nc-setting="customApiModel" list="nc_custom_models" placeholder="模型名称（如 gemini-2.5-flash / deepseek-chat）">
            <datalist id="nc_custom_models"></datalist>
            <input type="number" class="text_pole nc_api_temp" data-nc-setting="customApiTemp" min="0" max="2" step="0.1" title="温度 (0~2)" aria-label="温度">
            <div class="menu_button nc_fetch_models">拉取模型</div>
          </div>
          <div class="nc_note">支持所有 OpenAI 兼容接口；如遇浏览器跨域 CORS 限制，请改选上方「使用酒馆 API 连接配置」。</div>
        </div>
        <div class="nc_row">
          <div class="menu_button nc_primary nc_test_api"><i class="fa-solid fa-bolt"></i> 测试连接</div>
        </div>
      </div>

      <div class="nc_page" data-page="source">
        <div id="nc_empty">从「项目」导入 TXT 或恢复 JSON 备份，也可以在下面粘贴原文新建。</div>
        <div id="nc_stats" class="nc_note"></div>
        <label>原文结尾预览（续写会从这里接上）</label>
        <pre id="nc_source_tail" class="nc_pre"></pre>
        <details>
          <summary>粘贴 / 替换原文</summary>
          <textarea id="nc_paste" class="text_pole" rows="8" placeholder="在这里粘贴小说原文"></textarea>
          <div class="nc_row">
            <div class="menu_button" id="nc_paste_new">用粘贴内容新建</div>
            <div class="menu_button" id="nc_paste_replace">替换当前项目原文</div>
            <div class="menu_button" id="nc_paste_append">追加到当前原文末尾</div>
          </div>
        </details>
        <label>章节识别结果</label>
        <div id="nc_chapters" class="nc_list"></div>
      </div>

      <div class="nc_page" data-page="analysis" style="display:none">
        <div class="nc_chunk_bar">
          <div class="nc_row nc_chunk_presets">
            <span class="nc_chunk_label">分段预设</span>
            <div class="menu_button nc_preset" data-chunk-chars="20000">2万字</div>
            <div class="menu_button nc_preset" data-chunk-chars="60000">6万字</div>
            <div class="menu_button nc_preset" data-chunk-chars="150000">15万字</div>
            <div class="menu_button nc_preset" data-chunk-chars="300000">30万字</div>
          </div>
          <div class="nc_row nc_chunk_custom">
            <select id="nc_chunk_mode" class="text_pole" aria-label="分段方式">
              <option value="chars">按每段字数</option>
              <option value="count">按目标段数</option>
            </select>
            <input type="number" id="nc_chunk_value" class="text_pole" min="2000" step="1000" aria-label="分段数值">
            <div class="menu_button" id="nc_apply_chunk">应用分段</div>
          </div>
          <div id="nc_chunk_info" class="nc_note"></div>
        </div>
        <div class="nc_row">
          <div class="menu_button" id="nc_do_summary"><i class="fa-solid fa-list-ol"></i> 分段摘要</div>
          <div class="menu_button" id="nc_do_bible"><i class="fa-solid fa-book"></i> 生成故事档案</div>
          <div class="menu_button" id="nc_do_style"><i class="fa-solid fa-pen-nib"></i> 分析文风</div>
          <div class="menu_button" id="nc_clear_summary"><i class="fa-solid fa-eraser"></i> 清空摘要</div>
        </div>
        <div class="nc_note">建议顺序：分段摘要 → 生成故事档案 → 分析文风。分段摘要可以随时停止，再点会从断点继续。档案和文风都能手动改。</div>
        <label>故事档案</label>
        <textarea id="nc_bible" class="text_pole" rows="12" placeholder="人物、设定、主线、未回收伏笔……"></textarea>
        <label>文风说明</label>
        <textarea id="nc_style" class="text_pole" rows="6" placeholder="叙述视角、句式、节奏、口头禅……"></textarea>
        <label>分段摘要 <span id="nc_sum_progress"></span></label>
        <div id="nc_summaries" class="nc_list"></div>
      </div>

      <div class="nc_page" data-page="write" style="display:none">
        <label>后续大纲 / 走向 <small>（可选，写得越具体越不跑偏）</small></label>
        <textarea id="nc_outline" class="text_pole" rows="6" placeholder="例：主角在第X章击败反派后，揭开身世之谜……"></textarea>
        <div class="nc_row">
          <div class="menu_button" id="nc_do_outline"><i class="fa-solid fa-diagram-project"></i> 让 AI 规划大纲</div>
        </div>
        <label>本章要求 <small>（可选，只对下一章生效）</small></label>
        <input id="nc_direction" class="text_pole" placeholder="例：本章写女主回到宗门，与师父对质">
        <div class="nc_row">
          <div class="menu_button nc_primary" id="nc_do_continue"><i class="fa-solid fa-feather"></i> 续写下一章</div>
          <div class="menu_button" id="nc_preview_prompt"><i class="fa-solid fa-eye"></i> 预览提示词</div>
        </div>
        <label>已续写章节 <span id="nc_cont_stats"></span></label>
        <div id="nc_continuations"></div>
      </div>

      <div class="nc_page" data-page="rp" style="display:none">
        <div class="nc_chunk_bar">
          <div class="nc_row nc_chunk_custom">
            <select id="nc_rp_mode" class="text_pole" aria-label="角色卡模式">
              <option value="world">整本小说世界卡（全书整合·活世界）</option>
              <option value="character">指定人物卡（1v1 角色扮演）</option>
            </select>
            <input id="nc_rp_target" class="text_pole" placeholder="人物卡模式填写角色名（如：女主/反派）">
          </div>
          <div class="nc_row nc_chunk_custom">
            <select id="nc_rp_entry_mode" class="text_pole" aria-label="剧情切入点">
              <option value="end">从断更处 / 最新结尾切入</option>
              <option value="chapter">从小说任意指定章节切入</option>
            </select>
            <input type="number" id="nc_rp_chapter_num" class="text_pole" min="1" step="1" placeholder="章节序号" aria-label="切入章节序号" style="display:none">
            <select id="nc_rp_chapter_select" class="text_pole" aria-label="选择切入章节" style="display:none"></select>
            <div class="menu_button" id="nc_rp_add_chapter_greet"><i class="fa-solid fa-bookmark"></i> 嵌入此章开场白</div>
          </div>
          <input id="nc_rp_user_role" class="text_pole" placeholder="你的切入身份/开场要求（可选，如：我作为主角本人接管身体）">
          <div class="nc_row">
            <div class="menu_button nc_primary" id="nc_do_rp_card"><i class="fa-solid fa-id-card"></i> 一键生成角色卡</div>
            <div class="menu_button" id="nc_do_rp_lore"><i class="fa-solid fa-book-atlas"></i> 生成世界书</div>
            <div class="menu_button" id="nc_rp_enhance_style"><i class="fa-solid fa-wand-magic-sparkles"></i> 文风强化</div>
            <div class="menu_button" id="nc_rp_enhance_world"><i class="fa-solid fa-earth-asia"></i> 世界观强化</div>
            <div class="menu_button" id="nc_rp_enhance_chars"><i class="fa-solid fa-users"></i> 角色强化</div>
          </div>
          <div class="nc_row nc_chunk_custom">
            <span class="nc_chunk_label">版本选择</span>
            <select id="nc_rp_version" class="text_pole" aria-label="角色卡版本"></select>
            <div class="menu_button" id="nc_rp_ver_save">存为新版本</div>
            <div class="menu_button" id="nc_rp_ver_del">删此版本</div>
          </div>
          <div class="nc_row">
            <div class="menu_button" id="nc_rp_import"><i class="fa-solid fa-file-import"></i> 导入酒馆</div>
            <div class="menu_button" id="nc_rp_import_lore"><i class="fa-solid fa-book-bookmark"></i> 导入世界书</div>
            <div class="menu_button" id="nc_rp_export_card"><i class="fa-solid fa-download"></i> 导出角色卡</div>
            <div class="menu_button" id="nc_rp_export_lore"><i class="fa-solid fa-download"></i> 导出世界书</div>
          </div>
          <div class="nc_note">每次生成或强化都会自动保留旧版本，可在上方「版本选择」自由切换对比。指定章节切入会自动屏蔽该章之后的剧情防剧透。</div>
        </div>
        <div class="nc_chunk_bar">
          <div class="nc_row nc_chunk_custom">
            <span class="nc_chunk_label">全书角色检索建档</span>
            <div class="menu_button" id="nc_do_rp_extract_chars"><i class="fa-solid fa-user-tag"></i> AI 提取角色与别称</div>
            <div class="menu_button" id="nc_do_rp_scan_batch"><i class="fa-solid fa-layer-group"></i> 批量检索选中角色</div>
            <div class="menu_button nc_primary" id="nc_do_rp_chars_only_lore"><i class="fa-solid fa-address-book"></i> 一键纯角色世界书</div>
          </div>
          <div id="nc_rp_char_chips" class="nc_row nc_char_chips"></div>
          <div class="nc_row nc_chunk_custom">
            <input id="nc_rp_scan_names" class="text_pole" placeholder="单人检索：角色名/别称（逗号分隔，如：林清雪,清雪,师姐）">
          </div>
          <div class="nc_row nc_chunk_custom">
            <select id="nc_rp_scan_stages" class="text_pole" aria-label="分期数">
              <option value="3">分 3 期（前期 / 中期 / 后期）</option>
              <option value="2">分 2 期（前期 / 后期）</option>
              <option value="1">全书汇总（1 条）</option>
            </select>
            <input type="number" id="nc_rp_scan_radius" class="text_pole" min="80" max="800" step="20" value="200" aria-label="前后检索字数" title="每次命中前后截取字数">
            <div class="menu_button" id="nc_do_rp_scan"><i class="fa-solid fa-magnifying-glass"></i> 检索单人分期</div>
          </div>
          <div class="nc_row">
            <div class="menu_button" id="nc_rp_import_chars_lore"><i class="fa-solid fa-book-bookmark"></i> 导入纯角色世界书</div>
            <div class="menu_button" id="nc_rp_export_chars_lore"><i class="fa-solid fa-download"></i> 导出纯角色世界书</div>
          </div>
          <div class="nc_note">「一键纯角色世界书」不生成角色卡和杂项，直接提取全书主要角色并按分期制成纯净的角色世界书（旧版本自动保留，支持直接导入酒馆或单独导出）。</div>
        </div>
        <div class="nc_chunk_bar">
          <div class="nc_row nc_chunk_custom">
            <span class="nc_chunk_label">真实度增强</span>
            <div class="menu_button" id="nc_do_rp_plot_lore"><i class="fa-solid fa-timeline"></i> 导入剧情走向</div>
            <div class="menu_button" id="nc_do_rp_corpus"><i class="fa-solid fa-quote-left"></i> 注入原作语料示范</div>
            <div class="menu_button" id="nc_do_rp_extract_places"><i class="fa-solid fa-map-location-dot"></i> AI 提取地点与势力</div>
            <div class="menu_button" id="nc_do_rp_scan_places"><i class="fa-solid fa-landmark"></i> 批量生成地点风土</div>
          </div>
          <div id="nc_rp_place_chips" class="nc_row nc_char_chips"></div>
          <div class="nc_row">
            <label class="nc_inline_check"><input type="checkbox" class="nc_realism_check" data-realism="antiCliché"> 去AI翻译腔套话</label>
            <label class="nc_inline_check"><input type="checkbox" class="nc_realism_check" data-realism="antiYesMan"> 拒绝无脑顺从</label>
            <label class="nc_inline_check"><input type="checkbox" class="nc_realism_check" data-realism="hardCost"> 硬性代价与因果</label>
          </div>
          <div class="nc_note">勾选的真实度约束会在导入/导出角色卡时自动注入高权重尾注指令（Post-History）；「注入原作语料示范」零消耗从原文精选真实对白/环境/动作原段写入常驻世界书。</div>
        </div>
        <label>角色卡名称</label>
        <input id="nc_rp_name" class="text_pole" placeholder="生成后可编辑">
        <label>核心设定（Description）</label>
        <textarea id="nc_rp_desc" class="text_pole" rows="6" placeholder="人物身份、世界观、力量体系、关系网……"></textarea>
        <label>性格与基调（Personality）</label>
        <textarea id="nc_rp_pers" class="text_pole" rows="3" placeholder="性格特征、说话语气、口头禅……"></textarea>
        <label>当前场景与局势（Scenario）</label>
        <textarea id="nc_rp_scen" class="text_pole" rows="4" placeholder="原作断更处的局势、冲突与未回收伏笔……"></textarea>
        <label>开场白（First Message）</label>
        <textarea id="nc_rp_first" class="text_pole" rows="6" placeholder="紧接原作结尾的 RP 开场白……"></textarea>
        <details>
          <summary>更多角色卡字段（备用开场白 / 对话示例 / 专属系统指令）</summary>
          <div class="nc_rp_extra">
            <label>备用开场白（多条之间用单独一行 === 分隔）</label>
            <textarea id="nc_rp_alts" class="text_pole" rows="5" placeholder="备用开场白 1&#10;===&#10;备用开场白 2"></textarea>
            <label>对话示例（Example Dialogue）</label>
            <textarea id="nc_rp_example" class="text_pole" rows="4" placeholder="<START>&#10;{{user}}: …&#10;{{char}}: …"></textarea>
            <label>专属系统提示词（System Prompt，融入原作风格）</label>
            <textarea id="nc_rp_sys" class="text_pole" rows="5" placeholder="防 OOC 规则、原作人称与文风要求……"></textarea>
            <label>尾注强化指令（Post-History Instructions，高权重防 OOC / 文风锚点）</label>
            <textarea id="nc_rp_phi" class="text_pole" rows="4" placeholder="每次回复前强制检查的文风与防 OOC 锚点……"></textarea>
          </div>
        </details>
        <div class="nc_row nc_rp_lore_head">
          <label>配套世界书 <span id="nc_rp_lore_stats"></span></label>
          <div class="menu_button" id="nc_rp_lore_add"><i class="fa-solid fa-plus"></i> 新增条目</div>
        </div>
        <div id="nc_rp_lore_list" class="nc_list"></div>
      </div>
    </div>
  </div>
</div>`;

const SETTINGS_HTML = `
<div class="nc_settings">
  <div class="inline-drawer">
    <div class="inline-drawer-toggle inline-drawer-header">
      <b>太监小说续写</b>
      <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
    </div>
    <div class="inline-drawer-content">
      <div class="menu_button" id="nc_open_from_settings"><i class="fa-solid fa-feather-pointed"></i> 打开续写工作台</div>
      <small>也可以从输入框左边的魔杖菜单打开。续写使用当前连接的 API 和模型。</small>
      <div class="nc_grid">
        <label>每章目标字数 <input type="number" class="text_pole" data-nc-setting="targetChapterLength" min="500" step="500"></label>
        <label>续写最大回复 token <input type="number" class="text_pole" data-nc-setting="responseTokens" min="256" step="256"></label>
        <label>附带最近正文字数 <input type="number" class="text_pole" data-nc-setting="recentTextChars" min="1000" step="1000"></label>
        <label>附带前情摘要字数 <input type="number" class="text_pole" data-nc-setting="summaryBudgetChars" min="0" step="1000"></label>
        <label>分段摘要每段字数 <input type="number" class="text_pole" data-nc-setting="chunkChars" min="2000" step="1000"></label>
        <label>每段摘要目标字数 <input type="number" class="text_pole" data-nc-setting="summaryLength" min="100" step="50"></label>
        <label>辅助任务最大 token <input type="number" class="text_pole" data-nc-setting="utilityResponseTokens" min="256" step="256"></label>
        <label>档案输入上限字数 <input type="number" class="text_pole" data-nc-setting="bibleInputChars" min="5000" step="5000"></label>
      </div>
      <label>插件 API 来源（可与酒馆主聊天独立）</label>
      <select class="text_pole" data-nc-setting="apiMode">
        <option value="st">跟随酒馆当前 API（默认）</option>
        <option value="profile">使用酒馆「API 连接配置」（不切主聊天）</option>
        <option value="custom">独立 OpenAI 兼容 API</option>
      </select>
      <div class="nc_api_profile_fields" style="display:none">
        <label>选择酒馆连接配置</label>
        <div class="nc_row">
          <select class="text_pole nc_profile_select" data-nc-setting="apiProfileId"></select>
          <div class="menu_button nc_refresh_profiles">刷新配置</div>
        </div>
      </div>
      <div class="nc_api_custom_fields" style="display:none">
        <div class="nc_grid">
          <label>独立 API 地址 <input type="text" class="text_pole" data-nc-setting="customApiUrl" placeholder="http://127.0.0.1:18080/v1"></label>
          <label>API Key / 代理密码 <input type="password" class="text_pole" data-nc-setting="customApiKey" autocomplete="off"></label>
          <label>模型名称 <input type="text" class="text_pole" data-nc-setting="customApiModel" list="nc_custom_models"></label>
          <label>温度 (0~2) <input type="number" class="text_pole" data-nc-setting="customApiTemp" min="0" max="2" step="0.1"></label>
        </div>
        <div class="nc_row">
          <div class="menu_button nc_fetch_models">拉取模型列表</div>
          <div class="menu_button nc_test_api">测试连接</div>
        </div>
      </div>
      <label>续写系统提示词</label>
      <textarea class="text_pole" rows="8" data-nc-setting="systemPrompt"></textarea>
      <div class="menu_button" id="nc_reset_prompt">恢复默认提示词</div>
    </div>
  </div>
</div>`;

let switching = false;

function lockPanel(on) {
    $('#nc_project, #nc_file, #nc_backup_file, #nc_tools, #nc_chunk_mode, #nc_chunk_value, #nc_rp_mode, #nc_rp_entry_mode, #nc_rp_chapter_select, #nc_rp_version, #nc_rp_scan_stages').prop('disabled', on);
    $('#nc_panel textarea, #nc_direction, #nc_rp_target, #nc_rp_user_role, #nc_rp_name, #nc_rp_chapter_num, #nc_rp_scan_names, #nc_rp_scan_radius, .nc_lore_name, .nc_lore_keys').prop('readOnly', on);
    $('#nc_panel .nc_lore_const, #nc_panel .nc_lore_enabled, #nc_panel .nc_char_check, #nc_panel .nc_place_check, #nc_panel .nc_realism_check').prop('disabled', on);
    $('#nc_panel .nc_body .menu_button, #nc_actions .menu_button').toggleClass('disabled', on);
}

function setBusyUI(on, label = '') {
    $('#nc_busy').toggle(on);
    if (on) $('#nc_progress').text(label);
    lockPanel(on);
}

function setProgress(text) {
    $('#nc_progress').text(text);
}

async function changeProject(action) {
    if (busy || switching) return;
    switching = true;
    lockPanel(true);
    try {
        await flushEdits();
        await action();
    } catch (e) {
        $('#nc_project').val(current?.id || '');
        reportError(e);
    } finally {
        switching = false;
        lockPanel(false);
    }
}

async function refresh(id = current?.id) {
    const projects = (await store.all()).sort((a, b) => b.updatedAt - a.updatedAt);
    const target = projects.find(p => p.id === id) || projects[0];
    if (target?.id !== current?.id) {
        current = target ? await store.get(target.id) : null;
        indexCache = null;
        $('#nc_save_status').text('');
        $('#nc_panel .nc_body').scrollTop(0);
    }
    settings().lastProjectId = current?.id ?? null;
    saveSettings();
    const $sel = $('#nc_project').empty();
    if (!projects.length) $sel.append('<option value="">（无项目）</option>');
    for (const p of projects) {
        $sel.append(`<option value="${esc(p.id)}" ${p.id === current?.id ? 'selected' : ''}>${esc(p.title)}</option>`);
    }
    $('#nc_empty').toggle(!current);
    $('#nc_bible').val(current?.bible || '');
    $('#nc_style').val(current?.style || '');
    $('#nc_outline').val(current?.outline || '');
    $('#nc_direction').val(current?.draft || '');
    renderSource();
    renderSummaries();
    renderContinuations();
    renderRp();
}

function renderStats() {
    if (!current) return $('#nc_stats').text('');
    const { count, chapters } = sourceIndex(current);
    $('#nc_stats').text(`原文 ${count.toLocaleString()} 字，识别到 ${chapters.length} 个章节；已续写 ${current.continuations.length} 章。`);
}

function renderSource() {
    const p = current;
    renderStats();
    $('#nc_source_tail').text(tailText(p?.source, 1500));
    if (!p) return $('#nc_chapters').empty();
    const { chapters } = sourceIndex(p);
    const list = chapters.length > 300
        ? [...chapters.slice(0, 100), { title: `…… 省略 ${chapters.length - 200} 章 ……`, start: 0, end: 0 }, ...chapters.slice(-100)]
        : chapters;
    $('#nc_chapters').html(list.map(c =>
        `<div class="nc_item"><span>${esc(c.title)}</span><small>${c.end > c.start ? countChars(p.source.slice(c.start, c.end)) + ' 字' : ''}</small></div>`,
    ).join(''));
}

function summaryRow(chunk, i) {
    const s = current.summaries[i];
    return `<details class="nc_item_block ${s?.text ? 'done' : ''}">
        <summary>${s?.text ? '✓' : '○'} ${i + 1}. ${esc(chunk.title)}</summary>
        ${s ? `<textarea class="text_pole nc_sum_edit" data-index="${i}" rows="5">${esc(s.text)}</textarea>` : '<small>未摘要</small>'}
    </details>`;
}

function renderChunkControls() {
    const s = settings();
    const chars = current?.chunkChars || s.chunkChars;
    const count = current ? getChunks(current).length : 0;
    const mode = $('#nc_chunk_mode').val() || 'chars';
    $('.nc_preset').each(function () {
        $(this).toggleClass('nc_primary', Number(this.dataset.chunkChars) === chars);
    });
    if (mode === 'count') {
        $('#nc_chunk_value').attr({ min: 1, step: 1 }).val(count || 10);
    } else {
        $('#nc_chunk_value').attr({ min: MIN_CHUNK_CHARS, step: 1000 }).val(chars);
    }
    $('#nc_chunk_info').text(current
        ? `当前：每段 ${chars.toLocaleString()} 字，共 ${count} 段（同步摘要约 ${s.summaryLength} 字 / 上限 ${s.utilityResponseTokens} token）`
        : `默认：每段 ${chars.toLocaleString()} 字（摘要约 ${s.summaryLength} 字 / 上限 ${s.utilityResponseTokens} token）`);
}

function renderSummaries() {
    renderChunkControls();
    if (!current) { $('#nc_summaries').empty(); $('#nc_sum_progress').text(''); return; }
    const chunks = getChunks(current);
    const done = current.summaries.filter(x => x?.text).length;
    $('#nc_sum_progress').text(`（${done}/${chunks.length}）`);
    $('#nc_summaries').html(chunks.map(summaryRow).join(''));
}

function summaryStatus(c) {
    return c.stale ? '摘要待更新，暂不引用' : c.summary ? '' : '暂无摘要';
}

function updateSummaryUI(i) {
    const c = current.continuations[i];
    const row = $('#nc_continuations .nc_chapter').eq(i);
    row.find('.nc_summary_status').text(summaryStatus(c));
    row.find('.nc_cont_summary').val(c.summary);
}

function mountEditor(row) {
    if (!row.open || row.querySelector('textarea')) return;
    const i = Number(row.dataset.index);
    const c = current.continuations[i];
    $(row).append(`
        <textarea class="text_pole nc_cont_text" data-index="${i}" rows="16">${esc(c.text)}</textarea>
        <label>本章摘要（用于后续章节的记忆）</label>
        <textarea class="text_pole nc_cont_summary" data-index="${i}" rows="3">${esc(c.summary)}</textarea>
        <div class="nc_row">
          <div class="menu_button nc_regen" data-index="${i}">重写本章</div>
          <div class="menu_button nc_resum" data-index="${i}">重做摘要</div>
          <div class="menu_button nc_del_ch" data-index="${i}">删除</div>
        </div>`);
    if (busy || switching) lockPanel(true);
}

let chapterChars = 0;
function updateChapterCount(total) {
    chapterChars = total;
    const count = current?.continuations.length;
    $('#nc_cont_stats').text(count ? `（${count} 章，${total.toLocaleString()} 字）` : '');
}

function renderContinuations(openIndex = current?.continuations.length - 1) {
    const list = current?.continuations || [];
    const lengths = list.map(c => countChars(c.text));
    updateChapterCount(lengths.reduce((n, length) => n + length, 0));
    $('#nc_continuations').html(list.map((c, i) => `
      <details class="nc_chapter" data-index="${i}" ${i === openIndex ? 'open' : ''}>
        <summary><b>${esc(c.title)}</b> <small>${lengths[i]} 字</small>
          <small class="nc_summary_status">${summaryStatus(c)}</small></summary>
      </details>`).join(''));
    const row = document.querySelector('#nc_continuations details[open]');
    if (row) mountEditor(row);
}

function loreSummaryHtml(e, i) {
    const on = e.enabled !== false;
    return `${on ? '✓ ' : '○ '}${e.constant ? '★ ' : ''}${i + 1}. ${esc(e.name || '未命名条目')}${on ? '' : ' <small>[已停用]</small>'} <small>${esc((e.keys || []).join(' / '))}</small>`;
}

function renderRpLorebook() {
    const list = current?.rp?.lorebook || [];
    const activeCount = list.filter(e => e.enabled !== false).length;
    $('#nc_rp_lore_stats').text(list.length ? `（启用 ${activeCount}/${list.length} 条）` : '（未生成）');
    if (!list.length) {
        $('#nc_rp_lore_list').html('<div class="nc_note">点击「生成世界书」自动拆分人物/设定/伏笔，或点「新增条目」手动添加。</div>');
        return;
    }
    $('#nc_rp_lore_list').html(list.map((e, i) => `
      <details class="nc_item_block ${e.enabled !== false ? 'done' : 'nc_lore_disabled'} nc_lore_item" data-index="${i}">
        <summary>${loreSummaryHtml(e, i)}</summary>
        <div class="nc_lore_editor">
          <div class="nc_row">
            <input class="text_pole nc_lore_name" data-index="${i}" value="${esc(e.name)}" placeholder="条目名称">
            <input class="text_pole nc_lore_keys" data-index="${i}" value="${esc((e.keys || []).join(', '))}" placeholder="触发关键词（逗号分隔）">
          </div>
          <div class="nc_row">
            <label class="nc_inline_check"><input type="checkbox" class="nc_lore_enabled" data-index="${i}" ${e.enabled !== false ? 'checked' : ''}> 启用此条目</label>
            <label class="nc_inline_check"><input type="checkbox" class="nc_lore_const" data-index="${i}" ${e.constant ? 'checked' : ''}> 常驻触发（无需关键词）</label>
          </div>
          <textarea class="text_pole nc_lore_content" data-index="${i}" rows="4">${esc(e.content)}</textarea>
          <div class="nc_row">
            <div class="menu_button nc_lore_del" data-index="${i}">删除条目</div>
          </div>
        </div>
      </details>`).join(''));
    if (busy || switching) lockPanel(true);
}

function renderRpVersions(rp) {
    const $sel = $('#nc_rp_version').empty();
    const list = rp.versions || [];
    if (!list.length) {
        $sel.append('<option value="">（当前未保存历史版本）</option>');
        return;
    }
    list.forEach((v, i) => {
        const time = new Date(v.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
        $sel.append(`<option value="${esc(v.id)}" ${v.id === rp.activeVersionId ? 'selected' : ''}>v${i + 1} · ${esc(v.label)} (${time})</option>`);
    });
}

function renderRpChapters(rp) {
    const chapters = current?.source ? sourceIndex(current).chapters : [];
    const $sel = $('#nc_rp_chapter_select').empty();
    chapters.forEach((c, i) => {
        $sel.append(`<option value="${i}">${i + 1}. ${esc(c.title)}</option>`);
    });
    const useChapter = Number.isSafeInteger(rp.entryChapter) && rp.entryChapter >= 0 && rp.entryChapter < chapters.length;
    $('#nc_rp_entry_mode').val(useChapter ? 'chapter' : 'end');
    $('#nc_rp_chapter_num, #nc_rp_chapter_select').toggle(useChapter && chapters.length > 0);
    if (useChapter) {
        $('#nc_rp_chapter_num').attr('max', chapters.length).val(rp.entryChapter + 1);
        $sel.val(String(rp.entryChapter));
    }
}

function renderRpCharChips(rp) {
    const list = rp.extractedChars || [];
    const $box = $('#nc_rp_char_chips').empty();
    if (!list.length) return;
    const text = current?.source || '';
    $box.html(list.map((c, i) => {
        const hits = countAliasHits(text, c.aliases || [c.name]);
        const aliasTip = (c.aliases || []).join(' / ');
        return `<label class="nc_char_chip ${c.selected ? 'active' : ''}" title="${esc(aliasTip)}">
            <input type="checkbox" class="nc_char_check" data-index="${i}" ${c.selected ? 'checked' : ''}>
            <span>${esc(c.name)}</span>
            <small>${hits}次</small>
        </label>`;
    }).join(''));
    if (busy || switching) lockPanel(true);
}

function renderRpPlaceChips(rp) {
    const list = rp.extractedPlaces || [];
    const $box = $('#nc_rp_place_chips').empty();
    if (!list.length) return;
    const text = current?.source || '';
    $box.html(list.map((c, i) => {
        const hits = countAliasHits(text, c.aliases || [c.name]);
        const aliasTip = (c.aliases || []).join(' / ');
        return `<label class="nc_char_chip ${c.selected ? 'active' : ''}" title="${esc(aliasTip)}">
            <input type="checkbox" class="nc_place_check" data-index="${i}" ${c.selected ? 'checked' : ''}>
            <span>${esc(c.name)}</span>
            <small>${hits}次</small>
        </label>`;
    }).join(''));
    if (busy || switching) lockPanel(true);
}

function renderRpRealism(rp) {
    const r = rp.realism || defaultRp().realism;
    $('.nc_realism_check').each(function () {
        this.checked = !!r[this.dataset.realism];
    });
}

function renderRp() {
    const rp = current?.rp || defaultRp();
    $('#nc_rp_mode').val(rp.mode || 'world');
    $('#nc_rp_target').val(rp.target || '').toggle((rp.mode || 'world') === 'character');
    $('#nc_rp_user_role').val(rp.userRole || '');
    $('#nc_rp_name').val(rp.name || '');
    $('#nc_rp_desc').val(rp.description || '');
    $('#nc_rp_pers').val(rp.personality || '');
    $('#nc_rp_scen').val(rp.scenario || '');
    $('#nc_rp_first').val(rp.first_mes || '');
    $('#nc_rp_alts').val((rp.alternate_greetings || []).join('\n===\n'));
    $('#nc_rp_example').val(rp.mes_example || '');
    $('#nc_rp_sys').val(rp.system_prompt || '');
    $('#nc_rp_phi').val(rp.post_history_instructions || '');
    renderRpChapters(rp);
    renderRpVersions(rp);
    renderRpCharChips(rp);
    renderRpPlaceChips(rp);
    renderRpRealism(rp);
    renderRpLorebook();
}

function fitViewport() {
    const overlay = document.getElementById('nc_overlay');
    const viewport = window.visualViewport;
    overlay.style.setProperty('--nc-height', (viewport?.height ?? window.innerHeight) + 'px');
    overlay.style.setProperty('--nc-top', (viewport?.offsetTop ?? 0) + 'px');
    const header = overlay.querySelector('.nc_header');
    overlay.style.setProperty('--nc-header-height', (header.offsetTop + header.offsetHeight) + 'px');
}

function showActions(open) {
    $('#nc_tools').attr('aria-expanded', String(open));
    $('#nc_actions').prop('hidden', !open);
}

function closePanel() {
    flushEdits().catch(reportError);
    showActions(false);
    $('#nc_overlay').hide();
    window.visualViewport?.removeEventListener('resize', fitViewport);
    window.visualViewport?.removeEventListener('scroll', fitViewport);
    window.removeEventListener('resize', fitViewport);
}

function openPanel() {
    $('#nc_overlay').show();
    fitViewport();
    window.visualViewport?.addEventListener('resize', fitViewport);
    window.visualViewport?.addEventListener('scroll', fitViewport);
    window.addEventListener('resize', fitViewport);
    if (!current) changeProject(() => refresh(settings().lastProjectId));
}

async function createProject(p) {
    await store.put(p, { create: true });
    await refresh(p.id);
    $('#nc_paste').val('');
    notify('success', '项目已导入');
}

function bindEvents() {
    const $doc = $(document);

    $doc.on('click', '#nc_tools', () => showActions($('#nc_actions').prop('hidden')));
    $doc.on('click', '#nc_close', closePanel);
    $doc.on('click', '#nc_overlay', e => {
        if (e.target.id === 'nc_overlay') closePanel();
        else if (!e.target.closest('#nc_tools')) showActions(false);
    });
    $doc.on('click', '#nc_stop', stopAll);

    $doc.on('click', '.nc_tab', function () {
        const tab = $(this).data('tab');
        $('.nc_tab').removeClass('active');
        $(this).addClass('active');
        $('.nc_page').hide();
        $(`.nc_page[data-page="${tab}"]`).show();
        $('#nc_panel .nc_body').scrollTop(0);
    });

    document.getElementById('nc_continuations').addEventListener('toggle', e => {
        if (e.target.matches('.nc_chapter')) mountEditor(e.target);
    }, true);
    window.addEventListener('pagehide', () => flushEdits().catch(reportError));
    document.addEventListener('visibilitychange', () => {
        if (document.hidden) flushEdits().catch(reportError);
    });
    $doc.on('change', '#nc_project', function () {
        const id = this.value;
        changeProject(() => refresh(id));
    });
    $doc.on('click', '#nc_new, #nc_restore', function () {
        if (!busy && !switching) $(this.id === 'nc_new' ? '#nc_file' : '#nc_backup_file').val('').trigger('click');
    });
    $doc.on('change', '#nc_file, #nc_backup_file', function () {
        const file = this.files?.[0];
        if (!file) return;
        changeProject(async () => {
            if (this.id === 'nc_backup_file') {
                const p = readBackup(await file.text());
                await createProject(p);
            } else {
                await createProject(newProject(file.name.replace(/\.txt$/i, ''), await decodeFile(file)));
            }
        });
    });
    $doc.on('click', '#nc_backup', () => {
        if (!current) return notify('warning', '请先选择项目');
        // 即使本地空间不足，仍可将内存里的最新编辑另存为备份。
        backupProject(current);
        flushEdits().catch(reportError);
    });
    $doc.on('click', '#nc_rename', () => changeProject(async () => {
        if (!current) return;
        const name = await inputPopup('新的书名', current.title);
        if (!name || !String(name).trim()) return;
        current.title = String(name).trim();
        await saveNow();
        await refresh();
    }));
    $doc.on('click', '#nc_delete', () => changeProject(async () => {
        if (!current) return;
        if (!(await confirmPopup(`删除项目《${current.title}》？原文、摘要和续写内容都会被删除，无法恢复。`))) return;
        await store.del(current.id);
        current = null;
        indexCache = null;
        await refresh();
    }));

    $doc.on('click', '#nc_export, #nc_export_full', function () {
        if (!current) return;
        const onlyNew = this.id === 'nc_export';
        const text = onlyNew ? current.continuations.map(c => c.text).join('\n\n') : fullText(current);
        download(`${current.title}${onlyNew ? '_续写' : '_完整'}.txt`, text);
    });

    $doc.on('click', '#nc_paste_new, #nc_paste_replace, #nc_paste_append', function () {
        const text = String($('#nc_paste').val() || '').replace(/\r\n?/g, '\n').trim();
        if (!text) return notify('warning', '粘贴框是空的');
        changeProject(async () => {
            if (this.id === 'nc_paste_new') {
                const title = await inputPopup('书名', '未命名小说');
                if (title === false || title == null) return;
                return createProject(newProject(String(title).trim(), text));
            }
            if (!current) return notify('warning', '请先选择项目');
            const append = this.id === 'nc_paste_append';
            if (!append && !(await confirmPopup('替换原文会清空分段摘要，其他档案与续写将保留。继续吗？'))) return;
            replaceSource(current, text, append);
            renderSource();
            renderSummaries();
            await saveNow(true);
            $('#nc_paste').val('');
        });
    });

    $doc.on('input', '#nc_bible, #nc_style, #nc_outline, #nc_direction', function () {
        if (!current) return;
        current[this.id === 'nc_direction' ? 'draft' : this.id.slice(3)] = this.value;
        markDirty();
    });

    $doc.on('input', '.nc_sum_edit', function () {
        const i = Number(this.dataset.index);
        if (!current?.summaries[i]) return;
        current.summaries[i].text = this.value;
        markDirty();
    });
    $doc.on('input', '.nc_cont_text, .nc_cont_summary', function () {
        const i = Number(this.dataset.index);
        const c = current?.continuations[i];
        if (!c) return;
        const row = $(this).closest('details');
        if (this.classList.contains('nc_cont_text')) {
            const length = countChars(this.value);
            updateChapterCount(chapterChars + length - countChars(c.text));
            c.text = this.value;
            c.title = chapterTitle(c.text.split('\n', 1)[0]) || c.title;
            c.stale = !!c.summary;
            row.find('summary b').text(c.title);
            row.find('summary small').first().text(length + ' 字');
        } else {
            c.summary = this.value;
            c.stale = false;
        }
        row.find('.nc_summary_status').text(summaryStatus(c));
        markDirty();
    });

    $doc.on('change', '#nc_chunk_mode', renderChunkControls);
    $doc.on('click', '.nc_preset', function () {
        const chars = Number(this.dataset.chunkChars);
        changeProject(() => applyChunkChars(chars, { updateDefault: true }));
    });
    $doc.on('click', '#nc_apply_chunk', () => changeProject(async () => {
        const mode = $('#nc_chunk_mode').val();
        const value = document.getElementById('nc_chunk_value').valueAsNumber;
        if (mode === 'count') {
            if (!current?.source) return notify('warning', '请先导入原文');
            if (!Number.isSafeInteger(value) || value < 1) return notify('warning', '请输入正整数段数');
            await applyChunkChars(calcChunkCharsForCount(current, value));
        } else {
            await applyChunkChars(value, { updateDefault: true });
        }
    }));

    $doc.on('click', '#nc_do_summary', summarizeOriginal);
    $doc.on('click', '#nc_do_bible', buildBible);
    $doc.on('click', '#nc_do_style', analyzeStyle);
    $doc.on('click', '#nc_do_outline', generateOutline);
    $doc.on('click', '#nc_clear_summary', () => changeProject(async () => {
        if (!current || !(await confirmPopup('清空所有分段摘要？'))) return;
        current.summaries = [];
        renderSummaries();
        await saveNow();
    }));

    $doc.on('click', '#nc_do_continue', () => continueChapter());
    $doc.on('click', '#nc_preview_prompt', () => {
        if (!current) return;
        const prompt = buildContinuationPrompt(current, $('#nc_direction').val().trim());
        showTextPopup(`续写提示词预览（约 ${prompt.length.toLocaleString()} 字）`, `[系统]\n${settings().systemPrompt}\n\n[用户]\n${prompt}`);
    });

    $doc.on('click', '.nc_regen', async function () {
        const i = Number($(this).data('index'));
        if (busy || switching) return;
        const project = current;
        if (!(await confirmPopup(`重写「${current.continuations[i].title}」？现有内容会被替换。`))) return;
        if (project === current) continueChapter({ replaceIndex: i });
    });
    $doc.on('click', '.nc_resum', function () {
        const i = Number(this.dataset.index);
        const c = current?.continuations[i];
        if (!c) return;
        runTask('重做摘要', async () => {
            c.summary = await summarizeChapter(c);
            c.stale = false;
            updateSummaryUI(i);
            await saveNow();
        });
    });
    $doc.on('click', '.nc_del_ch', function () {
        const i = Number(this.dataset.index);
        changeProject(async () => {
            if (!(await confirmPopup(`删除「${current.continuations[i].title}」？`))) return;
            current.continuations.splice(i, 1);
            renderContinuations();
            renderStats();
            await saveNow();
        });
    });

    // 角色卡 / RP
    $doc.on('change', '#nc_rp_mode', function () {
        const mode = this.value;
        $('#nc_rp_target').toggle(mode === 'character');
        if (!current) return;
        ensureRp(current).mode = mode;
        markDirty();
    });
    $doc.on('change', '#nc_rp_entry_mode', function () {
        if (!current) return;
        const rp = ensureRp(current);
        const chapters = current.source ? sourceIndex(current).chapters : [];
        if (this.value === 'chapter' && chapters.length) {
            rp.entryChapter = rp.entryChapter >= 0 && rp.entryChapter < chapters.length ? rp.entryChapter : 0;
        } else {
            rp.entryChapter = -1;
        }
        syncLorebookStages(current);
        renderRpChapters(rp);
        renderRpLorebook();
        markDirty();
    });
    $doc.on('change', '#nc_rp_chapter_select', function () {
        if (!current) return;
        const idx = Number(this.value);
        if (!Number.isSafeInteger(idx) || idx < 0) return;
        const rp = ensureRp(current);
        rp.entryChapter = idx;
        $('#nc_rp_chapter_num').val(idx + 1);
        syncLorebookStages(current);
        renderRpLorebook();
        markDirty();
    });
    $doc.on('change input', '#nc_rp_chapter_num', function () {
        if (!current?.source) return;
        const chapters = sourceIndex(current).chapters;
        const n = this.valueAsNumber;
        if (!Number.isSafeInteger(n) || n < 1 || n > chapters.length) return;
        const rp = ensureRp(current);
        rp.entryChapter = n - 1;
        $('#nc_rp_chapter_select').val(String(n - 1));
        syncLorebookStages(current);
        renderRpLorebook();
        markDirty();
    });
    $doc.on('change', '#nc_rp_version', function () {
        if (!current || !this.value) return;
        const rp = ensureRp(current);
        if (loadRpVersion(rp, this.value)) {
            renderRp();
            markDirty();
        }
    });
    $doc.on('click', '#nc_rp_ver_save', () => changeProject(async () => {
        if (!current) return notify('warning', '请先选择项目');
        const rp = ensureRp(current);
        if (!hasRpContent(rp)) return notify('warning', '当前没有可保存的角色卡内容');
        const label = await inputPopup('新版本备注名称', rp.name || '手动保存');
        if (label == null || label === false) return;
        pushRpVersion(rp, String(label).trim() || '手动保存');
        renderRpVersions(rp);
        await saveNow();
        notify('success', '已保存为新版本');
    }));
    $doc.on('click', '#nc_rp_ver_del', () => changeProject(async () => {
        if (!current) return;
        const rp = ensureRp(current);
        const id = $('#nc_rp_version').val();
        if (!id) return;
        const idx = rp.versions.findIndex(v => v.id === id);
        if (idx < 0) return;
        if (!(await confirmPopup(`删除版本「${rp.versions[idx].label}」？`))) return;
        rp.versions.splice(idx, 1);
        if (rp.versions.length) {
            const next = rp.versions[Math.min(idx, rp.versions.length - 1)];
            loadRpVersion(rp, next.id);
        } else {
            rp.activeVersionId = '';
        }
        renderRp();
        await saveNow();
    }));
    $doc.on('click', '#nc_do_rp_extract_chars', extractRpCharacters);
    $doc.on('click', '#nc_do_rp_scan_batch', scanSelectedCharacters);
    $doc.on('click', '#nc_do_rp_chars_only_lore', buildCharactersOnlyLorebook);
    $doc.on('click', '#nc_do_rp_scan', scanCharacterStages);
    $doc.on('click', '#nc_rp_import_chars_lore', () => changeProject(() => importLorebookToST({ charsOnly: true })));
    $doc.on('click', '#nc_rp_export_chars_lore', () => {
        if (!current) return notify('warning', '请先选择项目');
        const list = getCharOnlyLoreEntries(current);
        if (!list.length) return notify('warning', '暂无角色世界书条目，请先点「一键纯角色世界书」或检索角色');
        const safeName = (current.title || 'novel').trim().replace(/[\\/:*?"<>|]/g, '_');
        download(`${safeName}_角色世界书.json`, JSON.stringify(buildStandaloneLorebook(current, list), null, 2), 'application/json');
    });
    $doc.on('click', '#nc_rp_add_chapter_greet', addChapterGreetingToCard);
    $doc.on('click', '#nc_do_rp_plot_lore', () => changeProject(buildPlotSummaryLorebook));
    $doc.on('click', '#nc_do_rp_corpus', () => changeProject(buildStyleCorpusEntry));
    $doc.on('click', '#nc_do_rp_extract_places', extractRpPlaces);
    $doc.on('click', '#nc_do_rp_scan_places', scanSelectedPlaces);
    $doc.on('change', '.nc_char_check', function () {
        const i = Number(this.dataset.index);
        const item = current?.rp?.extractedChars?.[i];
        if (!item) return;
        item.selected = this.checked;
        $(this).closest('.nc_char_chip').toggleClass('active', item.selected);
        $('#nc_rp_scan_names').val((item.aliases || [item.name]).join(', '));
        markDirty();
    });
    $doc.on('change', '.nc_place_check', function () {
        const i = Number(this.dataset.index);
        const item = current?.rp?.extractedPlaces?.[i];
        if (!item) return;
        item.selected = this.checked;
        $(this).closest('.nc_char_chip').toggleClass('active', item.selected);
        markDirty();
    });
    $doc.on('change', '.nc_realism_check', function () {
        if (!current) return;
        const rp = ensureRp(current);
        rp.realism[this.dataset.realism] = this.checked;
        markDirty();
    });
    const RP_FIELD_MAP = {
        nc_rp_target: 'target',
        nc_rp_user_role: 'userRole',
        nc_rp_name: 'name',
        nc_rp_desc: 'description',
        nc_rp_pers: 'personality',
        nc_rp_scen: 'scenario',
        nc_rp_first: 'first_mes',
        nc_rp_example: 'mes_example',
        nc_rp_sys: 'system_prompt',
        nc_rp_phi: 'post_history_instructions',
    };
    $doc.on('input', '#nc_rp_target, #nc_rp_user_role, #nc_rp_name, #nc_rp_desc, #nc_rp_pers, #nc_rp_scen, #nc_rp_first, #nc_rp_alts, #nc_rp_example, #nc_rp_sys, #nc_rp_phi', function () {
        if (!current) return;
        const rp = ensureRp(current);
        if (this.id === 'nc_rp_alts') {
            rp.alternate_greetings = this.value.split(/\n===\n/).map(s => s.trim()).filter(Boolean);
        } else {
            rp[RP_FIELD_MAP[this.id]] = this.value;
        }
        markDirty();
    });
    $doc.on('click', '#nc_do_rp_card', generateRpCard);
    $doc.on('click', '#nc_do_rp_lore', generateRpLorebook);
    $doc.on('click', '#nc_rp_enhance_style', () => enhanceRp('style'));
    $doc.on('click', '#nc_rp_enhance_world', () => enhanceRp('world'));
    $doc.on('click', '#nc_rp_enhance_chars', () => enhanceRp('chars'));
    $doc.on('click', '#nc_rp_import', () => changeProject(importCardToST));
    $doc.on('click', '#nc_rp_import_lore', () => changeProject(() => importLorebookToST()));
    $doc.on('click', '#nc_rp_export_card', () => {
        if (!current) return notify('warning', '请先选择项目');
        const rp = ensureRp(current);
        if (!rp.name && !rp.description && !rp.first_mes) return notify('warning', '请先生成或填写角色卡内容');
        const card = buildCharaCardV2(current);
        const safeName = (card.data.name || current.title || 'character').replace(/[\\/:*?"<>|]/g, '_');
        download(`${safeName}_角色卡.json`, JSON.stringify(card, null, 2), 'application/json');
    });
    $doc.on('click', '#nc_rp_export_lore', () => {
        if (!current) return notify('warning', '请先选择项目');
        const list = current.rp?.lorebook || [];
        if (!list.length) return notify('warning', '暂无世界书条目，请先生成或新增');
        const safeName = (current.title || 'lorebook').replace(/[\\/:*?"<>|]/g, '_');
        download(`${safeName}_世界书.json`, JSON.stringify(buildStandaloneLorebook(current), null, 2), 'application/json');
    });
    $doc.on('click', '#nc_rp_lore_add', () => {
        if (!current) return notify('warning', '请先选择项目');
        const rp = ensureRp(current);
        rp.lorebook.push({ name: '新条目', keys: [], content: '', constant: false, enabled: true });
        renderRpLorebook();
        $('#nc_rp_lore_list details').last().prop('open', true);
        markDirty();
    });
    $doc.on('input change', '.nc_lore_name, .nc_lore_keys, .nc_lore_content, .nc_lore_const, .nc_lore_enabled', function () {
        const i = Number(this.dataset.index);
        const item = current?.rp?.lorebook?.[i];
        if (!item) return;
        if (this.classList.contains('nc_lore_name')) item.name = this.value;
        else if (this.classList.contains('nc_lore_keys')) item.keys = this.value.split(/[,，、]/).map(k => k.trim()).filter(Boolean);
        else if (this.classList.contains('nc_lore_content')) item.content = this.value;
        else if (this.classList.contains('nc_lore_const')) item.constant = this.checked;
        else if (this.classList.contains('nc_lore_enabled')) item.enabled = this.checked;
        const row = $(this).closest('details');
        row.toggleClass('done', item.enabled !== false).toggleClass('nc_lore_disabled', item.enabled === false);
        row.children('summary').html(loreSummaryHtml(item, i));
        const list = current?.rp?.lorebook || [];
        const activeCount = list.filter(e => e.enabled !== false).length;
        $('#nc_rp_lore_stats').text(`（启用 ${activeCount}/${list.length} 条）`);
        markDirty();
    });
    $doc.on('click', '.nc_lore_del', function () {
        const i = Number(this.dataset.index);
        if (!current?.rp?.lorebook?.[i]) return;
        current.rp.lorebook.splice(i, 1);
        renderRpLorebook();
        markDirty();
    });

    $doc.on('click', '#nc_open_api', () => {
        showActions(false);
        refreshProfileOptions();
        const box = $('#nc_api_panel');
        box.prop('hidden', !box.prop('hidden'));
        $('#nc_panel .nc_body').scrollTop(0);
    });
    $doc.on('click', '#nc_close_api', () => $('#nc_api_panel').prop('hidden', true));
    $doc.on('click', '.nc_refresh_profiles', () => {
        const count = refreshProfileOptions();
        notify('info', count ? `已读取 ${count} 个酒馆 API 连接配置` : '未读取到酒馆 API 连接配置，请先在酒馆插头图标里保存配置');
    });
    $doc.on('click', '.nc_fetch_models', async () => {
        try {
            const s = settings();
            const url = normalizeModelsEndpoint(s.customApiUrl);
            const headers = {};
            if (s.customApiKey) headers.Authorization = `Bearer ${s.customApiKey}`;
            const res = await fetch(url, { headers });
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            const data = await res.json();
            const ids = (Array.isArray(data?.data) ? data.data : Array.isArray(data) ? data : [])
                .map(x => (typeof x === 'string' ? x : x?.id)).filter(Boolean);
            if (!ids.length) return notify('warning', '接口未返回模型列表，请手动填写模型名');
            $('#nc_custom_models').html(ids.map(id => `<option value="${esc(id)}"></option>`).join(''));
            if (!s.customApiModel) {
                s.customApiModel = ids[0];
                fillSettingsUI();
                saveSettings();
            }
            notify('success', `已拉取 ${ids.length} 个模型，可在模型输入框下拉选择`);
        } catch (e) {
            notify('error', `拉取模型失败：${e.message}`);
        }
    });
    $doc.on('click', '.nc_test_api', () => runTask('测试 API 连接', async () => {
        setProgress('正在测试当前所选 API 连接…');
        const reply = await callModel('请只回复 OK 两个字母。', { responseLength: 32 });
        notify('success', `连接成功！模型回复：${reply.slice(0, 40)}`);
    }));

    // 设置面板
    $doc.on('click', '#nc_open_from_settings', openPanel);
    $doc.on('input change', '[data-nc-setting]', function (e) {
        const key = this.dataset.ncSetting;
        const isFloat = key === 'customApiTemp';
        const value = this.type === 'number' ? this.valueAsNumber : this.value;
        if (this.type === 'number') {
            const min = Number(this.min);
            const max = this.max !== '' ? Number(this.max) : Infinity;
            const ok = isFloat ? (Number.isFinite(value) && value >= min && value <= max)
                : (Number.isSafeInteger(value) && value >= min && value <= max);
            if (!ok) {
                if (e.type === 'change') this.value = settings()[key];
                return;
            }
        }
        settings()[key] = value;
        // 同步工作台和扩展设置里同名的控件
        $(`[data-nc-setting="${key}"]`).not(this).val(value);
        if (key === 'apiMode') syncApiModeUI();
        if (key === 'chunkChars') syncSummaryParams(value);
        else saveSettings();
        if (key === 'chunkChars' || key === 'summaryLength' || key === 'utilityResponseTokens') renderChunkControls();
    });

    $doc.on('click', '#nc_reset_prompt', () => {
        settings().systemPrompt = DEFAULT_SETTINGS.systemPrompt;
        $('[data-nc-setting="systemPrompt"]').val(DEFAULT_SETTINGS.systemPrompt);
        saveSettings();
    });
}

function refreshProfileOptions() {
    const profiles = listSTProfiles();
    const cur = settings().apiProfileId;
    const html = profiles.length
        ? ['<option value="">（请选择酒馆连接配置）</option>', ...profiles.map(p =>
            `<option value="${esc(p.id)}" ${p.id === cur ? 'selected' : ''}>${esc(p.name || p.id)}${p.model ? ` (${esc(p.model)})` : ''}</option>`
        )].join('')
        : '<option value="">（未找到已保存的连接配置）</option>';
    $('.nc_profile_select').html(html);
    if (cur && profiles.some(p => p.id === cur)) $('.nc_profile_select').val(cur);
    return profiles.length;
}

function syncApiModeUI() {
    const mode = settings().apiMode;
    $('.nc_api_profile_fields').toggle(mode === 'profile');
    $('.nc_api_custom_fields').toggle(mode === 'custom');
    if (mode === 'profile') refreshProfileOptions();
}

function fillSettingsUI() {
    const s = settings();
    refreshProfileOptions();
    $('[data-nc-setting]').each(function () {
        $(this).val(s[$(this).data('nc-setting')]);
    });
    syncApiModeUI();
}

function addWandButton() {
    const $menu = $('#extensionsMenu');
    if (!$menu.length || $('#nc_wand').length) return;
    $menu.append(`<div id="nc_wand" class="list-group-item flex-container flexGap5 interactable" tabindex="0">
        <div class="fa-solid fa-feather-pointed extensionsMenuExtensionButton"></div>续写太监小说</div>`);
    $('#nc_wand').on('click', openPanel);
}

jQuery(async () => {
    settings();
    $('body').append(PANEL_HTML);
    $('#extensions_settings2').append(SETTINGS_HTML);
    fillSettingsUI();
    bindEvents();
    addWandButton();
    // 魔杖菜单有时比扩展晚渲染
    setTimeout(addWandButton, 2000);

    console.log(`[${MODULE}] loaded`);
});
