// Electron 冒烟断言，由主进程在 --smoke-test 模式下加载。
import { app, clipboard, dialog } from 'electron';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { activeWindow } from 'active-win';
import { toDateStr, addDays, startOfWeek } from '../src/shared/dates.js';

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function runSmoke({ mainWindow, state, dataDir, getModelRequests }) {
  const smokeErrors = [];
  const outDir = process.env.ADW_SMOKE_DIR || '';
  const expectedUserData = path.resolve(dataDir, 'userData');
  const actualUserData = path.resolve(app.getPath('userData'));
  if (actualUserData.toLowerCase() !== expectedUserData.toLowerCase()) {
    smokeErrors.push(`冒烟 userData 未隔离：${actualUserData}`);
  }
  const wc = mainWindow.webContents;
  wc.on('console-message', (event) => {
    const msg = event && event.message;
    const lvl = event && event.level;
    if (lvl === 'error' || lvl === 3) smokeErrors.push(String(msg));
  });
  // 轮询页面上的条件直到成立或超时，替代对渲染完成的固定等待
  const waitFor = async (label, probe, timeoutMs = 20000) => {
    const startedAt = Date.now();
    for (;;) {
      let ok = false;
      try {
        ok = Boolean(await wc.executeJavaScript(probe));
      } catch {
        ok = false;
      }
      if (ok) return true;
      if (Date.now() - startedAt > timeoutMs) {
        smokeErrors.push(`等待超时：${label}`);
        return false;
      }
      await delay(80);
    }
  };
  const waitForFile = async (label, file) => {
    const startedAt = Date.now();
    while (!fs.existsSync(file)) {
      if (Date.now() - startedAt > 10000) {
        smokeErrors.push(`等待超时：${label}`);
        return false;
      }
      await delay(100);
    }
    return true;
  };
  // 报告页渲染完成（且是指定的这一期）时为真
  const reportReady = (key) => `(() => { const body = document.querySelector('#report-body'); return Boolean(body) && body.dataset.ready === '1' && body.dataset.key === ${JSON.stringify(key)}; })()`;
  const read = (literal) => wc.executeJavaScript(`(${literal})`);
  const click = (selector) => wc.executeJavaScript(`document.querySelector(${JSON.stringify(selector)})?.click()`);
  const REVIEWED = "document.querySelector('#report-status').textContent.includes('已审核')";
  const ITEM_TEXTS = "[...document.querySelectorAll('#report-items .report-item-text')].map((el) => el.value)";
  const UNREFERENCED = "document.querySelectorAll('#report-sources .source-commit.is-unreferenced').length";

  const todayStr = toDateStr(new Date());
  const yesterdayStr = addDays(todayStr, -1);
  const weekStart = startOfWeek(todayStr);
  const weekEnd = addDays(weekStart, 6);
  const dailyKey = `daily:${todayStr}`;
  const weeklyKey = `weekly:${weekStart}`;
  const gitEnv = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(dataDir, 'no-global-config') };

  // 预期不依赖应用代码：夹具清单记着每条提交的角色，哈希、短哈希和作者时间都直接取自 git 的输出
  const fixture = JSON.parse(fs.readFileSync(path.join(dataDir, 'smoke-fixture.json'), 'utf8'));
  const gitFacts = new Map();
  const factsOf = (commit) => {
    if (!gitFacts.has(commit.hash)) {
      const [hash, shortHash, at] = execFileSync('git', ['-C', fixture.repos[commit.repo].path, 'show', '-s', '--format=%H%n%h%n%at', commit.hash], { env: gitEnv, encoding: 'utf8', windowsHide: true }).trim().split('\n');
      const local = new Date(Number(at) * 1000);
      gitFacts.set(commit.hash, { hash, shortHash, clock: `${String(local.getHours()).padStart(2, '0')}:${String(local.getMinutes()).padStart(2, '0')}` });
    }
    return gitFacts.get(commit.hash);
  };
  const commitsOf = (...roles) => fixture.commits.filter((commit) => roles.includes(commit.role));
  const byTime = (list) => [...list].sort((a, b) => a.time.localeCompare(b.time) || a.id - b.id);
  const TODAY_ROLES = ['today', 'today-edited', 'today-removed', 'today-counter-author-date', 'today-counter-old-tip', 'today-open-branch'];
  const todayCommits = (repo) => byTime(commitsOf(...TODAY_ROLES).filter((commit) => commit.repo === repo));
  const yesterdayCommits = (repo) => byTime(commitsOf('yesterday').filter((commit) => commit.repo === repo));
  const stripType = (subject) => subject.replace(/^(feat|fix|docs|refactor|test|chore)(\([^)]*\))?!?:\s*/, '');
  const EDITED_TEXT = '已核对：接入订单校验';
  const MANUAL_TEXT = '手动补充：和测试确认了口径';
  const MANUAL_MARK = '手动添加 · 无提交来源';
  // 日报编辑后的样子：改写最早的一条、删除第二条、在仓库 A 末尾加一条手动内容
  const editedDaily = ['a', 'b'].map((key) => {
    const items = todayCommits(key)
      .filter((commit) => commit.role !== 'today-removed')
      .map((commit) => ({ text: commit.role === 'today-edited' ? EDITED_TEXT : stripType(commit.subject), commits: [commit] }));
    if (key === 'a') items.push({ text: MANUAL_TEXT, commits: [] });
    return { name: fixture.repos[key].name, items };
  });
  const itemLines = (items) => items.map((item, index) => `${index + 1}. ${item.text}`);
  const commitBullet = (indent, commit) => `${indent}${factsOf(commit).clock} \`${factsOf(commit).shortHash}\` ${commit.subject}`;
  const expectedDailyText = editedDaily.map((group) => [group.name, ...itemLines(group.items)].join('\n')).join('\n\n');
  const expectedDailyMarkdown = [
    `# 日报 · ${todayStr}`, '',
    editedDaily.map((group) => [`### ${group.name}`, '', ...itemLines(group.items)].join('\n')).join('\n\n'), '',
    '## 来源', '',
    editedDaily.map((group) => ['### ' + group.name, '', ...group.items.flatMap((item, index) => [
      `${index + 1}. ${item.text}`,
      ...(item.commits.length ? item.commits.map((commit) => commitBullet('   - ', commit)) : [`   - ${MANUAL_MARK}`]),
    ])].join('\n')).join('\n\n'),
  ].join('\n');
  // 周报（规则模式）：先列本周内昨天的日报条目，再列今天有来源的条目；今天若是周一，昨天不在本周
  const yesterdayInWeek = yesterdayStr >= weekStart;
  const weeklyGroups = ['a', 'b'].map((key, index) => ({
    name: fixture.repos[key].name,
    items: [
      ...(yesterdayInWeek ? yesterdayCommits(key).map((commit) => ({ text: stripType(commit.subject), days: [{ date: yesterdayStr, commits: [commit] }] })) : []),
      ...editedDaily[index].items.filter((item) => item.commits.length)
        .map((item) => ({ text: item.text, days: [{ date: todayStr, commits: item.commits }] })),
    ],
  })).filter((group) => group.items.length);
  const expectedWeeklyMarkdown = [
    `# 周报 · ${weekStart} 至 ${weekEnd}`, '',
    weeklyGroups.map((group) => [`### ${group.name}`, '', ...itemLines(group.items)].join('\n')).join('\n\n'), '',
    '## 来源', '',
    weeklyGroups.map((group) => ['### ' + group.name, '', ...group.items.flatMap((item, index) => [
      `${index + 1}. ${item.text}`,
      ...item.days.flatMap((day) => [`   - ${day.date} 日报：${item.text}`, ...byTime(day.commits).map((commit) => commitBullet('     - ', commit))]),
    ])].join('\n')).join('\n\n'),
  ].join('\n');

  let originalDialog = null;
  let originalConfirm = false;
  // 把保存框换成直接返回指定路径
  const exportTo = (file) => {
    originalDialog = originalDialog || dialog.showSaveDialog;
    dialog.showSaveDialog = async () => ({ canceled: false, filePath: file });
    return file;
  };
  try {
    if (wc.isLoading()) await new Promise((resolve) => wc.once('did-finish-load', resolve));
    // 隐藏窗口不会重绘，冒烟测试时用 showInactive 展示（不抢焦点），便于逐页截图
    mainWindow.showInactive();
    await delay(900);
    const shot = async (name) => {
      if (!outDir) return;
      await delay(250); // 等合成器把最新一帧画出来，否则可能截到上一帧
      const img = await wc.capturePage();
      fs.mkdirSync(outDir, { recursive: true });
      fs.writeFileSync(path.join(outDir, name), img.toPNG());
    };
    const summary = await wc.executeJavaScript("document.querySelector('#today-summary')?.textContent || ''");
    const sections = await wc.executeJavaScript("document.querySelectorAll('#today-sections .task-row').length");
    console.log('[smoke] summary:', summary, '| task rows:', sections);
    await shot('01-today.png');
    await wc.executeJavaScript("window.__adwDebug.setTab('timeline')");
    await delay(600);
    await shot('02-timeline.png');

    // ---------- 报告：首次打开按规则生成日报，两个仓库的来源都指向真实提交 ----------
    await wc.executeJavaScript("window.__adwDebug.setTab('report')");
    await waitFor('日报首次生成', reportReady(dailyKey));
    const initial = await read(`({
      items: document.querySelectorAll('#report-items .report-item').length,
      repoCount: [...document.querySelectorAll('#report-items .report-group')].filter((group) => group.querySelector('.report-item')).length,
      copyDisabled: document.querySelector('#btn-copy-report').disabled,
      exportDisabled: document.querySelector('#btn-export-report').disabled,
      pill: document.querySelector('#report-status').textContent,
      hashes: [...document.querySelectorAll('#report-sources .source-commit')].map((el) => el.dataset.hash),
      subjects: [...document.querySelectorAll('#report-sources .source-commit .source-subject')].map((el) => el.textContent),
      unreferenced: ${UNREFERENCED},
      groups: [...document.querySelectorAll('#report-items .report-group-name')].map((el) => el.textContent),
      headline: document.querySelector('#report-headline').textContent,
    })`);
    if (getModelRequests() !== 0) smokeErrors.push('规则模式下发出了模型请求');
    const repoCount = initial.repoCount;
    const foundBothDateCases = ['today-counter-author-date', 'today-counter-old-tip'].every((role) => {
      const commit = fixture.commits.find((entry) => entry.role === role);
      return Boolean(commit) && initial.hashes.includes(factsOf(commit).hash);
    });
    const expectedTodayHashes = ['a', 'b'].flatMap((key) => todayCommits(key).map((commit) => factsOf(commit).hash)).sort();
    if (repoCount !== 2 || !foundBothDateCases || JSON.stringify([...initial.hashes].sort()) !== JSON.stringify(expectedTodayHashes)) {
      smokeErrors.push(`跨仓库或作者时间漏采：${repoCount} 个仓库，来源 ${initial.hashes.length} 条，两个时间反例 ${foundBothDateCases ? '命中' : '缺失'}`);
    }
    const leaked = commitsOf('excluded-other-author', 'excluded-merge', 'excluded-old-tip').filter((commit) => initial.hashes.includes(factsOf(commit).hash));
    if (leaked.length) smokeErrors.push(`不该出现的提交进了来源：${leaked.map((commit) => commit.subject).join('、')}`);
    const alias = factsOf(commitsOf('today-edited')[0]).hash;
    if (initial.hashes.filter((hash) => hash === alias).length !== 1) smokeErrors.push('重复可达的提交出现了多次');
    if (initial.items !== todayCommits('a').length + todayCommits('b').length) smokeErrors.push(`条目数与当天的提交不符：${initial.items}`);
    if (!initial.copyDisabled || !initial.exportDisabled || !initial.pill.includes('待审核')) smokeErrors.push('未审核的草稿不应允许输出');
    if (initial.groups.join('|') !== `${fixture.repos.a.name}|${fixture.repos.b.name}` || initial.unreferenced !== 0) {
      smokeErrors.push(`项目分组或引用状态不符：${initial.groups.join('|')}，未被引用 ${initial.unreferenced}`);
    }
    if (!initial.subjects.some((s) => s.includes('<标签>'))) smokeErrors.push('特殊字符标题没有原样显示');
    if (!initial.headline.includes('本地规则')) smokeErrors.push('规则模式的说明缺失');
    await click('#report-items [data-action="toggle-sources"]');
    const expanded = await read(`({
      shown: !document.querySelector('#report-items .report-item-sources').hidden,
      text: document.querySelector('#report-items .report-item-sources').textContent,
    })`);
    if (!expanded.shown || !expanded.text.includes('接入订单校验')) smokeErrors.push('条目来源没有展开到提交');
    await shot('03-report.png');
    const countLabels = await read(`(() => {
      window.ADW.renderReportHeadline({ draft: {
        revision: 'count-fixture', type: 'daily', generatedBy: 'llm', model: 'smoke-model',
        items: [], notice: { droppedNoSource: 2, droppedInvalidRef: 3 },
      } });
      return document.querySelector('#report-headline').textContent;
    })()`);
    if (!countLabels.includes('丢弃 2 条无来源条目 · 剔除 3 个无效引用')) smokeErrors.push('标题没有分别显示无来源条目数和无效引用数');
    const draftRevisionBeforeReview = state.reportDrafts[dailyKey].revision;
    const reviewedAtBeforeReview = state.reportDrafts[dailyKey].reviewedAt;

    // ---------- 设置：读取控件，再通过真实 IPC 保存，核对主进程的返回值和界面回填 ----------
    await wc.executeJavaScript("window.__adwDebug.setTab('settings')");
    await delay(400);
    await shot('04-settings.png');
    const settingsView = await read(`({
      hasRepoPicker: Boolean(document.querySelector('#btn-add-repo')),
      hasModelSwitch: Boolean(document.querySelector('#set-ai-mode')),
      hasRepoList: Boolean(document.querySelector('#repo-list')),
      hasPrivacy: (document.querySelector('#ai-privacy')?.textContent || '').includes('发送'),
    })`);
    if (!settingsView.hasRepoPicker || !settingsView.hasModelSwitch) smokeErrors.push('缺少报告设置');
    if (!settingsView.hasRepoList || !settingsView.hasPrivacy) smokeErrors.push('缺少仓库列表或隐私说明');
    const fakeKey = 'smoke-fake-key-0123456789';
    const publicResults = [];
    const invoke = async (channel, payload) => {
      const result = await wc.executeJavaScript(`window.adw.invoke(${JSON.stringify(channel)}, ${JSON.stringify(payload)})`);
      publicResults.push(result);
      return result;
    };
    // 冒烟用的空仓库：选它的子目录，主进程应归一到仓库根并分配项目 ID；已有的报告仓库原样保留
    const smokeRepo = path.join(dataDir, 'smoke-repo');
    execFileSync('git', ['init', '-q', smokeRepo], { env: gitEnv, windowsHide: true, stdio: 'ignore' });
    fs.mkdirSync(path.join(smokeRepo, 'sub'), { recursive: true });
    const samePath = (a, b) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
    const pickRepo = dialog.showOpenDialog;
    const oldGitConfig = process.env.GIT_CONFIG_GLOBAL;
    const emailConfig = path.join(dataDir, 'author-fixture.gitconfig');
    execFileSync('git', ['config', '--file', emailConfig, 'user.email', 'suggested@example.com'], { env: gitEnv, windowsHide: true });
    try {
      process.env.GIT_CONFIG_GLOBAL = emailConfig;
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path.join(smokeRepo, 'sub')] });
      const ordinaryPick = await invoke('adw:repo:pick', {});
      const firstPick = await invoke('adw:repo:pick', { suggestAuthor: true });
      if (!ordinaryPick.ok || ordinaryPick.gitEmail !== null || !firstPick.ok || firstPick.gitEmail !== 'suggested@example.com' || !samePath(firstPick.path, smokeRepo)) {
        smokeErrors.push('添加首个仓库的邮箱预填不符合预期');
      }
    } finally {
      dialog.showOpenDialog = pickRepo;
      if (oldGitConfig === undefined) delete process.env.GIT_CONFIG_GLOBAL;
      else process.env.GIT_CONFIG_GLOBAL = oldGitConfig;
    }
    const initialSettings = (await invoke('adw:bootstrap', {})).settings;
    const seeded = initialSettings.reportRepos || [];
    if (await read("Object.hasOwn(window.ADW.collectSettings(), 'paused')")) smokeErrors.push('未修改暂停选项时也提交了暂停状态');
    // Git 正在校验新仓库时，从托盘暂停的同一处理入口切换状态。
    const patch = {
      paused: initialSettings.paused,
      reportRepos: [...seeded, { name: '冒烟仓库', path: path.join(smokeRepo, 'sub') }],
      reportAuthors: ['smoke@example.com'],
      ai: { mode: 'rules', baseUrl: 'https://example.invalid/v1', model: 'smoke-model', apiKey: fakeKey, timeoutMs: 60000 },
    };
    const [firstSave] = await read(`Promise.all([
      window.adw.invoke('adw:settings:update', { patch: ${JSON.stringify(patch)} }),
      window.adw.invoke('adw:tracker:set-paused', { paused: ${!initialSettings.paused} }),
    ])`);
    publicResults.push(firstSave);
    if (firstSave?.settings?.paused !== !initialSettings.paused) smokeErrors.push('在途设置保存覆盖了最新的暂停状态');
    await invoke('adw:tracker:set-paused', { paused: initialSettings.paused });
    if (!firstSave || !firstSave.ok) {
      smokeErrors.push(`报告设置保存失败：${JSON.stringify(firstSave)}`);
    } else {
      const repo = firstSave.settings.reportRepos.at(-1);
      if (!repo || !/^r_[0-9a-f]{12}$/.test(repo.id) || !samePath(repo.path, smokeRepo)) smokeErrors.push('仓库未归一到根目录或未分配项目 ID');
      if (firstSave.settings.reportRepos.length !== seeded.length + 1 || firstSave.settings.reportRepos[0].id !== seeded[0].id) smokeErrors.push('已有的报告仓库没有保留');
    }
    await wc.executeJavaScript('window.__adwDebug.refresh()');
    await delay(300);
    const keyFields = await read(`({
      empty: Boolean(document.querySelector('#set-ai-key')) && document.querySelector('#set-ai-key').value === '',
      hint: (document.querySelector('#set-ai-key-hint') || {}).textContent || '',
    })`);
    if (!keyFields.empty || !keyFields.hint) smokeErrors.push('密钥回填错误');
    // 第二次保存不带 Key：主进程保留原值；渲染层只拿到掩码
    const secondSave = await invoke('adw:settings:update', { patch: { ai: { model: 'smoke-model-2' } } });
    const savedAi = (secondSave && secondSave.settings && secondSave.settings.ai) || {};
    if (secondSave.ok !== true || savedAi.apiKeySet !== true || savedAi.apiKeyHint !== `****${fakeKey.slice(-4)}` || savedAi.model !== 'smoke-model-2') {
      smokeErrors.push(`省略 Key 时未保留已保存的 Key：${JSON.stringify(savedAi)}`);
    }
    const boot = await invoke('adw:bootstrap', {});
    if ('gitEmail' in boot || !boot.settings || boot.settings.apiKey !== undefined) smokeErrors.push('bootstrap 返回了全局邮箱或泄露了 Key');
    if (publicResults.some((result) => JSON.stringify(result).includes(fakeKey))) smokeErrors.push('设置泄露密钥');
    if (await wc.executeJavaScript(`document.body.innerText.includes(${JSON.stringify(fakeKey)}) || [...document.querySelectorAll('input, textarea')].some((el) => el.value.includes(${JSON.stringify(fakeKey)}))`)) {
      smokeErrors.push('界面显示了明文密钥');
    }
    // 校验失败时不写入一部分字段：这里同时带了会生效的旧字段和不合法的远程 HTTP 地址
    const pausedBefore = await wc.executeJavaScript("document.querySelector('#set-paused').checked");
    const rejected = await invoke('adw:settings:update', { patch: { paused: !pausedBefore, ai: { baseUrl: 'http://api.example.com/v1' } } });
    const afterReject = await invoke('adw:bootstrap', {});
    if (rejected.ok !== false || afterReject.settings.paused === !pausedBefore || afterReject.settings.ai.baseUrl !== 'https://example.invalid/v1') {
      smokeErrors.push('校验失败时写入了部分字段');
    }

    // 测试连接走主进程注入的 net.fetch：对临时本机服务发固定提示，结果里不带回 Key 和模型回复
    const readBody = (req, done) => {
      let body = '';
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => done(body));
    };
    const probeLog = [];
    const probeServer = http.createServer((req, res) => {
      readBody(req, (body) => {
        probeLog.push({ url: req.url, method: req.method, auth: req.headers.authorization, body });
        if (req.url !== '/v1/chat/completions') {
          res.writeHead(404);
          res.end();
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { content: 'MODEL-REPLY-NOT-SHOWN' } }] }));
      });
    });
    const redirectServer = http.createServer((req, res) => {
      readBody(req, () => {
        res.writeHead(302, { Location: `http://127.0.0.1:${probeServer.address().port}/v1/redirected` });
        res.end();
      });
    });
    const hangLog = [];
    const hangServer = http.createServer((req, res) => {
      req.on('data', () => {});
      req.on('end', () => { hangLog.push(req.url); }); // 收到请求后一直不响应
    });
    for (const server of [probeServer, redirectServer, hangServer]) {
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    }
    const localBase = (server) => `http://127.0.0.1:${server.address().port}/v1`;
    try {
      const probeOk = await invoke('adw:ai:test', { baseUrl: localBase(probeServer), model: 'smoke-model', apiKey: fakeKey });
      const probe = probeLog[0];
      if (!probeOk.ok || typeof probeOk.latencyMs !== 'number' || !/^连接成功 · \d+ ms$/.test(probeOk.message)) {
        smokeErrors.push(`本机测试连接失败：${JSON.stringify(probeOk)}`);
      }
      if (!probe || probe.method !== 'POST' || probe.url !== '/v1/chat/completions' || probe.auth !== `Bearer ${fakeKey}`) {
        smokeErrors.push('测试连接的请求不符合约定');
      } else {
        const body = JSON.parse(probe.body);
        if (!isDeepStrictEqual(body, {
          model: 'smoke-model',
          temperature: 0,
          max_tokens: 16,
          messages: [{ role: 'user', content: '请只回复 ok。' }],
        })) {
          smokeErrors.push('测试连接发送了固定提示之外的内容');
        }
      }
      if (JSON.stringify(probeOk).includes('MODEL-REPLY')) smokeErrors.push('测试连接返回了模型回复');
      // 不跟随重定向：Key 不会被带到跳转目标
      const redirected = await invoke('adw:ai:test', { baseUrl: localBase(redirectServer), model: 'smoke-model', apiKey: fakeKey });
      if (redirected.ok !== false || probeLog.some((entry) => entry.url === '/v1/redirected')) {
        smokeErrors.push(`测试连接跟随了重定向：${JSON.stringify(redirected)}`);
      }
      // 服务端收到请求后不响应：到超时时间通过 signal 中止
      await invoke('adw:settings:update', { patch: { ai: { timeoutMs: 5000 } } });
      const slowStarted = Date.now();
      const slow = await invoke('adw:ai:test', { baseUrl: localBase(hangServer), model: 'smoke-model', apiKey: fakeKey });
      const slowMs = Date.now() - slowStarted;
      console.log('[smoke] probe timeout:', slow.reason, `(${slowMs} ms)`);
      if (slow.ok !== false || slow.reason !== 'timeout' || hangLog.length !== 1 || slowMs < 4500 || slowMs > 15000) {
        smokeErrors.push(`测试连接的超时未生效：${JSON.stringify(slow)}，${slowMs} ms`);
      }
    } finally {
      for (const server of [probeServer, redirectServer, hangServer]) {
        if (server.closeAllConnections) server.closeAllConnections();
        server.close();
      }
    }
    if (publicResults.some((result) => JSON.stringify(result).includes(fakeKey))) smokeErrors.push('测试连接泄露密钥');
    // 之后全程是规则模式：不该再有任何模型请求
    const modelRequestsAfterProbe = getModelRequests();
    await wc.executeJavaScript('window.__adwDebug.refresh()');
    await delay(300);
    await shot('04b-settings-report.png');
    await wc.executeJavaScript('window.scrollTo(0, document.body.scrollHeight)');
    await delay(300);
    await shot('04c-settings-report-lower.png');
    await wc.executeJavaScript('window.scrollTo(0, 0)');

    // ---------- 收工核对：全部采纳建议 → 确认核对 → 今天切换为“已核对”结果 ----------
    await wc.executeJavaScript("window.__adwDebug.setTab('today')");
    await delay(400);
    await wc.executeJavaScript('window.__adwDebug.openReview()');
    await delay(700);
    const reviewCount = await wc.executeJavaScript("document.querySelectorAll('.review-item').length");
    console.log('[smoke] review items:', reviewCount);
    await shot('05-review.png');
    await wc.executeJavaScript("document.querySelector('#btn-adopt-all')?.click()");
    await delay(400);
    await wc.executeJavaScript("document.querySelector('#btn-review-confirm')?.click()");
    await delay(900);
    const confirmedSummary = await wc.executeJavaScript("document.querySelector('#today-summary')?.textContent || ''");
    const overlayHidden = await wc.executeJavaScript("document.querySelector('#review-overlay')?.hidden");
    console.log('[smoke] after confirm:', confirmedSummary, '| overlay hidden:', overlayHidden);
    await shot('06-today-confirmed.png');

    // ---------- 报告：收工核对不改变 Git 草稿；编辑后保存要重新审核 ----------
    await wc.executeJavaScript("window.__adwDebug.setTab('report')");
    await waitFor('回到日报', reportReady(dailyKey));
    const untouched = await read(`({
      items: document.querySelectorAll('#report-items .report-item').length,
      pill: document.querySelector('#report-status').textContent,
    })`);
    if (untouched.items !== initial.items || !untouched.pill.includes('待审核')) smokeErrors.push('收工核对改变了 Git 草稿');
    const draftRevisionAfterReview = state.reportDrafts[dailyKey].revision;
    if (draftRevisionBeforeReview !== draftRevisionAfterReview || state.reportDrafts[dailyKey].reviewedAt !== reviewedAtBeforeReview) {
      smokeErrors.push('收工核对改写了报告');
    }
    await wc.executeJavaScript(`(() => {
      const inputs = document.querySelectorAll('#report-items .report-item-text');
      inputs[0].value = ${JSON.stringify(EDITED_TEXT)};
      inputs[0].dispatchEvent(new Event('input', { bubbles: true }));
      document.querySelectorAll('#report-items [data-action="remove-item"]')[1].click();
      document.querySelector('#report-items [data-action="add-item"]').click();
      const added = document.querySelector('#report-items .report-item.is-new .report-item-text');
      added.value = ${JSON.stringify(MANUAL_TEXT)};
      added.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    const dirty = await read(`({
      exportDisabled: document.querySelector('#btn-export-report').disabled,
      reviewDisabled: document.querySelector('#btn-review-report').disabled,
      badgeShown: !document.querySelector('#report-dirty-badge').hidden,
      saveEnabled: !document.querySelector('#btn-save-report').disabled,
      unreferenced: ${UNREFERENCED},
    })`);
    if (!dirty.exportDisabled || !dirty.reviewDisabled) smokeErrors.push('未保存修改允许输出');
    if (!dirty.badgeShown || !dirty.saveEnabled) smokeErrors.push(`未保存状态不对：${JSON.stringify(dirty)}`);
    const periodNavigation = await read(`(() => {
      const confirm = window.confirm;
      let prompts = 0;
      window.confirm = () => { prompts += 1; return false; };
      try {
        const before = document.querySelector('#report-date').value;
        document.querySelector('#btn-report-current').click();
        const samePeriodPrompts = prompts;
        document.querySelector('#btn-report-prev').click();
        return { samePeriodPrompts, prompts, sameDate: document.querySelector('#report-date').value === before };
      } finally {
        window.confirm = confirm;
      }
    })()`);
    if (!isDeepStrictEqual(periodNavigation, { samePeriodPrompts: 0, prompts: 1, sameDate: true })) {
      smokeErrors.push(`未保存草稿的周期切换确认不符：${JSON.stringify(periodNavigation)}`);
    }
    // 双向来源：删掉条目后右栏显示「未被引用」；点右栏的引用入口能定位回条目并展开来源
    const unreferencedVisible = dirty.unreferenced === 1 && await read("document.querySelector('#report-sources .source-commit.is-unreferenced')?.textContent.includes('未被引用') === true");
    const reverseLookup = await read(`(() => {
      const entry = document.querySelector('#report-sources .ref-entry');
      if (!entry) return false;
      entry.click();
      const row = document.activeElement.closest('.report-item');
      return Boolean(row) && row.dataset.index === entry.dataset.index && !row.querySelector('[data-role="sources"]').hidden;
    })()`);
    if (!unreferencedVisible || !reverseLookup) smokeErrors.push('缺少双向来源');
    await shot('07-report-dirty.png');
    const beforeRoundtrip = MANUAL_TEXT.slice(0, -1);
    await wc.executeJavaScript(`(() => {
      document.querySelector('#report-items [data-action="add-item"]').click();
      const manual = document.querySelector('#report-items .report-item.is-new .report-item-text');
      manual.value = ${JSON.stringify(beforeRoundtrip)};
      manual.dispatchEvent(new Event('input', { bubbles: true }));
      document.querySelector('#btn-save-report').click();
      manual.focus();
      manual.value = ${JSON.stringify(MANUAL_TEXT)};
      manual.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await waitFor('保存期间继续编辑', "document.querySelector('#btn-save-report').textContent === '保存草稿'");
    const afterRoundtrip = await read(`({
      manualTexts: [...document.querySelectorAll('#report-items .report-item.is-manual .report-item-text')].map((el) => el.value),
      focused: document.activeElement?.value,
      dirty: !document.querySelector('#report-dirty-badge').hidden,
    })`);
    const storedManual = state.reportDrafts[dailyKey].items.filter((item) => item.origin === 'manual');
    if (storedManual.length !== 1 || storedManual[0].text !== beforeRoundtrip
      || !isDeepStrictEqual(afterRoundtrip, { manualTexts: [MANUAL_TEXT], focused: MANUAL_TEXT, dirty: true })) {
      smokeErrors.push(`保存时没有跳过空行或保留新输入：${JSON.stringify(afterRoundtrip)}`);
    }
    await click('#btn-save-report');
    await waitFor('保存日报', `(() => { const body = document.querySelector('#report-body'); return body.dataset.ready === '1' && document.querySelector('#report-dirty-badge').hidden && Boolean(document.querySelector('#report-items .report-item.is-manual')); })()`);
    const saved = await read(`({
      manualMark: (document.querySelector('#report-items .report-item.is-manual .item-origin') || {}).textContent || '',
      copyDisabled: document.querySelector('#btn-copy-report').disabled,
      items: ${ITEM_TEXTS},
    })`);
    if (!saved.copyDisabled) smokeErrors.push('保存后应重新审核');
    if (saved.manualMark !== MANUAL_MARK) smokeErrors.push('手动条目缺少标记');
    const expectedSavedItems = editedDaily.flatMap((group) => group.items.map((item) => item.text));
    if (JSON.stringify(saved.items) !== JSON.stringify(expectedSavedItems)) smokeErrors.push(`保存后的条目不符：${JSON.stringify(saved.items)}`);
    await shot('08-report-saved.png');
    await wc.executeJavaScript(`(() => {
      const input = document.querySelector('#report-items .report-item-text');
      input.value = '';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      document.querySelector('#btn-save-report').click();
    })()`);
    await waitFor('空白已有条目定位', "document.querySelector('#toast.error')?.textContent.includes('第 1 条') && document.activeElement === document.querySelector('#report-items .report-item-text')");
    await wc.executeJavaScript(`(() => {
      const input = document.querySelector('#report-items .report-item-text');
      input.value = ${JSON.stringify(EDITED_TEXT)};
      input.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);

    // 审核与重新生成会弹确认框：冒烟里一律确认，结束时恢复
    await wc.executeJavaScript('(() => { window.__smokeConfirm = window.confirm; window.confirm = () => true; return true; })()');
    originalConfirm = true;
    await click('#btn-review-report');
    await waitFor('标记审核', `${REVIEWED} && document.querySelector('#report-body').dataset.ready === '1'`);
    const reviewed = await read(`({
      canCopy: !document.querySelector('#btn-copy-report').disabled,
      canExport: !document.querySelector('#btn-export-report').disabled,
      reviewLabel: document.querySelector('#btn-review-report').textContent,
    })`);
    if (!reviewed.canCopy || !reviewed.canExport) smokeErrors.push('已审核版本无法输出');
    await shot('09-report-reviewed.png');
    const [width, height] = mainWindow.getSize();
    mainWindow.setSize(640, 860);
    await delay(500);
    await shot('09b-report-narrow.png');
    mainWindow.setSize(width, height);
    await delay(300);

    // 复制：纯文本全文和 HTML 列表结构都来自已审核的保存版本，与独立拼出的预期逐字一致
    await click('#btn-copy-report');
    await delay(400);
    const clipText = await clipboard.readText();
    // Electron 45 的读取接口：read() 拿到 ClipboardItem，再按 MIME 类型取内容
    let clipHtml = '';
    for (const item of await clipboard.read()) {
      if (item.types.includes('text/html')) clipHtml = await (await item.getType('text/html')).text();
    }
    if (clipText !== expectedDailyText || !clipHtml.includes('<ol>') || !clipHtml.includes(`<h3>${fixture.repos.a.name}</h3>`)) smokeErrors.push('剪贴板格式不符');
    if (clipHtml.includes('<标签>') || !clipHtml.includes('&lt;标签&gt;')) smokeErrors.push('复制到剪贴板的 HTML 没有转义特殊字符');
    // 导出：与独立拼出的预期（夹具原文、日期、git 短哈希）逐字一致
    const dailyExport = exportTo(path.join(dataDir, 'daily-export.md'));
    await click('#btn-export-report');
    await waitForFile('导出日报', dailyExport);
    const exportedDaily = fs.existsSync(dailyExport) ? fs.readFileSync(dailyExport, 'utf8') : '';
    if (exportedDaily !== expectedDailyMarkdown) smokeErrors.push('导出的日报与预期不一致');

    // ---------- 周报：按天显示原日报及其提交 ----------
    await click('[data-report-type="weekly"]');
    await waitFor('周报生成', reportReady(weeklyKey));
    const weeklyView = await read(`({
      days: document.querySelectorAll('#report-sources .source-day').length,
      dailyItems: document.querySelectorAll('#report-sources .source-daily-item').length,
      commits: document.querySelectorAll('#report-sources .source-commit').length,
      items: document.querySelectorAll('#report-items .report-item').length,
    })`);
    const expectedWeeklyItems = weeklyGroups.reduce((sum, group) => sum + group.items.length, 0);
    const expectedWeekCommits = (yesterdayInWeek ? yesterdayCommits('a').length + yesterdayCommits('b').length : 0) + todayCommits('a').length + todayCommits('b').length;
    if (weeklyView.days !== 7 || weeklyView.commits !== expectedWeekCommits || weeklyView.items !== expectedWeeklyItems) {
      smokeErrors.push(`周报没有按天显示原日报及其提交：${JSON.stringify(weeklyView)}，预期条目 ${expectedWeeklyItems}、提交 ${expectedWeekCommits}`);
    }
    await click('#report-items [data-action="toggle-sources"]');
    const weeklySources = await read(`({
      shown: !document.querySelector('#report-items .report-item-sources').hidden,
      text: document.querySelector('#report-items .report-item-sources').textContent,
    })`);
    if (!weeklySources.shown || !/\d{2}-\d{2} 日报条目：/.test(weeklySources.text)) smokeErrors.push('周报条目没有展开到日报条目');
    await shot('10-weekly.png');
    await click('#btn-review-report');
    await waitFor('周报审核', `${REVIEWED} && ${reportReady(weeklyKey)}`);
    const weeklyExport = exportTo(path.join(dataDir, 'weekly-export.md'));
    await click('#btn-export-report');
    await waitForFile('导出周报', weeklyExport);
    const exportedText = fs.existsSync(weeklyExport) ? fs.readFileSync(weeklyExport, 'utf8') : '';
    if (exportedText !== expectedWeeklyMarkdown) smokeErrors.push('导出的周报与预期不一致');

    // 日报日期锚点与周报周起点分别保存，切换往返不能把日报跳到周一
    await wc.executeJavaScript(`window.__adwDebug.loadReport({ type: 'daily', date: '${yesterdayStr}' })`);
    await waitFor('切到昨天日报', reportReady(`daily:${yesterdayStr}`));
    await click('[data-report-type="weekly"]');
    await waitFor('切到昨天所在周报', reportReady(weeklyKey));
    await click('[data-report-type="daily"]');
    await waitFor('切回昨天日报', reportReady(`daily:${yesterdayStr}`));
    const periodRoundTrip = await read(`({ key: document.querySelector('#report-body').dataset.key, date: document.querySelector('#report-date').value })`);
    if (periodRoundTrip.key !== `daily:${yesterdayStr}` || periodRoundTrip.date !== yesterdayStr) {
      smokeErrors.push(`日报周报切换丢失日报日期锚点：${JSON.stringify(periodRoundTrip)}`);
    }

    // 重新生成今天的日报：周报仍按原快照显示和导出，并提示这一天的来源有更新
    const weeklyRevisionBefore = state.reportDrafts[weeklyKey].revision;
    const dailyRevisionBefore = state.reportDrafts[dailyKey].revision;
    await wc.executeJavaScript(`window.__adwDebug.loadReport({ type: 'daily', date: '${todayStr}' })`);
    await waitFor('回到今天的日报', reportReady(dailyKey));
    await click('#btn-regen-report');
    await waitFor('重新生成日报', `${reportReady(dailyKey)} && !${REVIEWED}`);
    if (state.reportDrafts[dailyKey].revision === dailyRevisionBefore) smokeErrors.push('重新生成没有换版本');
    await click('[data-report-type="weekly"]');
    await waitFor('回到周报', reportReady(weeklyKey));
    await waitFor('周报来源后台检查', "document.querySelector('#report-notice').textContent.includes('来源有更新')");
    const afterRegen = await read(`({
      pill: document.querySelector('#report-status').textContent,
      notice: document.querySelector('#report-notice').textContent,
    })`);
    if (!afterRegen.pill.includes('已审核') || state.reportDrafts[weeklyKey].revision !== weeklyRevisionBefore) smokeErrors.push('重新生成日报后周报的审核状态或版本变了');
    if (!afterRegen.notice.includes('来源有更新') || !afterRegen.notice.includes(todayStr.slice(5))) smokeErrors.push(`日报变化后周报没有提示来源有更新：${afterRegen.notice}`);
    const weeklyExportAgain = exportTo(path.join(dataDir, 'weekly-export-again.md'));
    await click('#btn-export-report');
    await waitForFile('再次导出周报', weeklyExportAgain);
    const exportedAgain = fs.existsSync(weeklyExportAgain) ? fs.readFileSync(weeklyExportAgain, 'utf8') : '';
    if (exportedText !== expectedWeeklyMarkdown || exportedAgain !== exportedText) smokeErrors.push('周报证据变化');
    await shot('11-weekly-after-daily-regen.png');

    // 旧请求不覆盖当前报告：先请求一个需要生成的日期（要采集，慢），紧接着切到未来日期（立即返回）
    const twoDaysAgo = addDays(todayStr, -2);
    const futureDate = addDays(todayStr, 3);
    const futureKey = `daily:${futureDate}`;
    await wc.executeJavaScript(`(() => { window.__adwDebug.loadReport({ type: 'daily', date: '${twoDaysAgo}' }); return window.__adwDebug.loadReport({ type: 'daily', date: '${futureDate}' }); })()`);
    await waitFor('未来日期', reportReady(futureKey));
    await delay(1200); // 给迟到的旧请求留出返回时间
    const afterSwitch = await read(`({ key: document.querySelector('#report-body').dataset.key, label: document.querySelector('#report-period-label').textContent })`);
    const expectedKey = futureKey;
    if (afterSwitch.key !== expectedKey || !afterSwitch.label.includes(futureDate)) smokeErrors.push('旧请求覆盖当前报告');
    await wc.executeJavaScript(`window.__adwDebug.loadReport({ type: 'daily', date: '${todayStr}' })`);
    await waitFor('回到今天的日报', reportReady(dailyKey));
    if (getModelRequests() !== modelRequestsAfterProbe) smokeErrors.push('规则模式下发出了模型请求');

    await wc.executeJavaScript("window.__adwDebug.setTab('timeline')");
    await delay(500);
    await wc.executeJavaScript('window.scrollTo(0, document.body.scrollHeight)');
    await delay(400);
    await shot('12-timeline-blocks.png');
    await wc.executeJavaScript('window.scrollTo(0, 0)');

    if (!summary || !summary.includes('项完成')) smokeErrors.push('今日摘要未渲染');
    if (reviewCount === 0) smokeErrors.push('收工核对条目为空');
    if (!overlayHidden) smokeErrors.push('确认后收工核对弹层未关闭');
    if (!confirmedSummary.includes('2 项完成') || !confirmedSummary.includes('4 项未完成')) {
      smokeErrors.push(`确认后的汇总不符合预期：${confirmedSummary}`);
    }

    // 写盘失败时，普通变更必须回滚、不广播成功状态，移除故障后可以重试
    await wc.executeJavaScript(`(() => {
      window.__smokeMutationEvents = [];
      window.adw.on('adw:data-changed', ({ reason }) => window.__smokeMutationEvents.push(reason));
      return true;
    })()`);
    const failedSavePath = path.join(dataDir, 'data.json.tmp');
    const beforeFailedSave = {
      tasks: state.tasks.length,
      captures: state.captures.length,
      reviews: JSON.stringify(state.reviews),
      paused: state.settings.paused,
      pollIntervalMs: state.settings.pollIntervalMs,
    };
    fs.rmSync(failedSavePath, { recursive: true, force: true });
    fs.mkdirSync(failedSavePath, { recursive: true });
    let failureResults;
    try {
      failureResults = [
        await invoke('adw:task:add', { title: '写盘失败回滚检查', date: todayStr }),
        await invoke('adw:capture:add', { text: '写盘失败回滚检查', kind: 'note' }),
        await invoke('adw:review:confirm', { date: todayStr, decisions: [] }),
        await invoke('adw:tracker:set-paused', { paused: !beforeFailedSave.paused }),
        await invoke('adw:settings:update', { patch: { pollIntervalMs: beforeFailedSave.pollIntervalMs === 60000 ? 59999 : beforeFailedSave.pollIntervalMs + 1 } }),
      ];
    } finally {
      fs.rmSync(failedSavePath, { recursive: true, force: true });
    }
    const afterFailedSave = {
      tasks: state.tasks.length,
      captures: state.captures.length,
      reviews: JSON.stringify(state.reviews),
      paused: state.settings.paused,
      pollIntervalMs: state.settings.pollIntervalMs,
    };
    if (failureResults.some((result) => result?.ok !== false || result.code !== 'save-failed')
      || !isDeepStrictEqual(afterFailedSave, beforeFailedSave)) {
      smokeErrors.push(`写盘失败没有完整回滚：${JSON.stringify(failureResults)} / ${JSON.stringify(afterFailedSave)}`);
    }
    const mutationEvents = await wc.executeJavaScript('window.__smokeMutationEvents || []');
    if (mutationEvents.some((reason) => ['tasks', 'captures', 'review', 'settings'].includes(reason))) {
      smokeErrors.push(`写盘失败仍广播成功状态：${JSON.stringify(mutationEvents)}`);
    }
    const retryTask = await invoke('adw:task:add', { title: '写盘失败后重试', date: todayStr });
    if (!retryTask?.ok) smokeErrors.push(`移除故障后无法重试写盘：${JSON.stringify(retryTask)}`);
    else await invoke('adw:task:delete', { id: retryTask.task.id });

    // 验证窗口采集原生模块在 Electron 主进程里可用
    try {
      const win = await activeWindow();
      console.log('[smoke] activeWindow ok:', win && win.owner ? win.owner.name : '(none)');
    } catch (err) {
      smokeErrors.push(`activeWindow 调用失败：${err.message}`);
    }
  } catch (err) {
    smokeErrors.push(String((err && err.message) || err));
  } finally {
    if (originalDialog) dialog.showSaveDialog = originalDialog;
    if (originalConfirm) await wc.executeJavaScript('(() => { window.confirm = window.__smokeConfirm; return true; })()').catch(() => {});
  }
  if (smokeErrors.length) {
    console.error('[smoke] errors:', smokeErrors);
    console.log('SMOKE_FAIL');
    return 1;
  }
  console.log('SMOKE_OK');
  return 0;
}
