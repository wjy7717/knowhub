// 知识编解码与过滤冒烟（离线）：标题+正文+分类标签往返、分类标签鉴别、关键词/日期/分类过滤、ts 降序分页。
// 运行：cd knowhub && npm run build && node tests/codec.smoke.mjs
import assert from 'node:assert/strict';
import {
  CATEGORY_TO_TAG,
  TITLE_MAX,
  encodeEntry,
  filterEntries,
  normalizeTitle,
  parseEntry,
} from '../dist/codec.js';

let n = 0;
const ok = (name, fn) => {
  fn();
  n++;
  console.log(`  ok ${name}`);
};

ok('encodeEntry: 首行标题 + 正文 + 末行分类标签', () => {
  const s = encodeEntry({ category: 'fact', title: '部署顺序', body: '先起服务端。\n再登录。' });
  const lines = s.split('\n');
  assert.equal(lines[0], '部署顺序');
  assert.equal(lines[lines.length - 1], '#事实');
  assert.equal(lines.slice(1, -1).join('\n'), '先起服务端。\n再登录。');
});

ok('每个分类标签映射正确，标题空白压单空格', () => {
  for (const [category, tag] of [
    ['fact', '#事实'],
    ['skill', '#技能'],
    ['profile', '#画像'],
  ]) {
    const s = encodeEntry({ category, title: '  多  空白\n标题  ', body: '正文' });
    assert.equal(s.split('\n')[0], '多 空白 标题');
    assert.equal(s.split('\n').pop(), tag);
    assert.equal(CATEGORY_TO_TAG[category], tag);
  }
  assert.equal(normalizeTitle('  a   b  '), 'a b');
});

ok('encodeEntry → parseEntry 完整往返（多行正文/中文）', () => {
  const input = { category: 'profile', title: '语言偏好', body: '偏好 TypeScript。\n含 "引号" 与 \\反斜杠。' };
  const parsed = parseEntry(encodeEntry(input));
  assert.deepEqual(parsed, input);
});

ok('parseEntry 容忍尾随空行', () => {
  assert.deepEqual(parseEntry('标题\n正文\n#技能\n\n'), {
    category: 'skill',
    title: '标题',
    body: '正文',
  });
});

ok('缺少/非法/多个分类标签一律 skip', () => {
  assert.equal(parseEntry('聊聊天气'), null); // 无可解析结构
  assert.equal(parseEntry('标题\n正文'), null); // 缺末行分类
  assert.equal(parseEntry('标题\n正文\n#随便'), null); // 非法分类
  assert.equal(parseEntry('标题\n正文\n#事实 #技能'), null); // 多个标签（末行非单一合法值）
  assert.equal(parseEntry(''), null);
  assert.equal(parseEntry('标题\n#事实'), null); // 缺正文
  assert.equal(parseEntry('\n正文\n#事实'), null); // 空标题
  assert.equal(parseEntry('标题\n   \n#事实'), null); // 空白正文
});

ok('标题超过 80 码点 skip；恰好 80 通过', () => {
  const okTitle = '甲'.repeat(TITLE_MAX);
  assert.equal(parseEntry(`${okTitle}\n正文\n#事实`)?.title, okTitle);
  const tooLong = '甲'.repeat(TITLE_MAX + 1);
  assert.equal(parseEntry(`${tooLong}\n正文\n#事实`), null);
});

const entryMsg = (over = {}) => {
  const e = {
    category: 'fact',
    title: '标题',
    body: '正文',
    ts: '2026-12-20T10:00:00Z',
    from_uid: 'usrA',
    seq: 1,
    ...over,
  };
  return {
    content: encodeEntry({ category: e.category, title: e.title, body: e.body }),
    ts: e.ts,
    from_uid: e.from_uid,
    seq: e.seq,
  };
};

ok('分类过滤 + 关键词（标题/正文，大小写不敏感）', () => {
  const raw = [
    entryMsg({ category: 'fact', title: 'SQLite 架构', body: '用 WAL', ts: '2026-12-01T00:00:00Z', seq: 1 }),
    entryMsg({ category: 'skill', title: '部署', body: 'Docker Compose 部署', ts: '2026-12-02T00:00:00Z', seq: 2 }),
    entryMsg({ category: 'profile', title: '偏好', body: '喜欢 TypeScript', ts: '2026-12-03T00:00:00Z', seq: 3 }),
  ];
  const skill = filterEntries(raw, { category: 'skill' });
  assert.deepEqual(skill.entries.map((e) => e.title), ['部署']);
  assert.equal(skill.total, 1);

  assert.deepEqual(filterEntries(raw, { keyword: 'sqlite' }).entries.map((e) => e.title), ['SQLite 架构']);
  assert.deepEqual(filterEntries(raw, { keyword: 'TYPESCRIPT' }).entries.map((e) => e.title), ['偏好']);
  assert.deepEqual(filterEntries(raw, { keyword: 'docker' }).entries.map((e) => e.title), ['部署']);
  assert.equal(filterEntries(raw, { keyword: '不存在' }).total, 0);
});

ok('日期过滤：按 ts，date_from/date_to 闭区间（纯日期含当日）', () => {
  const raw = [
    entryMsg({ title: 'd1', ts: '2026-12-01T00:00:00Z', seq: 1 }),
    entryMsg({ title: 'd2', ts: '2026-12-15T12:00:00Z', seq: 2 }),
    entryMsg({ title: 'd3', ts: '2026-12-31T23:30:00Z', seq: 3 }),
  ];
  assert.deepEqual(
    filterEntries(raw, { date_from: '2026-12-10', date_to: '2026-12-20' }).entries.map((e) => e.title),
    ['d2'],
  );
  assert.deepEqual(
    filterEntries(raw, { date_from: '2026-12-01', date_to: '2026-12-31' }).entries.map((e) => e.title),
    ['d3', 'd2', 'd1'],
  );
  assert.deepEqual(filterEntries(raw, { date_to: '2026-12-01T00:00:00Z' }).entries.map((e) => e.title), ['d1']);
});

ok('ts 降序 + offset/limit 分页，total 为过滤后分页前计数，skipped 计不合规消息', () => {
  const raw = [
    entryMsg({ title: 'a', ts: '2026-12-01T00:00:00Z', seq: 1 }),
    entryMsg({ title: 'b', ts: '2026-12-03T00:00:00Z', seq: 3 }),
    entryMsg({ title: 'c', ts: '2026-12-02T00:00:00Z', seq: 2 }),
    entryMsg({ title: 'd', ts: '2026-12-04T00:00:00Z', seq: 4 }),
    { content: '普通聊天', ts: '2026-12-04T00:00:00Z', from_uid: 'usrA', seq: 5 },
  ];
  const all = filterEntries(raw, {});
  assert.deepEqual(all.entries.map((e) => e.title), ['d', 'b', 'c', 'a']);
  assert.equal(all.total, 4);
  assert.equal(all.skipped, 1);

  assert.deepEqual(filterEntries(raw, { offset: 0, limit: 2 }).entries.map((e) => e.title), ['d', 'b']);
  const page2 = filterEntries(raw, { offset: 2, limit: 2 });
  assert.deepEqual(page2.entries.map((e) => e.title), ['c', 'a']);
  assert.equal(page2.total, 4);
  assert.deepEqual(filterEntries(raw, { offset: 10, limit: 5 }).entries, []);
  assert.deepEqual(filterEntries(raw, { limit: 0 }).entries, []);
});

ok('条目携带元数据（ts/from_uid/seq）', () => {
  const r = filterEntries([entryMsg({ title: 'T', ts: '2026-12-05T00:00:00Z', from_uid: 'usrX', seq: 9 })], {});
  const e = r.entries[0];
  assert.equal(e.ts, '2026-12-05T00:00:00Z');
  assert.equal(e.from_uid, 'usrX');
  assert.equal(e.seq, 9);
  assert.equal(e.category, 'fact');
  assert.equal(e.title, 'T');
  assert.equal(e.body, '正文');
});

ok('空输入返回空结果', () => {
  assert.deepEqual(filterEntries([], {}), { entries: [], total: 0, skipped: 0 });
});

console.log(`\ncodec.smoke: ${n} checks passed`);
