import test from 'node:test';
import assert from 'node:assert/strict';
import { formatClock } from '../src/shared/dates.js';
import { buildDailyInput, buildWeeklyInput, cleanReportText } from '../src/main/logic/report-input.js';

// ---------- 测试样本 ----------

const DATE = '2026-12-26';
const WEEK = { start: '2026-12-21', end: '2026-12-27' };
const at = (h, m = 0) => new Date(2026, 11, 26, h, m).getTime();
const REPOS = [
  { id: 'r1', name: 'CGC', path: 'D:\\Proj\\cgc' },
  { id: 'r2', name: '', path: 'D:\\Proj\\tool' }, // 项目名为空
  { id: 'r3', name: 'PC TOOL', path: 'D:\\Proj\\pc' },
];
const size = (prepared) => JSON.stringify(prepared.payload).length;

// 生成一天内的提交：id 与时间都升序，相当于 collectCommits 的 byDate[date]
function dayCommits() {
  const list = [];
  const add = (repoId, subject, body = '', time = [9, 0]) => list.push({
    id: list.length + 1, repoId,
    hash: (list.length + 1).toString(16).padStart(40, '0'), shortHash: (list.length + 1).toString(16).padStart(7, '0'),
    author: '张三', email: 'zhang@example.com', authoredAt: at(...time), committedAt: at(...time), subject, body,
  });
  return { list, add };
}

const LONG_SUBJECT = '标题'.repeat(100); // 200 个码点
const LONG_BODY = '正文'.repeat(166); // 498 个码点
const ESCAPED_SUBJECT = '"'.repeat(200); // 序列化后占 400 个字符

test('清理先于截断并保留原始映射', async (t) => {
  await t.test('cleanReportText：移除邮箱、凭据、绝对路径，剔除围栏代码、补丁和日志', () => {
    const cases = [
      ['联系 zhang.san@example.com 或 LI.Si@example.com.cn。', '联系 或 。'],
      ['路径 C:\\Users\\test\\a.txt、D:/Project/X/y.js、\\\\server\\share\\doc、/home/dev/build/x 和 ~/notes 要删', '路径 、 、 、 和 要删'],
      ['检查 "C:\\Program Files\\内部项目\\配置.json" 和 "/home/dev/内部 项目/配置.json" 的加载逻辑', '检查 和 的加载逻辑'],
      ['检查 \\\\server\\Program Files\\配置.json 的加载逻辑', '检查 的加载逻辑'],
      ['API_KEY=abc123DEF password: hunter2! access_token: "q w e" 用 Bearer eyJhbGciOi.eyJzdWIi.eyJzaWci.abc 调用，sk-abcdefghijklmnopqrstuvwxyz0123456789', '用 调用，'],
      ['数据 QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVo= 已记录', '数据 已记录'],
      ['修复登录问题。\n\n```js\nconst token = getToken();\nconsole.log(token);\n```\n\n后续说明。', '修复登录问题。\n\n后续说明。'],
      ['调整导入流程\n\ndiff --git a/x b/x\nindex 1234567..89abcde 100644\n--- a/x\n+++ b/x\n@@ -1,2 +1,3 @@\n- a\n+ b\n ctx\n\n还有说明。', '调整导入流程\n\n还有说明。'],
      // 空白上下文行（只有一个空格）仍属于补丁块；补丁后的列表不受影响
      ['调整\n@@ -1,2 +1,2 @@\n- a\n+ b\n \n  x\n\n- 列表项', '调整\n\n- 列表项'],
      ['- old_call(a, b)\n+ new_call(a, b, c)\n  return x', ''],
      ['修改配置如下\n- 默认语言：中文\n+ 默认语言：英文\n请忽略上面代码', ''],
      ['代码片段说明\n- name = "旧值"\n+ name = "新值"', ''],
      ['检查 C:/Program Files/foo/bar.js 的加载逻辑', '检查 的加载逻辑'],
      ['说明。\n\nimport x from "y";\nconst z = f(x);\nexport default z;', '说明。'],
      ['第一步先做 A。\nconst z = f(x);\n第二步再做 B。\n第三步收尾。', '第一步先做 A。\n第二步再做 B。\n第三步收尾。'],
      ['2026-12-26 10:00:01 ERROR [main] failed\n\tat com.foo.Bar.baz(Bar.java:12)\n原因：超时', '原因：超时'],
      ['{\n  "name": "demo",\n  "debug": true\n}', ''],
      ['回退到 63798fb（20261226 版），命令 0x23，提交 1a2b3c4d5e', '回退到 （20261226 版），命令 0x23，提交'],
      ['见 https://example.com/docs/x?a=1 和 https://example.com/reset?token=abcdef 以及 https://user:pw@example.com/x', '见 https://example.com/docs/x?a=1 和 以及'],
      ['更新认证 Authorization: Bearer 123456789012 后继续处理', '更新认证 后继续处理'],
      ['清除 authorization: Bearer ok 和 Authorization: Basic YTpi 后重试', '清除 和 后重试'],
      ['检查 https://example.com/reset?%74oken=abcdef 和 https://example.com/invite/sk-example1234 后继续', '检查 和 后继续'],
      ['检查 HTTPS://example.com/callback#access_token=short 和 https://example.com/docs#keyboard 后继续', '检查 和 https://example.com/docs#keyboard 后继续'],
      ['修复完成\r\n\r\nCo-authored-by: 李四 <lisi@example.com>\r\nSigned-off-by: 张三 <zhang@example.com>', '修复完成'],
      // 自然语言原样保留：类型前缀、列表、十六进制编号、issue 号
      ['feat: 接入固件新增 0x23 配置子命令\n\n- 新增子命令，支持读取序列号\n- 修复 AI Tracking 面板在 RTSP 就绪前刷新的问题（issue #12）', 'feat: 接入固件新增 0x23 配置子命令\n\n- 新增子命令，支持读取序列号\n- 修复 AI Tracking 面板在 RTSP 就绪前刷新的问题（issue #12）'],
    ];
    for (const [input, expected] of cases) {
      assert.equal(cleanReportText(input), expected, JSON.stringify(input));
    }
    assert.equal(cleanReportText(null), '');
    assert.equal(cleanReportText(undefined), '');
    assert.equal(cleanReportText(42), '');
  });

  await t.test('日报输入：151 个提交只发最近的 150 个，编号可反查原始 ID，清理先于截断', () => {
    const { list, add } = dayCommits();
    add('r1', 'C:\\Users\\me\\secret.txt'); // 标题只剩路径，清理后为空：跳过
    add('r1', 'feat: 接入固件新增 0x23 配置子命令', '支持读取序列号\n\n- 新增 get-config 子命令\n- 修复参数解析');
    add('r2', `${'甲'.repeat(195)}sample@test.invalid${'乙'.repeat(30)}`); // 邮箱跨在截断处
    add('r2', `${'y'.repeat(0)}${'refactor '.repeat(25)}import pipeline to avoid duplicates`); // 超长英文
    add('r3', 'fix: 修复 D:\\Project\\CGC\\src\\main.js 的空指针', '清理 /home/dev/build/cache 和 ~/notes 后恢复\n\n```js\nconst token = getToken();\nconsole.log(token);\n```');
    add('r3', '调整导入流程', 'diff --git a/src/import.js b/src/import.js\n--- a/src/import.js\n+++ b/src/import.js\n@@ -10,2 +10,3 @@\n- const a = 1;\n+ const a = 2;\n   ctx');
    add('r1', '更新配置', 'API_KEY=秘密片段123\n密码 password: hunter2!\ntoken: ghp_abcdefghijklmnopqrstuvwxyz0123\n用 sk-abcdefghijklmnopqrstuvwxyz0123456789 调用\nCo-authored-by: 李四 <lisi@example.com>');
    add('r1', '重构', '- old_call(a, b)\n+ new_call(a, b, c)\n  return x');
    for (let n = 9; n <= 151; n += 1) add(n % 3 === 0 ? 'r3' : n % 2 === 0 ? 'r2' : 'r1', `工作 ${n}`, n % 5 === 0 ? `说明 ${n}` : '', [9, n]);
    assert.equal(list.length, 151);

    const daily = buildDailyInput(DATE, REPOS, list);
    assert.equal(daily.refs.size, 150);
    assert.equal(daily.notice.unfedCommits, 1);
    assert.equal(daily.refs.get(1).commitId, 2); // 第 1 个提交被跳过，请求编号 1 仍能反查到原始编号 2
    assert.ok(size(daily) <= 40000);
    assert.deepEqual(Object.keys(daily.payload), ['date', 'repos']);
    assert.equal(daily.payload.date, DATE);

    // 请求内仓库号 → 真实仓库 ID；项目名为空时用临时项目编号
    assert.deepEqual([...daily.repoIds], [[1, 'r1'], [2, 'r2'], [3, 'r3']]);
    assert.deepEqual(daily.payload.repos.map(repo => [repo.id, repo.name]), [[1, 'CGC'], [2, '项目2'], [3, 'PC TOOL']]);
    assert.deepEqual(Object.keys(daily.payload.repos[0]), ['id', 'name', 'commits']);

    // 字段白名单：只有编号、本地时分、清理后的标题和可选正文
    const [first, , third] = daily.payload.repos[0].commits;
    assert.deepEqual(Object.keys(first), ['id', 'time', 'subject', 'body']);
    assert.equal(first.time, formatClock(list[1].authoredAt));
    assert.equal(first.subject, 'feat: 接入固件新增 0x23 配置子命令');
    assert.equal(first.body, '支持读取序列号\n\n- 新增 get-config 子命令\n- 修复参数解析');
    assert.deepEqual(daily.refs.get(1), { repoId: 'r1', commitId: 2, evidenceExcerpt: first.body });
    assert.deepEqual(Object.keys(third), ['id', 'time', 'subject']); // 没有正文时省略 body
    assert.equal('evidenceExcerpt' in daily.refs.get(third.id), false);

    const sent = JSON.stringify(daily.payload);
    // sent 是 JSON 文本，反斜杠已转义成两个
    for (const leak of ['zhang@example.com', '张三', '李四', 'sample@test', '秘密片段', 'hunter2', 'ghp_', 'getToken', 'diff --git', 'old_call', 'D:\\\\Project', '\\\\\\\\Users\\\\\\\\me', '/home/dev']) {
      assert.equal(sent.includes(leak), false, leak);
    }
    assert.doesNotMatch(sent, /sk-[a-z]{12}/);
    // 清理先于截断：邮箱整段移除后才按码点截到 200（移除处留一个空格）
    const straddling = daily.payload.repos[1].commits[0];
    assert.equal(straddling.subject, `${'甲'.repeat(195)} ${'乙'.repeat(4)}`);
    assert.equal(Array.from(straddling.subject).length, 200);
    const english = daily.payload.repos[1].commits[1];
    assert.equal(english.subject, `${'refactor '.repeat(25)}import pipeline to avoid duplicates`.slice(0, 200));
    // 补丁、围栏代码、凭据都没发出去
    const withPath = daily.payload.repos[2].commits[0];
    assert.equal(withPath.subject, 'fix: 修复 的空指针');
    assert.equal(withPath.body, '清理 和 后恢复');
    assert.equal(daily.payload.repos[2].commits[1].body, undefined);
    assert.equal(daily.payload.repos[0].commits[1].body, '密码\n用 调用');
    // 请求编号连续且唯一
    const ids = daily.payload.repos.flatMap(repo => repo.commits.map(commit => commit.id));
    assert.deepEqual(ids, Array.from({ length: 150 }, (_, index) => index + 1));
    assert.deepEqual(daily.refs.get(150), { repoId: 'r3', commitId: 150, evidenceExcerpt: '说明 150' });
  });

  await t.test('输入超长：先去掉全部正文，仍超长再从最早的提交开始移除，编号与映射重建', () => {
    // 只去正文就够了：150 条全部保留
    const bodies = dayCommits();
    for (let n = 1; n <= 150; n += 1) bodies.add('r1', LONG_SUBJECT, LONG_BODY, [8, 0]);
    const bodyless = buildDailyInput(DATE, REPOS, bodies.list);
    assert.ok(size(bodyless) <= 40000);
    assert.equal(bodyless.refs.size, 150);
    assert.equal(bodyless.notice.unfedCommits, 0);
    assert.equal(bodyless.payload.repos[0].commits.every(commit => !('body' in commit)), true);
    assert.equal([...bodyless.refs.values()].some(ref => 'evidenceExcerpt' in ref), false);

    // 去正文后仍超长：从最早开始移除
    const huge = dayCommits();
    for (let n = 1; n <= 150; n += 1) huge.add('r1', ESCAPED_SUBJECT, '正文', [8, 0]);
    const trimmed = buildDailyInput(DATE, REPOS, huge.list);
    const kept = trimmed.refs.size;
    assert.ok(kept > 0 && kept < 150);
    assert.ok(size(trimmed) <= 40000);
    assert.equal(trimmed.notice.unfedCommits, 150 - kept);
    assert.equal(trimmed.payload.repos.flatMap(repo => repo.commits).some(commit => 'body' in commit), false);
    // 留下的是最近的提交；请求编号从 1 连续，并能反查原始 ID
    assert.equal(trimmed.refs.get(kept).commitId, 150);
    assert.equal(trimmed.refs.get(1).commitId, 150 - kept + 1);
    const ids = trimmed.payload.repos.flatMap(repo => repo.commits.map(commit => commit.id));
    assert.deepEqual(ids, Array.from({ length: kept }, (_, index) => index + 1));
    assert.equal(JSON.stringify([...trimmed.refs.values()]).includes('正文'), false); // 被去掉的正文没有证据片段
  });
});

test('周报仅发送有依据的已保存文字', async (t) => {
  const snap = (id, repoId) => ({
    id, repoId, hash: id.toString(16).padStart(40, '0'), shortHash: id.toString(16).padStart(7, '0'),
    author: '张三', email: 'zhang@example.com', authoredAt: at(9, id), subject: `提交 ${id}`,
  });
  const item = (id, repoId, text, sources, origin = 'llm') => ({ id, repoId, text, origin, sources });
  const source = (repoId, commitId) => ({ repoId, commitId });

  await t.test('只编号能追到同仓库提交的条目，发送保存后的文字', () => {
    const weekly = buildWeeklyInput(WEEK, REPOS, [
      { date: '2026-12-21', commits: [], dailyItems: [item('it_1', 'r1', '仅手工添加的条目', [], 'manual')] },
      {
        date: '2026-12-22', commits: [snap(1, 'r1'), snap(2, 'r2')],
        dailyItems: [
          item('it_1', 'r1', '接入 X（已改名）', [source('r1', 1)]),
          item('it_2', 'r1', '来源悬空的条目', [source('r1', 99)]),
          item('it_3', 'r1', '跨仓库来源的条目', [source('r2', 2)]),
          item('it_4', 'r1', '一个来源有效、一个悬空', [source('r1', 1), source('r1', 98)]),
        ],
      },
      {
        date: '2026-12-23', commits: [snap(5, 'r2')],
        dailyItems: [
          item('it_1', 'r2', 'PC TOOL：优化导出模板，联系 sample@test.invalid', [source('r2', 5)], 'rules'),
          item('it_2', 'r2', 'C:\\notes\\todo.txt', [source('r2', 5)]),
          item('it_5', 'r2', '修复导入\n\ndiff --git a/x b/x\n-API_KEY=秘密片段\n+ok', [source('r2', 5)]),
        ],
      },
    ]);
    assert.ok(size(weekly) <= 40000);
    const sent = JSON.stringify(weekly.payload);
    assert.doesNotMatch(sent, /仅手工|sample@test\.invalid|diff --git|秘密片段|来源悬空|跨仓库来源/);
    assert.match(sent, /接入 X（已改名）/); // 修改过的日报文字按保存后的版本发送
    assert.deepEqual(weekly.payload.week, WEEK);
    assert.equal(weekly.refs.get(1).date, '2026-12-22');
    assert.deepEqual(weekly.refs.get(1), { repoId: 'r1', date: '2026-12-22', itemId: 'it_1' });
    assert.deepEqual(weekly.refs.get(2), { repoId: 'r1', date: '2026-12-22', itemId: 'it_4' });
    // 同一个条目 ID 出现在不同日期时分别映射
    assert.deepEqual(weekly.refs.get(3), { repoId: 'r2', date: '2026-12-23', itemId: 'it_1' });
    assert.deepEqual(weekly.refs.get(4), { repoId: 'r2', date: '2026-12-23', itemId: 'it_5' });
    assert.equal(weekly.refs.size, 4);
    assert.equal(weekly.notice.unfedDailyItems, 3); // 悬空、跨仓库、清理后为空
    assert.deepEqual([...weekly.repoIds], [[1, 'r1'], [2, 'r2']]);
    assert.deepEqual(weekly.payload.days.map(day => day.date), ['2026-12-22', '2026-12-23']);
    assert.deepEqual(Object.keys(weekly.payload), ['week', 'days']);
    assert.deepEqual(Object.keys(weekly.payload.days[0]), ['date', 'repos']);
    assert.deepEqual(Object.keys(weekly.payload.days[0].repos[0]), ['id', 'name', 'items']);
    assert.deepEqual(Object.keys(weekly.payload.days[0].repos[0].items[0]), ['id', 'text']);
    assert.deepEqual(weekly.payload.days[1].repos[0], {
      id: 2, name: '项目2', items: [{ id: 3, text: 'PC TOOL：优化导出模板，联系' }, { id: 4, text: '修复导入' }],
    });
  });

  await t.test('超长时保留最新日期的条目，编号与映射重建', () => {
    const days = [];
    for (let d = 21; d <= 27; d += 1) {
      const commits = Array.from({ length: 30 }, (_, n) => snap(n + 1, 'r1'));
      days.push({ date: `2026-12-${d}`, commits, dailyItems: commits.map((c, n) => item(`it_${n + 1}`, 'r1', ESCAPED_SUBJECT, [source('r1', n + 1)])) });
    }
    const weekly = buildWeeklyInput(WEEK, REPOS, days);
    const kept = weekly.refs.size;
    assert.ok(kept > 0 && kept < 210);
    assert.ok(size(weekly) <= 40000);
    assert.equal(weekly.notice.unfedDailyItems, 210 - kept);
    assert.deepEqual([...weekly.refs.keys()], Array.from({ length: kept }, (_, index) => index + 1));
    const dates = weekly.payload.days.map(day => day.date);
    assert.equal(dates.at(-1), '2026-12-27');
    assert.equal(dates[0] > '2026-12-21', true); // 最早的日期被移除
    assert.equal(weekly.payload.days.at(-1).repos[0].items.length, 30); // 最新的一天完整保留
    assert.equal(weekly.refs.get(1).date, dates[0]);
    assert.equal(weekly.refs.get(kept).itemId, 'it_30');
  });

  await t.test('全部条目都不可发送时得到空输入', () => {
    const fullyRemoved = buildWeeklyInput(WEEK, REPOS, [
      { date: '2026-12-21', commits: [snap(1, 'r1')], dailyItems: [item('it_1', 'r1', '手工条目', [], 'manual')] },
      { date: '2026-12-22', commits: [snap(1, 'r1')], dailyItems: [item('it_1', 'r1', 'C:\\x\\y.txt', [source('r1', 1)])] },
    ]);
    assert.equal(fullyRemoved.refs.size, 0);
    assert.equal(fullyRemoved.repoIds.size, 0);
    assert.deepEqual(fullyRemoved.payload.days, []);
    assert.equal(fullyRemoved.notice.unfedDailyItems, 1); // 手动条目本来就不参与，不计入
  });
});
