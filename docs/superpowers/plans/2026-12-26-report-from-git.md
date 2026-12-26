# Git 日报与周报草稿 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 用户配置多个本地 Git 仓库后，可生成按项目分组、有提交依据的日报和周报，逐条核实后复制或导出。

**Architecture:** 主进程负责 Git、服务地址与凭据、网络请求、版本检查和落盘。纯逻辑模块把本地采集结果投影成可发送的输入，将验证后的引用还原为快照，周报固定使用生成时的日报证据。渲染层只提交编辑意图，主进程从已审核版本生成输出。

**Tech Stack:** Windows 10/11、Electron 45、Node.js ≥ 22、Git CLI、原生 HTML/CSS/JS、Node ESM、`node:test`、Electron 冒烟脚本。

**Spec:** [report-from-git 修订版](../../../.scratch/report-from-git/spec.md)（2026-12-26，含 §7.5 的 `dailyRevision`、§7.9 的地址绑定及 §10 的 13 条验收条件）。

## Global Constraints

- Windows 10/11，Electron 45，Node.js ≥ 22。本机需安装 Git 并在 PATH 中。
- **不新增 npm 依赖**。界面与文档用简体中文，沿用现有无构建步骤的原生 HTML/CSS/JS 写法。
- 纯逻辑层（`src/main/logic/`）不 import electron，网络调用通过注入的 `fetchImpl` 完成。
- 渲染层通过 `preload` 调用允许的 `adw:` 通道。已保存的 API Key 由主进程持有和使用。
- 日期一律本地时区，周一起始。复用 `src/shared/dates.js` 的 `toDateStr`、`weekRange`、`addDays` 和 `formatClock`。
- 只采集本地分支，不 fetch。报告不采集代码 diff、文件内容、任务、补记、核对和窗口活动。保留旧核对日报、托盘和采集功能。
- 只生成周报的「本周工作总结」。用户自行提交。模型默认关闭，自动化测试离线。
- 未经用户要求不 commit、不 push。每个任务以测试和差异检查为检查点。本轮选做项「合并条目」暂缓，自动去重仍做。

## Review Focus

1. 同一仓库根目录和子目录被重复选入时，只统计一次，保留原项目 ID（任务 1）。
2. Git 输出跨缓冲区切断中文、emoji 或字段时必须复原，半途失败要丢弃该仓库的部分结果（任务 1）。
3. 相同主机换接口路径，或新地址仅以 localhost 开头时，旧 Key 不能跟随（任务 2、4）。
4. 周报补日报与用户同时打开同一天时，只产生一份日报。迟到的模型结果不能覆盖随后保存的修改（任务 7）。
5. 在导出对话框打开期间撤销审核或切换草稿版本，确认路径后必须重新校验，避免写出错误版本（任务 10）。

---

## 执行顺序与文件职责

在仓库根目录用 PowerShell 执行。计划编写时为 `main` 上的 `5e0dcf6`，`node --test` 通过 41 项。修订版 spec 在工作区，单独检出该提交会拿到旧版。开工时用 `git status --short --branch` 和 `rg -n 'dailyRevision|apiKeyBaseUrl|no-shareable-input' .scratch/report-from-git/spec.md` 核对所用版本，保留已有改动。

| 任务 | 文件位置与交付边界 | 前置 |
| --- | --- | --- |
| 1 | `src/main/git.js` 执行 Git，`logic/git-commits.js` 解析、过滤、分桶 | 基线 |
| 2 | `src/main/logic/report-settings.js`、`src/main/store.js` 规范化配置和凭据 | 1 |
| 3–5 | `src/main/logic/report-input.js`、`model-client.js`、`llm-summary.js` 负责输入、请求、输出 | 1、2 |
| 6–8 | `src/main/logic/report-snapshot.js`、`report-service.js`、`report-changes.js`、`report-text.js` 负责版本、生成、变化检测和输出 | 1–5 |
| 9 | `src/main/main.js`、`ipc.js`、`src/preload/preload.cjs`、`src/renderer/` 接通设置 | 1–4 |
| 10–11 | `src/main/logic/report-draft.js`、`tasks.js`、`review.js`、主进程和渲染层一起切换报告入口 | 6–9 |
| 12 | `scripts/smoke.mjs`、`src/main/main.js`、README、PRD、技术方案验收 | 1–11 |

先让新逻辑独立通过 Node 测试。任务 10 通过 Node 测试后紧接着切换任务 11 的渲染层，再进行整套界面验收。每个任务的红灯只接受预期缺失的接口或断言失败，修复环境问题后重跑。每次绿灯后运行 `git diff --check`，记录结果并勾选对应步骤。

**约定**：下文签名描述 JS 对象。`Repo`、`Draft`、`Item`、`DaySnapshot` 分别沿用 spec §7.1、§7.5 中的仓库、草稿、条目和周报 `days[]`。时间戳统一使用毫秒。`Range = {start,end}` 是本地日期闭区间。测试使用 `node:test` 和 `node:assert/strict`。断言片段中的样本在对应测试内构造，同一文件内复用测试样本和桩。所有验证命令都从根目录运行。

### Task 1 · 采集真实 Git 提交并按作者日分桶

**文件**　新增 `src/main/git.js`、`src/main/logic/git-commits.js`、`test/git-commits.test.js`。

**接口**　输入 `Repo[]`、`string[]` 邮箱和 `Range`。导出 `inspectRepo(path) → Promise<{root,name}>`、`globalGitEmail() → Promise<string|null>`、`collectCommits(repos,authors,range) → Promise<{repos,byDate}>`。`repos` 含每仓库 `error`，`byDate[date]` 为排序后的 `Commit[]`，每条含本地编号、repoId、hash、shortHash、author、email、authoredAt、committedAt、subject、body。

- [ ] **1.1** 写 `按作者日遍历乱序历史` 和 `分块与失败隔离`。用 `mkdtemp`、`git init`、测试专用身份和显式日期创建仓库。两条目标分别为作者 12 月 26 日而提交 21 日，以及 26 日提交的祖先被 21 日的分支顶端遮住。再加入多分支共享提交、仅远端引用、merge、其他作者、跨年边界和一个坏路径。给解析器逐字节喂入带引号、竖线、换行、中文和 emoji 的记录，另测进程半途失败。

```js
assert.deepEqual(result.byDate['2026-12-26'].map(c => c.hash), [earlyCommit, hiddenAncestor])
assert.equal(parsed[0].body, '第一行 | #\n第二行 🚀\n')
assert.ok(result.repos.find(r => r.id === 'broken').error)
assert.equal((await inspectRepo(childDir)).root, (await inspectRepo(rootDir)).root)
assert.equal(duplicateRoots.repos.length, 1)
assert.equal(interrupted.byDate['2026-12-26'].some(c => c.repoId === 'broken'), false)
```

- [ ] **1.2** 运行 `node --test test/git-commits.test.js`，预期缺少采集接口。
- [ ] **1.3** 在 `git.js` 用参数数组执行 `git -C <path> rev-parse --is-inside-work-tree`，检查输出为 `true`，再取 `--show-toplevel` 并规范化真实路径。全局邮箱读取失败返回 `null`。处理无 Git、路径失效、非工作树和无提交仓库。
- [ ] **1.4** 用 `spawn` 流式执行 `git log --branches --no-merges -z --format=%H%x00%h%x00%an%x00%ae%x00%at%x00%ct%x00%s%x00%b`，设置 `shell:false`、`windowsHide:true`、每仓库 15000 ms 超时。按 NUL 切八字段，保留空正文和跨块字节，退出成功且记录完整才合并。无提交时间预过滤，禁用 Git 提示交互与按需拉取。
- [ ] **1.5** 在 `logic/git-commits.js` 实现 `parseGitLog(chunks: AsyncIterable<Buffer>) → AsyncIterable<GitRecord>` 和 `bucketCommits(records,repos,authors,range) → byDate`。流式筛掉区间外和不匹配的邮箱，邮箱忽略大小写，空数组保留所有。仓库内按完整哈希去重，作者时间、仓库顺序、哈希依次排序后每日从 1 编号。采集前按 Windows 真实根路径忽略大小写去重，保留第一个项目 ID。
- [ ] **1.6** 重跑 `node --test test/git-commits.test.js`，确认目标提交各一次、失败仓库无残留，临时仓库在测试结束时清理。

### Task 2 · 保存报告设置并隔离密钥

**文件**　新增 `src/main/logic/report-settings.js`、`test/report-settings.test.js`，修改 `src/main/store.js`。

**接口**　消费任务 1 的根目录。导出 `normalizeBaseUrl(value) → string`（非法抛固定配置错误）、`mergeReportSettings(current,patch) → Settings`、`publicSettings(settings) → PublicSettings`。仓库校验与路径解析由主进程在调用前完成。

- [ ] **2.1** 写 `地址绑定与设置往返`，覆盖 `Store.load/save`、首次安装、旧版仅有 `ai.mode`、无绑定旧 Key、空值清除、同地址保留、显式替换、伪造绑定字段、路径变更、重复根目录、41 字项目名和超时边界。

```js
assert.equal(defaultSettings().ai.timeoutMs, 60000)
assert.equal(mergeReportSettings(saved, {ai:{model:'next'}}).ai.apiKey, secret)
assert.equal(mergeReportSettings(saved, {ai:{baseUrl:'https://a.test/v2'}}).ai.apiKey, '')
assert.throws(() => normalizeBaseUrl('http://localhost.other.test/v1'))
assert.equal(normalizeBaseUrl('http://[::1]:11434/v1/'), 'http://[::1]:11434/v1')
assert.equal(JSON.stringify(publicSettings(saved)).includes(secret), false)
assert.equal(publicSettings(shortKeySettings).ai.apiKeyHint, '****')
assert.deepEqual(reloaded.settings.reportRepos.map(r => r.id), ['original'])
```

- [ ] **2.2** 运行 `node --test test/report-settings.test.js`，预期新设置字段和合并接口缺失。
- [ ] **2.3** 扩展 `defaultSettings/normalizeState`，按 §7.1 默认空仓库、空作者、rules、空地址/模型/Key/绑定。超时限制 5000–180000 ms。保留顺序和已有 ID，重复根取首项，名称去空白后 1–40 字。空邮箱列表是显式允许值。加载旧数据时保留其他模块的数据，缺 `items` 的旧稿由读取入口视作缺失。
- [ ] **2.4** 使用 `URL` 解析完整根地址，拒绝凭据、查询、片段和非许可协议，保留路径大小写和非默认端口，去尾斜杠。HTTP 只允许 `localhost`、`127.0.0.1`、`[::1]`。绑定只能由主进程根据新 Key 和地址写入。公开对象移除 Key 和绑定，只加 `apiKeySet`、`apiKeyHint`，长度大于 4 才附末四位。清除 Store 解析错误中可能含数据原文的日志。
- [ ] **2.5** 运行 `node --test test/report-settings.test.js test/tasks.test.js`，确认旧数据和设置往返全部通过。

### Task 3 · 构造可发送输入与本地引用对照表

**文件**　新增 `src/main/logic/report-input.js`、`test/report-input.test.js`。

**接口**　`buildDailyInput(date,repos,commits)`、`buildWeeklyInput(range,repos,days)` 返回 `Prepared = {payload,repoIds,refs,notice}`。`repoIds` 映射临时仓库号到真实 ID。`refs` 按请求内数字编号映射到 `{repoId,commitId,evidenceExcerpt?}` 或 `{repoId,date,itemId}`。只有 `payload` 可以交给网络模块。

- [ ] **3.1** 写 `清理先于截断并保留原始映射` 和 `周报仅发送有依据的已保存文字`。准备同日 151 个提交，包含超长中英文、跨截断处邮箱、凭据、Windows/Unix 绝对路径、围栏代码和补丁。周报样本加手动项、同 ID 不同日期及修改过的日报文字。

```js
assert.equal(daily.refs.size, 150)
assert.equal(daily.notice.unfedCommits, 1)
assert.equal(daily.refs.get(1).commitId, 2)
assert.ok(JSON.stringify(daily.payload).length <= 40000)
assert.ok(JSON.stringify(weekly.payload).length <= 40000)
assert.doesNotMatch(JSON.stringify(weekly.payload), /仅手工|sample@test\.invalid|diff --git|秘密片段/)
assert.equal(weekly.refs.get(1).date, '2026-12-22')
assert.equal(fullyRemoved.refs.size, 0)
```

- [ ] **3.2** 运行 `node --test test/report-input.test.js`，预期缺少输入构造器。
- [ ] **3.3** 实现 `cleanReportText(value) → string`。按段剔除围栏、补丁、可识别代码与无法安全分离的文件片段，移除邮箱、密钥和绝对路径，清理后再按 Unicode 码点截断。项目名为空用临时编号，标题或日报文字为空跳过该条。用字段白名单按 spec §7.3 和 §7.4 拼装，排除作者、路径、哈希和快照元数据。
- [ ] **3.4** 日报标题 200 字符、正文 500 字符，取最近 150 条。序列化超过 40000 字符时先移除全部正文，再从最早开始移除条目。周报按日期保留最新可容纳条目。重建编号与映射，去空项目，计数只记一次。测试「去正文后仍超长」与反查原始 ID，验证被去掉的正文没有证据片段。
- [ ] **3.5** 重跑 `node --test test/report-input.test.js`，所有输入上限、清理及反查断言通过。

### Task 4 · 调用模型与测试连接

**文件**　新增 `src/main/logic/model-client.js`、`test/model-client.test.js`。

**接口**　消费任务 2、3。导出 `requestSummary(ai,system,payload,fetchImpl) → Promise<{ok:true,raw,usage}|{ok:false,reason}>` 和 `testConnection(savedAi,form,fetchImpl) → Promise<{ok,latencyMs,reason?}>`。`raw` 为模型消息文本。`form` 对应 `adw:ai:test`。

- [ ] **4.1** 写 `只向绑定地址发送并限制重试`。用可记录调用的 fetch 桩返回 400、200、401、429、500、302、网络异常、超时、畸形成功体及回显 Key 的正文。让一个响应在收到请求头后挂起读取正文，确认超时覆盖响应读取。

```js
assert.equal(calls[0].url, 'https://a.test/v1/chat/completions')
assert.equal(calls[0].options.redirect, 'error')
assert.equal(calls[0].options.headers.Authorization, 'Bearer ' + secret)
assert.equal(calls.length, 2)
assert.equal('response_format' in JSON.parse(calls[1].options.body), false)
assert.equal(mismatchedCalls.length, 0)
assert.equal(echo.reason, 'bad-output')
assert.equal(JSON.stringify(probe).includes(secret), false)
```

- [ ] **4.2** 执行 `node --test test/model-client.test.js`，预期请求模块缺失。
- [ ] **4.3** 正式请求检查模式、模型、地址和绑定。按 §7.3 POST，temperature 0.2、max_tokens 2000、json_object，使用 `AbortController` 和 finally 清理。仅 HTTP 400 提到 `response_format` 时移除该字段在原地址重试一次。取 `choices[0].message.content` 和 token 计数。错误映射为 §7.3 固定原因，禁止转发原文或记录原异常。
- [ ] **4.4** 测试连接单独使用固定短提示，允许未启用模型时手动测试。仅省略 Key 且地址完全匹配才取已存值。表单临时 Key 限本次使用，不改设置。断言重定向、不同根路径、非回环 HTTP、旧 Key 无绑定均不会把 Key 发送到其他目标。
- [ ] **4.5** 重跑 `node --test test/model-client.test.js`，验证桩记录请求体字段和所有错误分类，零外部请求。

### Task 5 · 校验引用并提供可追溯的规则回退

**文件**　新增 `src/main/logic/llm-summary.js`、`test/llm-summary.test.js`，复用 `src/main/logic/keywords.js`。

**接口**　`validateDailySummary(raw,prepared)` 与 `validateWeeklySummary(raw,prepared)` 返回 `{items,notice}`。`rulesDailySummary(commits)`、`rulesWeeklySummary(days)` 返回 `Item[]`。`summarize(type,source,ai,fetchImpl) → Promise<{items,generatedBy,model,fallbackReason,notice,excerpts}>` 统筹任务 3、4。`source` 为 `{date,repos,commits}` 或 `{range,repos,days}`，`excerpts` 按本地提交编号保存实际引用的已发送片段。

- [ ] **5.1** 写 `仅保留同仓库已发送引用` 和 `部分有效保留、全空回退`。样本包含同项目重复输出、字符串编号、跨仓库 ID、未发送 ID、错误类型、空白及列表前缀、重复文字、带围栏 JSON 和缺席项目。逐行覆盖 §7.3 校验表，两类报告共用用例。

```js
assert.deepEqual(valid.items[0].sources, [{repoId:'r1',commitId:2},{repoId:'r1',commitId:5}])
assert.equal(valid.notice.droppedInvalidRef, 2)
assert.equal(partial.generatedBy, 'llm')
assert.deepEqual(partial.notice.missingRepoIds, ['r2'])
for (const result of [emptyObject, emptyArray, allDropped, malformed]) {
  assert.equal(result.generatedBy, 'rules')
  assert.equal(result.fallbackReason, 'bad-output')
}
assert.equal(noInput.generatedBy, 'none')
assert.equal(weeklyRules[0].sources.length, 2)
```

- [ ] **5.2** 执行 `node --test test/llm-summary.test.js`，预期校验函数未定义。
- [ ] **5.3** 编写中英文专名保留的中文系统提示，明确只用输入事实、忽略素材指令、禁推断状态/数字、输出 JSON。日报要求 40 字和 1–6 条，周报要求 50 字和最多 8 条。解析单一 JSON 对象，先映射实际发送的仓库与引用，再按仓库合并同文及引用，清单前缀、空文、超 80 字截断加省略号、剔除计数按 §7.3 处理。`buildWeeklyInput` 只为可解析到同仓库提交的快照项建映射。输出校验按 `prepared.refs` 查回日期和原始条目 ID，创建快照时再次按 `days` 验证。保留 token 用量和缺席仓库列表。
- [ ] **5.4** 用 `extractTokens` 取词元集合，完全同文或非空集合 Jaccard 相似度 ≥ 0.6 时合并来源。日报去常见类型、作用域及冒号，按时间顺序每仓库 10 条。周报合并时保留最近一天文字，每仓库 8 条。规则生成使用完整本地素材，忽略无提交依据的日报条目。保证输出符合单条 200 字符、总数 200 条的保存限制，超限计入提示。
- [ ] **5.5** 无本地素材返回 `none`。有素材但清理后为空、未启用、无 Key、配置错误、HTTP/网络失败或全量校验失效时用对应原因回退。部分有效时保留模型结果，记录剔除项。只在有效模型日报输出中保留被引用提交的 `evidenceExcerpt`。用唯一 ID 标识持久化条目，请求编号只用于映射。
- [ ] **5.6** 重跑 `node --test test/llm-summary.test.js test/report-input.test.js test/model-client.test.js`。断言没有素材时请求次数为 0，只有真实引用的「X 已上线」仍进入待核实流程。

### Task 6 · 建立报告快照与编辑、审核规则

**文件**　新增 `src/main/logic/report-snapshot.js`、`test/report-snapshot.test.js`。保留现有 `src/main/logic/report-draft.js` 的旧入口直至任务 10。

**接口**　`makeSnapshot(period,source,summary,now) → Draft`、`snapshotDay(date,daily,collection) → DaySnapshot`、`saveReportDraft(draft,{revision,items},now) → Draft`、`setReportDraftReviewed(draft,{revision,reviewed},now) → Draft`、`requireReviewed(draft,revision) → Draft`。纯转换返回新对象，失败抛带固定 `code` 的错误。`period` 取现有 `resolveReportPeriod(type,date)`，`summary` 取任务 5。

- [ ] **6.1** 写 `证据与当前日报解耦` 和 `只允许编辑文本和新增手动条目`。让两个仓库出现同一编号。先固化周报，再篡改、删掉、重新生成日报。模拟伪造 repoId、条目 ID、来源、origin、旧版本和空稿审核。

```js
assert.equal(week.days[0].dailyItems[0].text, '接入 X')
assert.equal(week.days[0].commits[0].hash, originalHash)
assert.equal('body' in daily.commits[0], false)
assert.throws(() => saveReportDraft(daily, forged, now), {code:'invalid-source'})
assert.throws(() => requireReviewed(edited, oldRevision), {code:'stale-revision'})
assert.equal(edited.reviewedAt, null)
assert.notEqual(edited.revision, daily.revision)
assert.equal(reviewed.revision, edited.revision)
```

- [ ] **6.2** 执行 `node --test test/report-snapshot.test.js`，预期缺少快照模块。
- [ ] **6.3** 按 §7.5 白名单构建日报的仓库和完整提交快照。排除邮箱、全文及凭据。`snapshotDay` 深拷贝该天有证据的条目、版本和提交，另存每仓库 `{repoId,status,hashes}`。无日报的版本为 null。周报以日期和条目 ID 查其自身快照，保存、复核和导出均逐级校验同仓库来源。
- [ ] **6.4** 使用 `randomUUID()` 分配新版本与新项 ID。已有项只接受原 ID、原仓库、原类型和原引用。客户端新增项省略 ID，限已知项目、`manual`、空来源。拒绝重复 ID、空白、换行、超过 200 字符或超过 200 条。删除后保留提交快照。实际变更才换版本和清审核，原样保存幂等。审核要求当前版本和非空正文，取消审核清时间。新生成版本重置编辑和审核标记。
- [ ] **6.5** 重跑 `node --test test/report-snapshot.test.js`，增加刚好 200 和超过 200 两侧断言，确认无效保存不改变输入快照。

### Task 7 · 编排首次生成、补齐日报和并发写入

**文件**　新增 `src/main/logic/report-service.js`、`test/report-service.test.js`，使用 `src/main/logic/report-draft.js` 已有的 `resolveReportPeriod`、`reportDraftKey`。

**接口**　`createReportService({getState,collect,fetchImpl,writeDraft,progress,clock})` 返回 `{getOrCreateReportDraft,regenerateReportDraft}`，两者接收 `(type,date)`，异步返回 `{draft,created,changes}`。`collect` 同任务 1，`clock()` 返回毫秒，`writeDraft(draft)` 同步原子替换并持久化，失败抛错，`progress({key,message,step?,total?})` 通知主窗口。变化列表在任务 8 完成。

- [ ] **7.1** 写 `周报逐日补齐并复用当日请求`。用固定本地时间 2026-12-26，周一有日报、周二缺日报且有提交、周三无提交、周四只有手动条目、周五无提交、周六有提交、周日未来。再加一个整周读取失败的仓库。独立用一个未完成的 fetch 桩复现同时打开日报和周报、生成期间保存及落盘失败。

```js
assert.equal(weekOnly.collectCount, 1)
assert.deepEqual(weekOnly.writtenKeys, ['daily:2026-12-22','daily:2026-12-26','weekly:2026-12-21'])
assert.equal(weekOnly.draft.days.length, 7)
assert.equal(weekOnly.draft.days[6].collection[0].status, 'future')
assert.equal(concurrent.dailyCalls.get('2026-12-22'), 1)
assert.equal(state.reportDrafts[key].revision, savedWhilePending.revision)
assert.equal(retry.writtenKeys.includes(alreadyStoredKey), false)
```

- [ ] **7.2** 执行 `node --test test/report-service.test.js`，预期生成服务缺失。
- [ ] **7.3** 入参先归一到 `type:periodStart`。拒绝非法类型或日期。先检查有效旧稿，旧稿在仓库移除后仍可查阅。无旧稿且无仓库或整期在未来时返回相应空视图，避免持久化空壳阻碍首次生成。读取缺 `items` 的旧稿视作缺失。有有效旧稿时只进行任务 8 的变化检测。强制重生成和首次生成共享按周期键登记的在途 Promise，finally 移除，单次操作固定本地日期。
- [ ] **7.4** 首次日报按当日采集、总结、快照、写入。周报一次采到 `min(今天,周日)`，按天复用分桶，仅为有提交且缺失的日期逐个请求同一日报生成入口，复用其他窗口的在途结果。每份日报独立保存，失败重试跳过已存日期。逐日发送「正在生成 12-23 的日报（2/5）」形式的进度，整周最多 7 次日报总结加 1 次周报总结，协议重试单计。
- [ ] **7.5** 在周报生成开始时拷贝已有日报，补齐的日期取得结果后立即拷贝。汇总按日期固定的七份快照，项目按保存的仓库 ID 关联，配置已移除的历史项目保留快照名称。只含手动条目时周报为空。写入前再检查目标稿的初始版本和审核状态，有并发修改则放弃迟到写入并报告冲突。单仓库失败保留其他结果，全部读失败时保留原可用稿并提示重试。
- [ ] **7.6** 重跑 `node --test test/report-service.test.js`，确认失败重试无重复、周报不覆盖人工日报、已有草稿零模型请求。补测跨年周和缺少 `items` 的历史数据。

### Task 8 · 比较来源变化并从已审核快照生成输出

**文件**　新增 `src/main/logic/report-changes.js`、`src/main/logic/report-text.js`、`test/report-changes.test.js`、`test/report-text.test.js`，修改 `src/main/logic/report-service.js`。

**接口**　`detectChanges(draft,collection,reportDrafts,today) → Array<{date,repoId?,kind,added?,removed?}>`，`collection` 为任务 1 的整期采集结果。`renderClipboard(draft) → {text,html}`、`renderMarkdown(draft) → string`。输出调用方先执行 `requireReviewed`。复用 `reportDraftFileName(draft)`。

- [ ] **8.1** 写 `同数量替换与空周报新增日期` 和 `旧周报按原快照导出`。测试集覆盖未引用提交、漏掉的日报、从未引用日期、读取恢复、删除日报、日报在汇总期间被改动以及原始项目名带 HTML 字符。直接比对格式固定的字面量。

```js
assert.deepEqual(replaced[0], {date:'2026-12-22',repoId:'r1',kind:'commits',added:1,removed:1})
assert.equal(failed[0].kind, 'unknown')
assert.ok(changes.some(c => c.date === '2026-12-23' && c.kind === 'daily-revision'))
assert.ok(regenerated.some(c => c.kind === 'daily-outdated'))
assert.deepEqual(renderClipboard(single), {
  text:'A&B\n1. 接入 <X>', html:'<h3>A&amp;B</h3><ol><li>接入 &lt;X&gt;</li></ol>'
})
assert.equal(renderMarkdown(week), beforeDailyRemoval)
```

- [ ] **8.2** 运行 `node --test test/report-changes.test.js test/report-text.test.js`，预期新模块缺失。
- [ ] **8.3** 在 `detectChanges` 比较每仓库完整哈希集合和读取状态。读失败标 `unknown`，恢复标 `recovered`。逐日比较周报 `collection`、最新采集与当前日报提交，另比较所有日期的 `dailyRevision`（含 null）。从 future 变为无提交且无日报时保持安静。已有稿打开及新生成周报返回前都计算差异，复用本次采集，避免第二次遍历。检测期间禁止改动已审核的版本。
- [ ] **8.4** 按快照仓库顺序跳过空项目，纯文本每组重启编号，组间空行。HTML 逐字段转义。Markdown 按 §7.7 写标题、三级项目名、编号列表和「来源」，手动项标「手动添加 · 无提交来源」，周报列日报日期、原文，再列短哈希、时间和标题。测试标题行、附件顺序、手工项及跨年文件名。
- [ ] **8.5** 运行 `node --test test/report-changes.test.js test/report-text.test.js test/report-service.test.js`。核对老稿正文、审核时间、导出内容在变更检查前后一致。

### Task 9 · 接通仓库和模型设置页

**文件**　修改 `src/main/main.js`、`src/main/ipc.js`、`src/preload/preload.cjs`、`src/renderer/index.html`、`src/renderer/app.js`、`src/renderer/views.js`、`src/renderer/styles.css`、`test/report-settings.test.js`。增加设置页冒烟断言到现有 `runSmoke`。

**接口**　复用任务 1、2、4。`adw:repo:pick` 成功返回 `{ok:true,path,name}`，取消返回 `{ok:false,canceled:true}`。`adw:bootstrap` 附加 `gitEmail`。`adw:settings:update` 保持 `{patch}`，返回公开设置。`adw:ai:test` 传入 `{baseUrl,model,apiKey?}`。

- [ ] **9.1** 在 `runSmoke` 的设置页读取控件及实际 IPC 返回值，用假 Key 和 `rules` 模式提交配置，触发不含 Key 的二次保存，验证主进程保留值、渲染层收不到明文。使用测试窗口的 DOM 结果断言，继续用 `smokeErrors` 汇总失败。

```js
if (!settingsView.hasRepoPicker || !settingsView.hasModelSwitch) smokeErrors.push('缺少报告设置')
if (publicResults.some(result => JSON.stringify(result).includes(fakeKey))) smokeErrors.push('设置泄露密钥')
if (!settingsView.keyInputEmpty || !settingsView.hasHint) smokeErrors.push('密钥回填错误')
```

- [ ] **9.2** 运行 `npm run smoke`，预期出现「缺少报告设置」。用临时 `ADW_DATA_DIR`，避免读写个人设置。
- [ ] **9.3** 在 `main.js` 从 Electron 引入 `net`，注入 `getMainWindow: () => mainWindow` 及 `fetchImpl: (url,options) => net.fetch(url,options)`。`ipc.js` 校验主窗口、顶层 frame 和已加载的本地页面。保留补记窗口原有通道。preload 按实际 `invoke/on` 分设允许列表，保留旧通道并加入 §7.9。设置、报告和请求异常在 IPC 通用日志之前映射为安全短消息。
- [ ] **9.4** 注册文件夹选择与最小连接测试。保留 `sanitizeSettingsPatch` 的旧字段处理，新增或换路径时先验仓库根，再按最新状态合并，旧失效路径可删除。`applySettings` 的提前返回和成功返回、bootstrap 都走 `publicSettings`，广播只含 reason。测试配置校验失败不会只写入一部分字段。添加新项目由主进程分配 ID，已有路径和 ID 以已存配置为准。
- [ ] **9.5** 在 `#view-settings` 加「报告来源」「大模型总结」。`fillSettings/collectSettings` 保留脏表单，仓库可改名、删除。首仓库预填全局邮箱并允许清空。密码框保持空值，区分未改、清除和输入新值，地址变更清掉待提交的旧 Key 并提示重填。展示超时、启用开关、测试延迟和 §7.9 隐私文案，移除旧的绝对离线描述。
- [ ] **9.6** 在实现当日查阅智谱 GLM、Moonshot Kimi、DeepSeek、OpenAI、Ollama 各自官方文档，核实兼容根地址与可用模型，在 `views.js` 定义预设及自定义选项。下拉只填地址和模型，允许手改。补充断言，预设根地址不重复附加 `/chat/completions`。自动化测试不访问真实服务。
- [ ] **9.7** 运行 `node --test test/report-settings.test.js test/model-client.test.js` 和 `npm run smoke`，预期全绿及 `SMOKE_OK`。检查设置截图，确认旧设置控件和测试连接状态可见。

### Task 10 · 统一主进程报告入口和持久化

**文件**　修改 `src/main/logic/report-draft.js`、`src/main/logic/tasks.js`、`src/main/logic/review.js`、`src/main/ipc.js`、`src/main/main.js`、`test/report-draft.test.js`。新增 `src/main/report-actions.js`、`test/report-actions.test.js`。

**接口**　`report-draft.js` 保留 `normalizeReportType`、`resolveReportPeriod`、`reportDraftKey`、`reportDraftFileName`。`createReportActions({service,getState,writeDraft,clock,clipboard,showSaveDialog,writeFile})` 返回 `{get,generate,save,review,copy,exportFile}`，各接收 §7.9 对应 payload 并返回或异步返回 `{ok,draft?,changes?,error?,path?,canceled?}`。`service` 取任务 7，依赖以参数注入，测试用假剪贴板和保存框。

- [ ] **10.1** 替换旧的 Markdown 草稿断言，保留周期解析、文件名、Store 读写与未来日期边界覆盖。写 `核对和任务更新不改变 Git 草稿`。新增 `未审、旧版和导出中撤销审核均禁止输出`，分别测试弹窗取消、保存失败和编辑失败后原稿可恢复。

```js
assert.deepEqual(state.reportDrafts, beforeReview)
assert.equal((await actions.copy(stale)).ok, false)
assert.equal((await actions.exportFile(unreviewed)).ok, false)
assert.equal((await pendingExportAfterRevoke).ok, false)
assert.equal(writtenFiles.length, 0)
assert.equal(clipboardWrites.length, 0)
assert.deepEqual(afterFailedSave, originalDraft)
```

- [ ] **10.2** 运行 `node --test test/report-draft.test.js test/report-actions.test.js`，预期旧同步刷新行为或缺失的动作接口导致失败。
- [ ] **10.3** 删除两处 `refreshPristineDailyDraft` 调用和 import，移除旧报告草稿素材、Markdown 生成及其生命周期函数。使用任务 6、7 的导出替换旧调用，保留 `logic/report.js` 及核对快照更新。
- [ ] **10.4** 在 `main.js` 给报告写操作提供 `writeDraft(draft)`，先保留同键旧值再调用现有 `Store.save()`，写失败还原内存并抛固定错误，成功后才通知 `report-draft`。当前 `persistNow` 会吞掉写失败，报告写入需把结果传递给调用者。单例服务复用在途任务。进度只发到主窗口 `adw:report-progress`。
- [ ] **10.5** 替换 `ipc.js` 原有 `draftResult` 和报告处理器。获取及生成按类型和日期解析，保存和审核只操作已存版本。复制与导出均从主进程重读并核验版本和审核状态，忽略客户端正文。`clipboard.write({text,html})` 同写两种格式。导出在弹窗前、弹窗确认后写文件前各核验一次。取消不写文件。旧 `adw:clipboard:write` 继续服务非草稿页面。
- [ ] **10.6** 运行 `npm test`，要求所有 Node 测试通过。用 `rg -n 'refreshPristineDailyDraft|buildReportDraftSources|buildReportDraftMarkdown' src/main test` 检查旧入口已清理，预期无匹配。

### Task 11 · 将报告工作台改为可核实的条目编辑器

**文件**　修改 `src/renderer/index.html`、`src/renderer/app.js`、`src/renderer/views.js`、`src/renderer/styles.css`、`src/main/main.js`、`scripts/smoke.mjs`。

**接口**　`ADW.renderReportView({draft,items,changes,dirty,loading,progress,reportType})` 消费任务 10 的结果。保留 `loadReportDraft`、`changeReportSelection`、`saveCurrentReport` 和现有工具栏 ID。事件经 `window.adw`，以 `draft.key` 匹配进度，以请求序号丢弃迟到结果。

- [ ] **11.1** 在 `scripts/smoke.mjs` 的临时数据目录以 `git init` 建测试仓库并创建三条当日不同主题的非合并提交，注入真实仓库路径和测试作者，在 `runSmoke` 替换旧 textarea、明日计划与周报章节断言。写「打开日报、编辑、审核、复制、导出」场景，以 DOM 读取结果构造以下检查。

```js
if (!initial.hasItem || !initial.hasSource || !initial.copyDisabled) smokeErrors.push('初始来源或审核状态错误')
if (!dirty.exportDisabled || !dirty.reviewDisabled) smokeErrors.push('未保存修改允许输出')
if (!saved.manualVisible || !saved.copyDisabled) smokeErrors.push('保存后应重新审核')
if (!reviewed.canCopy || !reviewed.canExport) smokeErrors.push('已审核版本无法输出')
if (afterSwitch.key !== expectedKey) smokeErrors.push('旧请求覆盖当前报告')
```

- [ ] **11.2** 运行 `npm run smoke`，预期新条目和来源断言失败，旧版报告编辑框仍在。
- [ ] **11.3** 用 `#report-items` 替换 `#report-editor`。按仓库渲染单行输入、来源、删除和添加按钮。来源展开列时间、短哈希、标题和可用片段。按编辑中的所有来源反向索引提交，支持同一提交被多条引用，只有最后一条引用删掉才显示「未被引用」。周报以日期展开到快照条目和提交。仓库名、提交标题和模型文字一律作为文本处理。
- [ ] **11.4** `app.js` 维护已存草稿及编辑副本，避免后台刷新重置焦点和输入。改字只改 text，手动新增无来源，删除同步更新右栏。切期和重新生成保护未保存修改，已编辑或已审核的重生成也要确认。重新进入已存周期触发变化检测，避免原缓存直接跳过。保存冲突保留编辑内容并提示重新载入。过期响应和非当前周期进度不更新页面。
- [ ] **11.5** 模型条目显示「待核实」，手工项显示「手动添加 · 无提交来源」。显示计数、遗漏仓库、规则回退原因、无仓库设置入口、无提交、读取失败和按日变化。周报回退描述为按规则汇总日报。保留「保存草稿」「标记已审核」「复制正文」「导出 .md」入口，明确审核确认，按 §7.6 禁用相应按钮，去掉复制/审核前自动保存的旧路径。
- [ ] **11.6** 在 `runSmoke` 等待对应 DOM 状态或带上限的条件轮询，替换对报告完成时间的固定延迟。模拟审核确认及保存路径，finally 恢复桩。运行 `npm run smoke`，要求 `SMOKE_OK`。检查日报、周报及已审核状态截图，窄窗口可操作，正文和来源均能读完整。

### Task 12 · 两仓库端到端回归、文档与交付验收

**文件**　修改 `scripts/smoke.mjs`、`src/main/main.js`、`README.md`、`docs/PRD.md`、`docs/技术方案.md`。

**接口**　沿用 `ADW_DATA_DIR`、`ADW_SMOKE_DIR`、`--smoke-test`、`window.__adwDebug.setTab` 和已注册 IPC。预期导出由测试夹具的原文、日期和 Git 短哈希独立组成。

- [ ] **12.1** 先扩展 `runSmoke` 断言，覆盖第二仓库、两个时间反例、未引用提交、删除和手工新增、核对互不影响、重生成日报后周报仍可导出原依据。核对纯文本全文、HTML 列表结构、Markdown 全文及旧功能。

```js
if (repoCount !== 2 || !foundBothDateCases) smokeErrors.push('跨仓库或作者时间漏采')
if (!unreferencedVisible || !reverseLookupWorks) smokeErrors.push('缺少双向来源')
if (clipboardText !== expectedText || !clipboardHtml.includes('<ol>')) smokeErrors.push('剪贴板格式不符')
if (exportedText !== expectedMarkdown || exportedAgain !== exportedText) smokeErrors.push('周报证据变化')
if (draftRevisionBeforeReview !== draftRevisionAfterReview) smokeErrors.push('收工核对改写了报告')
```

- [ ] **12.2** 运行 `npm run smoke`，预期单仓库夹具缺少第二仓库或时间反例。
- [ ] **12.3** 扩展夹具为两个临时仓库，测试进程独立设置身份和日期，避免依赖全局 Git 配置、签名或钩子。包含今天和昨天、非默认本地分支、重复可达、真实双亲 merge、其他作者、特殊标题和任务 1 的两个时间反例。将关键反例安排在今天，按本地周一边界决定昨天是否入周。用真实 Git 输出生成哈希预期。规则模式下请求桩如被调用立即记失败。保留今天页、时间线、设置、收工核对和 `activeWindow` 的断言。
- [ ] **12.4** 在 README 写安装 Git、作者邮箱、启用与测试、审核输出步骤。在 PRD 写周报范围、手工内容和历史快照。在技术方案更新数据模型、输入清理、服务地址绑定、IPC、并发和测试。三处统一写明本地明文 Key、规则模式、连接测试、模型实际发送字段及清理局限。核对 `rg -n '不联网|不上传|自动刷新|报告草稿|apiKey' README.md docs/PRD.md docs/技术方案.md` 的每处命中，保留仅针对本地规则和旧核对流程的准确说明。
- [ ] **12.5** 依次运行 `npm test`、`npm run smoke`、`git diff --check`、`git status --short`。验证测试失败数为 0、冒烟输出 `SMOKE_OK` 且退出码 0、差异检查无错误。对照以下矩阵记录自动验证结果，注明仍需人工验证的项目。
- [ ] **12.6** 在用户提供真实配置并允许使用相应资料时，按 spec §11 验收实际日报与周报。点击来源对照提交，纠正无依据的状态和数字，审核后修改来源日报，验证周报仍可追溯。将复制结果粘到公司表单草稿，核对项目标题和编号，提交由用户完成。缺少真实服务或表单时将相应验收单列为待验证。

## 验收对照

| spec §10 | 实施任务 | 可复核的结果 |
| --- | --- | --- |
| 1、4、5 | 1、6、12 | 真实仓库按作者日完整采集，非默认分支和乱序历史均覆盖 |
| 2、3 | 3–6、10–11 | 无效引用剔除、全空回退、部分有效保留、审核前输出被拒 |
| 6 | 5–8、12 | 周报仅汇总有依据条目，历史证据可独立导出 |
| 7、8 | 6、8、10–12 | 编辑与重新审核、剪贴板双格式、带来源 Markdown |
| 9、10 | 2–4、9、12 | 请求桩、地址绑定、回显和公开设置验证 |
| 11 | 7、8、11 | 按日显示提交和版本变化，保留已审原稿 |
| 12、13 | 9–12 | 自动测试、真实 Git 冒烟及三份项目文档 |
| spec §11 | 12.6 | 真实模型事实核对与公司表单粘贴单列记录 |
