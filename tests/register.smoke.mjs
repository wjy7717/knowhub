// 注册功能冒烟（离线、HOME 隔离 + 本地 mock WS 服务器，不连真实 Tinode）：
// register() 报文与落盘/零落盘、CLI runRegister 交互与参数转发、错误透传。
// 运行：cd knowhub && npm run build && node tests/register.smoke.mjs
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Registry, loadCredentials, loadServerUrl, register, userPaths } from '../dist/im/index.js';
import { main, runRegister } from '../dist/cli.js';
import { knowhubHome, loadApiKey } from '../dist/paths.js';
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

const tmp = mkdtempSync(join(tmpdir(), 'knowhub-register-'));
const ORIGINAL_HOME = process.env.HOME;

try {
  // ================= register() 自校验 =================
  await ok('register 自校验 invalid_params（空 login/password、login 含 :、tags/defacs 形状），不落盘不联网', async () => {
    const root = join(tmp, 'vroot');
    const base = { userRoot: root, wsUrl: 'ws://127.0.0.1:1/v0/channels', apiKey: 'k' };
    await assert.rejects(() => register({ ...base, login: '', password: 'p' }), /invalid_params: login 必填/);
    await assert.rejects(() => register({ ...base, login: 'a:b', password: 'p' }), /invalid_params: login 不得含 ':'/);
    await assert.rejects(() => register({ ...base, login: 'a', password: '' }), /invalid_params: password 必填/);
    await assert.rejects(() => register({ ...base, login: 'a', password: 'p', tags: 'x' }), /invalid_params: tags/);
    await assert.rejects(() => register({ ...base, login: 'a', password: 'p', tags: ['ok', ''] }), /invalid_params: tags/);
    await assert.rejects(() => register({ ...base, login: 'a', password: 'p', defacs: 'x' }), /invalid_params: defacs 须为对象/);
    await assert.rejects(
      () => register({ ...base, login: 'a', password: 'p', defacs: { auth: 1 } }),
      /invalid_params: defacs\.auth 须为字符串/,
    );
    await assert.rejects(
      () => register({ ...base, login: 'a', password: 'p', defacs: { anon: 1 } }),
      /invalid_params: defacs\.anon 须为字符串/,
    );
    assert.equal(existsSync(root), false, '校验失败不创建任何文件');
  });

  // ================= register() 成功：默认（不带 tags/defacs） =================
  {
    const mock = await startMockTinodeWs();
    try {
      const root = join(tmp, 'ok1');
      const r = await register({
        userRoot: root,
        wsUrl: mock.url,
        apiKey: 'api-key-x',
        login: 'newbie',
        password: 'pw-secret',
      });
      await ok(
        'register 成功：{acc} user=new/scheme=basic/login=true/secret=b64(login:password)，未传 tags/defacs 无对应键',
        () => {
          assert.equal(r.uid, 'usrMock01');
          assert.equal(r.token, 'tok-mock-01');
          assert.equal(r.expires, '2030-01-01');
          const accs = mock.accRequests();
          assert.equal(accs.length, 1);
          const acc = accs[0];
          assert.match(String(acc.user), /^new/);
          assert.equal(acc.scheme, 'basic');
          assert.equal(acc.login, true);
          assert.equal(acc.secret, Buffer.from('newbie:pw-secret').toString('base64'));
          assert.equal('tags' in acc, false, '未传 tags 时报文不出现 tags');
          assert.equal('desc' in acc, false, '未传 defacs 时报文不出现 desc');
          assert.equal('cred' in acc, false);
        },
      );
      await ok('register 落盘：凭据 0600（im.credentials.json 含 serverUrl + token）+ accounts 行置 active', () => {
        const paths = userPaths(root);
        assert.equal(statSync(paths.credentials).mode & 0o777, 0o600);
        assert.deepEqual(loadCredentials(paths.credentials, 'usrMock01'), {
          login: 'newbie',
          token: 'tok-mock-01',
          expires: '2030-01-01',
        });
        assert.equal(loadServerUrl(root), mock.url);
        const raw = JSON.parse(readFileSync(paths.credentials, 'utf8'));
        assert.equal(raw.serverUrl, mock.url);
        assert.equal(raw.accounts.usrMock01.token, 'tok-mock-01');
        const reg = new Registry(paths.db);
        try {
          const a = reg.getActiveAccount();
          assert.equal(a?.uid, 'usrMock01');
        } finally {
          reg.close();
        }
      });
    } finally {
      await mock.close();
    }
  }

  // ================= register() 成功：带 tags/defacs =================
  {
    const mock = await startMockTinodeWs();
    try {
      const root = join(tmp, 'ok2');
      await register({
        userRoot: root,
        wsUrl: mock.url,
        apiKey: 'k',
        login: 'tagged',
        password: 'p2',
        tags: ['alice', 'dev'],
        defacs: { auth: 'JRWS', anon: 'N' },
      });
      await ok('register 传 tags/defacs：报文含 tags 与 desc.defacs', () => {
        const acc = mock.accRequests()[0];
        assert.deepEqual(acc.tags, ['alice', 'dev']);
        assert.deepEqual(acc.desc.defacs, { auth: 'JRWS', anon: 'N' });
      });
    } finally {
      await mock.close();
    }
  }

  // ================= register() 失败路径（零落盘） =================
  {
    const mock = await startMockTinodeWs({ onAcc: () => ({ code: 409, text: 'conflict' }) });
    try {
      const root = join(tmp, 'fail409');
      await rejects(
        'register 409 重名：透传 acc 失败: 409 conflict',
        () => register({ userRoot: root, wsUrl: mock.url, apiKey: 'k', login: 'dup', password: 'p' }),
        /acc 失败: 409 conflict$/,
      );
      await ok('409 失败后不创建凭据/账号库', () => {
        assert.equal(existsSync(userPaths(root).credentials), false);
        assert.equal(existsSync(userPaths(root).db), false);
      });
    } finally {
      await mock.close();
    }
  }
  {
    const mock = await startMockTinodeWs({ onAcc: () => ({ code: 300, text: 'verify required' }) });
    try {
      const root = join(tmp, 'fail300');
      await rejects(
        'register 300（要求补充验证）：非 200 视为失败',
        () => register({ userRoot: root, wsUrl: mock.url, apiKey: 'k', login: 'v', password: 'p' }),
        /acc 失败: 300 verify required$/,
      );
      await ok('300 失败后不创建凭据/账号库', () => {
        assert.equal(existsSync(userPaths(root).credentials), false);
        assert.equal(existsSync(userPaths(root).db), false);
      });
    } finally {
      await mock.close();
    }
  }
  {
    const mock = await startMockTinodeWs({ onAcc: () => ({ code: 200, params: { user: 'usrNoTok' } }) });
    try {
      const root = join(tmp, 'failtok');
      await rejects(
        'register 200 但无 token：acc 未返回 token',
        () => register({ userRoot: root, wsUrl: mock.url, apiKey: 'k', login: 'nt', password: 'p' }),
        /acc 未返回 token/,
      );
      await ok('无 token 失败后不创建凭据/账号库', () => {
        assert.equal(existsSync(userPaths(root).credentials), false);
        assert.equal(existsSync(userPaths(root).db), false);
      });
    } finally {
      await mock.close();
    }
  }

  // ================= CLI runRegister =================
  {
    const mock = await startMockTinodeWs();
    try {
      const home = join(tmp, 'clihome1');
      process.env.HOME = home;
      const out = new FakeOutput();
      await main(
        ['register'],
        {
          KNOWHUB_API_KEY: 'cli-key',
          TINODE_WS_URL: mock.url,
          TINODE_LOGIN: 'cli-user',
          TINODE_PASSWORD: 'cli-pass',
        },
        { input: new FakeInput(false), output: out },
      );
      await ok('CLI register（非 TTY env）：注册成功、写 config.json api_key + 凭据、不打印敏感值', () => {
        assert.match(out.text, /注册成功：cli-user -> usrMock01/);
        assert.ok(
          !out.text.includes('cli-pass') &&
            !out.text.includes('cli-key') &&
            !out.text.includes('tok-mock-01'),
        );
        const root = knowhubHome();
        assert.equal(loadApiKey(root), 'cli-key');
        assert.equal(loadServerUrl(root), mock.url);
        const paths = userPaths(root);
        assert.equal(loadCredentials(paths.credentials, 'usrMock01')?.login, 'cli-user');
        const reg = new Registry(paths.db);
        try {
          assert.equal(reg.getActiveAccount()?.uid, 'usrMock01');
        } finally {
          reg.close();
        }
      });

      const mock2 = await startMockTinodeWs();
      try {
        const home2 = join(tmp, 'clihome2');
        process.env.HOME = home2;
        const out2 = new FakeOutput();
        await runRegister(
          ['--ws-url', mock2.url, '--login', 'taguser', '--tag', 'a', '--tag', 'b'],
          { KNOWHUB_API_KEY: 'k', TINODE_PASSWORD: 'p' },
          { input: new FakeInput(false), output: out2 },
        );
        await ok('CLI register --tag 可重复并转发为 tags', () => {
          assert.deepEqual(mock2.accRequests()[0].tags, ['a', 'b']);
        });
      } finally {
        await mock2.close();
      }
    } finally {
      await mock.close();
    }
  }

  // ================= CLI 失败不落盘 =================
  {
    const mock = await startMockTinodeWs({ onAcc: () => ({ code: 409, text: 'conflict' }) });
    try {
      const home = join(tmp, 'clihome-fail');
      process.env.HOME = home;
      const out = new FakeOutput();
      await rejects(
        'CLI register 失败（409）透传错误',
        () =>
          main(
            ['register'],
            {
              KNOWHUB_API_KEY: 'should-not-save',
              TINODE_WS_URL: mock.url,
              TINODE_LOGIN: 'dupuser',
              TINODE_PASSWORD: 'p',
            },
            { input: new FakeInput(false), output: out },
          ),
        /acc 失败: 409 conflict$/,
      );
      await ok('CLI register 失败零落盘（无 config.json/凭据/账号库）', () => {
        const root = knowhubHome();
        assert.equal(existsSync(join(root, 'config.json')), false);
        assert.equal(existsSync(join(root, 'im.credentials.json')), false);
        assert.equal(existsSync(join(root, 'im.user.db')), false);
      });
    } finally {
      await mock.close();
    }
  }

  // ================= CLI TTY 隐藏口令 =================
  {
    const mock = await startMockTinodeWs();
    try {
      const home = join(tmp, 'clihome-tty');
      process.env.HOME = home;
      const input = new FakeInput(true);
      const out = new FakeOutput();
      const p = runRegister(
        ['--ws-url', mock.url, '--login', 'ttyuser'],
        { KNOWHUB_API_KEY: 'tty-key' },
        { input, output: out },
      );
      await new Promise((r) => setImmediate(r));
      input.emit('data', Buffer.from('tty-secret'));
      input.emit('data', Buffer.from('\r'));
      await p;
      await ok('CLI register TTY：口令隐藏输入不回显/不落明文，成功后落盘', () => {
        assert.ok(!out.text.includes('tty-secret'), '不回显口令');
        assert.match(out.text, /注册成功：ttyuser -> usrMock01/);
        const paths = userPaths(join(home, '.qwen', 'knowhub'));
        const c = loadCredentials(paths.credentials, 'usrMock01');
        assert.equal(c?.login, 'ttyuser');
        assert.equal(c?.token, 'tok-mock-01');
        assert.ok(!JSON.stringify(c).includes('tty-secret'));
      });
    } finally {
      await mock.close();
    }
  }

  // ================= CLI 参数/非 TTY 校验 =================
  {
    const home = join(tmp, 'clihome-nopw');
    process.env.HOME = home;
    const mock = await startMockTinodeWs();
    try {
      await rejects(
        'CLI register 非 TTY 无口令：invalid_input',
        () =>
          main(
            ['register'],
            { KNOWHUB_API_KEY: 'k', TINODE_WS_URL: mock.url, TINODE_LOGIN: 'u' },
            { input: new FakeInput(false), output: new FakeOutput() },
          ),
        /invalid_input/,
      );
      await ok('非 TTY 无口令时不发任何 WS 请求', () => {
        assert.equal(mock.requests.length, 0);
      });
    } finally {
      await mock.close();
    }
    await rejects(
      'CLI register --tag 缺值 → invalid_params',
      () =>
        runRegister(
          ['--tag'],
          { KNOWHUB_API_KEY: 'k', TINODE_WS_URL: 'ws://127.0.0.1:1/v0/channels', TINODE_LOGIN: 'u', TINODE_PASSWORD: 'p' },
          { input: new FakeInput(false), output: new FakeOutput() },
        ),
      /invalid_params: --tag 缺少值/,
    );
  }
} finally {
  process.env.HOME = ORIGINAL_HOME;
  rmSync(tmp, { recursive: true, force: true });
}

assert.equal(process.env.HOME, ORIGINAL_HOME);
console.log(`\nregister.smoke: ${n} checks passed`);
