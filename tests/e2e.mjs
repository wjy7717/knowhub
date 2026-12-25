// 真机端到端验收（真实 Tinode 服务端；覆盖 docs/记忆插件设计.md §10 验收标准 1–10 + 决策修订）：
//   建库（私/公）→ 自动绑定 → put → browse 关键词命中 → 同键更新 latest-wins → 作者墓碑/伪造墓碑
//   → 授 D 前 403 / 授 D 后硬删不召回 → 切换绑定 → 邀请第二账号 → import 拉全库（未受邀私有库 403）
//   → export 写 PROJECT 记忆（格式/去重/不写 USER/不手改 MEMORY.md）→ 杀进程重启 browse 恢复
//   → 非 owner 403 / kick（公开库可回群）/ ban（拒入）/ unban（恢复）/ dissolve（不可逆清除）
//   → 项目键（不同 scheme/克隆目录同键、无 origin 落 project-name）
//   → onMessage→status.json→statusline 渲染 + browse 排空归零；agent-tinode 26 操作 + login/logout 静态核对。
//
// 隔离：HOME 指向临时目录（绝不触碰真实 ~/.qwen/knowhub 与真实项目目录）；真实 api_key/token 由
// tests/setup.mjs 只读播种到临时 HOME，全程不打印任何密钥。qwen2 的每一步在独立子进程执行
// （路径同 MCP 进程模型：单进程单项目/单身份；同时避免 knowhub status 模块级状态串项目）。
// 真实服务端不可达时打印 `BLOCKED e2e: ...` 并以非零码退出，不伪造结果。
//
// 运行：cd knowhub && npm run build && node tests/e2e.mjs（或 npm run test:e2e）

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { connect } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { AgentApp, login, logout, Registry, userPaths } from '../dist/im/index.js';
import { getEngine } from '../dist/engine.js';
import { projectRoot } from '../dist/paths.js';
import { projectKey, readState, setProjectName } from '../dist/state.js';
import { createTools } from '../dist/tools.js';
import { seedConfigOnly, seedHome, setActiveAccount } from './setup.mjs';

const KNOWHUB_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const TOOLS_URL = pathToFileURL(join(KNOWHUB_ROOT, 'dist', 'tools.js')).href;
const ENGINE_URL = pathToFileURL(join(KNOWHUB_ROOT, 'dist', 'engine.js')).href;
const REAL_HOME = homedir(); // 必须在改 HOME 之前取
const stamp = Date.now().toString(36);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, timeoutMs = 8000, msg = '等待超时') {
  const t0 = Date.now();
  for (;;) {
    try {
      if (await fn()) return;
    } catch {
      /* 重试 */
    }
    if (Date.now() - t0 > timeoutMs) throw new Error(msg);
    await sleep(150);
  }
}

const results = [];
async function test(id, title, fn) {
  try {
    await fn();
    results.push({ id, title, ok: true });
    console.log(`PASS ${id} ${title}`);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    results.push({ id, title, ok: false, error: msg });
    console.log(`FAIL ${id} ${title}: ${msg}`);
  }
}

async function rejection(fn) {
  try {
    return { error: null, result: await fn() };
  } catch (e) {
    return { error: e instanceof Error ? e.message : String(e), result: null };
  }
}
async function expectReject(fn, re, msg) {
  const r = await rejection(fn);
  assert.ok(r.error !== null, `${msg}：预期失败但成功`);
  assert.match(r.error, re, `${msg}：错误不匹配（${r.error}）`);
  return r.error;
}

/** TCP 可达性探测（不做协议交互）：失败即报 BLOCKED（具体错误）。 */
function probeServer(wsUrl, timeoutMs = 5000) {
  return new Promise((res, rej) => {
    let u;
    try {
      u = new URL(wsUrl);
    } catch {
      rej(new Error(`ws 地址非法: ${wsUrl}`));
      return;
    }
    const host = u.hostname;
    const port = Number(u.port || (u.protocol === 'wss:' ? 443 : 80));
    const sock = connect({ host, port });
    const timer = setTimeout(() => {
      sock.destroy();
      rej(new Error(`连接超时 ${timeoutMs}ms：${host}:${port}`));
    }, timeoutMs);
    sock.once('connect', () => {
      clearTimeout(timer);
      sock.destroy();
      res();
    });
    sock.once('error', (e) => {
      clearTimeout(timer);
      rej(new Error(`${e.code ?? 'ERR'}：${host}:${port}`));
    });
  });
}

// ---------------------------------------------------------------------------
// 隔离环境：临时 HOME + 临时工作区（带 git origin）
// ---------------------------------------------------------------------------

const base = mkdtempSync(join(tmpdir(), 'knowhub-e2e-'));
const tempHome = join(base, 'home');
mkdirSync(tempHome, { recursive: true });
process.env.HOME = tempHome;

let seeded;
try {
  seeded = await seedHome(tempHome, { sourceHome: REAL_HOME });
} catch (e) {
  rmSync(base, { recursive: true, force: true });
  console.log(`BLOCKED e2e: 播种真机凭据失败：${e instanceof Error ? e.message : String(e)}`);
  process.exit(1);
}

try {
  await probeServer(seeded.wsUrl);
} catch (e) {
  rmSync(base, { recursive: true, force: true });
  console.log(
    `BLOCKED e2e: 真实 Tinode 服务端不可达（${seeded.wsUrl}）：${e instanceof Error ? e.message : String(e)}`,
  );
  process.exit(1);
}

const uidQ = seeded.accounts.primary.uid;
const uid2 = seeded.accounts.second.uid;
const wsQ = join(base, 'ws-qwen');
const wsQ2 = join(base, 'ws-qwen2');
const cloneA = join(base, 'clone-a');
const cloneB = join(base, 'clone-b');

function initRepo(dir, origin) {
  mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: dir });
  if (origin) execFileSync('git', ['remote', 'add', 'origin', origin], { cwd: dir });
}
// 同一仓库不同 scheme/克隆写法（归一化后同键 example.test/knowhub/e2e-repo）
initRepo(wsQ, 'https://example.test/knowhub/e2e-repo.git');
initRepo(wsQ2, 'ssh://git@example.test:2222/knowhub/e2e-repo.git');
initRepo(cloneA, 'https://example.test/knowhub/e2e-repo.git');
initRepo(cloneB, 'git@example.test:knowhub/e2e-repo');

const projectKeyQ = projectKey(wsQ);

// ---------------------------------------------------------------------------
// 工具调用封装：qwen 在父进程（持有状态通知/status.json 生产）；qwen2 每步独立子进程
// ---------------------------------------------------------------------------

const started = new Set();
function makeCaller(workspace) {
  const defs = new Map(createTools({ workspace, getEngine }).map((d) => [d.name, d]));
  return async (name, args = {}) => {
    const d = defs.get(name);
    if (!d) throw new Error(`未知工具 ${name}`);
    started.add(workspace);
    return d.handler(args);
  };
}
const qwen = makeCaller(wsQ);

const CHILD_SCRIPT = `
import { writeSync } from 'node:fs';
const toolsMod = await import(process.env.KNOWHUB_TOOLS_URL);
const engineMod = await import(process.env.KNOWHUB_ENGINE_URL);
const workspace = process.env.KNOWHUB_WORKSPACE;
const defs = new Map(toolsMod.createTools({ workspace, getEngine: engineMod.getEngine }).map((d) => [d.name, d]));
const calls = JSON.parse(process.env.KNOWHUB_E2E_CALLS);
const out = [];
for (const c of calls) {
  try {
    if (c.raw) {
      const app = await engineMod.getEngine(workspace);
      out.push({ ok: true, result: await app[c.raw](...(c.args ?? [])) });
    } else {
      out.push({ ok: true, result: await defs.get(c.name).handler(c.args ?? {}) });
    }
  } catch (e) {
    out.push({ ok: false, error: String((e && e.message) || e) });
  }
}
writeSync(1, '\\n__E2E_JSON__' + JSON.stringify(out) + '\\n');
process.exit(0);
`;

/** 子进程 env：清掉可能继承的 KNOWHUB_STATUS_CACHE（statusLine 缓存覆盖会串项目）。 */
function cleanChildEnv(extra = {}) {
  const env = { ...process.env, ...extra };
  delete env.KNOWHUB_STATUS_CACHE;
  return env;
}

function runChild(workspace, calls, opts = {}) {
  const env = cleanChildEnv({
    HOME: opts.home ?? tempHome,
    KNOWHUB_WORKSPACE: workspace,
    KNOWHUB_TOOLS_URL: TOOLS_URL,
    KNOWHUB_ENGINE_URL: ENGINE_URL,
    KNOWHUB_E2E_CALLS: JSON.stringify(calls),
  });
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', CHILD_SCRIPT], {
    cwd: KNOWHUB_ROOT,
    env,
    encoding: 'utf8',
    timeout: 120000,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (r.error) throw new Error(`子进程失败: ${r.error.message}`);
  const marker = r.stdout.lastIndexOf('__E2E_JSON__');
  if (marker === -1) {
    throw new Error(`子进程无结果（status=${r.status}）：${(r.stderr || r.stdout || '').slice(-400)}`);
  }
  return JSON.parse(r.stdout.slice(marker + '__E2E_JSON__'.length).split('\n')[0]);
}

function q2Calls(calls) {
  setActiveAccount(tempHome, uid2, seeded.wsUrl);
  return runChild(wsQ2, calls);
}
async function q2Call(name, args = {}) {
  const r = q2Calls([{ name, args }])[0];
  if (!r || !r.ok) throw new Error(`${name} 失败: ${r ? r.error : '无结果'}`);
  return r.result;
}
async function q2ExpectReject(name, args = {}) {
  const r = q2Calls([{ name, args }])[0];
  if (!r) throw new Error('无结果');
  if (r.ok) throw new Error(`${name} 预期失败但成功`);
  return r.error;
}
function q2Raw(method, args) {
  const r = q2Calls([{ raw: method, args }])[0];
  if (!r || !r.ok) throw new Error(`raw ${method} 失败: ${r ? r.error : '无结果'}`);
  return r.result;
}

// ---------------------------------------------------------------------------
// 用例
// ---------------------------------------------------------------------------

try {
  await test('A9-static', 'knowhub 直用 tinode-sdk（依赖含 tinode-sdk、无 agent-tinode）；精简 IM 层导出所需操作', async () => {
    const pkg = JSON.parse(readFileSync(join(KNOWHUB_ROOT, 'package.json'), 'utf8'));
    assert.ok(pkg.dependencies && pkg.dependencies['tinode-sdk'], 'dependencies 应含 tinode-sdk');
    assert.equal(pkg.dependencies['agent-tinode'], undefined, '不应再依赖 agent-tinode');
    assert.equal(typeof login, 'function');
    assert.equal(typeof logout, 'function');
    const ops = [
      'createGroup', 'joinGroup', 'inviteToGroup', 'leaveGroup', 'sendGroupMessage',
      'readMessages', 'getHistory', 'deleteMessages', 'setGroupAccess', 'deleteGroup',
      'removeFromGroup', 'subscribe', 'unsubscribe', 'listSubscriptions',
    ];
    for (const op of ops) assert.equal(typeof AgentApp.prototype[op], 'function', `缺少 AgentApp.${op}`);
    for (const f of ['server.js', 'cli.js', 'engine.js', 'tools.js', 'status.js', 'statusline.js']) {
      const p = join(KNOWHUB_ROOT, 'dist', f);
      if (existsSync(p)) assert.ok(!readFileSync(p, 'utf8').includes('agent-tinode'), `${f} 不应再引用 agent-tinode`);
    }
  });

  let P;
  let U;
  let qwenApp;

  await test('A1', '建库（私有 + 公开）自动绑定、libs 可列出', async () => {
    P = await qwen('memory_create_lib', { name: `e2e-private-${stamp}`, visibility: 'private' });
    assert.equal(P.visibility, 'private');
    assert.equal(P.bound, true);
    assert.ok(P.topic.startsWith('grp'), `私有库 topic 非法: ${P.topic}`);
    U = await qwen('memory_create_lib', { name: `e2e-public-${stamp}`, visibility: 'public' });
    assert.equal(U.visibility, 'public');
    assert.equal(U.bound, true);
    assert.ok(U.topic.startsWith('grp'));
    assert.notEqual(P.group_id, U.group_id);
    qwenApp = await getEngine(wsQ);
    const libs = await qwen('memory_libs', {});
    assert.equal(libs.uid, uidQ);
    assert.equal(libs.project, projectKeyQ);
    assert.equal(libs.libs.length, 2);
    assert.equal(libs.bound, U.group_id); // 建库自动绑定（最后一次建库）
  });

  let putFirst;
  await test('A2', 'put 入库 + browse 关键词命中（读取技能底层）+ 浏览模式 new/last_browse', async () => {
    putFirst = await qwen('memory_put', {
      category: 'fact',
      title: '部署走内网跳板机',
      body: `部署必须走内网跳板机，禁止直连公网 —— e2e-kw-${stamp}（运维手册 3.2）`,
    });
    assert.equal(putFirst.group_id, U.group_id);
    assert.equal(typeof putFirst.seq, 'number');

    const hit = await qwen('memory_browse', { keyword: `e2e-kw-${stamp}` });
    assert.equal(hit.total, 1);
    const e = hit.entries[0];
    assert.equal(e.title, '部署走内网跳板机');
    assert.equal(e.category, 'fact');
    assert.match(e.body, /内网跳板机/);
    assert.equal(e.from_uid, uidQ);
    assert.equal(e.seq, putFirst.seq);

    // 搜索模式不更新 last_browse；首次完整浏览全标 new 并更新 last_browse
    const stateBefore = readState(seeded.knowhubDir, uidQ, projectKeyQ);
    assert.equal(stateBefore.libs.find((l) => l.group_id === U.group_id).last_browse, '');
    await sleep(10);
    const br1 = await qwen('memory_browse', {});
    assert.equal(br1.total, 1);
    assert.equal(br1.new_count, 1);
    assert.equal(br1.entries[0].new, true);
    const stateMid = readState(seeded.knowhubDir, uidQ, projectKeyQ);
    const lastBrowse1 = stateMid.libs.find((l) => l.group_id === U.group_id).last_browse;
    assert.ok(lastBrowse1 !== '', '浏览模式应更新 last_browse');
    await sleep(10);
    await qwen('memory_browse', { keyword: 'e2e-kw' });
    const stateAfter = readState(seeded.knowhubDir, uidQ, projectKeyQ);
    assert.equal(
      stateAfter.libs.find((l) => l.group_id === U.group_id).last_browse,
      lastBrowse1,
      '搜索模式不应更新 last_browse',
    );
  });

  let putV2;
  await test('A3', '追加新条目各自可见（无 latest-wins）；分类过滤命中', async () => {
    putV2 = await qwen('memory_put', {
      category: 'fact',
      title: '部署走内网跳板机双人复核',
      body: `部署必须走内网跳板机并双人复核（最新版）—— e2e-kw-${stamp}（运维手册 3.3）`,
    });
    const byKw = await qwen('memory_browse', { keyword: `e2e-kw-${stamp}` });
    assert.equal(byKw.total, 2);
    assert.equal(byKw.entries.some((x) => x.seq === putV2.seq), true);
    assert.equal(byKw.entries.some((x) => x.seq === putFirst.seq), true);
    const facts = await qwen('memory_browse', { category: 'fact', keyword: `e2e-kw-${stamp}` });
    assert.equal(facts.total, 2);
  });

  await test('A3b', '原生软删（按 seq）：仅自己隐藏，浏览不再召回', async () => {
    // 在私有库 P 中做，避免软删条对 qwen2 可见而影响后续对比
    await qwen('memory_bind', { group_id: P.group_id });
    const softKw = `soft-kw-${stamp}`;
    const putSoft = await qwen('memory_put', {
      category: 'profile',
      title: `将被软删 ${softKw}`,
      body: '软删测试正文',
    });
    assert.equal(typeof putSoft.seq, 'number');
    assert.equal((await qwen('memory_browse', { keyword: softKw })).total, 1);
    const soft = await qwen('memory_delete', { seq: putSoft.seq });
    assert.equal(soft.hard, false);
    assert.equal((await qwen('memory_browse', { keyword: softKw })).total, 0);
  });

  await test('A4', '多库列出、切换绑定，读写跟随当前绑定', async () => {
    const libs = await qwen('memory_libs', {});
    assert.equal(libs.libs.length, 2);

    await qwen('memory_bind', { group_id: P.group_id });
    assert.equal((await qwen('memory_libs', {})).bound, P.group_id);
    const putP = await qwen('memory_put', {
      category: 'skill',
      title: '私有库约定',
      body: `仅私有库可见的约定 private-kw-${stamp}`,
    });
    assert.equal(putP.group_id, P.group_id);
    assert.equal((await qwen('memory_browse', { keyword: `private-kw-${stamp}` })).total, 1);
    assert.equal((await qwen('memory_browse', { keyword: `e2e-kw-${stamp}` })).total, 0);

    await qwen('memory_bind', { group_id: U.group_id });
    const putU = await qwen('memory_put', {
      category: 'fact',
      title: '切回公库后写入',
      body: `切回公库后写入 u-key-${stamp}`,
    });
    assert.equal(putU.group_id, U.group_id);
    assert.equal((await qwen('memory_browse', { keyword: `u-key-${stamp}` })).total, 1);
    assert.equal((await qwen('memory_browse', { keyword: `private-kw-${stamp}` })).total, 0);
  });

  await test('A6', '项目键：不同 scheme/克隆目录同键共享绑定状态；无 origin 回退目录名、project-name 可覆盖', async () => {
    assert.equal(projectKeyQ, 'example.test/knowhub/e2e-repo');
    assert.equal(projectKey(wsQ2), projectKeyQ);
    assert.equal(projectKey(cloneA), projectKeyQ);
    assert.equal(projectKey(cloneB), projectKeyQ);
    // 换克隆目录读同一项目键的绑定状态（projects/<uid>.json 以项目键为索引）
    const st = readState(seeded.knowhubDir, uidQ, projectKey(cloneB));
    assert.equal(st.bound, U.group_id);
    assert.equal(st.libs.length, 2);

    // 第二克隆目录（独立 im.project.db）真实工具调用：本地 group_id/订阅失效 → 自动 joinGroup+subscribe
    // 修复后成功写入/读取，且 libs 按 topic 去重不重复
    setActiveAccount(tempHome, uidQ, seeded.wsUrl);
    const healKey = `clone-b-heal-${stamp}`;
    const cloneOut = runChild(cloneB, [
      {
        name: 'memory_put',
        args: { category: 'fact', title: `第二克隆 ${healKey}`, body: '第二克隆写入的知识' },
      },
      { name: 'memory_browse', args: { keyword: healKey } },
    ]);
    assert.equal(cloneOut[0].ok, true, `cloneB memory_put 失败: ${cloneOut[0].error}`);
    assert.equal(cloneOut[1].ok, true, `cloneB memory_browse 失败: ${cloneOut[1].error}`);
    assert.equal(cloneOut[1].result.total, 1);
    const stAfterClone = readState(seeded.knowhubDir, uidQ, projectKeyQ);
    assert.equal(stAfterClone.libs.length, 2, '自动修复不产生重复 libs');
    assert.equal(stAfterClone.bound, cloneOut[0].result.group_id);
    assert.equal(
      stAfterClone.libs.find((l) => l.topic === U.topic).group_id,
      cloneOut[0].result.group_id,
    );

    // 回到原克隆（wsQ）：state 里现在是 cloneB 的 group_id（本工作区同样失效）→ memory_put 自动修复回来
    const backPut = await qwen('memory_put', {
      category: 'fact',
      title: `原克隆修复 ${stamp}`,
      body: '原克隆自动修复后写入',
    });
    assert.equal(backPut.group_id, U.group_id);
    assert.equal((await qwen('memory_browse', { keyword: healKey })).total, 1, '跨克隆写入互相可见');
    const stBack = readState(seeded.knowhubDir, uidQ, projectKeyQ);
    assert.equal(stBack.libs.length, 2, '双向修复都不产生重复 libs');
    assert.equal(stBack.bound, U.group_id);
    assert.equal(stBack.libs.find((l) => l.topic === U.topic).group_id, U.group_id);

    const noOrigin = join(base, 'no-origin');
    mkdirSync(noOrigin, { recursive: true });
    // 2026-12-25 去 git 约束：无 origin 回退工作区目录名（不再抛 no_project_key）
    assert.equal(projectKey(noOrigin), 'no-origin');
    setProjectName(noOrigin, 'E2E-NoOrigin-Project');
    assert.equal(projectKey(noOrigin), 'e2e-noorigin-project');
  });

  await test('A7-unbootstrapped', '未引导身份报错指向登录且不静默建库/目录', async () => {
    const homeU = join(base, 'home-unboot');
    mkdirSync(homeU, { recursive: true });
    const out1 = runChild(wsQ, [{ name: 'memory_libs', args: {} }], { home: homeU })[0];
    assert.equal(out1.ok, false);
    assert.match(out1.error, /not_configured/);
    assert.match(out1.error, /node dist\/cli\.js login/);
    assert.ok(!existsSync(join(homeU, '.qwen', 'knowhub', 'projects')), '未引导不应建 projects');
    assert.ok(!existsSync(join(homeU, '.qwen', 'knowhub', 'im.user.db')), '未引导不应建 im.user.db');

    const homeU2 = join(base, 'home-unlogged');
    mkdirSync(homeU2, { recursive: true });
    seedConfigOnly(homeU2, { sourceHome: REAL_HOME });
    const out2 = runChild(wsQ, [{ name: 'memory_libs', args: {} }], { home: homeU2 })[0];
    assert.equal(out2.ok, false);
    assert.match(out2.error, /not_logged_in/);
    assert.ok(!existsSync(join(homeU2, '.qwen', 'knowhub', 'im.user.db')), '未登录不应建 im.user.db');
    assert.ok(!existsSync(join(homeU2, '.qwen', 'knowhub', 'projects')), '未登录不应建状态');
  });

  let q2ImportU;
  await test('A5', '邀请第二账号 → 对方 import 拉全库（未受邀私有库 403）', async () => {
    // 身份隔离：qwen2 初始没有库（自己的 projects/<uid2>.json）
    const before = await q2Call('memory_libs', {});
    assert.equal(before.uid, uid2);
    assert.equal(before.libs.length, 0);
    assert.equal(before.bound, null);

    // 私有库未受邀 → 403
    const denied = await q2ExpectReject('memory_import', {
      topic: P.topic,
      title: `e2e-private-${stamp}`,
    });
    assert.match(denied, /403/);

    // qwen 邀请 qwen2 入私有库 P（bound 须切到 P）
    await qwen('memory_bind', { group_id: P.group_id });
    const shareP = await qwen('memory_share', { uids: [uid2] });
    assert.deepEqual(shareP.invited, [uid2]);
    assert.deepEqual(shareP.failed, []);

    // qwen2 导入 P 并首次查询拉到全库（私有库）
    const [impP, brP] = q2Calls([
      { name: 'memory_import', args: { topic: P.topic, title: `e2e-private-${stamp}`, bind: true } },
      { name: 'memory_browse', args: { keyword: `private-kw-${stamp}` } },
    ]);
    assert.ok(impP.ok, `import P 失败: ${impP.error}`);
    assert.equal(impP.result.topic, P.topic);
    assert.equal(impP.result.bound, true);
    assert.ok(brP.ok, `qwen2 browse P 失败: ${brP.error}`);
    assert.equal(brP.result.total, 1);
    assert.equal(brP.result.entries[0].title, '私有库约定');

    // qwen 邀请 qwen2 入公开库 U（切回 U 绑定）
    await qwen('memory_bind', { group_id: U.group_id });
    const shareU = await qwen('memory_share', { uids: [uid2] });
    assert.deepEqual(shareU.invited, [uid2]);
    assert.deepEqual(shareU.failed, []);

    const [impU, brU] = q2Calls([
      { name: 'memory_import', args: { topic: U.topic, title: `e2e-public-${stamp}`, bind: true } },
      { name: 'memory_browse', args: {} },
    ]);
    assert.ok(impU.ok, `import U 失败: ${impU.error}`);
    assert.equal(impU.result.topic, U.topic);
    assert.equal(impU.result.bound, true);
    q2ImportU = impU.result;
    assert.ok(brU.ok, `qwen2 browse U 失败: ${brU.error}`);
    const qFull = await qwen('memory_browse', {});
    const q2Full = brU.result;
    assert.equal(q2Full.total, qFull.total);
    assert.deepEqual(
      q2Full.entries.map((e) => e.seq).sort((x, y) => x - y),
      qFull.entries.map((e) => e.seq).sort((x, y) => x - y),
    );
    const dep = q2Full.entries.find((e) => e.seq === putV2.seq);
    assert.ok(dep && /最新版/.test(dep.body), 'qwen2 应看到追加的条目');
    assert.ok(!q2Full.entries.some((e) => e.title === '私有库约定'), '私有库条目不应混入公库');
  });

  await test('A9-status', 'onMessage→status.json→statusline；browse 排空归零', async () => {
    const q2Kw = `q2-msg-${stamp}`;
    const sent = q2Raw('sendGroupMessage', [
      q2ImportU.group_id,
      `第二账号发布\n来自 q2 的消息 ${q2Kw}\n#事实`,
    ]);
    assert.equal(typeof sent.seq, 'number');

    const statusPath = join(projectRoot(wsQ), 'status.json');
    await waitFor(
      () => {
        if (!existsSync(statusPath)) return false;
        const s = JSON.parse(readFileSync(statusPath, 'utf8'));
        return (
          typeof s.unread === 'number' &&
          s.unread >= 1 &&
          s.from === uid2 &&
          typeof s.subject === 'string' &&
          s.subject.includes('第二账号发布')
        );
      },
      8000,
      'qwen2 消息到达后 status.json 未出现未读',
    );
    const st1 = JSON.parse(readFileSync(statusPath, 'utf8'));
    assert.ok(st1.unread >= 1);
    assert.equal(st1.from, uid2);
    assert.equal(st1.display, true);

    // statusline 脚本（独立进程）读 status.json 渲染 ≤2 行
    const sl1 = spawnSync(process.execPath, [join(KNOWHUB_ROOT, 'dist', 'statusline.js')], {
      cwd: wsQ,
      env: cleanChildEnv(),
      input: '',
      encoding: 'utf8',
      timeout: 15000,
    });
    assert.equal(sl1.status, 0, `statusline 退出码 ${sl1.status}: ${sl1.stderr}`);
    const lines1 = sl1.stdout.trimEnd().split('\n');
    assert.ok(lines1.length >= 1 && lines1.length <= 2, `statusline 行数 ${lines1.length}`);
    assert.match(lines1[0], /未读/);

    // 浏览排空未读，并确认能读到 q2 发布的条目
    const r = await qwen('memory_browse', { keyword: q2Kw });
    assert.equal(r.total, 1);
    assert.equal(r.entries[0].from_uid, uid2);
    const st2 = JSON.parse(readFileSync(statusPath, 'utf8'));
    assert.equal(st2.unread, 0, 'browse 排空后 unread 应归零');
    const sl2 = spawnSync(process.execPath, [join(KNOWHUB_ROOT, 'dist', 'statusline.js')], {
      cwd: wsQ,
      env: cleanChildEnv(),
      input: '',
      encoding: 'utf8',
      timeout: 15000,
    });
    assert.equal(sl2.status, 0);
    assert.match(sl2.stdout, /无未读/);

    // 历史确有来自 uid2 的该条消息
    const hist = await qwenApp.getHistory({ topic: U.topic, limit: 1000 });
    assert.ok(
      hist.messages.some((m) => m.from_uid === uid2 && m.content.includes(q2Kw)),
      '历史应含 qwen2 发布的消息',
    );
  });

  await test('A3c', '无 D 硬删 403；owner 授 D 后硬删成功且不再召回', async () => {
    const secretKw = `confidential-${stamp}`;
    const putSecret = await qwen('memory_put', {
      category: 'fact',
      title: '机密草稿',
      body: `机密草稿条目（将硬删）${secretKw}`,
    });
    assert.equal(putSecret.group_id, U.group_id);

    const denied = await q2ExpectReject('memory_delete', { seq: putSecret.seq, hard: true });
    assert.match(denied, /403/);
    assert.equal((await qwen('memory_browse', { keyword: secretKw })).total, 1, '无 D 被拒后不应降级删');

    const grant = await qwen('memory_set_access', { uid: uid2, mode: 'JRWPD' });
    assert.equal(grant.changed.uid, uid2);
    assert.equal(grant.changed.mode, 'JRWPD');

    const hard = await q2Call('memory_delete', { seq: putSecret.seq, hard: true });
    assert.equal(hard.hard, true);
    assert.ok(Array.isArray(hard.deleted) && hard.deleted.includes(putSecret.seq));

    assert.equal((await qwen('memory_browse', { keyword: secretKw })).total, 0);
    assert.equal((await q2Call('memory_browse', { keyword: secretKw })).total, 0);
    const hist = await qwenApp.getHistory({ topic: U.topic, limit: 1000 });
    assert.ok(
      !hist.messages.some((m) => m.content.includes(secretKw)),
      '硬删后服务端历史不应再返回该内容',
    );
  });

  await test('A8', 'memory_export 写 PROJECT 记忆：格式/去重/拒 USER/不手改 MEMORY.md', async () => {
    const res = await qwen('memory_export', {
      entries: [{ category: 'fact', title: 'deploy-fact', body: `导出正文 ${stamp}` }],
      memory_root: 'memroot',
    });
    assert.deepEqual(res.written, ['deploy-fact']);
    const file = join(wsQ, 'memroot', 'project', 'deploy-fact.md');
    assert.ok(existsSync(file), 'export 未按 workspace 解析相对 memory_root 写入');
    const md = readFileSync(file, 'utf8');
    const m = /^---\n([\s\S]*?)\n---\n\n([\s\S]*)$/.exec(md);
    assert.ok(m, 'frontmatter 结构不符');
    const fm = m[1];
    assert.match(fm, /^name: deploy-fact$/m);
    assert.match(fm, /^type: project$/m);
    assert.match(fm, /^category: project_introduction$/m);
    assert.match(fm, /^description: ".+"$/m);
    assert.match(fm, /^keywords: \["deploy-fact", "fact"\]$/m);
    assert.match(fm, /^usage_scenarios: \[.+\]$/m);
    assert.match(m[2], new RegExp(`导出正文 ${stamp}`));
    assert.ok(!existsSync(join(wsQ, 'memroot', 'MEMORY.md')));
    assert.ok(!existsSync(join(wsQ, 'memroot', 'project', 'MEMORY.md')));

    const dup = await qwen('memory_export', {
      entries: [
        { category: 'skill', title: 'dup-key', body: '第一条' },
        { category: 'skill', title: 'dup-key', body: '第二条（覆盖）' },
      ],
      memory_root: 'memroot',
    });
    assert.deepEqual(dup.written, ['dup-key']);
    const dupMd = readFileSync(join(wsQ, 'memroot', 'project', 'dup-key.md'), 'utf8');
    assert.match(dupMd, /^category: practice_standard$/m);
    assert.match(dupMd, /第二条（覆盖）/);
    assert.ok(!dupMd.includes('第一条'));

    const skip = await qwen('memory_export', {
      entries: [{ title: 'MEMORY', body: 'x' }],
      memory_root: 'memroot',
    });
    assert.deepEqual(skip.skipped, ['MEMORY']);
    assert.ok(!existsSync(join(wsQ, 'memroot', 'project', 'MEMORY.md')));

    await expectReject(
      () =>
        qwen('memory_export', {
          entries: [{ title: 'x', body: 's' }],
          memory_root: join(wsQ, 'memroot', 'user'),
        }),
      /PROJECT|USER|invalid_params/,
      'memory_root 指向 user 应拒绝',
    );
    assert.ok(!existsSync(join(wsQ, 'memroot', 'user')));
  });

  await test('A10', '非 owner 403；kick 公开库可回群；ban 拒入；unban 恢复；dissolve 不可逆清除', async () => {
    // 非 owner：改权限/解散 403
    const denyAccess = await q2ExpectReject('memory_set_access', { uid: uidQ, mode: 'JRW' });
    assert.match(denyAccess, /403/);
    const denyDissolve = await q2ExpectReject('memory_dissolve_lib', {});
    assert.match(denyDissolve, /403/);

    // 踢人（移除，不封禁）
    const kick = await qwen('memory_kick', { uid: uid2 });
    assert.equal(kick.ok, true);
    await expectReject(() => qwen('memory_kick', { uid: uidQ }), /invalid_params/, '移除自己应 invalid_params');

    const [rejoin, reBr] = q2Calls([
      { name: 'memory_import', args: { topic: U.topic, title: `e2e-public-${stamp}`, bind: true } },
      { name: 'memory_browse', args: { keyword: `e2e-kw-${stamp}` } },
    ]);
    assert.ok(rejoin.ok, `公开库被移除后应可回群: ${rejoin.error}`);
    assert.equal(rejoin.result.topic, U.topic);
    assert.equal(rejoin.result.bound, true);
    assert.ok(reBr.ok && reBr.result.total >= 1);

    // 封禁 → 重订被拒
    const ban = await qwen('memory_ban', { uid: uid2 });
    assert.equal(ban.banned, true);
    const banned = await q2ExpectReject('memory_import', { topic: U.topic, title: 'x', bind: true });
    // 服务端 ErrPermissionDeniedReply 文本是 "permission denied"（banned 只在服务端日志）
    assert.match(banned, /403|permission denied/);

    // 解除封禁 → 恢复入群
    const unban = await qwen('memory_ban', { uid: uid2, unban: true });
    assert.equal(unban.banned, false);
    const rejoin2 = await q2Call('memory_import', { topic: U.topic, title: `e2e-public-${stamp}`, bind: true });
    assert.equal(rejoin2.topic, U.topic);

    // 新建临时私有库并解散（当前绑定）
    const Dlib = await qwen('memory_create_lib', { name: `e2e-dissolve-${stamp}`, visibility: 'private' });
    assert.equal(Dlib.bound, true);
    await qwen('memory_put', {
      category: 'fact',
      title: '临时库条目',
      body: '临时库条目（随库解散）',
    });

    // 另一身份只看到自己的库
    const qLibs = await qwen('memory_libs', {});
    assert.equal(qLibs.libs.length, 3);
    const q2Libs = await q2Call('memory_libs', {});
    assert.equal(q2Libs.uid, uid2);
    assert.equal(q2Libs.libs.length, 2);
    assert.ok(!q2Libs.libs.some((l) => l.group_id === Dlib.group_id));

    const dis = await qwen('memory_dissolve_lib', {});
    assert.equal(dis.ok, true);
    assert.equal(dis.group_id, Dlib.group_id);
    assert.equal(dis.unbound, true);
    const after = await qwen('memory_libs', {});
    assert.equal(after.bound, null);
    assert.ok(!after.libs.some((l) => l.group_id === Dlib.group_id));
    await expectReject(() => qwen('memory_browse', {}), /not_bound/, '解散绑定库后应 not_bound');

    // 服务端 topic 已不可加入（不可逆）
    const gone = await q2ExpectReject('memory_import', { topic: Dlib.topic, title: 'gone', bind: false });
    assert.match(gone, /403|404|not found|not authorized|forbidden|denied|unknown/i);

    // 恢复绑定公库，供重启验收
    await qwen('memory_bind', { group_id: U.group_id });
    assert.equal((await qwen('memory_libs', {})).bound, U.group_id);
  });

  await test('R', '杀进程重启后 browse 从服务端恢复全量条目', async () => {
    const before = await qwen('memory_browse', {});
    assert.ok(before.total >= 2, `重启前条目过少: ${before.total}`);
    qwenApp.close(); // 模拟停止当前进程的 engine
    setActiveAccount(tempHome, uidQ, seeded.wsUrl);
    const out = runChild(wsQ, [{ name: 'memory_browse', args: {} }]);
    assert.equal(out[0].ok, true, `重启子进程 browse 失败: ${out[0].error}`);
    const after = out[0].result;
    assert.equal(after.total, before.total);
    assert.deepEqual(
      after.entries.map((e) => e.seq).sort((x, y) => x - y),
      before.entries.map((e) => e.seq).sort((x, y) => x - y),
    );
    const dep = after.entries.find((e) => e.seq === putV2.seq);
    assert.ok(dep && /最新版/.test(dep.body), '重启后应恢复追加的条目');
    assert.ok(!after.entries.some((e) => e.body && e.body.includes(`confidential-${stamp}`)));
  });
} finally {
  for (const ws of started) {
    try {
      const app = await getEngine(ws);
      app.close();
    } catch {
      /* ignore */
    }
  }
  // 清理服务端测试群：解散 qwen 状态里残留的库（失败只告警，不影响验收结论）
  try {
    const st = readState(seeded.knowhubDir, uidQ, projectKeyQ);
    const calls = st.libs.map((l) => ({ name: 'memory_dissolve_lib', args: { group_id: l.group_id } }));
    if (calls.length > 0) {
      setActiveAccount(tempHome, uidQ, seeded.wsUrl);
      const out = runChild(wsQ, calls);
      for (const r of out) {
        if (!r.ok) console.warn(`cleanup 警告: memory_dissolve_lib 失败: ${r.error}`);
      }
    }
  } catch (e) {
    console.warn(`cleanup 警告: ${e instanceof Error ? e.message : String(e)}`);
  }
  rmSync(base, { recursive: true, force: true });
}

const failed = results.filter((r) => !r.ok);
console.log(`\ne2e: ${results.length - failed.length} passed, ${failed.length} failed`);
for (const f of failed) console.log(`  FAIL ${f.id}: ${f.error}`);
if (failed.length > 0 || results.length === 0) process.exitCode = 1;
