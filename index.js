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
    chunkChars: 12000,          // 分段摘要时每段原文的最大字数
    summaryLength: 400,         // 每段摘要的目标字数
    recentTextChars: 6000,      // 续写时直接贴给模型的最近正文字数
    summaryBudgetChars: 6000,   // 续写时附带的前情摘要最大字数
    bibleInputChars: 40000,     // 生成档案时单次输入摘要的上限，超了先分层压缩
    targetChapterLength: 3000,  // 每章目标字数
    responseTokens: 4096,       // 续写单次回复的最大 token
    utilityResponseTokens: 1500,// 摘要 / 档案等辅助任务的最大 token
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
};

// ---------------------------------------------------------------- helpers

const ctx = () => SillyTavern.getContext();

function settings() {
    const all = ctx().extensionSettings;
    if (!all[MODULE]) all[MODULE] = {};
    const s = all[MODULE];
    for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) {
        if (s[k] === undefined) s[k] = v;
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
    if (window.toastr) window.toastr[type](msg, '小说续写');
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

function download(filename, text) {
    const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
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
            const req = indexedDB.open(DB_NAME, 1);
            req.onupgradeneeded = () => req.result.createObjectStore(STORE, { keyPath: 'id' });
            req.onsuccess = () => resolve(req.result);
            req.onerror = () => reject(req.error);
        });
    }
    return dbPromise;
}

async function idb(mode, fn) {
    const d = await db();
    return new Promise((resolve, reject) => {
        const tx = d.transaction(STORE, mode);
        const req = fn(tx.objectStore(STORE));
        tx.oncomplete = () => resolve(req?.result);
        tx.onerror = () => reject(tx.error);
    });
}

const store = {
    all: () => idb('readonly', s => s.getAll()),
    get: id => idb('readonly', s => s.get(id)),
    put: p => { p.updatedAt = Date.now(); return idb('readwrite', s => s.put(p)); },
    del: id => idb('readwrite', s => s.delete(id)),
};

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

// ---------------------------------------------------------------- text segmentation

const CHAPTER_RE = /^[ \t　]*(第[0-9零一二三四五六七八九十百千万两〇]+[章回节卷集部篇][^\n]{0,40}|序章[^\n]{0,30}|楔子[^\n]{0,30}|引子[^\n]{0,30}|尾声[^\n]{0,30}|番外[^\n]{0,30}|Chapter\s*\d+[^\n]{0,40})[ \t]*$/gmi;

function splitChapters(text) {
    const marks = [];
    let m;
    CHAPTER_RE.lastIndex = 0;
    while ((m = CHAPTER_RE.exec(text))) marks.push({ index: m.index, title: m[1].trim() });
    if (!marks.length) return [{ title: '全文', start: 0, end: text.length }];

    const chapters = [];
    if (marks[0].index > 200) chapters.push({ title: '开篇', start: 0, end: marks[0].index });
    marks.forEach((mk, i) => {
        chapters.push({ title: mk.title, start: mk.index, end: i + 1 < marks.length ? marks[i + 1].index : text.length });
    });
    return chapters;
}

/** 把章节打包成不超过 maxChars 的段；超长章节按长度硬切。 */
function buildChunks(text, maxChars) {
    const chapters = splitChapters(text);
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

// ---------------------------------------------------------------- generation

let abortFlag = false;
let busy = false;

function isObjectStyleGenerateRaw(fn) {
    // 新版 ST: generateRaw({ prompt, systemPrompt, responseLength, ... })
    // 旧版 ST: generateRaw(prompt, api, instructOverride, quietToLoud, systemPrompt, responseLength)
    const src = Function.prototype.toString.call(fn);
    return /^\s*(async\s+)?(function\s*[\w$]*\s*)?\(\s*\{/.test(src);
}

async function callModel(prompt, { system = '', responseLength } = {}) {
    if (abortFlag) throw new Error('已中止');
    const { generateRaw } = ctx();
    if (typeof generateRaw !== 'function') throw new Error('当前 SillyTavern 版本没有 generateRaw，请升级');

    let out;
    if (isObjectStyleGenerateRaw(generateRaw)) {
        out = await generateRaw({ prompt, systemPrompt: system, responseLength });
    } else {
        out = await generateRaw(prompt, null, false, false, system, responseLength);
    }
    if (abortFlag) throw new Error('已中止');
    out = String(out ?? '').trim();
    if (!out) throw new Error('模型返回为空，请检查 API 连接或是否被过滤');
    return out;
}

function stopAll() {
    abortFlag = true;
    try { ctx().stopGeneration?.(); } catch { /* ignore */ }
}

async function runTask(label, fn) {
    if (busy) { notify('warning', '已有任务在运行'); return; }
    busy = true;
    abortFlag = false;
    setBusyUI(true, label);
    try {
        await fn();
    } catch (e) {
        console.error(`[${MODULE}]`, e);
        notify(e.message === '已中止' ? 'info' : 'error', `${label}：${e.message}`);
    } finally {
        busy = false;
        abortFlag = false;
        setBusyUI(false);
        await refresh();
    }
}

// ---------------------------------------------------------------- core features

let current = null; // 当前打开的项目

function getChunks(p) {
    return buildChunks(p.source, p.chunkChars || settings().chunkChars);
}

async function summarizeOriginal() {
    const p = current;
    if (!p?.source) return notify('warning', '请先导入原文');
    const s = settings();
    if (p.chunkChars !== s.chunkChars && p.summaries.length) {
        const ok = await confirmPopup(`分段字数已从 ${p.chunkChars} 改为 ${s.chunkChars}，需要清空已有摘要重新开始。继续吗？`);
        if (!ok) return;
        p.summaries = [];
    }
    p.chunkChars = s.chunkChars;
    const chunks = getChunks(p);

    await runTask('分段摘要', async () => {
        for (let i = 0; i < chunks.length; i++) {
            if (p.summaries[i]?.text) continue;
            setProgress(`分段摘要 ${i + 1}/${chunks.length}：${chunks[i].title}`);
            const text = p.source.slice(chunks[i].start, chunks[i].end);
            const sum = await callModel(PROMPTS.chunkSummary(p.title, text, s.summaryLength), {
                responseLength: s.utilityResponseTokens,
            });
            p.summaries[i] = { title: chunks[i].title, text: sum };
            await store.put(p);
            renderSummaries();
        }
        notify('success', `分段摘要完成，共 ${chunks.length} 段`);
    });
}

/** 摘要太多时分层压缩，直到总长度落进 limit。 */
async function compressToLimit(title, items, limit) {
    let level = items.map(x => `【${x.title}】\n${x.text}`);
    let round = 1;
    while (level.join('\n\n').length > limit) {
        const groups = [];
        let buf = [];
        let len = 0;
        for (const t of level) {
            if (len + t.length > limit / 2 && buf.length) { groups.push(buf); buf = []; len = 0; }
            buf.push(t);
            len += t.length;
        }
        if (buf.length) groups.push(buf);
        if (groups.length === level.length) break; // 无法再合并

        const next = [];
        for (let i = 0; i < groups.length; i++) {
            setProgress(`压缩摘要 第${round}轮 ${i + 1}/${groups.length}`);
            next.push(await callModel(PROMPTS.compressSummaries(title, groups[i].join('\n\n')), {
                responseLength: settings().utilityResponseTokens,
            }));
        }
        level = next.map((t, i) => `【第${i + 1}阶段】\n${t}`);
        round++;
    }
    return level.join('\n\n');
}

async function buildBible() {
    const p = current;
    const sums = p.summaries.filter(x => x?.text);
    if (!sums.length) return notify('warning', '请先做分段摘要');
    const total = getChunks(p).length;
    if (sums.length < total) {
        const ok = await confirmPopup(`摘要只完成了 ${sums.length}/${total} 段，确定用现有摘要生成档案吗？`);
        if (!ok) return;
    }
    await runTask('生成故事档案', async () => {
        const merged = await compressToLimit(p.title, sums, settings().bibleInputChars);
        setProgress('生成故事档案…');
        p.bible = await callModel(PROMPTS.bible(p.title, merged), { responseLength: settings().utilityResponseTokens * 2 });
        await store.put(p);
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
        await store.put(p);
        notify('success', '文风分析完成');
    });
}

function fullText(p) {
    const cont = p.continuations.map(c => c.text).join('\n\n');
    return cont ? `${p.source}\n\n${cont}` : p.source;
}

/** 组装续写用的前情摘要：原文后段摘要 + 已续写章节摘要，从后往前填满预算。 */
function recentSummaries(p, budget) {
    const items = [
        ...p.summaries.filter(x => x?.text).map(x => `【原文·${x.title}】${x.text}`),
        ...p.continuations.filter(c => c.summary).map(c => `【续写·${c.title}】${c.summary}`),
    ];
    const picked = [];
    let used = 0;
    for (let i = items.length - 1; i >= 0; i--) {
        if (used + items[i].length > budget) break;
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
    parts.push(`【最近正文】\n${tailText(fullText(p), s.recentTextChars)}`);
    parts.push(`【本章要求】
${direction ? direction + '\n' : ''}请紧接最近正文，续写下一章，约 ${s.targetChapterLength} 字。第一行写章节标题（格式：第X章 标题，章节序号接着上一章），之后是正文。`);
    return parts.join('\n\n');
}

function parseChapter(raw) {
    const text = raw.replace(/^```\w*\n?|```$/g, '').trim();
    const firstLine = text.split('\n')[0].trim();
    const looksLikeTitle = firstLine.length <= 40 && /第.+[章回节]|^[#\s]*\S.{0,30}$/.test(firstLine) && text.includes('\n');
    const title = looksLikeTitle ? firstLine.replace(/^#+\s*/, '') : `续写第${current.continuations.length + 1}章`;
    return { title, text: looksLikeTitle ? text.replace(/^#+\s*/, '') : `${title}\n\n${text}` };
}

async function continueChapter({ replaceIndex = null } = {}) {
    const p = current;
    if (!p?.source) return notify('warning', '请先导入原文');
    const direction = $('#nc_direction').val().trim();
    const s = settings();

    await runTask('续写', async () => {
        // 重写某章时，只用它之前的内容作为上下文
        const saved = p.continuations;
        if (replaceIndex !== null) p.continuations = saved.slice(0, replaceIndex);
        const prompt = buildContinuationPrompt(p, direction);
        p.continuations = saved;

        setProgress(replaceIndex !== null ? `重写第 ${replaceIndex + 1} 章…` : '续写中…');
        const raw = await callModel(prompt, { system: s.systemPrompt, responseLength: s.responseTokens });
        const ch = parseChapter(raw);

        setProgress('为新章节写摘要…');
        let summary = '';
        try {
            summary = await callModel(PROMPTS.continuationSummary(p.title, ch.text, Math.round(s.summaryLength / 2)), {
                responseLength: s.utilityResponseTokens,
            });
        } catch (e) {
            if (e.message === '已中止') throw e;
            notify('warning', `章节已写好，但摘要失败：${e.message}`);
        }

        const entry = { id: uid(), title: ch.title, text: ch.text, summary, direction, createdAt: Date.now() };
        if (replaceIndex !== null) p.continuations[replaceIndex] = entry;
        else p.continuations.push(entry);
        await store.put(p);
        notify('success', `已完成：${ch.title}（${countChars(ch.text)} 字）`);
    });
}

async function generateOutline() {
    const p = current;
    if (!p?.source) return notify('warning', '请先导入原文');
    const n = Number(await inputPopup('要规划后续多少章？', '10')) || 10;
    await runTask('生成大纲', async () => {
        setProgress('生成后续大纲…');
        const recent = recentSummaries(p, settings().summaryBudgetChars) || tailText(fullText(p), 6000);
        const outline = await callModel(PROMPTS.outline(p.title, p.bible, recent, n), {
            responseLength: settings().utilityResponseTokens * 2,
        });
        p.outline = outline;
        await store.put(p);
        notify('success', '大纲已生成，可以手动修改后再续写');
    });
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
  <div id="nc_panel">
    <div class="nc_header">
      <b class="nc_logo"><i class="fa-solid fa-feather-pointed"></i> 太监小说续写</b>
      <select id="nc_project" class="text_pole"></select>
      <div class="menu_button" id="nc_new" title="新建项目（导入 txt）"><i class="fa-solid fa-file-import"></i> 导入</div>
      <div class="menu_button" id="nc_rename" title="重命名"><i class="fa-solid fa-pen"></i></div>
      <div class="menu_button" id="nc_delete" title="删除项目"><i class="fa-solid fa-trash"></i></div>
      <div class="menu_button" id="nc_export" title="导出 txt"><i class="fa-solid fa-download"></i> 导出</div>
      <div class="nc_spacer"></div>
      <div class="menu_button" id="nc_close" title="关闭"><i class="fa-solid fa-xmark"></i></div>
      <input type="file" id="nc_file" accept=".txt,text/plain" hidden>
    </div>

    <div id="nc_busy" style="display:none">
      <i class="fa-solid fa-spinner fa-spin"></i> <span id="nc_progress"></span>
      <div class="menu_button" id="nc_stop"><i class="fa-solid fa-stop"></i> 停止</div>
    </div>

    <div class="nc_tabs">
      <div class="nc_tab active" data-tab="source">① 原文</div>
      <div class="nc_tab" data-tab="analysis">② 分析</div>
      <div class="nc_tab" data-tab="write">③ 续写</div>
    </div>

    <div class="nc_body">
      <div class="nc_page" data-page="source">
        <div id="nc_empty">还没有项目。点上面的「导入」选一个 txt 文件，或者在下面粘贴原文后点「用粘贴内容新建」。</div>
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
      <label>续写系统提示词</label>
      <textarea class="text_pole" rows="8" data-nc-setting="systemPrompt"></textarea>
      <div class="menu_button" id="nc_reset_prompt">恢复默认提示词</div>
    </div>
  </div>
</div>`;

function setBusyUI(on, label = '') {
    $('#nc_busy').toggle(on);
    if (on) $('#nc_progress').text(label);
    $('#nc_panel .nc_body .menu_button, #nc_new, #nc_delete, #nc_project').toggleClass('disabled', on);
}

function setProgress(text) {
    $('#nc_progress').text(text);
}

async function loadProject(id) {
    current = id ? await store.get(id) : null;
    settings().lastProjectId = current?.id ?? null;
    saveSettings();
}

async function refresh() {
    const projects = (await store.all()).sort((a, b) => b.updatedAt - a.updatedAt);
    if (current) current = projects.find(p => p.id === current.id) || null;
    if (!current && projects.length) current = projects[0];

    const $sel = $('#nc_project').empty();
    if (!projects.length) $sel.append('<option value="">（无项目）</option>');
    for (const p of projects) {
        $sel.append(`<option value="${esc(p.id)}" ${p.id === current?.id ? 'selected' : ''}>${esc(p.title)}</option>`);
    }

    $('#nc_empty').toggle(!current);
    $('#nc_bible').val(current?.bible || '');
    $('#nc_style').val(current?.style || '');
    $('#nc_outline').val(current?.outline || '');

    renderSource();
    renderSummaries();
    renderContinuations();
}

function renderSource() {
    const p = current;
    if (!p) {
        $('#nc_stats').text('');
        $('#nc_source_tail').text('');
        $('#nc_chapters').empty();
        return;
    }
    const chapters = splitChapters(p.source);
    $('#nc_stats').text(`原文 ${countChars(p.source).toLocaleString()} 字，识别到 ${chapters.length} 个章节；已续写 ${p.continuations.length} 章。`);
    $('#nc_source_tail').text(tailText(p.source, 1500));
    const list = chapters.length > 300
        ? [...chapters.slice(0, 100), { title: `…… 省略 ${chapters.length - 200} 章 ……`, start: 0, end: 0 }, ...chapters.slice(-100)]
        : chapters;
    $('#nc_chapters').html(list.map(c =>
        `<div class="nc_item"><span>${esc(c.title)}</span><small>${c.end > c.start ? countChars(p.source.slice(c.start, c.end)) + ' 字' : ''}</small></div>`,
    ).join(''));
}

function renderSummaries() {
    const p = current;
    if (!p) { $('#nc_summaries').empty(); $('#nc_sum_progress').text(''); return; }
    const chunks = getChunks(p);
    const done = p.summaries.filter(x => x?.text).length;
    $('#nc_sum_progress').text(`（${done}/${chunks.length}）`);
    $('#nc_summaries').html(chunks.map((c, i) => {
        const s = p.summaries[i];
        return `<details class="nc_item_block ${s?.text ? 'done' : ''}">
          <summary>${s?.text ? '✓' : '○'} ${i + 1}. ${esc(c.title)}</summary>
          ${s?.text ? `<textarea class="text_pole nc_sum_edit" data-index="${i}" rows="5">${esc(s.text)}</textarea>` : '<small>未摘要</small>'}
        </details>`;
    }).join(''));
}

function renderContinuations() {
    const p = current;
    if (!p) { $('#nc_continuations').empty(); $('#nc_cont_stats').text(''); return; }
    const total = p.continuations.reduce((n, c) => n + countChars(c.text), 0);
    $('#nc_cont_stats').text(p.continuations.length ? `（${p.continuations.length} 章，${total.toLocaleString()} 字）` : '');
    $('#nc_continuations').html(p.continuations.map((c, i) => `
      <details class="nc_chapter" ${i === p.continuations.length - 1 ? 'open' : ''}>
        <summary><b>${esc(c.title)}</b> <small>${countChars(c.text)} 字</small></summary>
        <textarea class="text_pole nc_cont_text" data-index="${i}" rows="16">${esc(c.text)}</textarea>
        <label>本章摘要（用于后续章节的记忆）</label>
        <textarea class="text_pole nc_cont_summary" data-index="${i}" rows="3">${esc(c.summary)}</textarea>
        <div class="nc_row">
          <div class="menu_button nc_regen" data-index="${i}"><i class="fa-solid fa-rotate"></i> 重写本章</div>
          <div class="menu_button nc_resum" data-index="${i}"><i class="fa-solid fa-list"></i> 重做摘要</div>
          <div class="menu_button nc_del_ch" data-index="${i}"><i class="fa-solid fa-trash"></i> 删除</div>
        </div>
      </details>`).join(''));
}

function openPanel() {
    $('#nc_overlay').show();
    refresh();
}

async function importFile(file) {
    const text = await decodeFile(file);
    const title = file.name.replace(/\.txt$/i, '');
    const p = newProject(title, text);
    await store.put(p);
    current = p;
    settings().lastProjectId = p.id;
    saveSettings();
    notify('success', `已导入《${title}》，${countChars(text).toLocaleString()} 字`);
    await refresh();
}

async function saveField(field, value) {
    if (!current) return;
    current[field] = value;
    await store.put(current);
}

function bindEvents() {
    const $doc = $(document);

    $doc.on('click', '#nc_close', () => $('#nc_overlay').hide());
    $doc.on('click', '#nc_overlay', e => { if (e.target.id === 'nc_overlay') $('#nc_overlay').hide(); });
    $doc.on('click', '#nc_stop', stopAll);

    $doc.on('click', '.nc_tab', function () {
        const tab = $(this).data('tab');
        $('.nc_tab').removeClass('active');
        $(this).addClass('active');
        $('.nc_page').hide();
        $(`.nc_page[data-page="${tab}"]`).show();
    });

    $doc.on('change', '#nc_project', async function () {
        if (busy) return;
        await loadProject($(this).val());
        await refresh();
    });

    $doc.on('click', '#nc_new', () => { if (!busy) $('#nc_file').val('').trigger('click'); });
    $doc.on('change', '#nc_file', async function () {
        const file = this.files?.[0];
        if (file) await importFile(file);
    });

    $doc.on('click', '#nc_rename', async () => {
        if (!current || busy) return;
        const name = await inputPopup('新的书名', current.title);
        if (name && String(name).trim()) { await saveField('title', String(name).trim()); await refresh(); }
    });

    $doc.on('click', '#nc_delete', async () => {
        if (!current || busy) return;
        if (!(await confirmPopup(`删除项目《${current.title}》？原文、摘要和续写内容都会被删除，无法恢复。`))) return;
        await store.del(current.id);
        current = null;
        await refresh();
    });

    $doc.on('click', '#nc_export', async () => {
        if (!current) return;
        const onlyNew = await confirmPopup('只导出续写部分吗？\n（选"否/取消"则导出原文 + 续写的完整版）');
        const text = onlyNew ? current.continuations.map(c => c.text).join('\n\n') : fullText(current);
        download(`${current.title}${onlyNew ? '_续写' : '_完整'}.txt`, text);
    });

    $doc.on('click', '#nc_paste_new', async () => {
        const text = String($('#nc_paste').val() || '').replace(/\r\n?/g, '\n').trim();
        if (!text) return notify('warning', '粘贴框是空的');
        const title = (await inputPopup('书名', '未命名小说')) || '未命名小说';
        const p = newProject(String(title).trim(), text);
        await store.put(p);
        current = p;
        $('#nc_paste').val('');
        await refresh();
    });

    $doc.on('click', '#nc_paste_replace, #nc_paste_append', async function () {
        if (!current || busy) return notify('warning', '请先选择项目');
        const text = String($('#nc_paste').val() || '').replace(/\r\n?/g, '\n').trim();
        if (!text) return notify('warning', '粘贴框是空的');
        const append = this.id === 'nc_paste_append';
        if (!append && !(await confirmPopup('替换原文会清空已有的分段摘要，继续吗？'))) return;
        current.source = append ? `${current.source}\n\n${text}` : text;
        if (!append) current.summaries = [];
        await store.put(current);
        $('#nc_paste').val('');
        await refresh();
    });

    $doc.on('input', '#nc_bible', function () { saveField('bible', this.value); });
    $doc.on('input', '#nc_style', function () { saveField('style', this.value); });
    $doc.on('input', '#nc_outline', function () { saveField('outline', this.value); });

    $doc.on('input', '.nc_sum_edit', function () {
        const i = Number($(this).data('index'));
        if (current?.summaries[i]) { current.summaries[i].text = this.value; store.put(current); }
    });
    $doc.on('input', '.nc_cont_text', function () {
        const i = Number($(this).data('index'));
        const c = current?.continuations[i];
        if (!c) return;
        c.text = this.value;
        c.title = this.value.split('\n')[0].trim().slice(0, 40) || c.title;
        store.put(current);
    });
    $doc.on('input', '.nc_cont_summary', function () {
        const i = Number($(this).data('index'));
        if (current?.continuations[i]) { current.continuations[i].summary = this.value; store.put(current); }
    });

    $doc.on('click', '#nc_do_summary', summarizeOriginal);
    $doc.on('click', '#nc_do_bible', buildBible);
    $doc.on('click', '#nc_do_style', analyzeStyle);
    $doc.on('click', '#nc_do_outline', generateOutline);
    $doc.on('click', '#nc_clear_summary', async () => {
        if (!current || busy) return;
        if (!(await confirmPopup('清空所有分段摘要？'))) return;
        current.summaries = [];
        await store.put(current);
        renderSummaries();
    });

    $doc.on('click', '#nc_do_continue', () => continueChapter());
    $doc.on('click', '#nc_preview_prompt', () => {
        if (!current) return;
        const prompt = buildContinuationPrompt(current, $('#nc_direction').val().trim());
        showTextPopup(`续写提示词预览（约 ${prompt.length.toLocaleString()} 字）`, `[系统]\n${settings().systemPrompt}\n\n[用户]\n${prompt}`);
    });

    $doc.on('click', '.nc_regen', async function () {
        const i = Number($(this).data('index'));
        if (busy) return;
        if (!(await confirmPopup(`重写「${current.continuations[i].title}」？现有内容会被替换。`))) return;
        continueChapter({ replaceIndex: i });
    });
    $doc.on('click', '.nc_resum', function () {
        const i = Number($(this).data('index'));
        const c = current?.continuations[i];
        if (!c) return;
        runTask('重做摘要', async () => {
            setProgress(`为「${c.title}」写摘要…`);
            c.summary = await callModel(PROMPTS.continuationSummary(current.title, c.text, Math.round(settings().summaryLength / 2)), {
                responseLength: settings().utilityResponseTokens,
            });
            await store.put(current);
        });
    });
    $doc.on('click', '.nc_del_ch', async function () {
        const i = Number($(this).data('index'));
        if (busy) return;
        if (!(await confirmPopup(`删除「${current.continuations[i].title}」？`))) return;
        current.continuations.splice(i, 1);
        await store.put(current);
        renderContinuations();
        renderSource();
    });

    // 设置面板
    $doc.on('click', '#nc_open_from_settings', openPanel);
    $doc.on('input change', '[data-nc-setting]', function () {
        const key = $(this).data('nc-setting');
        settings()[key] = this.type === 'number' ? Number(this.value) || DEFAULT_SETTINGS[key] : this.value;
        saveSettings();
    });
    $doc.on('click', '#nc_reset_prompt', () => {
        settings().systemPrompt = DEFAULT_SETTINGS.systemPrompt;
        $('[data-nc-setting="systemPrompt"]').val(DEFAULT_SETTINGS.systemPrompt);
        saveSettings();
    });
}

function fillSettingsUI() {
    const s = settings();
    $('[data-nc-setting]').each(function () {
        $(this).val(s[$(this).data('nc-setting')]);
    });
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

    const last = settings().lastProjectId;
    if (last) current = (await store.get(last)) || null;
    console.log(`[${MODULE}] loaded`);
});
