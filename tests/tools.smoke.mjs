// 14 个 memory_* 工具冒烟（离线，HOME 隔离 + stub engine 记录调用）：
// create_lib 三连顺序与 bound；put 未绑定/标题+正文+分类编码/校验/不拦敏感值；browse 分页拉全量 +
// 浏览模式 new/last_browse/排空 + 搜索模式不更新；delete 原生软删/硬删(需 D)；
// set_access 校验；ban/unban mode；dissolve 清 libs+unsubscribe；export 按标题去重/frontmatter/跳过；
// MCP server 注册 14 工具（InMemoryTransport tools/list）。
// 运行：cd knowhub && npm run build && node tests/tools.smoke.mjs
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { encodeEntry } from '../dist/codec.js';
import { knowhubHome, projectRoot } from '../dist/paths.js';
import { createKnowhubServer } from '../dist/server.js';
import { addLib, projectKey, readState, setProjectName } from '../dist/state.js';
import { configureStatus, onMessage } from '../dist/status.js';
import { createTools, TOOL_NAMES } from '../dist/tools.js';

let n = 0;
const ok = async (name, fn) => {
  await fn();
  n++;
  console.log(`  ok ${name}`);
};
const rejects = async (fn, re) => {
  await assert.rejects(fn, re);
  n++;
  console.log(`  ok rejects ${re}`);
};

// ---------------------------------------------------------------------------
// stub engine（记录调用；可脚本化 history/readMessages/错误）
// ---------------------------------------------------------------------------
function makeEngine(opts = {}) {
  const calls = [];
  const rec = (method, args) => calls.push({ method, args });
  const hist = [...(opts.history ?? [])];
  const batches = [...(opts.readBatches ?? [])];
  const uid = opts.uid ?? 'usrSelf';
  let created = 0;
  const engine = {
    calls,
    get userId() {
      return uid;
    },
    setHistory(list) {
      hist.length = 0;
      hist.push(...list);
    },
    async createGroup(title, project, uids, visibility, publicDesc, tags) {
      rec('createGroup', [title, project, uids, visibility, publicDesc, tags]);
      created++;
      const seq = opts.groupSeq ?? created;
      return {
        group_id: `g${seq}`,
        tinode_topic: `grp${seq}`,
        visibility: visibility ?? 'private',
        needs_subscription: true,
      };
    },
    async subscribe(topics) {
      rec('subscribe', [topics]);
      return { added: topics, current: { peers: [], groups: topics } };
    },
    async unsubscribe(topics) {
      rec('unsubscribe', [topics]);
      return { removed: topics, current: { peers: [], groups: [] } };
    },
    async sendGroupMessage(groupId, message) {
      rec('sendGroupMessage', [groupId, message]);
      if (opts.sendError) throw opts.sendError;
      return { topic: 'grp1', seq: opts.sendSeq ?? 101, ts: '2026-12-23T10:00:00.000Z' };
    },
    async getHistory(o) {
      rec('getHistory', [o]);
      const pageSize = opts.pageSize ?? 1000;
      const before = o.before === undefined ? Infinity : o.before;
      const pool = hist
        .filter((m) => m.seq < before && (o.since === undefined || m.seq >= o.since))
        .sort((a, b) => a.seq - b.seq);
      const take = Math.min(o.limit ?? 32, pageSize);
      const picked = pool.slice(Math.max(0, pool.length - take));
      return { topic: o.topic, messages: picked.map((m) => ({ ...m })) };
    },
    async readMessages(o) {
      rec('readMessages', [o]);
      return batches.shift() ?? [];
    },
    async deleteMessages(topic, seqs) {
      rec('deleteMessages', [topic, seqs]);
      if (opts.deleteError) throw opts.deleteError;
      return { topic, deleted: [...new Set(seqs)].sort((a, b) => a - b), clear: null };
    },
    async softDeleteMessages(topic, seqs) {
      rec('softDeleteMessages', [topic, seqs]);
      if (opts.softDeleteError) throw opts.softDeleteError;
      return { topic, deleted: [...new Set(seqs)].sort((a, b) => a - b), clear: null };
    },
    async setGroupAccess(topic, o) {
      rec('setGroupAccess', [topic, o]);
      const changed = {};
      if (o.uid !== undefined) {
        changed.uid = o.uid;
        changed.mode = o.mode;
      }
      if (o.defacs) changed.defacs = o.defacs;
      return { topic, changed };
    },
    async deleteGroup(groupId) {
      rec('deleteGroup', [groupId]);
      if (opts.deleteGroupError) throw opts.deleteGroupError;
      return { ok: true };
    },
    async removeFromGroup(groupId, memberUid) {
      rec('removeFromGroup', [groupId, memberUid]);
      if (opts.removeError) throw opts.removeError;
      return { ok: true };
    },
    async inviteToGroup(groupId, uids) {
      rec('inviteToGroup', [groupId, uids]);
      if (opts.inviteResult) return opts.inviteResult;
      return { invited: [...uids], failed: [] };
    },
    async joinGroup(topic, o) {
      rec('joinGroup', [topic, o]);
      return {
        group_id: opts.joinGroupId ?? 'gImport',
        tinode_topic: topic,
        title: o?.title ?? '导入库',
        role: 'member',
        visibility: opts.joinVisibility ?? 'private',
        needs_subscription: true,
      };
    },
    async discoverLibs(dOpts) {
      rec('discoverLibs', [dOpts]);
      if (opts.discoverError) throw opts.discoverError;
      return opts.discoverResult ?? [];
    },
    ...(opts.methods ?? {}),
  };
  return engine;
}

const tmp = mkdtempSync(join(tmpdir(), 'knowhub-tools-'));
const ORIGINAL_HOME = process.env.HOME;

try {
  process.env.HOME = join(tmp, 'home');
  const ws = join(tmp, 'ws');
  mkdirSync(ws, { recursive: true });
  setProjectName(ws, 'Proj-A');
  const home = knowhubHome();
  assert.equal(projectKey(ws), 'proj-a');
  configureStatus(projectRoot(ws));

  const engineGets = [];
  const mkTools = (engine) => {
    const defs = createTools({
      workspace: ws,
      home,
      getEngine: async (w) => {
        engineGets.push(w);
        return engine;
      },
    });
    const map = new Map(defs.map((d) => [d.name, d]));
    return {
      defs,
      call: (name, args) => {
        const d = map.get(name);
        assert.ok(d, `tool ${name} 未定义`);
        return d.handler(args);
      },
    };
  };

  // ---- 工具名清单 ----
  await ok('createTools 暴露 14 个 memory_* 工具且名字与契约一致', () => {
    const { defs } = mkTools(makeEngine());
    assert.equal(defs.length, 14);
    assert.deepEqual(
      defs.map((d) => d.name),
      [...TOOL_NAMES],
    );
    assert.deepEqual([...TOOL_NAMES], [
      'memory_create_lib',
      'memory_bind',
      'memory_libs',
      'memory_put',
      'memory_browse',
      'memory_delete',
      'memory_set_access',
      'memory_share',
      'memory_import',
      'memory_export',
      'memory_dissolve_lib',
      'memory_kick',
      'memory_ban',
      'memory_discover_libs',
    ]);
  });

  // ---- 1. create_lib：createGroup → subscribe → addLib(bind=true) ----
  await ok('memory_create_lib：三连调用顺序（createGroup→subscribe→落 libs 绑定）', async () => {
    const engine = makeEngine({ groupSeq: 1 });
    const { call } = mkTools(engine);
    const res = await call('memory_create_lib', { name: 'Arch', visibility: 'public' });
    assert.deepEqual(res, {
      group_id: 'g1',
      topic: 'grp1',
      visibility: 'public',
      bound: true,
    });
    assert.deepEqual(
      engine.calls.map((c) => c.method),
      ['createGroup', 'subscribe'],
    );
    assert.deepEqual(engine.calls[0].args, ['Arch', 'memory:proj-a', undefined, 'public', undefined, ['knowhub:lib']]);
    assert.deepEqual(engine.calls[1].args, [['grp1']]);
    const st = readState(home, 'usrSelf', 'proj-a');
    assert.equal(st.libs.length, 1);
    assert.equal(st.libs[0].group_id, 'g1');
    assert.equal(st.libs[0].topic, 'grp1');
    assert.equal(st.libs[0].title, 'Arch');
    assert.equal(st.libs[0].visibility, 'public');
    assert.equal(st.libs[0].last_browse, '');
    assert.equal(st.bound, 'g1');
    assert.equal(engineGets.at(-1), ws);
  });

  await ok('memory_create_lib 显式 project 覆盖当前项目键', async () => {
    const engine = makeEngine({ groupSeq: 2 });
    const { call } = mkTools(engine);
    const res = await call('memory_create_lib', {
      name: 'Lib B',
      visibility: 'private',
      project: 'proj-b',
    });
    assert.equal(res.group_id, 'g2');
    assert.equal(res.topic, 'grp2');
    assert.equal(res.visibility, 'private');
    assert.equal(readState(home, 'usrSelf', 'proj-b').bound, 'g2');
    assert.equal(readState(home, 'usrSelf', 'proj-a').bound, 'g1');
  });

  await ok('显式 project 覆盖归一化为小写/去空白（与 setProjectName 一致）', async () => {
    const engine = makeEngine({ groupSeq: 3 });
    const { call } = mkTools(engine);
    const listed = await call('memory_libs', { project: '  ProjMixed  ' });
    assert.equal(listed.project, 'projmixed');
    const created = await call('memory_create_lib', {
      name: 'Lib C',
      visibility: 'private',
      project: ' Proj-C ',
    });
    assert.equal(created.group_id, 'g3');
    assert.equal(readState(home, 'usrSelf', 'proj-c').bound, 'g3');
  });

  await ok('memory_create_lib 省略 visibility 默认 private（与描述一致）', async () => {
    const engine = makeEngine({ groupSeq: 4 });
    const { call } = mkTools(engine);
    const res = await call('memory_create_lib', { name: 'Lib Default', project: 'proj-default-vis' });
    assert.equal(res.visibility, 'private');
    assert.equal(engine.calls[0].args[3], 'private');
    assert.equal(engine.calls[0].args[5], undefined, '私有库不打 knowhub:lib tag');
    assert.equal(readState(home, 'usrSelf', 'proj-default-vis').bound, 'g4');
  });

  await ok('memory_create_lib 省略 name：有 git 默认仓库名 + 写群名片 {fn,remote}；无 git 省略 name 报 invalid_params', async () => {
    const wsGit = join(tmp, 'ws-git');
    mkdirSync(wsGit, { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: wsGit, stdio: 'ignore' });
    execFileSync('git', ['remote', 'add', 'origin', 'git@github.com:Team/CardRepo.git'], { cwd: wsGit, stdio: 'ignore' });
    const engine = makeEngine({ groupSeq: 9 });
    const defs = new Map(
      createTools({ workspace: wsGit, home, getEngine: async () => engine }).map((d) => [d.name, d]),
    );
    const res = await defs.get('memory_create_lib').handler({});
    assert.equal(res.bound, true);
    assert.equal(engine.calls[0].args[0], 'cardrepo', '库名默认取仓库名');
    assert.deepEqual(engine.calls[0].args[4], { fn: 'cardrepo', remote: 'git@github.com:Team/CardRepo.git' }, '群名片');
    assert.equal(engine.calls[0].args[5], undefined, '私有库（默认 visibility）不打 knowhub:lib tag');
    assert.equal(readState(home, 'usrSelf', 'github.com/team/cardrepo').libs[0].title, 'cardrepo');
    // 无 git 且省略 name → invalid_params
    const wsPlain = join(tmp, 'ws-plain-noname');
    mkdirSync(wsPlain, { recursive: true });
    const defs2 = new Map(
      createTools({ workspace: wsPlain, home, getEngine: async () => makeEngine() }).map((d) => [d.name, d]),
    );
    await rejects(() => defs2.get('memory_create_lib').handler({}), /invalid_params/);
  });

  await ok('memory_discover_libs：调 discoverLibs({tag:knowhub:lib}) 返回 {libs}（透传 keyword）', async () => {
    const engine = makeEngine({
      discoverResult: [{ topic: 'grpPUB', name: 'PubRepo', remote: 'git@x/y.git' }],
    });
    const { call } = mkTools(engine);
    const res = await call('memory_discover_libs', { keyword: 'pub' });
    assert.deepEqual(res, { libs: [{ topic: 'grpPUB', name: 'PubRepo', remote: 'git@x/y.git' }] });
    const c = engine.calls.find((x) => x.method === 'discoverLibs');
    assert.deepEqual(c.args, [{ tag: 'knowhub:lib', keyword: 'pub' }]);
  });

  // ---- 2. libs / bind ----
  await ok('memory_libs 返回 {uid, project, libs, bound}；省略 project 用当前项目键', async () => {
    const engine = makeEngine();
    const { call } = mkTools(engine);
    const res = await call('memory_libs', {});
    assert.equal(res.uid, 'usrSelf');
    assert.equal(res.project, 'proj-a');
    assert.equal(res.bound, 'g1');
    assert.equal(res.libs.length, 1);
    assert.equal(res.libs[0].group_id, 'g1');
  });

  await ok('memory_bind 切换绑定；未知 group_id 报 invalid_params', async () => {
    const engine = makeEngine();
    const { call } = mkTools(engine);
    // 给 proj-a 追加第二个库（不绑定）
    addLib(
      home,
      'usrSelf',
      'proj-a',
      {
        group_id: 'g9',
        topic: 'grp9',
        title: '第二个库',
        visibility: 'private',
        created_at: '2026-12-23T00:00:00.000Z',
        last_browse: '',
      },
      false,
    );
    await rejects(
      () => call('memory_bind', { group_id: 'nope' }),
      /invalid_params/,
    );
    const res = await call('memory_bind', { group_id: 'g9' });
    assert.deepEqual(res, { bound: 'g9' });
    assert.equal(readState(home, 'usrSelf', 'proj-a').bound, 'g9');
    // 切回 g1（后续用例默认绑定 g1）
    await call('memory_bind', { group_id: 'g1' });
    assert.equal(readState(home, 'usrSelf', 'proj-a').bound, 'g1');
  });

  // ---- 3. put ----
  await ok('memory_put 未绑定报 not_bound 且不发消息', async () => {
    const engine = makeEngine();
    const { call } = mkTools(engine);
    await rejects(
      () =>
        call('memory_put', {
          category: 'fact',
          title: '标题',
          body: '正文',
          project: 'proj-unbound',
        }),
      /not_bound/,
    );
    assert.equal(engine.calls.filter((c) => c.method === 'sendGroupMessage').length, 0);
  });

  await ok('memory_put 编码为「标题 + 正文 + 末行分类标签」并返回元数据', async () => {
    const engine = makeEngine({ sendSeq: 101 });
    const { call } = mkTools(engine);
    const res = await call('memory_put', {
      category: 'fact',
      title: '  架构  摘要 ',
      body: '第一行\n第二行 "引号"',
    });
    assert.deepEqual(res, {
      category: 'fact',
      title: '架构 摘要',
      group_id: 'g1',
      seq: 101,
      ts: '2026-12-23T10:00:00.000Z',
    });
    const sent = engine.calls.find((c) => c.method === 'sendGroupMessage');
    assert.equal(sent.args[0], 'g1');
    const lines = sent.args[1].split('\n');
    assert.equal(lines[0], '架构 摘要');
    assert.equal(lines[lines.length - 1], '#事实');
    assert.equal(lines.slice(1, -1).join('\n'), '第一行\n第二行 "引号"');
  });

  await ok('memory_put 分类标签映射/不拦敏感值/非法类别/标题超 80/空白正文 拒绝', async () => {
    const engine = makeEngine({ sendSeq: 102 });
    const { call } = mkTools(engine);
    for (const [category, tag] of [
      ['fact', '#事实'],
      ['skill', '#技能'],
      ['profile', '#画像'],
    ]) {
      await call('memory_put', { category, title: `标题-${category}`, body: '正文' });
      const sent = engine.calls.filter((c) => c.method === 'sendGroupMessage').at(-1);
      assert.equal(sent.args[1].split('\n').pop(), tag);
    }
    // 不做敏感值拦截
    await call('memory_put', { category: 'fact', title: '敏感', body: 'password=secret123 不经拦截' });
    const sens = engine.calls.filter((c) => c.method === 'sendGroupMessage').at(-1);
    assert.match(sens.args[1], /password=secret123/);

    await rejects(
      () => call('memory_put', { category: 'unknown', title: 't', body: 'b' }),
      /invalid_params/,
    );
    await rejects(
      () => call('memory_put', { category: 'fact', title: '甲'.repeat(81), body: 'b' }),
      /invalid_params/,
    );
    await rejects(
      () => call('memory_put', { category: 'fact', title: '   ', body: 'b' }),
      /invalid_params/,
    );
    await rejects(
      () => call('memory_put', { category: 'fact', title: 't', body: '   ' }),
      /invalid_params/,
    );
    await rejects(() => call('memory_put', { category: 'fact', title: 't' }), /invalid_params/);
  });

  // ---- 4. browse ----
  await ok('memory_browse 分页拉全量 + 浏览模式标 new/更新 last_browse/排空未读；搜索模式不更新', async () => {
    const history = [
      {
        topic: 'grp1',
        seq: 1,
        ts: '2026-12-20T01:00:00.000Z',
        from_uid: 'usrSelf',
        content: encodeEntry({
          category: 'fact',
          title: '架构事实一',
          body: '架构使用 SQLite（设计 A）',
        }),
      },
      {
        topic: 'grp1',
        seq: 2,
        ts: '2026-12-20T02:00:00.000Z',
        from_uid: 'usrOther',
        content: '普通聊天消息（不合格式）',
      },
      {
        topic: 'grp1',
        seq: 3,
        ts: '2026-12-20T02:30:00.000Z',
        from_uid: 'usrSelf',
        content: encodeEntry({
          category: 'skill',
          title: '部署技能',
          body: '部署用 Docker Compose（部署 B）',
        }),
      },
      // 另一条人类聊天（不合格式）
      {
        topic: 'grp1',
        seq: 4,
        ts: '2026-12-20T03:00:00.000Z',
        from_uid: 'usrOther',
        content: '还有一条聊天',
      },
    ];
    const engine = makeEngine({
      history,
      pageSize: 2,
      readBatches: [[{ topic: 'grp1', seq: 5, ts: '2026-12-23T09:00:00.000Z', from_uid: 'usrOther', content: 'x' }]],
    });
    const { call } = mkTools(engine);

    // 状态未读：onMessage 推进 maxSeq=5
    onMessage({
      topic: 'grp1',
      seq: 5,
      from_uid: 'usrOther',
      content: '[事实] 新消息\n{"v":1}',
      ts: '2026-12-23T09:00:00.000Z',
    });
    assert.equal(JSON.parse(readFileSync(join(projectRoot(ws), 'status.json'), 'utf8')).unread, 5);

    const res = await call('memory_browse', {});
    assert.equal(res.project, 'proj-a');
    assert.equal(res.group_id, 'g1');
    assert.equal(res.total, 2);
    assert.equal(res.skipped, 2);
    assert.equal(res.new_count, 2);
    assert.deepEqual(
      res.entries.map((e) => e.title),
      ['部署技能', '架构事实一'],
    );
    assert.equal(res.entries.every((e) => e.new === true), true);

    // 分页：第一次无 before，第二次 before=min(3,4)=3
    const histCalls = engine.calls.filter((c) => c.method === 'getHistory').map((c) => c.args[0]);
    assert.equal(histCalls.length, 2);
    assert.equal(histCalls[0].before, undefined);
    assert.equal(histCalls[0].limit, 1000);
    assert.equal(histCalls[1].before, 3);
    assert.equal(histCalls[1].limit, 1000);

    // last_browse 已更新
    const lb1 = readState(home, 'usrSelf', 'proj-a').libs.find((l) => l.group_id === 'g1').last_browse;
    assert.notEqual(lb1, '');

    // 排空：readMessages 循环到空，status unread 归零
    const readCalls = engine.calls.filter((c) => c.method === 'readMessages').map((c) => c.args[0]);
    assert.equal(readCalls.length, 2);
    assert.deepEqual(readCalls[0], { topic: 'grp1', limit: 1000 });
    assert.equal(JSON.parse(readFileSync(join(projectRoot(ws), 'status.json'), 'utf8')).unread, 0);

    // 第二次浏览：ts 已 <= last_browse，new_count=0
    const res2 = await call('memory_browse', {});
    assert.equal(res2.new_count, 0);
    assert.equal(res2.entries.every((e) => e.new === false), true);
    const lb2 = readState(home, 'usrSelf', 'proj-a').libs.find((l) => l.group_id === 'g1').last_browse;
    assert.ok(Date.parse(lb2) >= Date.parse(lb1));

    // 搜索模式（带 keyword）：不更新 last_browse、不标 new
    const res3 = await call('memory_browse', { keyword: 'sqlite' });
    assert.equal(res3.total, 1);
    assert.equal(res3.entries[0].title, '架构事实一');
    assert.equal(res3.new_count, 0);
    assert.equal('new' in res3.entries[0], false);
    const lb3 = readState(home, 'usrSelf', 'proj-a').libs.find((l) => l.group_id === 'g1').last_browse;
    assert.equal(lb3, lb2);

    // 日期过滤也属搜索模式（带日期）：不改 last_browse
    const res4 = await call('memory_browse', { date_from: '2099-01-01' });
    assert.equal(res4.total, 0);
    assert.equal(res4.new_count, 0);
    const lb4 = readState(home, 'usrSelf', 'proj-a').libs.find((l) => l.group_id === 'g1').last_browse;
    assert.equal(lb4, lb2);
  });

  await ok('memory_browse 浏览模式：new_count 覆盖分页前完整结果集，limit 只切页', async () => {
    const history = [1, 2, 3].map((i) => ({
      topic: 'grpB',
      seq: i,
      ts: `2026-12-22T0${i}:00:00.000Z`,
      from_uid: 'usrSelf',
      content: encodeEntry({
        category: 'fact',
        title: `摘要 ${i}`,
        body: `事实 ${i}`,
      }),
    }));
    const engine = makeEngine({ history });
    const { call } = mkTools(engine);
    addLib(
      home,
      'usrSelf',
      'proj-browse',
      {
        group_id: 'gB',
        topic: 'grpB',
        title: '浏览库',
        visibility: 'private',
        created_at: '2026-12-23T00:00:00.000Z',
        last_browse: '',
      },
      true,
    );
    const page = await call('memory_browse', { project: 'proj-browse', limit: 1 });
    assert.equal(page.total, 3);
    assert.equal(page.new_count, 3);
    assert.equal(page.entries.length, 1);
    assert.equal(page.entries[0].title, '摘要 3');
    assert.equal(page.entries[0].new, true);
    // last_browse 推进后：全量 new_count=0，分页仍返回条目
    const page2 = await call('memory_browse', { project: 'proj-browse', limit: 1, offset: 1 });
    assert.equal(page2.total, 3);
    assert.equal(page2.new_count, 0);
    assert.equal(page2.entries.length, 1);
    assert.equal(page2.entries[0].title, '摘要 2');
    assert.equal(page2.entries[0].new, false);
  });

  // ---- 4b. 跨克隆绑定失效自动修复 ----
  await ok('跨克隆绑定失效自动修复：sendGroupMessage not_found → joinGroup+subscribe → 按 topic 去重并重试成功', async () => {
    const calls = [];
    const healEngine = {
      get userId() {
        return 'usrSelf';
      },
      async sendGroupMessage(groupId, msg) {
        calls.push(['send', groupId]);
        if (groupId === 'gOld') throw new Error('not_found: group gOld');
        return { topic: 'grpOld', seq: 301, ts: '2026-12-23T10:00:00.000Z' };
      },
      async joinGroup(topic, o) {
        calls.push(['join', topic, o]);
        return {
          group_id: 'gNew',
          tinode_topic: topic,
          title: o?.title ?? null,
          role: 'owner',
          visibility: 'private',
          needs_subscription: true,
        };
      },
      async subscribe(topics) {
        calls.push(['sub', topics]);
        return { added: topics, current: { peers: [], groups: topics } };
      },
    };
    const { call } = mkTools(healEngine);
    addLib(
      home,
      'usrSelf',
      'proj-heal',
      {
        group_id: 'gOld',
        topic: 'grpOld',
        title: '跨克隆库',
        visibility: 'private',
        created_at: '2026-12-23T00:00:00.000Z',
        last_browse: '',
      },
      true,
    );
    const res = await call('memory_put', {
      category: 'fact',
      title: '修复后写入',
      body: '正文',
      project: 'proj-heal',
    });
    assert.equal(res.group_id, 'gNew');
    assert.deepEqual(
      calls.map((c) => c[0]),
      ['send', 'join', 'sub', 'send'],
    );
    assert.deepEqual(calls[1], ['join', 'grpOld', { title: '跨克隆库', project: 'memory:proj-heal' }]);
    assert.deepEqual(calls[2], ['sub', ['grpOld']]);
    const st = readState(home, 'usrSelf', 'proj-heal');
    assert.equal(st.bound, 'gNew', '绑定跟随修复后的 group_id');
    assert.equal(st.libs.length, 1, 'libs 按 topic 去重不重复');
    assert.equal(st.libs[0].group_id, 'gNew');
    assert.equal(st.libs[0].topic, 'grpOld');
  });

  await ok('跨克隆绑定失效自动修复：memory_browse getHistory 403 → joinGroup+subscribe 重试后返回条目', async () => {
    let joinedCount = 0;
    let histCalls = 0;
    const entryMsg = {
      topic: 'grpOld2',
      seq: 1,
      ts: '2026-12-22T00:00:00.000Z',
      from_uid: 'usrSelf',
      content: encodeEntry({
        category: 'fact',
        title: '跨克隆摘要',
        body: '跨克隆可见知识',
      }),
    };
    const healEngine = {
      get userId() {
        return 'usrSelf';
      },
      async getHistory(o) {
        histCalls++;
        if (histCalls === 1) throw new Error('403 permission denied: 未订阅或非成员');
        return { topic: o.topic, messages: [entryMsg] };
      },
      async joinGroup(topic, o) {
        joinedCount++;
        return {
          group_id: 'gNew2',
          tinode_topic: topic,
          title: o?.title ?? null,
          role: 'member',
          visibility: 'private',
          needs_subscription: true,
        };
      },
      async subscribe(topics) {
        return { added: topics, current: { peers: [], groups: topics } };
      },
      async readMessages() {
        return [];
      },
    };
    const { call } = mkTools(healEngine);
    addLib(
      home,
      'usrSelf',
      'proj-heal2',
      {
        group_id: 'gOld2',
        topic: 'grpOld2',
        title: '跨克隆库2',
        visibility: 'private',
        created_at: '2026-12-23T00:00:00.000Z',
        last_browse: '2026-12-23T00:00:00.000Z',
      },
      true,
    );
    const res = await call('memory_browse', { keyword: '跨克隆', project: 'proj-heal2' });
    assert.equal(res.total, 1);
    assert.equal(res.entries[0].title, '跨克隆摘要');
    assert.equal(res.group_id, 'gNew2');
    assert.equal(joinedCount, 1);
    const st = readState(home, 'usrSelf', 'proj-heal2');
    assert.equal(st.libs.length, 1);
    assert.equal(st.libs[0].group_id, 'gNew2');
    assert.equal(st.bound, 'gNew2');
  });

  await ok('跨克隆修复也失败时错误附带 /knowhub:import 指引', async () => {
    const healFailEngine = {
      get userId() {
        return 'usrSelf';
      },
      async getHistory() {
        throw new Error('403 permission denied: 未订阅或非成员');
      },
      async joinGroup() {
        throw new Error('403 permission denied: not a member');
      },
    };
    const { call } = mkTools(healFailEngine);
    addLib(
      home,
      'usrSelf',
      'proj-heal-fail',
      {
        group_id: 'gFail',
        topic: 'grpFail',
        title: '无权库',
        visibility: 'private',
        created_at: '2026-12-23T00:00:00.000Z',
        last_browse: '',
      },
      true,
    );
    await rejects(
      () => call('memory_browse', { project: 'proj-heal-fail' }),
      /自动重新绑定失败.*\/knowhub:import/,
    );
  });

  // ---- 4c. 目录名回落（无 git/无项目名）→ CLI 覆盖 → 无需 project 参数 ----
  await ok('无 git/无项目名 → 项目键回退目录名（不抛 no_project_key）→ project-name CLI 覆盖', async () => {
    const wsNoKey = join(tmp, 'ws-no-key');
    mkdirSync(wsNoKey, { recursive: true });
    const engine = makeEngine();
    const defs = new Map(
      createTools({ workspace: wsNoKey, home, getEngine: async () => engine }).map((d) => [d.name, d]),
    );
    const before = await defs.get('memory_libs').handler({});
    assert.equal(before.project, 'ws-no-key', '无 git/无项目名回退工作区目录名');
    const cliPath = join(dirname(fileURLToPath(import.meta.url)), '..', 'dist', 'cli.js');
    const r = spawnSync(process.execPath, [cliPath, 'project-name', 'NoKey-Proj', '--workspace', wsNoKey], {
      env: { ...process.env, HOME: process.env.HOME },
      encoding: 'utf8',
    });
    assert.equal(r.status, 0, r.stderr);
    const listed = await defs.get('memory_libs').handler({});
    assert.equal(listed.project, 'nokey-proj');
    const created = await defs.get('memory_create_lib').handler({ name: '默认键库' });
    assert.equal(created.bound, true);
    assert.equal(readState(home, 'usrSelf', 'nokey-proj').libs.length, 1);
  });

  // ---- 5. delete（Tinode 原生软删 / 硬删） ----
  await ok('memory_delete 默认软删：调 softDeleteMessages(topic,[seq])，返回 deleted 与 hard:false', async () => {
    const engine = makeEngine();
    const { call } = mkTools(engine);
    const res = await call('memory_delete', { seq: 7 });
    assert.deepEqual(res, { seq: 7, deleted: [7], hard: false });
    const c = engine.calls.find((x) => x.method === 'softDeleteMessages');
    assert.deepEqual(c.args, ['grp1', [7]]);
    assert.equal(engine.calls.filter((x) => x.method === 'deleteMessages').length, 0);
    await rejects(() => call('memory_delete', { seq: 0 }), /invalid_params/);
    await rejects(() => call('memory_delete', {}), /invalid_params/);
  });

  await ok('memory_delete hard=true 走 deleteMessages（需 D），403 透传；不调软删', async () => {
    const engine = makeEngine();
    const { call } = mkTools(engine);
    const res = await call('memory_delete', { seq: 12, hard: true });
    assert.deepEqual(res, { seq: 12, deleted: [12], hard: true });
    const c = engine.calls.find((x) => x.method === 'deleteMessages');
    assert.deepEqual(c.args, ['grp1', [12]]);
    assert.equal(engine.calls.filter((x) => x.method === 'softDeleteMessages').length, 0);

    const engine403 = makeEngine({
      deleteError: new Error(
        '403 permission denied: delete_messages 仅支持硬删，需要 D 权限（当前 acs.mode=RW）',
      ),
    });
    const t3 = mkTools(engine403);
    await rejects(() => t3.call('memory_delete', { seq: 12, hard: true }), /403/);
  });

  // ---- 6. set_access ----
  await ok('memory_set_access：uid+mode 成对/defacs/至少一组校验；直转 setGroupAccess', async () => {
    const engine = makeEngine();
    const { call } = mkTools(engine);

    const r1 = await call('memory_set_access', { uid: 'usr2', mode: 'JRWPD' });
    assert.deepEqual(r1, { topic: 'grp1', changed: { uid: 'usr2', mode: 'JRWPD' } });
    assert.deepEqual(engine.calls.at(-1).args, ['grp1', { uid: 'usr2', mode: 'JRWPD' }]);

    const r2 = await call('memory_set_access', { defacs: { auth: 'RW', anon: 'N' } });
    assert.deepEqual(r2, { topic: 'grp1', changed: { defacs: { auth: 'RW', anon: 'N' } } });
    assert.deepEqual(engine.calls.at(-1).args, ['grp1', { defacs: { auth: 'RW', anon: 'N' } }]);

    const r3 = await call('memory_set_access', {
      uid: 'usr3',
      mode: 'JRW',
      defacs: { auth: 'JRWPS', anon: 'N' },
    });
    assert.deepEqual(r3.changed, {
      uid: 'usr3',
      mode: 'JRW',
      defacs: { auth: 'JRWPS', anon: 'N' },
    });

    await rejects(() => call('memory_set_access', {}), /invalid_params/);
    await rejects(() => call('memory_set_access', { uid: 'usr2' }), /成对|invalid_params/);
    await rejects(() => call('memory_set_access', { mode: 'N' }), /成对|invalid_params/);
    await rejects(() => call('memory_set_access', { uid: '', mode: 'N' }), /invalid_params/);
  });

  // ---- 7. share ----
  await ok('memory_share 直转 inviteToGroup 并透传 invited/failed', async () => {
    const engine = makeEngine({
      inviteResult: { invited: ['usr2'], failed: [{ uid: 'usr3', reason: '403 forbidden' }] },
    });
    const { call } = mkTools(engine);
    const res = await call('memory_share', { uids: ['usr2', 'usr3'] });
    assert.deepEqual(res, { invited: ['usr2'], failed: [{ uid: 'usr3', reason: '403 forbidden' }] });
    assert.deepEqual(engine.calls.at(-1).args, ['g1', ['usr2', 'usr3']]);
  });

  // ---- 8. import ----
  await ok('memory_import：joinGroup → subscribe → 落 libs；bind 决定是否设 bound', async () => {
    const engine = makeEngine({ joinGroupId: 'gImport' });
    const { call } = mkTools(engine);
    const res = await call('memory_import', { topic: 'grp9', title: '导入库', bind: true });
    assert.deepEqual(res, { group_id: 'gImport', topic: 'grp9', bound: true });
    assert.equal(engine.calls[0].method, 'joinGroup');
    assert.deepEqual(engine.calls[0].args, ['grp9', { project: 'memory:proj-a', title: '导入库' }]);
    assert.equal(engine.calls[1].method, 'subscribe');
    assert.deepEqual(engine.calls[1].args, [['grp9']]);
    const st = readState(home, 'usrSelf', 'proj-a');
    const lib = st.libs.find((l) => l.group_id === 'gImport');
    assert.ok(lib);
    assert.equal(lib.topic, 'grp9');
    assert.equal(lib.title, '导入库');
    assert.equal(lib.visibility, 'private');
    assert.equal(lib.last_browse, '');
    assert.equal(st.bound, 'gImport');
    // 恢复 proj-a 绑定到 g1（后续用例默认绑定 g1）
    await call('memory_bind', { group_id: 'g1' });

    // bind 省略/false：不设 bound；title 缺省用 joinGroup 返回 title
    const engine2 = makeEngine({ joinGroupId: 'gImp2' });
    const t2 = mkTools(engine2);
    const res2 = await t2.call('memory_import', { topic: 'grp10', project: 'proj-imp' });
    assert.equal(res2.bound, false);
    assert.deepEqual(engine2.calls[0].args, ['grp10', { project: 'memory:proj-imp' }]);
    const st2 = readState(home, 'usrSelf', 'proj-imp');
    assert.equal(st2.bound, null);
    assert.equal(st2.libs[0].title, '导入库');
    assert.equal(st2.libs[0].group_id, 'gImp2');
    assert.equal(st2.libs[0].visibility, 'private');

    // engine 返回 visibility=public 时落 public（不用 cast）
    const enginePub = makeEngine({ joinGroupId: 'gImpPub', joinVisibility: 'public' });
    const tPub = mkTools(enginePub);
    const resPub = await tPub.call('memory_import', { topic: 'grp11', project: 'proj-imp-pub' });
    assert.equal(resPub.group_id, 'gImpPub');
    assert.equal(readState(home, 'usrSelf', 'proj-imp-pub').libs[0].visibility, 'public');
  });

  // ---- 9. ban / unban / kick ----
  await ok('memory_ban：默认 mode=N，unban=true 改回 JRW；memory_kick 走 removeFromGroup', async () => {
    const engine = makeEngine();
    const { call } = mkTools(engine);

    const r1 = await call('memory_ban', { uid: 'usr2' });
    assert.deepEqual(r1, { ok: true, uid: 'usr2', banned: true });
    assert.deepEqual(engine.calls.at(-1).args, ['grp1', { uid: 'usr2', mode: 'N' }]);

    const r2 = await call('memory_ban', { uid: 'usr2', unban: true });
    assert.deepEqual(r2, { ok: true, uid: 'usr2', banned: false });
    assert.deepEqual(engine.calls.at(-1).args, ['grp1', { uid: 'usr2', mode: 'JRW' }]);

    const r3 = await call('memory_kick', { uid: 'usr2' });
    assert.deepEqual(r3, { ok: true, uid: 'usr2' });
    assert.equal(engine.calls.at(-1).method, 'removeFromGroup');
    assert.deepEqual(engine.calls.at(-1).args, ['g1', 'usr2']);
  });

  // ---- 10. dissolve ----
  await ok('memory_dissolve_lib：deleteGroup → 清本地 libs/解绑 → unsubscribe', async () => {
    const engine = makeEngine({ groupSeq: 5 });
    const { call } = mkTools(engine);
    await call('memory_create_lib', { name: 'Dis', visibility: 'private', project: 'proj-dis' });
    engine.calls.length = 0;

    const res = await call('memory_dissolve_lib', { project: 'proj-dis' });
    assert.deepEqual(res, { ok: true, group_id: 'g5', unbound: true });
    assert.deepEqual(
      engine.calls.map((c) => [c.method, c.args]),
      [
        ['deleteGroup', ['g5']],
        ['unsubscribe', [['grp5']]],
      ],
    );
    const st = readState(home, 'usrSelf', 'proj-dis');
    assert.deepEqual(st.libs, []);
    assert.equal(st.bound, null);
  });

  await ok('memory_dissolve_lib：指定非绑定 group_id → unbound=false 且保留绑定库；未知 id 报错', async () => {
    const base = {
      visibility: 'private',
      created_at: '2026-12-23T00:00:00.000Z',
      last_browse: '',
    };
    addLib(
      home,
      'usrSelf',
      'proj-dis2',
      { ...base, group_id: 'gA', topic: 'grpA', title: 'A' },
      true,
    );
    addLib(
      home,
      'usrSelf',
      'proj-dis2',
      { ...base, group_id: 'gB', topic: 'grpB', title: 'B' },
      false,
    );
    const engine = makeEngine();
    const { call } = mkTools(engine);
    await rejects(
      () => call('memory_dissolve_lib', { group_id: 'gNope', project: 'proj-dis2' }),
      /invalid_params/,
    );
    const res = await call('memory_dissolve_lib', { group_id: 'gB', project: 'proj-dis2' });
    assert.deepEqual(res, { ok: true, group_id: 'gB', unbound: false });
    assert.deepEqual(engine.calls.map((c) => c.method), ['deleteGroup', 'unsubscribe']);
    assert.deepEqual(engine.calls[0].args, ['gB']);
    assert.deepEqual(engine.calls[1].args, [['grpB']]);
    const st = readState(home, 'usrSelf', 'proj-dis2');
    assert.equal(st.bound, 'gA');
    assert.deepEqual(st.libs.map((l) => l.group_id), ['gA']);
  });

  await ok('memory_dissolve_lib：deleteGroup 失败（403）透传且不动本地状态', async () => {
    const engine = makeEngine({
      deleteGroupError: new Error('403 permission denied: 仅群 owner 可解散群'),
    });
    const { call } = mkTools(engine);
    await rejects(
      () => call('memory_dissolve_lib', { project: 'proj-dis2' }),
      /403/,
    );
    const st = readState(home, 'usrSelf', 'proj-dis2');
    assert.equal(st.bound, 'gA');
    assert.equal(st.libs.length, 1);
  });

  // ---- 11. export ----
  await ok('memory_export entries[]：按标题写 project/<name>.md、YAML frontmatter、同标题覆盖、跳过非法名与 MEMORY', async () => {
    const root = join(tmp, 'memory-root');
    const engine = makeEngine();
    const { call } = mkTools(engine);
    const res = await call('memory_export', {
      memory_root: root,
      entries: [
        { category: 'fact', title: 'arch/fact-1', body: '陈述 A1\n依据 A1' },
        { category: 'fact', title: 'arch/fact-1', body: '陈述 A2' },
        { title: '...', body: 'x' },
        { title: 'MEMORY', body: 'x' },
        { title: 'MEMORY.md', body: 'x' },
      ],
    });
    assert.deepEqual(res.written, ['arch/fact-1']);
    assert.deepEqual(res.skipped, ['...', 'MEMORY', 'MEMORY.md']);
    const file = join(root, 'project', 'arch_fact-1.md');
    assert.equal(existsSync(file), true);
    assert.equal(existsSync(join(root, 'arch_fact-1.md')), false);
    assert.equal(existsSync(join(root, 'MEMORY.md')), false);
    const content = readFileSync(file, 'utf8');
    assert.equal(
      content.startsWith(
        '---\nname: arch_fact-1\ndescription: "arch/fact-1"\ntype: project\ncategory: project_introduction\nkeywords: ["arch_fact-1", "fact"]\nusage_scenarios: ["arch/fact-1"]\n---\n\n',
      ),
      true,
    );
    assert.match(content, /陈述 A2/);
    assert.equal(content.includes('陈述 A1'), false);
    // 同标题覆盖：再次导出写同一文件不产生重复
    const res2 = await call('memory_export', {
      memory_root: root,
      entries: [{ category: 'fact', title: 'arch/fact-1', body: '陈述 A3' }],
    });
    assert.deepEqual(res2.written, ['arch/fact-1']);
    const content2 = readFileSync(file, 'utf8');
    assert.match(content2, /陈述 A3/);
    assert.equal(content2.includes('陈述 A2'), false);
  });

  await ok('memory_export category 映射（skill/profile）与 description 截断', async () => {
    const root = join(tmp, 'memory-root-kinds');
    const { call } = mkTools(makeEngine());
    const res = await call('memory_export', {
      memory_root: root,
      entries: [
        { category: 'skill', title: 'deploy-skill', body: '部署流程' },
        { category: 'profile', title: 'who-profile', body: '用户画像' },
      ],
    });
    assert.deepEqual(res.written, ['deploy-skill', 'who-profile']);
    const skillFile = readFileSync(join(root, 'project', 'deploy-skill.md'), 'utf8');
    assert.match(skillFile, /\ncategory: practice_standard\n/);
    assert.match(skillFile, /\nkeywords: \["deploy-skill", "skill"\]\n/);
    assert.match(skillFile, /\nusage_scenarios: \["deploy-skill"\]\n/);
    const profileFile = readFileSync(join(root, 'project', 'who-profile.md'), 'utf8');
    assert.match(profileFile, /\ncategory: basic_information\n/);
    // 长标题：description 截断到 64 码点
    const longTitle = '长标题'.repeat(40);
    await call('memory_export', {
      memory_root: root,
      entries: [{ category: 'fact', title: longTitle, body: 'b' }],
    });
    const longSafe = Array.from(longTitle).slice(0, 64).join('');
    const longFile = readFileSync(join(root, 'project', `${longSafe}.md`), 'utf8');
    const desc = /description: "([^"]*)"/.exec(longFile)?.[1] ?? '';
    assert.equal(Array.from(desc).length, 64);
  });

  await ok('memory_export 省略 entries：从绑定库历史取全部条目写文件；相对路径按 workspace；拒写 USER', async () => {
    const engine = makeEngine({
      history: [
        {
          topic: 'grp1',
          seq: 1,
          ts: '2026-12-22T01:00:00.000Z',
          from_uid: 'usrSelf',
          content: encodeEntry({ category: 'fact', title: '历史摘要', body: '从历史导出的正文' }),
        },
        {
          topic: 'grp1',
          seq: 2,
          ts: '2026-12-22T02:00:00.000Z',
          from_uid: 'usrOther',
          content: '普通聊天（跳过）',
        },
      ],
    });
    const { call } = mkTools(engine);
    const root = join(tmp, 'memory-root2');
    const res = await call('memory_export', { project: 'proj-a', memory_root: root });
    assert.deepEqual(res.written, ['历史摘要']);
    assert.equal(res.skipped.length, 0);
    const content = readFileSync(join(root, 'project', '历史摘要.md'), 'utf8');
    assert.match(
      content,
      /^---\nname: 历史摘要\ndescription: "历史摘要"\ntype: project\ncategory: project_introduction\nkeywords: \["历史摘要", "fact"\]\nusage_scenarios: \["历史摘要"\]\n---\n/,
    );
    assert.match(content, /从历史导出的正文/);

    // 相对路径按 workspace 解析（非进程 cwd）
    const rel = await call('memory_export', {
      entries: [{ category: 'fact', title: 'rel-key', body: '相对路径陈述' }],
      memory_root: 'rel-memory',
    });
    assert.deepEqual(rel, { written: ['rel-key'], skipped: [] });
    assert.equal(existsSync(join(ws, 'rel-memory', 'project', 'rel-key.md')), true);

    await rejects(
      () => call('memory_export', { entries: [{ title: 'k', body: 'b' }], memory_root: join(tmp, 'USER') }),
      /PROJECT|USER/,
    );
    assert.equal(existsSync(join(tmp, 'USER')), false);
    // 父目录为 user 也拒绝
    await rejects(
      () =>
        call('memory_export', {
          entries: [{ title: 'k', body: 'b' }],
          memory_root: join(tmp, 'user', 'project'),
        }),
      /PROJECT|USER/,
    );
    assert.equal(existsSync(join(tmp, 'user')), false);
  });

  // ---- 12. MCP server：13 工具注册 + schemas + 传输调用 ----
  await ok('server.ts 注册 13 个工具（tools/list、入参名、调用与错误透传）', async () => {
    const engine = makeEngine();
    const server = createKnowhubServer({
      workspace: ws,
      home,
      getEngine: async () => engine,
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: 'knowhub-test', version: '0.0.0' });
    await client.connect(clientTransport);
    try {
      const listed = await client.listTools();
      assert.equal(listed.tools.length, 14);
      assert.deepEqual(
        listed.tools.map((t) => t.name).sort(),
        [...TOOL_NAMES].sort(),
      );

      const put = listed.tools.find((t) => t.name === 'memory_put');
      assert.deepEqual(
        Object.keys(put.inputSchema.properties).sort(),
        ['body', 'category', 'project', 'title'],
      );
      const browse = listed.tools.find((t) => t.name === 'memory_browse');
      assert.deepEqual(
        Object.keys(browse.inputSchema.properties).sort(),
        ['category', 'date_from', 'date_to', 'keyword', 'limit', 'offset', 'project'],
      );
      const del = listed.tools.find((t) => t.name === 'memory_delete');
      assert.deepEqual(Object.keys(del.inputSchema.properties).sort(), ['hard', 'project', 'seq']);
      const create = listed.tools.find((t) => t.name === 'memory_create_lib');
      assert.deepEqual(Object.keys(create.inputSchema.properties).sort(), ['name', 'project', 'visibility']);
      // name 可选（有 git 默认仓库名）+ visibility 有 default + project 可选 → required 整体省略
      const createReq = create.inputSchema.required ?? [];
      assert.equal(createReq.includes('name'), false);
      assert.equal(createReq.includes('visibility'), false);
      assert.equal(create.inputSchema.properties.visibility.default, 'private');

      // 成功调用
      const libs = await client.callTool({
        name: 'memory_libs',
        arguments: { project: 'proj-empty' },
      });
      assert.equal(libs.isError, undefined);
      assert.deepEqual(JSON.parse(libs.content[0].text), {
        uid: 'usrSelf',
        project: 'proj-empty',
        libs: [],
        bound: null,
      });

      // 错误调用：未绑定 → not_bound 透传
      const bad = await client.callTool({
        name: 'memory_put',
        arguments: {
          category: 'fact',
          title: 't',
          body: 'b',
          project: 'proj-empty',
        },
      });
      assert.equal(bad.isError, true);
      assert.match(bad.content[0].text, /not_bound/);
    } finally {
      await client.close();
      await server.close();
    }
  });
} catch (e) {
  console.error('unexpected', e);
  process.exitCode = 1;
} finally {
  process.env.HOME = ORIGINAL_HOME;
  rmSync(tmp, { recursive: true, force: true });
}

assert.equal(process.env.HOME, ORIGINAL_HOME);
console.log(`\ntools.smoke: ${n} checks passed`);
