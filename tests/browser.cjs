// Standalone smoke test. Supply Playwright and jQuery 3.x outside the extension.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright');

async function check(browser) {
    const page = await browser.newPage({ viewport: { width: 360, height: 740 }, hasTouch: true, isMobile: true });
    page.setDefaultTimeout(5000);
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.route('**/*', route => route.fulfill({
        contentType: 'text/html',
        body: `<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1">
        <style>body{color:white;background:#151619;font:16px sans-serif;margin:0}
        .menu_button{display:flex;align-items:center;border:1px solid #888;border-radius:6px;color:inherit;background:#303135;cursor:pointer}
        .text_pole{width:100%;padding:6px;color:inherit;background:#121317;border:1px solid #555}</style>
        <div id="extensionsMenu"></div><div id="extensions_settings2"></div>`,
    }));
    await page.goto('http://localhost/');
    await page.addScriptTag({ path: process.env.NC_JQUERY || require.resolve('jquery') });
    await page.addStyleTag({ path: path.resolve(__dirname, '../style.css') });
    await page.evaluate(async () => {
        const base = {
            id: 'a', title: '旧版书籍'.repeat(18), source: '第一章 初见\n春日。',
            chunkChars: 12000, summaries: [{ title: '第一章 初见', text: '旧摘要' }],
            bible: '故事档案', style: '文风', outline: '旧大纲',
            continuations: [], createdAt: 1, updatedAt: 2,
        };
        const large = Array.from({ length: 500 }, (_, i) => {
            const cameo = i === 10 ? '林清雪身穿白衣轻笑，走过黑市酒馆油灯昏暗的石阶。' : i === 250 ? '师姐皱眉拔剑，黑市酒馆的掌柜压低声音说了规矩。' : i === 480 ? '林清雪披着黑斗篷冷声道：“够了。”' : '';
            return '第' + (i + 1) + '章\n' + cameo + '文'.repeat(2000) + '\n';
        }).join('');
        await new Promise((resolve, reject) => {
            const req = indexedDB.open('st_novel_continuation', 1);
            req.onupgradeneeded = () => {
                const table = req.result.createObjectStore('projects', { keyPath: 'id' });
                table.put(base);
                table.put({ ...base, id: 'b', title: '长篇', source: large, summaries: [], updatedAt: 1 });
            };
            req.onsuccess = () => { req.result.close(); resolve(); };
            req.onerror = () => reject(req.error);
        });
        window.writes = [];
        const put = IDBObjectStore.prototype.put;
        IDBObjectStore.prototype.put = function (...args) {
            writes.push(this.name);
            return put.apply(this, args);
        };
        window.prompts = [];
        window.notes = [];
        window.toastr = Object.fromEntries(['error', 'warning', 'success', 'info'].map(k => [k, msg => notes.push([k, msg])]));
        window.host = {
            extensionSettings: {}, saveSettingsDebounced() {}, POPUP_TYPE: { INPUT: 1, CONFIRM: 2 },
            callGenericPopup: async (_, type) => type === 1 ? null : 1,
            generateRawData() {},
            generateRaw: (async ({ prompt }) => {
                prompts.push(prompt);
                if (prompt.startsWith('下面是') && window.hold) {
                    return new Promise(resolve => { window.finish = resolve; });
                }
                return prompt.startsWith('下面是') ? '摘要' : '雨停了。\n门口多了个人。';
            }).bind(null),
            stopGeneration: () => window.finish?.('停止后的结果'),
        };
        window.SillyTavern = { getContext: () => host };
    });
    await page.addScriptTag({ path: path.resolve(__dirname, '../index.js'), type: 'module' });
    const click = selector => page.locator(selector).first().click();
    const value = selector => page.inputValue(selector);
    const tab = name => click('.nc_tab[data-tab="' + name + '"]');
    const idle = () => page.waitForFunction(() => !document.querySelector('#nc_project').disabled);
    const get = id => page.evaluate(async id => {
        const db = await new Promise(resolve => {
            const req = indexedDB.open('st_novel_continuation');
            req.onsuccess = () => resolve(req.result);
        });
        const read = table => new Promise(resolve => {
            const req = db.transaction(table).objectStore(table).get(id);
            req.onsuccess = () => resolve(req.result);
        });
        try { return { ...await read('projects'), source: await read('sources') }; }
        finally { db.close(); }
    }, id);
    await click('#nc_wand');
    await idle();
    assert.equal((await get('a')).source, '第一章 初见\n春日。');
    assert.equal((await get('a')).summaries[0].text, '旧摘要');
    assert.ok((await get('b')).source.length > 1e6);
    assert.equal(await value('#nc_project'), 'a');
    console.log('PASS migration and shelf');
    for (const [width, height] of [[320, 568], [390, 844], [768, 350], [1280, 800]]) {
        await page.setViewportSize({ width, height });
        for (const name of ['analysis', 'write', 'rp', 'source']) {
            await tab(name);
            const overflow = await page.evaluate(() => [...document.querySelectorAll('#nc_panel, .nc_header, .nc_tabs, .nc_body, .nc_page')]
                .filter(el => el.scrollWidth > el.clientWidth + 1).map(el => el.className));
            assert.deepEqual(overflow, [], width + ' ' + name + ' overflow ' + overflow);
        }
        await page.tap('#nc_tools');
        const menu = await page.locator('#nc_actions').boundingBox();
        if (process.env.NC_SHOTS) await page.screenshot({ path: path.join(process.env.NC_SHOTS, 'menu-' + width + '.png') });
        assert.equal(await page.evaluate(() => document.body.scrollWidth), width);
        assert.ok(menu && menu.x >= 0 && menu.x + menu.width <= width + 1 && menu.y + menu.height <= height + 1);
        await click('#nc_tools');
        await click('#nc_close');
        await click('#nc_wand');
    }
    console.log('PASS responsive layout');
    await page.setViewportSize({ width: 360, height: 670 });
    await tab('write');
    await click('#nc_do_outline');
    assert.equal(await value('#nc_outline'), '旧大纲');
    assert.equal(await page.evaluate(() => prompts.length), 0);
    await page.fill('#nc_direction', '只给甲书');
    await page.selectOption('#nc_project', 'b');
    await idle();
    assert.equal(await value('#nc_direction'), '');
    await page.evaluate(() => {
        writes.length = 0;
        for (let i = 1; i <= 20; i++) $('#nc_outline').val('新' + i).trigger('input');
    });
    await page.waitForFunction(() => $('#nc_save_status').text() === '已保存');
    assert.deepEqual(await page.evaluate(() => writes), ['projects', 'shelf']);
    assert.equal((await get('b')).outline, '新20');
    await page.selectOption('#nc_project', 'a');
    await idle();
    assert.equal(await value('#nc_direction'), '只给甲书');
    console.log('PASS cancel, per-project drafts and 20 edits in one transaction');
    await page.evaluate(() => { window.hold = true; });
    await click('#nc_do_continue');
    await page.waitForFunction(() => typeof window.finish === 'function');
    assert.ok(await page.isVisible('#nc_stop'));
    assert.equal((await get('a')).continuations.length, 1);
    await click('#nc_stop');
    await idle();
    assert.equal(await value('#nc_direction'), '');
    assert.equal((await get('a')).continuations[0].title, '续写第1章');
    assert.equal((await get('a')).continuations[0].summary, '');
    await page.evaluate(() => { window.hold = false; });
    await click('.nc_resum');
    await idle();
    assert.equal(await value('.nc_cont_summary'), '摘要');
    await page.fill('.nc_cont_text', '第二章 重逢\n新正文');
    await click('#nc_do_continue');
    await idle();
    const prompt = await page.evaluate(() => prompts.at(-2));
    assert.ok(!prompt.includes('【续写·') && !prompt.includes('只给甲书') && prompt.includes('新正文'));
    console.log('PASS stop after draft saved, summary retry and stale exclusion');
    await tab('source');
    await click('#nc_source_tail + details summary');
    await page.fill('#nc_paste', '第二章 重逢\n新内容');
    await click('#nc_paste_append');
    await idle();
    assert.equal((await get('a')).summaries.length, 0);
    await tab('analysis');
    await click('#nc_do_summary');
    await idle();
    assert.equal((await get('a')).summaries.length, 1);
    assert.ok(await page.evaluate(() => prompts.at(-1).includes('新内容')));
    console.log('PASS incremental summaries');
    await page.fill('#nc_bible', '编辑中的档案');
    await click('#nc_tools');
    const download = page.waitForEvent('download');
    await click('#nc_backup');
    const bytes = fs.readFileSync(await (await download).path());
    const backup = JSON.parse(bytes.toString());
    assert.equal(backup.project.bible, '编辑中的档案');
    const upload = async buffer => {
        await page.setInputFiles('#nc_backup_file', { name: 'archive.json', mimeType: 'application/json', buffer });
        await idle();
    };
    await upload(bytes);
    const copyId = await value('#nc_project');
    assert.notEqual(copyId, 'a');
    const restored = await get(copyId);
    const original = await get('a');
    assert.deepEqual(restored, { ...original, id: copyId, title: original.title + '（恢复）', updatedAt: restored.updatedAt });
    assert.equal(original.title, '旧版书籍'.repeat(18));
    assert.equal(await page.locator('#nc_project option').count(), 3);
    for (const bad of ['{', '{"format":"unknown"}', JSON.stringify({ ...backup, project: { ...backup.project, chunkChars: -1 } })]) {
        await upload(Buffer.from(bad));
        assert.equal(await page.locator('#nc_project option').count(), 3);
        assert.equal(await value('#nc_project'), copyId);
    }
    assert.equal(await page.evaluate(() => notes.filter(([type]) => type === 'error').length), 3);
    // Simulate a failed final write: neither the new shelf item nor its project may survive.
    await page.evaluate(() => {
        const add = IDBObjectStore.prototype.add;
        IDBObjectStore.prototype.add = function (...args) {
            if (this.name === 'sources') {
                IDBObjectStore.prototype.add = add;
                this.transaction.abort();
                return;
            }
            return add.apply(this, args);
        };
    });
    await upload(bytes);
    assert.equal(await value('#nc_project'), copyId);
    assert.deepEqual(await get('a'), original);
    const counts = await page.evaluate(async () => {
        const db = await new Promise(resolve => {
            const req = indexedDB.open('st_novel_continuation');
            req.onsuccess = () => resolve(req.result);
        });
        const sizes = await Promise.all([...db.objectStoreNames].map(name => new Promise(resolve => {
            const req = db.transaction(name).objectStore(name).count();
            req.onsuccess = () => resolve(req.result);
        })));
        db.close();
        return sizes;
    });
    assert.deepEqual(counts, [3, 3, 3]);
    await page.evaluate(() => {
        const put = IDBObjectStore.prototype.put;
        IDBObjectStore.prototype.put = function (...args) {
            IDBObjectStore.prototype.put = put;
            throw new Error('模拟空间不足');
        };
    });
    await page.fill('#nc_bible', '暂未写入');
    await page.selectOption('#nc_project', 'a');
    await idle();
    assert.equal(await value('#nc_project'), copyId);
    assert.equal(await value('#nc_bible'), '暂未写入');
    assert.equal(await page.textContent('#nc_save_status'), '保存失败');
    assert.deepEqual(await get(copyId), restored);
    console.log('PASS transaction rollback and edit retention on failed switch');
    await page.selectOption('#nc_project', 'b');
    await idle();
    assert.equal((await get(copyId)).bible, '暂未写入');
    assert.equal(await page.evaluate(() => host.extensionSettings.novel_continuation.chunkChars), 60000);
    assert.equal(await page.evaluate(() => host.extensionSettings.novel_continuation.summaryLength), 1000);
    assert.equal(await page.evaluate(() => host.extensionSettings.novel_continuation.utilityResponseTokens), 3072);
    // Migrated 1M-char book 'b' starts at legacy 12,000 chars (100 chunks); switching preset to 15万字 drops it to ~7 chunks and syncs params.
    assert.equal(await page.locator('#nc_summaries .nc_item_block').count(), 100);
    await click('.nc_preset[data-chunk-chars="150000"]');
    await idle();
    assert.equal((await get('b')).chunkChars, 150000);
    assert.ok(await page.locator('#nc_summaries .nc_item_block').count() <= 8);
    assert.equal(await page.evaluate(() => host.extensionSettings.novel_continuation.summaryLength), 1550);
    assert.equal(await page.evaluate(() => host.extensionSettings.novel_continuation.utilityResponseTokens), 4864);
    // Switch to target-count mode: split 1M-char book into 10 chunks and sync summary params.
    await page.selectOption('#nc_chunk_mode', 'count');
    await page.fill('#nc_chunk_value', '10');
    await click('#nc_apply_chunk');
    await idle();
    assert.equal(await page.locator('#nc_summaries .nc_item_block').count(), 10);
    const syncedTokens = await page.evaluate(() => host.extensionSettings.novel_continuation.utilityResponseTokens);
    assert.ok(syncedTokens >= 3072);
    await page.evaluate(expectedTokens => {
        window.writes.length = 0;
        window.prompts.length = 0;
        delete host.generateRawData;
        host.generateRaw = async function (prompt, api, instruct, loud, system, length) {
            if (typeof prompt !== 'string' || length !== expectedTokens) throw new Error('错误的旧版调用参数');
            prompts.push(prompt.slice(-20));
            return '摘'.repeat(800);
        };
    }, syncedTokens);
    await click('#nc_do_summary');
    await idle();
    const total = (await get('b')).summaries.length;
    assert.equal(total, 10);
    assert.equal(await page.evaluate(() => writes.filter(t => t === 'sources').length), 0);
    await click('#nc_do_summary');
    await idle();
    assert.equal(await page.evaluate(() => prompts.length), total);
    await page.evaluate(() => {
        host.extensionSettings.novel_continuation.bibleInputChars = 5000;
        host.generateRaw = async function ({ prompt }) {
            if (prompt.includes('【剧情摘要】')) {
                window.mergedLength = prompt.split('【剧情摘要】\n')[1].length;
                return '压缩后生成的档案';
            }
            return '压缩内容';
        };
    });
    await click('#nc_do_bible');
    await idle();
    assert.ok(await page.evaluate(() => mergedLength <= 5000));
    assert.equal(await value('#nc_bible'), '压缩后生成的档案');
    console.log('PASS 1M characters, chunk presets & target count, param sync, legacy API, resume, bounded compression');
    // RP character card & lorebook generation, editing, export, direct import & fallback
    await tab('rp');
    await page.fill('#nc_rp_user_role', '作为路人甲在断更前夜介入');
    await page.evaluate(() => {
        host.generateRawData = () => {};
        host.getRequestHeaders = () => ({ 'X-CSRF-Token': 'tok', 'Content-Type': 'application/json' });
        window.refreshedChars = 0;
        window.refreshedWorlds = 0;
        host.getCharacters = async () => { window.refreshedChars++; };
        host.updateWorldInfoList = async () => { window.refreshedWorlds++; };
        host.generateRaw = async ({ prompt }) => {
            if (prompt.includes('Character Card V2')) {
                return '```json\n' + JSON.stringify({
                    name: '长篇·剧情世界',
                    description: '核心世界观设定',
                    personality: '冷峻克制',
                    scenario: '断更前夜的港口风波',
                    first_mes: '雨夜码头灯火摇曳，你推开了酒馆的门。',
                    alternate_greetings: ['备用开场一', '备用开场二'],
                    mes_example: '<START>\n{{user}}: 你好\n{{char}}: 来者何人？',
                    system_prompt: '保持冷峻文风，不替用户行动',
                    post_history_instructions: '尾注锚点：贴合原作',
                    tags: ['小说世界', '小说RP', '长篇'],
                }) + '\n```';
            }
            if (prompt.includes('文风强化')) {
                return JSON.stringify({
                    system_prompt: '强化后的原作冷峻文风，禁用翻译腔',
                    post_history_instructions: '强化尾注：去AI味',
                    first_mes: '寒雨斜打码头，油灯在风里一明一灭，你推开了酒馆的木门。',
                    mes_example: '<START>\n{{user}}: 来杯酒。\n{{char}}: 老板头也不抬，把粗陶碗推了过来。',
                });
            }
            if (prompt.includes('世界观强化')) {
                return JSON.stringify({
                    description: '强化后的全书活世界设定与势力博弈',
                    scenario: '强化后的港口暗流与各方日程',
                    extra_lorebook: [
                        { name: '港口暗线', keys: ['港口', '走私'], content: '港口地下势力正在暗中调货', constant: false },
                    ],
                });
            }
            if (prompt.includes('角色强化')) {
                return JSON.stringify({
                    personality: '强化后的活人设与独立意志',
                    mes_example: '<START>\n{{user}}: 合作吗？\n{{char}}: 她嗤笑一声：“凭你？”',
                    post_history_instructions: '强化尾注：去AI味+独立意志防OOC',
                    extra_lorebook: [
                        { name: '主角·深度人设', keys: ['主角', '阿明'], content: '嘴硬心软，绝不轻易欠人情', constant: false },
                    ],
                });
            }
            if (prompt.includes('人物梳理专家')) {
                return JSON.stringify([
                    { name: '林清雪', aliases: ['林清雪', '师姐'] },
                ]);
            }
            if (prompt.includes('地理与势力梳理专家')) {
                return JSON.stringify([
                    { name: '黑市酒馆', aliases: ['黑市酒馆', '酒馆'] },
                ]);
            }
            if (prompt.includes('场景与风土设定专家')) {
                window.placePrompt = prompt;
                return '【环境】油灯昏暗的石阶，酒香混杂潮气。\n【规矩】掌柜立下规矩不得拔刀。';
            }
            if (prompt.includes('指定章节切入开场白')) {
                return '【切入点：第10章】\n微风拂过长街，你恰好路过第10章的转折路口。';
            }
            if (prompt.includes('角色精细化分析专家')) {
                window.scanPrompts = (window.scanPrompts || []).concat(prompt);
                const stage = prompt.includes('【前期】') ? '前期' : prompt.includes('【中期】') ? '中期' : '后期';
                return `【${stage}】外貌穿着与神态原话总结`;
            }
            if (prompt.includes('世界书')) {
                return JSON.stringify([
                    { name: '世界规则', keys: ['规则', '力量体系'], content: '核心规则说明', constant: true },
                    { name: '主角', keys: ['主角', '阿明'], content: '主角背景与状态', constant: false },
                ]);
            }
            return '摘要';
        };
    });
    await click('#nc_do_rp_card');
    await idle();
    assert.equal(await value('#nc_rp_name'), '长篇·剧情世界');
    assert.equal(await value('#nc_rp_first'), '雨夜码头灯火摇曳，你推开了酒馆的门。');
    assert.equal((await get('b')).rp.alternate_greetings.length, 2);
    await click('#nc_do_rp_lore');
    await idle();
    assert.equal(await page.locator('#nc_rp_lore_list .nc_lore_item').count(), 2);
    await click('#nc_rp_enhance_style');
    await idle();
    assert.equal(await value('#nc_rp_first'), '寒雨斜打码头，油灯在风里一明一灭，你推开了酒馆的木门。');
    assert.equal(await value('#nc_rp_sys'), '强化后的原作冷峻文风，禁用翻译腔');
    await click('#nc_rp_enhance_world');
    await idle();
    assert.equal(await value('#nc_rp_desc'), '强化后的全书活世界设定与势力博弈');
    assert.equal(await page.locator('#nc_rp_lore_list .nc_lore_item').count(), 3);
    await click('#nc_rp_enhance_chars');
    await idle();
    assert.equal(await value('#nc_rp_pers'), '强化后的活人设与独立意志');
    assert.equal(await value('#nc_rp_phi'), '强化尾注：去AI味+独立意志防OOC');
    assert.equal(await page.locator('#nc_rp_lore_list .nc_lore_item').count(), 4);
    // Multi-version retention: verify all 5 versions exist and switching back to v1 restores v1 without data loss
    const verValues = await page.locator('#nc_rp_version option').evaluateAll(els => els.map(e => e.value));
    assert.equal(verValues.length, 5);
    await page.selectOption('#nc_rp_version', verValues[0]);
    assert.equal(await value('#nc_rp_first'), '雨夜码头灯火摇曳，你推开了酒馆的门。');
    await page.selectOption('#nc_rp_version', verValues[4]);
    assert.equal(await value('#nc_rp_first'), '寒雨斜打码头，油灯在风里一明一灭，你推开了酒馆的木门。');
    // Chapter entry point: enter from chapter 10 without future spoilers
    await page.selectOption('#nc_rp_entry_mode', 'chapter');
    await page.fill('#nc_rp_chapter_num', '10');
    await page.evaluate(() => {
        window.lastCardPrompt = '';
        const orig = host.generateRaw;
        host.generateRaw = async arg => {
            if (arg.prompt.includes('Character Card V2')) window.lastCardPrompt = arg.prompt;
            return orig(arg);
        };
    });
    await click('#nc_do_rp_card');
    await idle();
    assert.ok(await page.evaluate(() => lastCardPrompt.includes('【指定章节：第10章】') && !lastCardPrompt.includes('第500章')));
    // Embed chapter 10 as an alternate greeting inside the character card
    await click('#nc_rp_add_chapter_greet');
    await idle();
    assert.ok((await get('b')).rp.alternate_greetings.some(g => g.includes('【切入点：第10章】')));
    // Restore v5 (enhanced) before character stage scan so we verify non-destructive lorebook merging
    await page.selectOption('#nc_rp_version', verValues[4]);
    // AI extract main characters & aliases + batch scan selected characters -> early / middle / late stage lorebook entries
    await click('#nc_do_rp_extract_chars');
    await idle();
    assert.equal(await page.locator('#nc_rp_char_chips .nc_char_chip').count(), 1);
    assert.ok((await page.textContent('#nc_rp_char_chips .nc_char_chip')).includes('3次'));
    await page.selectOption('#nc_rp_scan_stages', '3');
    await page.fill('#nc_rp_scan_radius', '120');
    await click('#nc_do_rp_scan_batch');
    await idle();
    assert.equal(await page.evaluate(() => window.scanPrompts.length), 3);
    assert.ok(await page.evaluate(() => scanPrompts[0].includes('白衣') && scanPrompts[0].includes('穿着与衣橱') && scanPrompts[1].includes('拔剑') && scanPrompts[2].includes('黑斗篷')));
    // Entry point is currently chapter 10 -> only 前期 should be enabled, 中期 & 后期 auto-disabled
    const stagesEarly = (await get('b')).rp.lorebook.filter(e => e.stageChar === '林清雪');
    assert.equal(stagesEarly.length, 3);
    assert.ok(stagesEarly[0].name.includes('前期') && stagesEarly[0].enabled === true);
    assert.ok(stagesEarly[1].name.includes('中期') && stagesEarly[1].enabled === false);
    assert.ok(stagesEarly[2].name.includes('后期') && stagesEarly[2].enabled === false);
    // Switching entry point to end -> 后期 auto-enables, 前期 & 中期 auto-disable
    await page.selectOption('#nc_rp_entry_mode', 'end');
    await page.waitForFunction(() => $('#nc_save_status').text() === '已保存');
    const stagesLate = (await get('b')).rp.lorebook.filter(e => e.stageChar === '林清雪');
    assert.equal(stagesLate[0].enabled, false);
    assert.equal(stagesLate[1].enabled, false);
    assert.equal(stagesLate[2].enabled, true);
    // Realism enhancers: plot summary lorebook (local, zero AI), style corpus, place scanner, and behavioral constraint injection
    await click('#nc_do_rp_plot_lore');
    await idle();
    assert.ok((await get('b')).rp.lorebook.some(e => e.stageChar === '__plot__' && e.constant === true));
    await click('#nc_do_rp_corpus');
    await idle();
    await click('#nc_do_rp_extract_places');
    await idle();
    assert.equal(await page.locator('#nc_rp_place_chips .nc_char_chip').count(), 1);
    await click('#nc_do_rp_scan_places');
    await idle();
    assert.ok(await page.evaluate(() => window.placePrompt.includes('石阶') && window.placePrompt.includes('掌柜')));
    const loreCount = await page.locator('#nc_rp_lore_list .nc_lore_item').count();
    assert.ok(loreCount >= 10);
    await click('#nc_rp_lore_add');
    assert.equal(await page.locator('#nc_rp_lore_list .nc_lore_item').count(), loreCount + 1);
    await click(`#nc_rp_lore_list .nc_lore_del >> nth=${loreCount}`);
    assert.equal(await page.locator('#nc_rp_lore_list .nc_lore_item').count(), loreCount);
    const cardDl = page.waitForEvent('download');
    await click('#nc_rp_export_card');
    const cardJson = JSON.parse(fs.readFileSync(await (await cardDl).path()).toString());
    assert.equal(cardJson.spec, 'chara_card_v2');
    assert.equal(cardJson.data.name, '长篇·剧情世界');
    assert.equal(cardJson.data.extensions.world, '长篇·剧情世界_世界书');
    assert.ok(cardJson.data.post_history_instructions.includes('强化尾注：去AI味+独立意志防OOC'));
    assert.ok(cardJson.data.post_history_instructions.includes('【去AI套话】'));
    assert.ok(cardJson.data.post_history_instructions.includes('【拒绝无脑顺从】'));
    assert.ok(cardJson.data.post_history_instructions.includes('【硬性代价与因果】'));
    assert.equal(cardJson.data.character_book.entries.length, loreCount);
    assert.equal(cardJson.data.character_book.entries[0].constant, true);
    const loreDl = page.waitForEvent('download');
    await click('#nc_rp_export_lore');
    const loreJson = JSON.parse(fs.readFileSync(await (await loreDl).path()).toString());
    assert.equal(Object.keys(loreJson.entries).length, loreCount);
    assert.deepEqual(loreJson.entries['1'].key, ['主角', '阿明']);
    // Direct import into SillyTavern imports both lorebook (/api/worldinfo/edit) and character card (/api/characters/import)
    const worldPayloads = [];
    await page.route('**/api/worldinfo/edit', async route => {
        worldPayloads.push(route.request().postDataJSON());
        await route.fulfill({ status: 200, body: '{}' });
    });
    await page.route('**/api/characters/import', route => route.fulfill({ status: 200, body: '{}' }));
    await click('#nc_rp_import');
    await idle();
    assert.equal(await page.evaluate(() => window.refreshedChars), 1);
    assert.ok(await page.evaluate(() => window.refreshedWorlds >= 1));
    assert.equal(worldPayloads.length, 1);
    assert.equal(worldPayloads[0].name, '长篇·剧情世界_世界书');
    assert.equal(Object.keys(worldPayloads[0].data.entries).length, loreCount);
    await click('#nc_rp_import_lore');
    await idle();
    assert.equal(worldPayloads.length, 2);
    // Characters-only lorebook: export & direct import only character entries, and one-click rebuild
    const charsOnlyDl = page.waitForEvent('download');
    await click('#nc_rp_export_chars_lore');
    const charsOnlyJson = JSON.parse(fs.readFileSync(await (await charsOnlyDl).path()).toString());
    assert.equal(Object.keys(charsOnlyJson.entries).length, 3);
    await click('#nc_rp_import_chars_lore');
    await idle();
    assert.equal(worldPayloads.length, 3);
    assert.equal(worldPayloads[2].name, '长篇_角色世界书');
    assert.equal(Object.keys(worldPayloads[2].data.entries).length, 3);
    await click('#nc_do_rp_chars_only_lore');
    await idle();
    assert.equal(await page.locator('#nc_rp_lore_list .nc_lore_item').count(), 3);
    // Fallback download when direct import fails
    await page.unroute('**/api/characters/import');
    await page.route('**/api/characters/import', route => route.fulfill({ status: 500, body: 'err' }));
    const fallbackDl = page.waitForEvent('download');
    await click('#nc_rp_import');
    await idle();
    const fallbackJson = JSON.parse(fs.readFileSync(await (await fallbackDl).path()).toString());
    assert.equal(fallbackJson.spec, 'chara_card_v2');
    console.log('PASS RP character card, lorebook, export, direct import and fallback');
    for (const [name, buffer] of [['UTF8', Buffer.from('中文')], ['GBK', Buffer.from([0xd6, 0xd0, 0xce, 0xc4])]]) {
        await page.setInputFiles('#nc_file', { name: name + '.txt', mimeType: 'text/plain', buffer });
        await idle();
        assert.equal((await get(await value('#nc_project'))).source, '中文');
    }
    console.log('PASS UTF-8 / GBK import');
    const books = await page.locator('#nc_project option').count();
    for (let i = 0; i < books; i++) {
        await click('#nc_tools');
        await click('#nc_delete');
        await idle();
    }
    assert.equal(await value('#nc_project'), '');
    await click('#nc_tools');
    const chooser = page.waitForEvent('filechooser');
    await click('#nc_restore');
    await (await chooser).setFiles({ name: 'portable.json', mimeType: 'application/json', buffer: bytes });
    await idle();
    assert.equal((await get(await value('#nc_project'))).source, original.source);
    assert.equal(await page.locator('#nc_project option').count(), 1);
    console.log('PASS empty shelf and file chooser restore');
    await click('#nc_close');
    await page.fill('[data-nc-setting="chunkChars"]', '20000');
    assert.equal(await page.evaluate(() => host.extensionSettings.novel_continuation.summaryLength), 550);
    assert.equal(await page.evaluate(() => host.extensionSettings.novel_continuation.utilityResponseTokens), 1792);
    await page.fill('[data-nc-setting="summaryBudgetChars"]', '0');
    assert.equal(await page.evaluate(() => host.extensionSettings.novel_continuation.summaryBudgetChars), 0);
    // Independent API modes: Custom OpenAI-compatible API & SillyTavern Connection Manager Profile
    await click('#nc_wand');
    await click('#nc_tools');
    await click('#nc_open_api');
    await page.evaluate(() => {
        window.stCalls = 0;
        window.profileCalls = [];
        host.generateRaw = async () => { window.stCalls++; return 'ST'; };
        host.extensionSettings.connectionManager = { profiles: [{ id: 'prof-1', name: 'Gemini Pro', model: 'gemini-4' }] };
        host.ConnectionManagerRequestService = {
            sendRequest: async (id, messages) => { window.profileCalls.push({ id, messages }); return { content: 'OK' }; },
        };
    });
    const customReqs = [];
    await page.route('http://127.0.0.1:18080/v1/models', route => route.fulfill({
        status: 200, contentType: 'application/json', body: JSON.stringify({ data: [{ id: 'pg-gemini-4-neon' }] }),
    }));
    await page.route('http://127.0.0.1:18080/v1/chat/completions', async route => {
        customReqs.push({ auth: route.request().headers().authorization, body: route.request().postDataJSON() });
        await route.fulfill({
            status: 200, contentType: 'application/json',
            body: JSON.stringify({ choices: [{ message: { content: 'OK' } }] }),
        });
    });
    await page.selectOption('#nc_api_panel [data-nc-setting="apiMode"]', 'custom');
    await page.fill('#nc_api_panel [data-nc-setting="customApiUrl"]', 'http://127.0.0.1:18080');
    await page.fill('#nc_api_panel [data-nc-setting="customApiKey"]', 'test-secret-key');
    await click('#nc_api_panel .nc_fetch_models');
    await page.waitForFunction(() => host.extensionSettings.novel_continuation.customApiModel === 'pg-gemini-4-neon');
    await click('#nc_api_panel .nc_test_api');
    await idle();
    assert.equal(customReqs.length, 1);
    assert.equal(customReqs[0].auth, 'Bearer test-secret-key');
    assert.equal(customReqs[0].body.model, 'pg-gemini-4-neon');
    assert.equal(await page.evaluate(() => window.stCalls), 0);
    await page.selectOption('#nc_api_panel [data-nc-setting="apiMode"]', 'profile');
    await page.selectOption('#nc_api_panel [data-nc-setting="apiProfileId"]', 'prof-1');
    await click('#nc_api_panel .nc_test_api');
    await idle();
    assert.equal(await page.evaluate(() => window.profileCalls.length), 1);
    assert.equal(await page.evaluate(() => window.profileCalls[0].id), 'prof-1');
    assert.equal(await page.evaluate(() => window.stCalls), 0);
    await click('#nc_close_api');
    await click('#nc_close');
    assert.deepEqual(errors, []);
    console.log('PASS backup round-trip, invalid files, zero budget, and independent API modes');
}

(async () => {
    const browser = await chromium.launch({ channel: process.env.NC_CHROME || undefined });
    try { await check(browser); }
    finally { await browser.close(); }
})().catch(e => { console.error(e); process.exitCode = 1; });
