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
        if (typeof v === 'number' && (!Number.isSafeInteger(s[k]) || s[k] < (k === 'summaryBudgetChars' ? 0 : 1))) s[k] = v;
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
        || !Array.isArray(p.summaries) || !Array.isArray(p.continuations)
        || !p.summaries.every(x => x === null || strings(x, ['title', 'text']))
        || !p.continuations.every(c => strings(c, ['id', 'title', 'text', 'summary', 'direction'])
            && Number.isFinite(c.createdAt) && (c.stale === undefined || typeof c.stale === 'boolean'))) {
        throw new Error('备份数据不完整，未导入');
    }
    // 仅恢复项目字段，不导入任何宿主设置。
    const { title, source, chunkChars, summaries, bible, style, outline, continuations, createdAt, draft } = p;
    return { id: uid(), title: title + '（恢复）', source, chunkChars, summaries, bible, style,
        outline, continuations, createdAt, updatedAt: Date.now(), draft: draft ?? '' };
}

function backupProject(p) {
    const json = JSON.stringify({ format: DB_NAME, version: 1, project: p });
    download(p.title + '_项目.json', json, 'application/json');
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
async function callModel(prompt, { system = '', responseLength } = {}) {
    if (abortFlag) throw new Error('已中止');
    const { generateRaw, generateRawData } = ctx();
    if (typeof generateRaw !== 'function') throw new Error('当前 SillyTavern 版本没有 generateRaw，请升级');
    modelPending = true;
    try {
        // 新版宿主还提供 generateRawData，包装或绑定后的函数无法可靠地检查形参。
        const objectMode = typeof generateRawData === 'function' || isObjectStyleGenerateRaw(generateRaw);
        const raw = objectMode
            ? await generateRaw({ prompt, systemPrompt: system, responseLength })
            : await generateRaw(prompt, null, false, false, system, responseLength);
        const out = String(raw ?? '').trim();
        if (!out) throw new Error('模型返回为空，请检查 API 连接或是否被过滤');
        return out;
    } finally {
        modelPending = false;
        if (abortFlag) throw new Error('已中止');
    }
}

function stopAll() {
    if (!busy || abortFlag) return;
    abortFlag = true;
    setProgress('正在停止，等待当前请求结束…');
    if (modelPending) {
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
      <small id="nc_save_status" role="status"></small>
    </div>

    <div class="nc_body">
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

let switching = false;

function lockPanel(on) {
    $('#nc_project, #nc_file, #nc_backup_file, #nc_tools, #nc_chunk_mode, #nc_chunk_value').prop('disabled', on);
    $('#nc_panel textarea, #nc_direction').prop('readOnly', on);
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

    // 设置面板
    $doc.on('click', '#nc_open_from_settings', openPanel);
    $doc.on('input change', '[data-nc-setting]', function (e) {
        const key = this.dataset.ncSetting;
        const value = this.type === 'number' ? this.valueAsNumber : this.value;
        if (this.type === 'number' && (!Number.isSafeInteger(value) || value < Number(this.min))) {
            if (e.type === 'change') this.value = settings()[key];
            return;
        }
        settings()[key] = value;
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

    console.log(`[${MODULE}] loaded`);
});
