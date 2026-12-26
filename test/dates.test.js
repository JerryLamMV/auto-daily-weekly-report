import test from 'node:test';
import assert from 'node:assert/strict';
import { addDays, diffDays, formatDuration, formatMinutes, isDateStr, startOfWeek, toDateStr, weekRange } from '../src/shared/dates.js';

test('toDateStr 使用本地日期', () => {
  const d = new Date(2026, 5, 11, 23, 30);
  assert.equal(toDateStr(d), '2026-06-11');
  assert.equal(toDateStr(new Date(2026, 0, 1, 0, 0).getTime()), '2026-01-01');
});

test('addDays 跨月与跨年', () => {
  assert.equal(addDays('2026-06-11', 1), '2026-06-12');
  assert.equal(addDays('2026-12-31', 1), '2027-01-01');
  assert.equal(addDays('2026-03-01', -1), '2026-02-28');
  assert.equal(diffDays('2026-06-13', '2026-06-11'), 2);
});

test('isDateStr 校验', () => {
  assert.equal(isDateStr('2026-06-11'), true);
  assert.equal(isDateStr('2026-02-30'), false);
  assert.equal(isDateStr('2026-6-1'), false);
  assert.equal(isDateStr(null), false);
});

test('周区间以周一为起点、周日为终点，支持跨年跨月', () => {
  assert.equal(startOfWeek('2026-06-15'), '2026-06-15');
  assert.equal(startOfWeek('2026-06-21'), '2026-06-15');
  assert.deepEqual(weekRange('2026-01-01'), { start: '2025-12-29', end: '2026-01-04' });
  assert.deepEqual(weekRange('2026-03-01'), { start: '2026-02-23', end: '2026-03-01' });
});

test('时长格式化', () => {
  assert.equal(formatDuration(20), '20 秒');
  assert.equal(formatDuration(600), '10 分钟');
  assert.equal(formatDuration(4800), '1 小时 20 分');
  assert.equal(formatMinutes(30), '不足 1 分钟');
  assert.equal(formatMinutes(2400), '40 分钟');
  assert.equal(formatMinutes(7200), '2 小时');
});
