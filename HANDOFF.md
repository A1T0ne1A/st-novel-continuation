# 交付文档：太监小说续写（SillyTavern 扩展）

> 写给接手审查或继续开发这个项目的人（或 AI）。
> 仓库：https://github.com/A1T0ne1A/st-novel-continuation
> 本地版本 v1.1.0。下方保留 v1.0.0（`b181ee0`）的原始交接记录，旧版的“未修复”和“无自动化测试”描述仅对应当时的代码。

## v1.1.0 交接增补

- 入口仍为 `index.js`，无需构建。手机端使用可视视口高度和安全区，文件操作集中到「项目」。两个 TXT 导出按钮独立，「备份 JSON」和「恢复 JSON」针对当前单本作品。
- 数据库 `st_novel_continuation` 升为版本 2。升级事务逐条拆分旧项目，`sources` 按项目 ID 存原文，`shelf` 保存书架信息，`projects` 存其余字段。v1.0 不能读取升级后的数据库。切勿在真实用户书库上做降级测试。
- 输入合并保存，切书和生成前等待写入。失败会保留内存内容，此时可以导出 JSON。输出格式为 `{format: "st_novel_continuation", version: 1, project}`。恢复时检查结构，再用新 ID 在一个事务内写入三张表。
- 任务使用 `runTask`，项目变更使用 `changeProject`。先保存续写再请求摘要。正文编辑后以 `stale` 排除旧摘要，`draft` 存本书未使用的本章要求。原文索引只在正文源变化时重建，分段长度变化会重建分段。追加后只保留边界不变的前缀摘要。
- 生成接口优先检查宿主是否提供 `generateRawData`，其次检测 `generateRaw` 参数。不要对失败调用自动换签名重发，以免产生重复请求。停止动作依赖宿主，不能保证服务端立即停止。

### 回归验证

`node --check index.js` 检查语法。`node tests/browser.cjs` 运行独立浏览器回归测试，需要可解析的 Playwright、jQuery 3.x 和 Chromium。也可用环境变量 `NC_JQUERY` 指定本地 jQuery 文件，`NC_CHROME=chrome` 选择已安装的 Chrome。测试依赖无需放到插件目录。浏览器使用临时上下文、模拟酒馆和模型、真实 IndexedDB，所有页面请求由测试拦截。

已测旧库升级、窄屏和横屏、模拟停止、手改摘要失效、追加、百万字分段、自动保存、写入失败回滚、JSON 往返及异常输入。真实 SillyTavern 的菜单和弹窗、两类后端、手机软键盘和文件选择器仍需实机验证。后续可考虑 Token 预算、动态记忆和流式输出。

---

## 历史记录 · v1.0.0

## 1. 这是什么

这是一个 SillyTavern 第三方前端扩展，用来续写原作者断更（"太监"）的网络小说。用户导入原文 txt 后，扩展按下面的顺序工作：

1. 把原文按章节切成若干段，逐段让模型写摘要。
2. 把所有摘要整理成一份"故事档案"，包括人物、设定、主线和未回收的伏笔。另外从原文取样，分析文风。
3. 根据大纲逐章续写。每写完一章，就自动给这一章写摘要，当作后面章节的长程记忆。
4. 最后导出 txt。

所有模型调用都走 SillyTavern 当前连接的 API，扩展自己不保存任何 API key。

## 2. 交付状态

| 项目 | 状态 |
|---|---|
| 代码编写 | 完成 |
| `node --check index.js` 语法检查 | 通过 |
| `manifest.json` JSON 解析 | 通过 |
| `splitChapters` / `buildChunks` 切分逻辑（Node 中单独测试） | 通过 |
| `generateRaw` 新旧签名检测正则（Node 中单独测试） | 通过 |
| **在真实 SillyTavern 中加载和运行** | **未验证** |
| 移动端布局 | 未验证 |
| 自动化测试 | 无 |

开发环境里没有 SillyTavern，所以界面渲染、事件绑定、`getContext()` 上各个 API 的实际行为都**没有在真实环境里跑过**。审查时请优先看第 6 节列出的风险点。

## 3. 文件结构

```
manifest.json   扩展描述（入口 index.js / style.css）
index.js        全部逻辑，约 920 行，无构建步骤，无外部依赖
style.css       样式，使用 SillyTavern 的主题 CSS 变量（--SmartTheme*）
README.md       面向用户的使用说明
HANDOFF.md      本文档
```

## 4. 架构

### 4.1 依赖的 SillyTavern 接口

全部通过全局 `SillyTavern.getContext()` 获取，不用相对路径 import。这样扩展文件夹叫什么名字都不影响加载。

| 接口 | 用途 | 备注 |
|---|---|---|
| `extensionSettings` / `saveSettingsDebounced` | 保存设置 | 键名 `novel_continuation` |
| `generateRaw` | 调用模型，不带聊天上下文 | 新旧两种签名都兼容，见 4.4 |
| `stopGeneration` | 停止按钮 | 用可选链调用，不存在也不报错 |
| `callGenericPopup` / `POPUP_TYPE` | 确认框、输入框、文本框 | 不存在时退回 `confirm` / `prompt` / `alert` |
| 全局 `jQuery` / `$` / `toastr` | DOM 操作和提示 | SillyTavern 自带 |
| DOM `#extensionsMenu`、`#extensions_settings2` | 魔杖菜单入口、设置面板 | |

### 4.2 数据存储

- **设置**存在 `extensionSettings.novel_continuation`，也就是 `settings.json`。默认值见 `DEFAULT_SETTINGS`。
- **小说数据**存在浏览器 IndexedDB 里：库名 `st_novel_continuation`，对象仓库 `projects`，主键 `id`。原文可能有几 MB，放进 `settings.json` 会让 SillyTavern 每次保存设置都很慢，所以单独存。

项目对象结构：

```js
{
  id, title,
  source,          // 原文全文
  chunkChars,      // 做分段摘要时用的每段字数，用来判断设置是否改过
  summaries: [{ title, text }],   // 下标对应 buildChunks() 的段号，可能有空洞
  bible,           // 故事档案
  style,           // 文风说明
  outline,         // 后续大纲
  continuations: [{ id, title, text, summary, direction, createdAt }],
  createdAt, updatedAt
}
```

### 4.3 主要流程（index.js 中的函数）

| 功能 | 函数 | 说明 |
|---|---|---|
| 章节识别 | `splitChapters` | 正则 `CHAPTER_RE` 匹配"第X章/回/节/卷"、序章、楔子、尾声、番外、Chapter N |
| 分段 | `buildChunks` | 把章节打包成不超过 `chunkChars` 字的段，超长章节按长度硬切 |
| 分段摘要 | `summarizeOriginal` | 跳过已有摘要的段，所以可以断点续跑；每完成一段就写一次库 |
| 故事档案 | `buildBible` → `compressToLimit` | 摘要总长超过 `bibleInputChars` 时，分组合并压缩，可以压多轮 |
| 文风 | `analyzeStyle` | 取原文 10% 位置的 5000 字加结尾 7000 字作为样本 |
| 大纲 | `generateOutline` | |
| 续写 | `continueChapter` → `buildContinuationPrompt` → `parseChapter` | 写完一章再调一次模型生成该章摘要 |
| 并发控制 | `runTask` | 全局 `busy` 锁，同一时间只跑一个任务；结束后调用 `refresh()` 重新渲染 |

续写提示词由以下部分拼成，按顺序排列：

1. 系统提示词（`settings.systemPrompt`）
2. 作品名、文风说明、故事档案
3. 前情摘要（`recentSummaries`）：原文各段摘要和续写章节摘要，从最新往前取，总长不超过 `summaryBudgetChars`
4. 后续大纲
5. 最近正文：原文加续写内容的最后 `recentTextChars` 字
6. 本章要求和目标字数

### 4.4 `generateRaw` 兼容处理

SillyTavern 新版本的签名是 `generateRaw({ prompt, systemPrompt, responseLength, ... })`，旧版本是 `generateRaw(prompt, api, instructOverride, quietToLoud, systemPrompt, responseLength)`。`isObjectStyleGenerateRaw` 用 `Function.prototype.toString` 看参数列表是不是以 `{` 开头，以此判断是哪一种。

## 5. 审查清单

建议按这个顺序检查：

1. 把扩展装进 SillyTavern（复制到 `public/scripts/extensions/third-party/`，或用仓库地址安装），看控制台有没有 `[novel_continuation] loaded`，有没有报错。
2. 魔杖菜单里有没有出现「续写太监小说」；扩展面板里的设置抽屉能不能展开，改了数值刷新后还在不在。
3. 分别导入一个 UTF-8 txt 和一个 GBK txt，看中文是否乱码，章节识别是否正确。
4. 在 Chat Completion 和 Text Completion 两种 API 下各跑一次"分段摘要"，确认 `generateRaw` 走对了分支、返回的是正常文本。
5. 分段摘要跑到一半点「停止」，再点「分段摘要」，看是否从断点继续。
6. 续写一章，然后用「预览提示词」检查拼出来的内容是否合理；再试试重写、删除和导出。
7. 用一本 100 万字以上的小说测试导入速度、章节列表渲染和编辑时的卡顿情况。

## 6. 已知问题和风险

下面这些是开发者自己审出来的，**都还没修**。

### 可能影响功能

- **`generateRaw` 签名检测比较脆弱。** 如果 SillyTavern 把这个函数包了一层（比如 `bind` 或者包装函数），`toString` 看不到原始参数列表，就会误判成旧版签名。旧版签名把对象当成 prompt 传进去，不会报错，模型只会收到 `[object Object]`。更稳妥的办法是按 SillyTavern 版本号判断。
- **停止按钮不一定能中断正在进行的请求。** `stopAll` 设置了 `abortFlag` 并调用 `stopGeneration()`，但 `generateRaw` 发出的请求不一定会响应 `stopGeneration`。最坏情况下，要等当前请求返回后结果才被丢掉，用户会觉得"点了停止没反应"。
- **编辑时每敲一个字就整份写一次 IndexedDB。** 绑定在 `#nc_bible`、`.nc_cont_text` 等输入框 `input` 事件上的 `store.put(current)` 没有防抖，每次都把包含全文的整个项目对象写进去。原文几 MB 的话，打字会卡。应该加防抖，或者把原文拆到单独的记录里存。
- **「追加到当前原文末尾」之后摘要会错位。** 追加后最后一段的边界变了，但旧摘要还留着，这一段不会被重新摘要。

### 交互上的小毛病

- `generateOutline` 里输入框点"取消"时，`Number(false) || 10` 会得到 10，于是照样开始生成。取消应该直接返回。
- 导出时用确认框让用户二选一（"确定"只导出续写，"取消"导出完整版），容易误操作。应该换成两个按钮。
- `parseChapter` 判断第一行是不是标题的规则很宽松，正文第一行比较短时会被当成标题。
- `runTask` 结束时调用 `refresh()` 整页重绘，如果用户正在别的输入框里打字，焦点会丢。
- 下拉框切换项目会更新 `lastProjectId`，但 `refresh()` 自动挑选第一个项目时不会更新。

### 设计上的限制

- 数据只存在当前浏览器里，没有项目级的导入/导出（JSON 备份），换设备会丢。
- 字数预算按"字符"算，不按 token 算。模型上下文较小时需要用户手动调低设置。
- 没有流式输出，一章写完才显示出来。

## 7. 后续可以做的

- 按上面的列表修复问题，优先做 `generateRaw` 检测、输入防抖和摘要错位。
- 加项目 JSON 备份和恢复。
- 续写时流式显示。
- 用 SillyTavern 的 tokenizer 按 token 计算预算。
- 支持把故事档案导出成 SillyTavern 世界书。
