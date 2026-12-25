// status 生产 + statusline CLI + statusline-install/statusline-display 冒烟（离线、HOME 隔离，不联网不查库）。
// 运行：cd knowhub && npm run build && node tests/statusline.smoke.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { configureStatus, drained, onMessage, setDisplay } from '../dist/status.js';
import { projectRoot } from '../dist/paths.js';

let n = 0;
const ok = (name, fn) => {
  fn();
  n++;
  console.log(`  ok ${name}`);
};

const here = dirname(fileURLToPath(import.meta.url));
const distDir = realpathSync(join(here, '..', 'dist'));
const cliJs = join(distDir, 'cli.js');
const statuslineJs = join(distDir, 'statusline.js');

const tmp = mkdtempSync(join(tmpdir(), 'knowhub-sl-'));
const ORIGINAL_HOME = process.env.HOME;

const readStatus = (root) => JSON.parse(readFileSync(join(root, 'status.json'), 'utf8'));

/** 跑 statusline CLI（stdin JSON + 可选缓存路径），返回 {status, lines, raw}。 */
const runStatusline = (cachePath, input, env = {}) => {
  const args = [statuslineJs];
  const res = spawnSync(process.execPath, args, {
    input,
    encoding: 'utf8',
    env: {
      ...process.env,
      HOME: process.env.HOME,
      ...(cachePath ? { KNOWHUB_STATUS_CACHE: cachePath } : {}),
      ...env,
    },
  });
  const lines = res.stdout.split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  return { status: res.status, lines, raw: res.stdout, stderr: res.stderr };
};

const runCli = (args, env = {}, cwd) =>
  spawnSync(process.execPath, [cliJs, ...args], {
    encoding: 'utf8',
    cwd,
    env: { ...process.env, ...env },
  });

const stdinOK = JSON.stringify({ model: { display_name: '[QwenCloud Token Plan] Qwen3-Coder' } });

try {
  process.env.HOME = join(tmp, 'home');
  const ws = join(tmp, 'ws');
  const root = projectRoot(ws);

  // ================= status.ts =================
  ok('onMessage 两条 → unread=2，subject 取首行截 40，from/ts 取最新未读', () => {
    configureStatus(root);
    assert.equal(existsSync(join(root, 'status.json')), false, 'configureStatus 不创建文件');
    onMessage({
      topic: 'grpA',
      seq: 1,
      ts: '2026-12-23T10:00:00.000Z',
      from_uid: 'usrA',
      content: '第一条摘要\n正文细节',
    });
    let s = readStatus(root);
    assert.equal(s.unread, 1);
    assert.equal(s.from, 'usrA');
    assert.equal(s.subject, '第一条摘要');
    assert.equal(s.ts, '2026-12-23T10:00:00.000Z');
    assert.equal(s.display, true);

    const longLine = `长摘要${'甲乙丙丁戊己庚辛壬癸'.repeat(5)}末尾内容溢出`;
    assert.ok(longLine.length > 40);
    onMessage({
      topic: 'grpA',
      seq: 2,
      ts: '2026-12-23T10:01:00.000Z',
      from_uid: 'usrB',
      content: `${longLine}\n第二行`,
    });
    s = readStatus(root);
    assert.equal(s.unread, 2);
    assert.equal(s.from, 'usrB');
    assert.equal(s.subject, longLine.slice(0, 40));
    assert.equal(s.subject.length, 40);
    assert.equal(s.ts, '2026-12-23T10:01:00.000Z');
  });

  ok('drained 推进 → unread 递减；排空全部 → unread=0 且清空 from/subject/ts', () => {
    drained('grpA', 1);
    let s = readStatus(root);
    assert.equal(s.unread, 1);
    assert.equal(s.from, 'usrB');
    drained('grpA', 2);
    s = readStatus(root);
    assert.equal(s.unread, 0);
    assert.equal(s.from, '');
    assert.equal(s.subject, '');
    assert.equal(s.ts, '');
    assert.equal(s.display, true);
  });

  ok('多 topic 累计未读；drained 一个 topic 后 from 切到剩余未读 topic', () => {
    const root3 = projectRoot(join(tmp, 'ws3'));
    configureStatus(root3);
    onMessage({ topic: 'grpA', seq: 1, ts: '2026-12-23T10:00:00.000Z', from_uid: 'usrA', content: 'A1' });
    onMessage({ topic: 'grpA', seq: 2, ts: '2026-12-23T10:02:00.000Z', from_uid: 'usrC', content: 'A2' });
    onMessage({ topic: 'grpB', seq: 1, ts: '2026-12-23T10:05:00.000Z', from_uid: 'usrB', content: 'B1' });
    let s = readStatus(root3);
    assert.equal(s.unread, 3);
    assert.equal(s.from, 'usrB');
    assert.equal(s.subject, 'B1');
    drained('grpB', 1);
    s = readStatus(root3);
    assert.equal(s.unread, 2);
    assert.equal(s.from, 'usrC');
    assert.equal(s.subject, 'A2');
    drained('grpA', 2);
    assert.equal(readStatus(root3).unread, 0);
  });

  ok('configureStatus 读回已有 display=false；后续 onMessage 保持 display=false', () => {
    const root4 = projectRoot(join(tmp, 'ws4'));
    setDisplay(root4, false);
    configureStatus(root4);
    onMessage({ topic: 'grpA', seq: 1, ts: '2026-12-23T10:10:00.000Z', from_uid: 'usrA', content: 'x' });
    const s = readStatus(root4);
    assert.equal(s.unread, 1);
    assert.equal(s.display, false);
  });

  ok('跨进程 statusline-display off 不被后续 onMessage persist 覆盖（从磁盘重读 display）', () => {
    const ws5 = join(tmp, 'ws5');
    const root5 = projectRoot(ws5);
    configureStatus(root5);
    onMessage({ topic: 'grpA', seq: 1, ts: '2026-12-23T11:00:00.000Z', from_uid: 'usrA', content: 'm1' });
    assert.equal(readStatus(root5).display, true);
    // 独立进程执行 CLI 切 display off（不共享本进程内存）
    const res = runCli(['statusline-display', 'off'], { HOME: join(tmp, 'home-cp'), KNOWHUB_WORKSPACE: ws5 });
    assert.equal(res.status, 0, res.stderr);
    assert.equal(readStatus(root5).display, false);
    // 本进程继续收到消息并持久化：display 必须保持 false
    onMessage({ topic: 'grpA', seq: 2, ts: '2026-12-23T11:01:00.000Z', from_uid: 'usrB', content: 'm2' });
    const s = readStatus(root5);
    assert.equal(s.unread, 2);
    assert.equal(s.display, false);
    // 再切回 on 后同样保持
    const res2 = runCli(['statusline-display', 'on'], { HOME: join(tmp, 'home-cp'), KNOWHUB_WORKSPACE: ws5 });
    assert.equal(res2.status, 0, res2.stderr);
    onMessage({ topic: 'grpA', seq: 3, ts: '2026-12-23T11:02:00.000Z', from_uid: 'usrC', content: 'm3' });
    assert.equal(readStatus(root5).display, true);
  });

  ok('同根重复 configureStatus 保留未读计数并刷新 display；换根才重置', () => {
    const root6 = projectRoot(join(tmp, 'ws6'));
    configureStatus(root6);
    onMessage({ topic: 'grpA', seq: 1, ts: '2026-12-23T12:00:00.000Z', from_uid: 'usrA', content: 'a' });
    onMessage({ topic: 'grpA', seq: 2, ts: '2026-12-23T12:01:00.000Z', from_uid: 'usrA', content: 'b' });
    drained('grpA', 1);
    assert.equal(readStatus(root6).unread, 1);
    // 同根重复调用：计数保留（max=2/drained=1），display 从磁盘刷新
    writeFileSync(join(root6, 'status.json'), JSON.stringify({ ...readStatus(root6), display: false }));
    configureStatus(root6);
    onMessage({ topic: 'grpA', seq: 3, ts: '2026-12-23T12:02:00.000Z', from_uid: 'usrB', content: 'c' });
    const s = readStatus(root6);
    assert.equal(s.unread, 2, '计数未被重复 configure 重置（若重置应为 3）');
    assert.equal(s.display, false);
    // 换根：计数重置
    const root7 = projectRoot(join(tmp, 'ws7'));
    configureStatus(root7);
    onMessage({ topic: 'grpA', seq: 1, ts: '2026-12-23T12:03:00.000Z', from_uid: 'usrA', content: 'fresh' });
    assert.equal(readStatus(root7).unread, 1);
  });

  ok('重启恢复：status.json 持久化 per-topic drained；重放 seq<=drained 不计未读，新消息 seq>N 计 1', () => {
    const rootR = projectRoot(join(tmp, 'ws-restart'));
    configureStatus(rootR);
    for (let i = 1; i <= 5; i++) {
      onMessage({
        topic: 'grpR',
        seq: i,
        ts: `2026-12-23T13:0${i}:00.000Z`,
        from_uid: 'usrA',
        content: `m${i}`,
      });
    }
    drained('grpR', 5);
    const st0 = readStatus(rootR);
    assert.equal(st0.unread, 0);
    assert.deepEqual(st0.drained, { grpR: 5 }, 'drained 已持久化');

    // 模拟进程重启：切到别的根清空内存，再切回从 status.json 恢复 drained（新 state）
    configureStatus(projectRoot(join(tmp, 'ws-restart-other')));
    configureStatus(rootR);
    // engine backfill 重放历史（<= drained）不增加未读
    for (let i = 1; i <= 5; i++) {
      onMessage({
        topic: 'grpR',
        seq: i,
        ts: `2026-12-23T13:0${i}:00.000Z`,
        from_uid: 'usrA',
        content: `m${i}`,
      });
    }
    assert.equal(readStatus(rootR).unread, 0, '重放旧消息不增加未读');

    // 重启后真正的新消息：unread = 6 - 5 = 1
    onMessage({
      topic: 'grpR',
      seq: 6,
      ts: '2026-12-23T13:06:00.000Z',
      from_uid: 'usrB',
      content: '重启后的新消息',
    });
    const st1 = readStatus(rootR);
    assert.equal(st1.unread, 1);
    assert.equal(st1.from, 'usrB');
    assert.equal(st1.subject, '重启后的新消息');
    assert.deepEqual(st1.drained, { grpR: 5 });
  });

  ok('重启恢复：未排空区间（seq>drained）重放后仍累计未读，不因 drained 丢失', () => {
    const rootU = projectRoot(join(tmp, 'ws-restart-unread'));
    configureStatus(rootU);
    for (let i = 1; i <= 3; i++) {
      onMessage({
        topic: 'grpU',
        seq: i,
        ts: `2026-12-23T14:0${i}:00.000Z`,
        from_uid: 'usrA',
        content: `u${i}`,
      });
    }
    drained('grpU', 2);
    assert.equal(readStatus(rootU).unread, 1);
    // 重启：切根清内存再切回
    configureStatus(projectRoot(join(tmp, 'ws-restart-unread-other')));
    configureStatus(rootU);
    // 重放：1、2 被忽略，3 重新计入 → unread 1
    for (let i = 1; i <= 3; i++) {
      onMessage({
        topic: 'grpU',
        seq: i,
        ts: `2026-12-23T14:0${i}:00.000Z`,
        from_uid: 'usrA',
        content: `u${i}`,
      });
    }
    assert.equal(readStatus(rootU).unread, 1, '未排空的 seq3 重放后仍计未读');
    assert.equal(readStatus(rootU).from, 'usrA');
    assert.equal(readStatus(rootU).subject, 'u3');
  });

  ok('setDisplay 保留其它字段；文件缺失时创建最小结构；不残留临时文件', () => {
    const root2 = join(tmp, 'ws2', '.qwen', 'knowhub');
    setDisplay(root2, false);
    const min = readStatus(root2);
    assert.deepEqual(
      { unread: min.unread, from: min.from, subject: min.subject, ts: min.ts, display: min.display },
      { unread: 0, from: '', subject: '', ts: '', display: false },
    );
    writeFileSync(
      join(root2, 'status.json'),
      JSON.stringify({ unread: 3, from: 'usrX', subject: 'S', ts: 'T', display: true, extra: 1 }),
    );
    setDisplay(root2, false);
    const s = readStatus(root2);
    assert.equal(s.unread, 3);
    assert.equal(s.from, 'usrX');
    assert.equal(s.subject, 'S');
    assert.equal(s.ts, 'T');
    assert.equal(s.display, false);
    assert.equal(s.extra, 1);
    assert.deepEqual(
      readdirSync(root2).filter((f) => f.includes('.tmp-')),
      [],
      '不得残留临时文件',
    );
  });

  // ================= statusline.ts（五个分支） =================
  ok('statusline：缺失 → ○ knowhub 未接入；第二行模型名去 [..] 前缀', () => {
    const cache = join(tmp, 'missing', 'status.json');
    const { status, lines } = runStatusline(cache, stdinOK);
    assert.equal(status, 0);
    assert.equal(lines.length, 2);
    assert.equal(lines[0], '○ knowhub 未接入');
    assert.equal(lines[1], 'Qwen3-Coder');
  });

  ok('statusline：display=false → ○ 未读提示已隐藏（优先于 unread）', () => {
    const cache = join(tmp, 'hidden.json');
    writeFileSync(cache, JSON.stringify({ unread: 4, from: 'u', subject: 's', ts: 't', display: false }));
    const { status, lines } = runStatusline(cache, stdinOK);
    assert.equal(status, 0);
    assert.equal(lines[0], '○ 未读提示已隐藏');
    assert.equal(lines[1], 'Qwen3-Coder');
  });

  ok('statusline：损坏 JSON / 非对象 / unread 非法 → ⚠ 状态缓存损坏', () => {
    for (const bad of ['{not json', '[]', '"str"', JSON.stringify({ unread: 'x' })]) {
      const cache = join(tmp, `corrupt-${Math.random().toString(36).slice(2)}.json`);
      writeFileSync(cache, bad);
      const { status, lines } = runStatusline(cache, stdinOK);
      assert.equal(status, 0);
      assert.equal(lines[0], '⚠ 状态缓存损坏');
      assert.equal(lines.length, 2);
    }
  });

  ok('statusline：unread>0 → ⬤ knowhub 未读 N · from: subject · ts', () => {
    const cache = join(tmp, 'unread.json');
    writeFileSync(
      cache,
      JSON.stringify({ unread: 2, from: 'usrB', subject: '新摘要', ts: '2026-12-23T10:01:00.000Z', display: true }),
    );
    const { status, lines } = runStatusline(cache, stdinOK);
    assert.equal(status, 0);
    assert.equal(lines.length, 2);
    assert.equal(lines[0], '⬤ knowhub 未读 2 · usrB: 新摘要 · 2026-12-23T10:01:00.000Z');
    assert.equal(lines[1], 'Qwen3-Coder');
  });

  ok('statusline：unread=0 → ○ knowhub 无未读', () => {
    const cache = join(tmp, 'zero.json');
    writeFileSync(
      cache,
      JSON.stringify({ unread: 0, from: '', subject: '', ts: '', display: true }),
    );
    const { status, lines } = runStatusline(cache, stdinOK);
    assert.equal(status, 0);
    assert.equal(lines[0], '○ knowhub 无未读');
    assert.equal(lines.length, 2);
  });

  ok('statusline：坏/空 stdin 容忍（仅 1 行）；默认缓存路径 = $PWD/.qwen/knowhub/status.json', () => {
    const cwdWs = join(tmp, 'cwdws');
    const cache = join(cwdWs, '.qwen', 'knowhub', 'status.json');
    mkdirSync(dirname(cache), { recursive: true });
    writeFileSync(cache, JSON.stringify({ unread: 1, from: 'usrZ', subject: 'Z', ts: 'T', display: true }));
    for (const input of ['', '{bad', '{"model":{}}']) {
      const res = spawnSync(process.execPath, [statuslineJs], {
        input,
        encoding: 'utf8',
        cwd: cwdWs,
        env: { ...process.env, KNOWHUB_STATUS_CACHE: '' },
      });
      assert.equal(res.status, 0);
      const ls = res.stdout.split('\n').filter((x, i, a) => !(i === a.length - 1 && x === ''));
      assert.ok(ls.length >= 1 && ls.length <= 2, '首行非空且 ≤2 行');
      assert.equal(ls[0], '⬤ knowhub 未读 1 · usrZ: Z · T');
      assert.equal(ls.length, 1, '无模型名时仅一行');
    }
    // 正常模型名（无前缀）原样保留，且走 cwd 默认缓存路径
    const res = spawnSync(process.execPath, [statuslineJs], {
      input: JSON.stringify({ model: { display_name: 'Qwen3 Max' } }),
      encoding: 'utf8',
      cwd: cwdWs,
      env: { ...process.env, KNOWHUB_STATUS_CACHE: '' },
    });
    const ls = res.stdout.split('\n').filter((x, i, a) => !(i === a.length - 1 && x === ''));
    assert.deepEqual(ls, ['⬤ knowhub 未读 1 · usrZ: Z · T', 'Qwen3 Max']);
  });

  ok('statusline：任何分支输出非空且 ≤2 行（端到端覆盖 onMessage 写入的缓存）', () => {
    const e2eRoot = projectRoot(join(tmp, 'ws-e2e'));
    setDisplay(e2eRoot, true);
    configureStatus(e2eRoot);
    onMessage({ topic: 'grpA', seq: 1, ts: '2026-12-23T12:00:00.000Z', from_uid: 'usrQ', content: '端到端' });
    const { status, lines, raw } = runStatusline(join(e2eRoot, 'status.json'), stdinOK);
    assert.equal(status, 0);
    assert.ok(raw.trim().length > 0);
    assert.ok(lines.length >= 1 && lines.length <= 2);
    assert.equal(lines[0], '⬤ knowhub 未读 1 · usrQ: 端到端 · 2026-12-23T12:00:00.000Z');
  });

  // ================= statusline-install =================
  ok('statusline-install：HOME 隔离，原子写 settings.json，command 含 dist 绝对路径，保留其它键', () => {
    const home = join(tmp, 'home-install');
    const settingsPath = join(home, '.qwen', 'settings.json');
    mkdirSync(dirname(settingsPath), { recursive: true });
    writeFileSync(
      settingsPath,
      JSON.stringify({ theme: 'dark', ui: { foo: 1, statusLine: { type: 'x' } } }),
    );
    const res = runCli(['statusline-install'], { HOME: home });
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /重启/);
    const s = JSON.parse(readFileSync(settingsPath, 'utf8'));
    assert.equal(s.theme, 'dark');
    assert.equal(s.ui.foo, 1);
    assert.equal(s.ui.statusLine.type, 'command');
    assert.equal(s.ui.statusLine.refreshInterval, 3);
    assert.equal(s.ui.statusLine.command, `node ${join(distDir, 'statusline.js')}`);
    assert.ok(s.ui.statusLine.command.includes(statuslineJs), 'command 含绝对 dist 路径');
    assert.deepEqual(
      readdirSync(join(home, '.qwen')).filter((f) => f.includes('.tmp-')),
      [],
      '原子写不残留临时文件',
    );

    // settings.json 缺失时创建
    const home2 = join(tmp, 'home-install2');
    const res2 = runCli(['statusline-install'], { HOME: home2 });
    assert.equal(res2.status, 0, res2.stderr);
    const s2 = JSON.parse(readFileSync(join(home2, '.qwen', 'settings.json'), 'utf8'));
    assert.equal(s2.ui.statusLine.command, `node ${join(distDir, 'statusline.js')}`);
  });

  // ================= statusline-display =================
  ok('statusline-display on/off 切换项目 status.json display；非法参数 → invalid_params', () => {
    const home = join(tmp, 'home-display');
    const dispWs = join(tmp, 'ws-display');
    const dispRoot = projectRoot(dispWs);
    const dispCache = join(dispRoot, 'status.json');

    let res = runCli(['statusline-display', 'off'], { HOME: home, KNOWHUB_WORKSPACE: dispWs });
    assert.equal(res.status, 0, res.stderr);
    assert.equal(JSON.parse(readFileSync(dispCache, 'utf8')).display, false);
    let sl = runStatusline(dispCache, stdinOK);
    assert.equal(sl.lines[0], '○ 未读提示已隐藏');

    res = runCli(['statusline-display', 'on'], { HOME: home, KNOWHUB_WORKSPACE: dispWs });
    assert.equal(res.status, 0, res.stderr);
    assert.equal(JSON.parse(readFileSync(dispCache, 'utf8')).display, true);
    sl = runStatusline(dispCache, stdinOK);
    assert.equal(sl.lines[0], '○ knowhub 无未读');

    res = runCli(['statusline-display', 'maybe'], { HOME: home, KNOWHUB_WORKSPACE: dispWs });
    assert.equal(res.status, 1);
    assert.match(res.stderr, /invalid_params/);

    res = runCli(['statusline-display'], { HOME: home, KNOWHUB_WORKSPACE: dispWs });
    assert.equal(res.status, 1);
    assert.match(res.stderr, /invalid_params/);

    // 缺省 workspace = env 未注入时 cwd
    const cwdWs = join(tmp, 'ws-display-cwd');
    mkdirSync(cwdWs, { recursive: true });
    res = runCli(['statusline-display', 'off'], { HOME: home, KNOWHUB_WORKSPACE: '' }, cwdWs);
    assert.equal(res.status, 0, res.stderr);
    assert.equal(JSON.parse(readFileSync(join(projectRoot(cwdWs), 'status.json'), 'utf8')).display, false);
  });
} catch (e) {
  console.error('unexpected', e);
  process.exitCode = 1;
} finally {
  process.env.HOME = ORIGINAL_HOME;
  rmSync(tmp, { recursive: true, force: true });
}

assert.equal(process.env.HOME, ORIGINAL_HOME);
console.log(`\nstatusline.smoke: ${n} checks passed`);
