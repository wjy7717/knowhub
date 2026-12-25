// 注销账号冒烟（离线、HOME 隔离 + 本地 mock WS 服务器，不连真实 Tinode）：
// deleteAccount() 报文/校验/错误透传/本地清理、CLI delete-account 确认与隐藏口令。
// 运行：cd knowhub && npm run build && node tests/delete-account.smoke.mjs
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  Registry,
  loadCredentials,
  saveCredentials,
  saveServerUrl,
  userPaths,
  deleteAccount,
} from '../dist/im/index.js';
import { main, runDeleteAccount } from '../dist/cli.js';
import { knowhubHome } from '../dist/paths.js';
import { startMockTinodeWs } from './helpers/mock-tinode-ws.mjs';

let n = 0;
const ok = async (name, fn) => {
  await fn();
  n++;
  console.log(`  ok ${name}`);
};
const rejects = async (name, fn, re) => {
  await assert.rejects(fn, re);
  n++;
  console.log(`  ok ${name}`);
};

class FakeInput extends EventEmitter {
  constructor(isTTY = true) {
    super();
    this.isTTY = isTTY;
    this.isRaw = false;
  }
  setRawMode(v) {
    this.isRaw = v;
    return this;
  }
  resume() {}
  pause() {}
}

class FakeOutput {
  constructor() {
    this.writes = [];
  }
  write(s) {
    this.writes.push(s);
    return true;
  }
  get text() {
    return this.writes.join('');
  }
}

const tmp = mkdtempSync(join(tmpdir(), 'knowhub-delete-account-'));
const ORIGINAL_HOME = process.env.HOME;

/** 播种用户级库与凭据（显式 userRoot）。 */
function seedUserRoot(root, { uid, login, token, hostUri }) {
  mkdirSync(root, { recursive: true });
  const paths = userPaths(root);
  const reg = new Registry(paths.db);
  try {
    reg.addOrActivateAccount(uid);
  } finally {
    reg.close();
  }
  if (hostUri) saveServerUrl(root, hostUri);
  saveCredentials(paths.credentials, uid, { login, token });
  return paths;
}

const isStillSeeded = (root, uid) => {
  const paths = userPaths(root);
  const c = loadCredentials(paths.credentials, uid);
  const reg = new Registry(paths.db);
  try {
    return { creds: c !== null, account: reg.getAccount(uid) !== null };
  } finally {
    reg.close();
  }
};

try {
  // ================= 自校验 =================
  await ok('deleteAccount 自校验 invalid_params（空 login/password、login 含 :），不落盘不联网', async () => {
    const root = join(tmp, 'vroot');
    const base = { userRoot: root, wsUrl: 'ws://127.0.0.1:1/v0/channels', apiKey: 'k' };
    await assert.rejects(() => deleteAccount({ ...base, login: '', password: 'p' }), /invalid_params: login 必填/);
    await assert.rejects(() => deleteAccount({ ...base, login: 'a:b', password: 'p' }), /invalid_params: login 不得含 ':'/);
    await assert.rejects(() => deleteAccount({ ...base, login: 'a', password: '' }), /invalid_params: password 必填/);
    assert.equal(existsSync(root), false, '校验失败不创建任何文件');
  });

  // ================= 成功 =================
  {
    const mock = await startMockTinodeWs();
    try {
      const root = join(tmp, 'ok1');
      seedUserRoot(root, { uid: 'usrMock01', login: 'alice', token: 'tokA', hostUri: mock.url });
      const r = await deleteAccount({
        userRoot: root,
        wsUrl: mock.url,
        apiKey: 'k',
        login: 'alice',
        password: 'pw-secret',
        uid: 'usrMock01',
      });
      await ok('deleteAccount 成功：basic 登录后发 {del what:"user", hard:true}（不带 topic/user），返回 uid', () => {
        assert.equal(r.uid, 'usrMock01');
        const delReqs = mock.delRequests();
        assert.equal(delReqs.length, 1);
        const del = delReqs[0];
        assert.equal(del.what, 'user');
        assert.equal(del.hard, true);
        assert.equal('topic' in del, false);
        assert.equal('user' in del, false);
        const loginReq = mock.requests.find((x) => x.login);
        assert.equal(loginReq.login.scheme, 'basic');
        assert.equal(loginReq.login.secret, Buffer.from('alice:pw-secret').toString('base64'));
      });
      await ok('deleteAccount 成功：本地凭据与 accounts 行一并清理', () => {
        const st = isStillSeeded(root, 'usrMock01');
        assert.equal(st.creds, false);
        assert.equal(st.account, false);
      });
    } finally {
      await mock.close();
    }
  }

  // ================= uid 不匹配（先校验再删） =================
  {
    const mock = await startMockTinodeWs();
    try {
      const root = join(tmp, 'mismatch');
      seedUserRoot(root, { uid: 'usrOther', login: 'bob', token: 'tokB', hostUri: mock.url });
      await rejects(
        'deleteAccount uid 与登录结果不符：account_mismatch，且不发 del、本地不变',
        () =>
          deleteAccount({
            userRoot: root,
            wsUrl: mock.url,
            apiKey: 'k',
            login: 'bob',
            password: 'pw',
            uid: 'usrOther',
          }),
        /account_mismatch/,
      );
      await ok('uid 不符时未发送任何 del 且本地凭据/账号保持', () => {
        assert.equal(mock.delRequests().length, 0);
        const st = isStillSeeded(root, 'usrOther');
        assert.equal(st.creds, true);
        assert.equal(st.account, true);
      });
    } finally {
      await mock.close();
    }
  }

  // ================= 服务端拒删 422 =================
  {
    const mock = await startMockTinodeWs({ onDel: () => ({ code: 422, text: 'policy violation' }) });
    try {
      const root = join(tmp, 'denied');
      seedUserRoot(root, { uid: 'usrMock01', login: 'alice', token: 'tokA', hostUri: mock.url });
      await rejects(
        'deleteAccount 服务端 422 policy violation：透传且本地零改动',
        () =>
          deleteAccount({ userRoot: root, wsUrl: mock.url, apiKey: 'k', login: 'alice', password: 'pw' }),
        /del user 失败: 422 policy violation$/,
      );
      await ok('422 后本地凭据/账号保持原样', () => {
        assert.equal(mock.delRequests().length, 1);
        const st = isStillSeeded(root, 'usrMock01');
        assert.equal(st.creds, true);
        assert.equal(st.account, true);
      });
    } finally {
      await mock.close();
    }
  }

  // ================= 登录失败（口令错） =================
  {
    const mock = await startMockTinodeWs({ onLogin: () => ({ code: 401, text: 'authentication failed' }) });
    try {
      const root = join(tmp, 'badpw');
      seedUserRoot(root, { uid: 'usrMock01', login: 'alice', token: 'tokA', hostUri: mock.url });
      await rejects(
        'deleteAccount 口令错误 401：login 失败透传、不发 del、本地零改动',
        () =>
          deleteAccount({ userRoot: root, wsUrl: mock.url, apiKey: 'k', login: 'alice', password: 'wrong' }),
        /login 失败: 401 authentication failed$/,
      );
      await ok('口令错误时未发 del 且本地凭据/账号保持', () => {
        assert.equal(mock.delRequests().length, 0);
        const st = isStillSeeded(root, 'usrMock01');
        assert.equal(st.creds, true);
        assert.equal(st.account, true);
      });
    } finally {
      await mock.close();
    }
  }

  // ================= CLI =================
  {
    const mock = await startMockTinodeWs();
    try {
      // 非 TTY 直接拒绝确认
      const homeNT = join(tmp, 'cli-nontty');
      const mockNT = await startMockTinodeWs();
      try {
        process.env.HOME = homeNT;
        const root = knowhubHome();
        seedUserRoot(root, { uid: 'usrMock01', login: 'dave', token: 'tokD', hostUri: mockNT.url });
        await rejects(
          'CLI delete-account 非 TTY：拒绝二次确认（invalid_input）',
          () =>
            main(
              ['delete-account'],
              { KNOWHUB_API_KEY: 'k' },
              { input: new FakeInput(false), output: new FakeOutput() },
            ),
          /注销需交互二次确认/,
        );
        await ok('非 TTY 拒绝时不发任何 WS 请求、本地不变', () => {
          assert.equal(mockNT.requests.length, 0);
          const st = isStillSeeded(root, 'usrMock01');
          assert.equal(st.creds, true);
          assert.equal(st.account, true);
        });
      } finally {
        await mockNT.close();
      }

      // TTY 确认取消
      const homeC = join(tmp, 'cli-cancel');
      process.env.HOME = homeC;
      const rootC = knowhubHome();
      seedUserRoot(rootC, { uid: 'usrMock01', login: 'erin', token: 'tokE', hostUri: mock.url });
      {
        const input = new FakeInput(true);
        const out = new FakeOutput();
        const p = main(['delete-account'], { KNOWHUB_API_KEY: 'k' }, { input, output: out });
        await new Promise((r) => setImmediate(r));
        input.emit('data', Buffer.from('n\r'));
        await p;
        await ok('CLI delete-account TTY 确认取消：打印警告+已取消，零改动零请求', () => {
          assert.match(out.text, /即将注销账号：erin \(usrMock01\)/);
          assert.match(out.text, /不可逆/);
          assert.match(out.text, /已取消，未做任何改动/);
          assert.equal(mock.requests.length, 0);
          const st = isStillSeeded(rootC, 'usrMock01');
          assert.equal(st.creds, true);
          assert.equal(st.account, true);
        });
      }

      // TTY 确认 + 隐藏口令成功
      {
        const input = new FakeInput(true);
        const out = new FakeOutput();
        const p = main(['delete-account'], { KNOWHUB_API_KEY: 'cli-secret-key' }, { input, output: out });
        await new Promise((r) => setImmediate(r));
        input.emit('data', Buffer.from('y\r'));
        await new Promise((r) => setImmediate(r));
        input.emit('data', Buffer.from('pw-secret'));
        input.emit('data', Buffer.from('\r'));
        await p;
        await ok('CLI delete-account TTY：确认后隐藏口令提交，成功清理本地并打印已注销', () => {
          assert.ok(!out.text.includes('pw-secret'), '不回显口令');
          assert.ok(!out.text.includes('cli-secret-key'), '不打印 api_key');
          assert.match(out.text, /已注销账号：erin -> usrMock01/);
          const del = mock.delRequests()[0];
          assert.equal(del.what, 'user');
          assert.equal(del.hard, true);
          const st = isStillSeeded(rootC, 'usrMock01');
          assert.equal(st.creds, false);
          assert.equal(st.account, false);
        });
      }
    } finally {
      await mock.close();
    }
  }

  // ================= CLI 参数/凭据错误 =================
  {
    const homeP = join(tmp, 'cli-param');
    process.env.HOME = homeP;
    const rootP = knowhubHome();
    seedUserRoot(rootP, { uid: 'usrMock01', login: 'frank', token: 'tokF', hostUri: 'ws://127.0.0.1:1/v0/channels' });
    await rejects(
      'CLI delete-account --uid 空值 → invalid_params',
      () =>
        runDeleteAccount(['--uid', ''], { KNOWHUB_API_KEY: 'k' }, { input: new FakeInput(true), output: new FakeOutput() }),
      /invalid_params: --uid 不能为空/,
    );

    const homeNC = join(tmp, 'cli-nocreds');
    process.env.HOME = homeNC;
    const rootNC = knowhubHome();
    mkdirSync(rootNC, { recursive: true });
    const reg = new Registry(userPaths(rootNC).db);
    try {
      reg.addOrActivateAccount('usrNoCred');
    } finally {
      reg.close();
    }
    saveServerUrl(rootNC, 'ws://127.0.0.1:1/v0/channels');
    await rejects(
      'CLI delete-account 账号缺少凭据 login → not_found 且不联网',
      () =>
        runDeleteAccount([], { KNOWHUB_API_KEY: 'k' }, { input: new FakeInput(true), output: new FakeOutput() }),
      /缺少凭据/,
    );
  }
} finally {
  process.env.HOME = ORIGINAL_HOME;
  rmSync(tmp, { recursive: true, force: true });
}

assert.equal(process.env.HOME, ORIGINAL_HOME);
console.log(`\ndelete-account.smoke: ${n} checks passed`);
