// 项目键与绑定状态冒烟（离线、HOME 隔离；临时 git 仓库，不触碰真实 ~/.qwen/knowhub 与真实 remote）。
// 运行：cd knowhub && npm run build && node tests/state.smoke.mjs
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { knowhubHome, projectRoot } from '../dist/paths.js';
import {
  addLib,
  boundLib,
  projectKey,
  readGitInfo,
  readState,
  removeLib,
  setBound,
  setProjectName,
  touchBrowse,
} from '../dist/state.js';

let n = 0;
const ok = (name, fn) => {
  fn();
  n++;
  console.log(`  ok ${name}`);
};

const tmp = mkdtempSync(join(tmpdir(), 'knowhub-state-'));
const ORIGINAL_HOME = process.env.HOME;

/** 建临时 git 仓库（可选加 origin）。 */
const gitRepo = (dir, origin) => {
  mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: dir, stdio: 'ignore' });
  if (origin !== undefined) execFileSync('git', ['remote', 'add', 'origin', origin], { cwd: dir, stdio: 'ignore' });
  return dir;
};

const makeLib = (groupId, overrides = {}) => ({
  group_id: groupId,
  topic: `grp${groupId}`,
  title: `库 ${groupId}`,
  visibility: 'private',
  created_at: '2026-12-23T00:00:00.000Z',
  last_browse: '2026-12-23T00:00:00.000Z',
  ...overrides,
});

try {
  // HOME 隔离：homedir() 每次读 $HOME（POSIX）；绝不触碰真实 ~/.qwen/knowhub
  process.env.HOME = join(tmp, 'home');
  const home = knowhubHome();
  assert.equal(home, join(tmp, 'home', '.qwen', 'knowhub'));

  // ---- 项目键：git remote origin 归一化 ----
  ok('ssh scp / ssh://带端口 / https / 大小写 / 尾 .git 归一到同一项目键', () => {
    const cases = [
      'git@github.com:OctoOrg/Knowhub.git',
      'ssh://git@github.com:22/OctoOrg/Knowhub.git',
      'https://user:pass@github.com:443/OctoOrg/Knowhub.git',
      'https://github.com/octoorg/knowhub',
      'https://github.com/OctoOrg/Knowhub/',
      'git://GitHub.com/OctoOrg/Knowhub.git',
    ];
    const keys = cases.map((origin, i) => projectKey(gitRepo(join(tmp, `norm-${i}`), origin)));
    for (const k of keys) {
      assert.equal(k, 'github.com/octoorg/knowhub');
    }
  });

  ok('带 ssh 端口的地址与 scp 形式归一一致', () => {
    const a = projectKey(gitRepo(join(tmp, 'int-a'), 'ssh://git@git.example.com:2222/team/knowhub.git'));
    const b = projectKey(gitRepo(join(tmp, 'int-b'), 'git@git.example.com:team/knowhub.git'));
    const c = projectKey(gitRepo(join(tmp, 'int-c'), 'https://git.example.com/team/knowhub'));
    assert.equal(a, 'git.example.com/team/knowhub');
    assert.equal(b, a);
    assert.equal(c, a);
  });

  ok('无 origin / 非 git 目录 → 回退工作区目录名（建库不要求 git 仓库）且不落项目名文件', () => {
    const noRemote = gitRepo(join(tmp, 'no-origin'));
    const plain = join(tmp, 'plain-dir');
    mkdirSync(plain, { recursive: true });
    assert.equal(projectKey(noRemote), 'no-origin');
    assert.equal(projectKey(plain), 'plain-dir');
    for (const ws of [noRemote, plain]) {
      assert.equal(existsSync(join(projectRoot(ws), 'project-name.txt')), false);
      assert.equal(existsSync(projectRoot(ws)), false);
    }
  });

  ok('readGitInfo：有 origin 取仓库名+原始 remote；无 origin 的 git 仓库取目录名 remote=null；非 git → null', () => {
    const withOrigin = gitRepo(join(tmp, 'gi-a'), 'git@github.com:Team/MyRepo.git');
    assert.deepEqual(readGitInfo(withOrigin), { repoName: 'myrepo', remote: 'git@github.com:Team/MyRepo.git' });
    const noOrigin = gitRepo(join(tmp, 'gi-b'));
    assert.deepEqual(readGitInfo(noOrigin), { repoName: 'gi-b', remote: null });
    const plain = join(tmp, 'gi-c');
    mkdirSync(plain, { recursive: true });
    assert.equal(readGitInfo(plain), null);
  });

  // ---- 项目键：setProjectName 回退 ----
  ok('setProjectName 落盘项目目录内、归一化，之后 projectKey 可读', () => {
    const ws = join(tmp, 'plain-a');
    mkdirSync(ws, { recursive: true });
    setProjectName(ws, '  My-Local-Project ');
    assert.equal(projectKey(ws), 'my-local-project');
    const nameFile = join(projectRoot(ws), 'project-name.txt');
    assert.equal(readFileSync(nameFile, 'utf8').trim(), 'my-local-project');
    // 落盘在项目目录内：另一个工作区不共享（无 origin 回退各自目录名）
    const other = gitRepo(join(tmp, 'no-origin-other'));
    assert.equal(projectKey(other), 'no-origin-other');
    // 无临时文件残留
    assert.deepEqual(readdirSync(projectRoot(ws)).filter((f) => f.includes('.tmp-')), []);
  });

  ok('有 origin 时优先 origin（setProjectName 不覆盖 git 项目键）', () => {
    const ws = gitRepo(join(tmp, 'both'), 'https://example.com/Team/Repo.git');
    setProjectName(ws, 'manual-name');
    assert.equal(projectKey(ws), 'example.com/team/repo');
  });

  ok('setProjectName 空名 / 换行拒绝（invalid_params）', () => {
    const ws = join(tmp, 'plain-b');
    mkdirSync(ws, { recursive: true });
    assert.throws(() => setProjectName(ws, '   '), /invalid_params/);
    assert.throws(() => setProjectName(ws, 'a\nb'), /invalid_params/);
    assert.equal(existsSync(join(projectRoot(ws), 'project-name.txt')), false);
  });

  // ---- 绑定状态 ----
  const uid = 'usrTest1';
  const K1 = 'github.com/team/repo';
  const K2 = 'github.com/team/other';

  ok('readState 缺省 {libs:[],bound:null} 且不创建文件', () => {
    assert.deepEqual(readState(home, uid, K1), { libs: [], bound: null });
    assert.equal(existsSync(join(home, 'projects', `${uid}.json`)), false);
  });

  ok('addLib 追加并落盘 projects/<uid>.json；bind 设 bound；同 group_id 不重复', () => {
    const lib1 = makeLib('g1', { topic: 'grpAAA' });
    addLib(home, uid, K1, lib1, true);
    let st = readState(home, uid, K1);
    assert.deepEqual(st, { libs: [lib1], bound: 'g1' });

    const lib2 = makeLib('g2', { topic: 'grpBBB', visibility: 'public' });
    addLib(home, uid, K1, lib2, false);
    st = readState(home, uid, K1);
    assert.equal(st.libs.length, 2);
    assert.equal(st.bound, 'g1', 'bind=false 不改绑定');

    // 同 group_id 覆盖，不产生重复
    const lib1b = { ...lib1, title: '改名' };
    addLib(home, uid, K1, lib1b, false);
    st = readState(home, uid, K1);
    assert.equal(st.libs.length, 2);
    assert.equal(st.libs.find((l) => l.group_id === 'g1').title, '改名');
    assert.equal(st.bound, 'g1');

    // 落盘位置与内容
    const file = join(home, 'projects', `${uid}.json`);
    assert.equal(existsSync(file), true);
    const disk = JSON.parse(readFileSync(file, 'utf8'));
    assert.deepEqual(Object.keys(disk), [K1]);
    assert.equal(disk[K1].libs.length, 2);
    assert.equal(disk[K1].bound, 'g1');
    assert.deepEqual(readdirSync(join(home, 'projects')).filter((f) => f.includes('.tmp-')), []);
  });

  ok('addLib 按 topic 去重：同 topic 不同 group_id 覆盖旧项，bound 跟随新 group_id，不产生重复', () => {
    const uidD = 'usrDedupe';
    const KD = 'github.com/team/dedupe';
    const oldLib = makeLib('gOld', { topic: 'grpDup', title: '旧本地 id' });
    addLib(home, uidD, KD, oldLib, true);
    // 另一克隆修复后：同 topic、新本地 group_id
    const newLib = makeLib('gNew', { topic: 'grpDup', title: '新本地 id' });
    addLib(home, uidD, KD, newLib, false);
    const stD = readState(home, uidD, KD);
    assert.equal(stD.libs.length, 1, '同 topic 不重复');
    assert.equal(stD.libs[0].group_id, 'gNew');
    assert.equal(stD.bound, 'gNew', '原绑定旧 group_id 跟随到新 id');
    // 不同 topic 的库仍独立存在且绑定不被误改
    addLib(home, uidD, KD, makeLib('gOther', { topic: 'grpOther' }), false);
    const stD2 = readState(home, uidD, KD);
    assert.equal(stD2.libs.length, 2);
    assert.equal(stD2.bound, 'gNew');
  });

  ok('setBound 切换绑定；非本项目库 → invalid_params', () => {
    setBound(home, uid, K1, 'g2');
    assert.equal(readState(home, uid, K1).bound, 'g2');
    assert.equal(boundLib(home, uid, K1).group_id, 'g2');
    assert.throws(() => setBound(home, uid, K1, 'gX'), (e) => {
      assert.match(e.message, /invalid_params/);
      assert.match(e.message, /gX/);
      return true;
    });
    assert.equal(readState(home, uid, K1).bound, 'g2', '失败不改变绑定');
  });

  ok('boundLib 返回绑定库副本；未绑定 → not_bound 指向建库/绑定', () => {
    const lib = boundLib(home, uid, K1);
    assert.deepEqual(lib, makeLib('g2', { topic: 'grpBBB', visibility: 'public' }));
    lib.title = 'mutated';
    assert.equal(boundLib(home, uid, K1).title, '库 g2', '返回值不污染落盘');

    assert.throws(() => boundLib(home, uid, K2), (e) => {
      assert.match(e.message, /not_bound/);
      assert.match(e.message, /memory_create_lib/);
      assert.match(e.message, /memory_bind/);
      return true;
    });
  });

  ok('removeLib 移除未绑定库保留 bound；移除绑定库则解绑；未知库/未知项目空操作', () => {
    addLib(home, uid, K1, makeLib('g1'), false);
    removeLib(home, uid, K1, 'g1');
    let st = readState(home, uid, K1);
    assert.deepEqual(st.libs.map((l) => l.group_id), ['g2']);
    assert.equal(st.bound, 'g2');

    removeLib(home, uid, K1, 'g2');
    st = readState(home, uid, K1);
    assert.deepEqual(st, { libs: [], bound: null });
    assert.throws(() => boundLib(home, uid, K1), /not_bound/);

    // 未知项目键不创建条目/文件
    const uidOther = 'usrOther';
    removeLib(home, uidOther, K2, 'gX');
    assert.equal(existsSync(join(home, 'projects', `${uidOther}.json`)), false);
  });

  ok('touchBrowse 更新 last_browse 为当前 ISO 时间并落盘（其它库不变）', () => {
    addLib(home, uid, K1, makeLib('g1'), true);
    addLib(home, uid, K1, makeLib('g2', { last_browse: '2026-01-01T00:00:00.000Z' }), false);
    const before = Date.now();
    touchBrowse(home, uid, K1, 'g1');
    const after = Date.now();
    const st = readState(home, uid, K1);
    const g1 = st.libs.find((l) => l.group_id === 'g1');
    const g2 = st.libs.find((l) => l.group_id === 'g2');
    assert.match(g1.last_browse, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    const t = Date.parse(g1.last_browse);
    assert.ok(t >= before - 1000 && t <= after + 1000, `last_browse=${g1.last_browse} 应接近当前时间`);
    assert.equal(g2.last_browse, '2026-01-01T00:00:00.000Z', '其它库不变');
    assert.equal(st.bound, 'g1');
    // 已持久化
    const disk = JSON.parse(readFileSync(join(home, 'projects', `${uid}.json`), 'utf8'));
    assert.equal(disk[K1].libs.find((l) => l.group_id === 'g1').last_browse, g1.last_browse);
    // 未知库拒绝
    assert.throws(() => touchBrowse(home, uid, K1, 'gX'), /invalid_params/);
  });

  ok('项目键与 uid 各自隔离', () => {
    const uidIso = 'usrIso';
    addLib(home, uidIso, K1, makeLib('g1'), true);
    // 同一 uid 两项目键互不影响
    addLib(home, uidIso, K2, makeLib('g9'), true);
    assert.equal(readState(home, uidIso, K1).bound, 'g1');
    assert.equal(readState(home, uidIso, K2).bound, 'g9');
    assert.deepEqual(readState(home, uidIso, K1).libs.map((l) => l.group_id), ['g1']);
    assert.deepEqual(readState(home, uidIso, K2).libs.map((l) => l.group_id), ['g9']);
    // 不同 uid 同项目键各自文件
    const uid2 = 'usrTest2';
    assert.deepEqual(readState(home, uid2, K1), { libs: [], bound: null });
    addLib(home, uid2, K1, makeLib('g7'), true);
    assert.equal(readState(home, uid2, K1).bound, 'g7');
    assert.equal(readState(home, uidIso, K1).bound, 'g1');
    assert.equal(existsSync(join(home, 'projects', `${uid2}.json`)), true);
  });

  ok('绑定项指向缺失库 → boundLib 抛 not_bound（容错手工不一致状态）', () => {
    const uid3 = 'usrDangling';
    mkdirSync(join(home, 'projects'), { recursive: true });
    writeFileSync(
      join(home, 'projects', `${uid3}.json`),
      JSON.stringify({ [K1]: { libs: [], bound: 'gGone' } }, null, 2),
    );
    assert.throws(() => boundLib(home, uid3, K1), (e) => {
      assert.match(e.message, /not_bound/);
      assert.match(e.message, /gGone/);
      assert.match(e.message, /memory_bind/);
      return true;
    });
    // 其它项目键默认空状态
    assert.deepEqual(readState(home, uid3, K2), { libs: [], bound: null });
  });

  ok('损坏的 projects/<uid>.json 读时抛错（不静默覆盖）', () => {
    const uidBad = 'usrBad';
    const p = join(home, 'projects', `${uidBad}.json`);
    mkdirSync(join(home, 'projects'), { recursive: true });
    writeFileSync(p, '{bad json');
    assert.throws(() => readState(home, uidBad, K1), /损坏|projects\/usrBad\.json/);
    assert.throws(() => addLib(home, uidBad, K1, makeLib('g1'), true), /损坏|projects\/usrBad\.json/);
    assert.equal(readFileSync(p, 'utf8'), '{bad json', '损坏文件不得被覆盖');
  });
} catch (e) {
  console.error('unexpected', e);
  process.exitCode = 1;
} finally {
  process.env.HOME = ORIGINAL_HOME;
  rmSync(tmp, { recursive: true, force: true });
}

assert.equal(process.env.HOME, ORIGINAL_HOME);
console.log(`\nstate.smoke: ${n} checks passed`);
