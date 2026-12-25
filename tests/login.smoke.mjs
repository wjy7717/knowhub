// 登录纯 TS 导引程序冒烟（离线 mock WS）：服务器 IP+端口拼完整地址、端口默认 6060、
// 用户名/密码导引、401 时询问是否注册（同意注册/拒绝/409 已存在）、独立 dist/login.js 入口。
// 运行：cd knowhub && npm run build && node tests/login.smoke.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildServerUrl, runLogin } from '../dist/cli.js';
import { loadCredentials, loadServerUrl, saveServerUrl, userPaths } from '../dist/im/index.js';
import { builtinApiKey, knowhubHome, loadApiKey, saveApiKey } from '../dist/paths.js';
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

const waitFor = async (fn, label = 'condition', ms = 5000) => {
  const start = Date.now();
  while (!fn()) {
    if (Date.now() - start > ms) throw new Error(`waitFor 超时：${label}`);
    await new Promise((r) => setTimeout(r, 5));
  }
};

const answerPrompt = async (input, output, re, text) => {
  await waitFor(() => re.test(output.text), `prompt ${re}`);
  input.emit('data', Buffer.from(text));
  await new Promise((r) => setImmediate(r));
};

const tmp = mkdtempSync(join(tmpdir(), 'knowhub-login-'));
const ORIGINAL_HOME = process.env.HOME;

try {
  await ok('buildServerUrl：IP + 端口拼成 ws://host:port/v0/channels；非法 IP/端口拒绝', () => {
    assert.equal(buildServerUrl('192.0.2.10', '6060'), 'ws://192.0.2.10:6060/v0/channels');
    assert.equal(buildServerUrl('127.0.0.1', '6061'), 'ws://127.0.0.1:6061/v0/channels');
    assert.equal(buildServerUrl('::1', '6060'), 'ws://[::1]:6060/v0/channels');
    assert.throws(() => buildServerUrl('', '6060'), /服务器 IP 不能为空/);
    assert.throws(() => buildServerUrl('ws://bad', '6060'), /服务器 IP 非法/);
    assert.throws(() => buildServerUrl('127.0.0.1:6060', '6060'), /服务器 IP 非法/);
    assert.throws(() => buildServerUrl('127.0.0.1', 'abc'), /服务器端口须为 1-65535/);
    assert.throws(() => buildServerUrl('127.0.0.1', '70000'), /服务器端口须为 1-65535/);
  });

  await ok('导引登录成功：依次询问服务器 IP、端口 [6060]、用户名、密码，拼完整地址并落盘', async () => {
    const mock = await startMockTinodeWs();
    try {
      process.env.HOME = join(tmp, 'login-ok');
      const home = knowhubHome();
      const input = new FakeInput(true);
      const output = new FakeOutput();
      const p = runLogin([], { KNOWHUB_API_KEY: 'k-login' }, { input, output });
      await answerPrompt(input, output, /服务器 IP: /, '127.0.0.1\r');
      await answerPrompt(input, output, /服务器端口 \[6060\]: /, `${mock.port}\r`);
      await answerPrompt(input, output, /用户名: /, 'alice\r');
      await answerPrompt(input, output, /密码: /, 'pw-secret\r');
      await p;

      assert.match(output.text, /服务器端口 \[6060\]: /, '默认端口提示 6060');
      assert.match(output.text, /Ctrl\+F/, '提示 Ctrl+F 切换焦点');
      assert.match(output.text, /node dist\/login\.js/, '提示独立运行方式');
      assert.match(output.text, /登录成功：alice -> usrMock01/);
      assert.ok(!output.text.includes('pw-secret'), '不打印密码');
      assert.ok(!output.text.includes('k-login'), '不打印 api_key');
      assert.equal(loadServerUrl(home), mock.url, 'IP+端口拼接的完整地址写入 im.credentials.json');
      const paths = userPaths(home);
      const creds = loadCredentials(paths.credentials, 'usrMock01');
      assert.equal(creds?.login, 'alice');
      assert.equal(creds?.token, 'tok-mock-01');
      assert.equal(loadApiKey(home), 'k-login', '登录成功才落盘 api_key');
      const loginReq = mock.requests.find((x) => x.login);
      assert.equal(loginReq.login.secret, Buffer.from('alice:pw-secret').toString('base64'));
    } finally {
      await mock.close();
    }
  });

  await ok('未配置 config/env 时使用编译时内置 API key：登录成功且不写 config.json', async () => {
    const mock = await startMockTinodeWs();
    try {
      process.env.HOME = join(tmp, 'login-builtin');
      const home = knowhubHome();
      const input = new FakeInput(true);
      const output = new FakeOutput();
      const p = runLogin([], {}, { input, output });
      await answerPrompt(input, output, /服务器 IP: /, '127.0.0.1\r');
      await answerPrompt(input, output, /服务器端口 \[6060\]: /, `${mock.port}\r`);
      await answerPrompt(input, output, /用户名: /, 'alice\r');
      await answerPrompt(input, output, /密码: /, 'pw\r');
      await p;

      const builtin = builtinApiKey();
      assert.ok(builtin, 'dist 内应已注入编译时 API key');
      assert.match(output.text, /登录成功：alice -> usrMock01/);
      assert.ok(!output.text.includes(builtin), '不打印内置 API key');
      assert.equal(loadApiKey(home), null, '内置 key 不写入 config.json');
      assert.equal(loadServerUrl(home), mock.url);
      assert.equal(loadCredentials(userPaths(home).credentials, 'usrMock01')?.login, 'alice');
    } finally {
      await mock.close();
    }
  });

  await ok('已配置服务器地址先询问是否修改：答否跳过 IP/端口，直接进入用户名/密码', async () => {
    const mock = await startMockTinodeWs();
    try {
      process.env.HOME = join(tmp, 'login-keep-server');
      const home = knowhubHome();
      saveApiKey(home, 'k-existing');
      saveServerUrl(home, mock.url);
      const input = new FakeInput(true);
      const output = new FakeOutput();
      const p = runLogin([], {}, { input, output });
      await answerPrompt(input, output, /是否需要修改服务器 IP\/端口/, '否\r');
      await answerPrompt(input, output, /用户名: /, 'bob\r');
      await answerPrompt(input, output, /密码: /, 'pw\r');
      await p;

      assert.ok(output.text.includes(mock.url), '提示中展示含端口的完整 URL');
      assert.match(output.text, /登录成功：bob -> usrMock01/);
      assert.ok(!/服务器端口 \[6060\]: /.test(output.text), '答否时不询问端口');
      assert.equal(loadServerUrl(home), mock.url, '沿用原 serverUrl');
      assert.equal(loadCredentials(userPaths(home).credentials, 'usrMock01')?.login, 'bob');
      assert.equal(loadApiKey(home), 'k-existing');
    } finally {
      await mock.close();
    }
  });

  await ok('已配置服务器地址答 y 时修改：显示旧 IP/端口为默认值并拼新地址', async () => {
    const mock = await startMockTinodeWs();
    try {
      process.env.HOME = join(tmp, 'login-change-server');
      const home = knowhubHome();
      saveApiKey(home, 'k-change');
      saveServerUrl(home, 'ws://192.0.2.10:6061/v0/channels');
      const input = new FakeInput(true);
      const output = new FakeOutput();
      const p = runLogin([], {}, { input, output });
      await answerPrompt(input, output, /是否需要修改服务器 IP\/端口/, 'y\r');
      await answerPrompt(input, output, /服务器 IP \[192\.0\.2\.10\]: /, '127.0.0.1\r');
      await answerPrompt(input, output, /服务器端口 \[6061\]: /, `${mock.port}\r`);
      await answerPrompt(input, output, /用户名: /, 'carol\r');
      await answerPrompt(input, output, /密码: /, 'pw2\r');
      await p;

      assert.match(output.text, /登录成功：carol -> usrMock01/);
      assert.equal(loadServerUrl(home), mock.url, '按新 IP/端口拼地址并落盘');
      assert.equal(
        loadCredentials(userPaths(home).credentials, 'usrMock01')?.login,
        'carol',
      );
    } finally {
      await mock.close();
    }
  });

  await ok('登录 401 且账号不存在：询问是否注册，答 y 调 register 成功并落盘', async () => {
    const mock = await startMockTinodeWs({
      onLogin: () => ({ code: 401, text: 'authentication failed' }),
    });
    try {
      process.env.HOME = join(tmp, 'login-register');
      const home = knowhubHome();
      const input = new FakeInput(true);
      const output = new FakeOutput();
      const p = runLogin([], { KNOWHUB_API_KEY: 'k-reg' }, { input, output });
      await answerPrompt(input, output, /服务器 IP: /, '127.0.0.1\r');
      await answerPrompt(input, output, /服务器端口 \[6060\]: /, `${mock.port}\r`);
      await answerPrompt(input, output, /用户名: /, 'newuser\r');
      await answerPrompt(input, output, /密码: /, 'pw-secret\r');
      await waitFor(() => /是否注册该账号/.test(output.text), '注册确认提示');
      assert.match(output.text, /登录失败：账号不存在或密码错误/);
      input.emit('data', Buffer.from('y\r'));
      await p;

      assert.match(output.text, /注册成功：newuser -> usrMock01/);
      assert.ok(!output.text.includes('pw-secret'), '不打印密码');
      const acc = mock.accRequests();
      assert.equal(acc.length, 1);
      assert.equal(acc[0].user, 'new');
      assert.equal(acc[0].login, true);
      assert.equal(acc[0].secret, Buffer.from('newuser:pw-secret').toString('base64'));
      assert.equal(loadServerUrl(home), mock.url);
      assert.equal(loadCredentials(userPaths(home).credentials, 'usrMock01')?.token, 'tok-mock-01');
      assert.equal(loadApiKey(home), 'k-reg');
    } finally {
      await mock.close();
    }
  });

  await ok('登录 401 询问注册默认不注册（回车）：重新输入用户名/密码，用户名直接回车结束并保留登录错误', async () => {
    const mock = await startMockTinodeWs({
      onLogin: () => ({ code: 401, text: 'authentication failed' }),
    });
    try {
      process.env.HOME = join(tmp, 'login-decline');
      const home = knowhubHome();
      const input = new FakeInput(true);
      const output = new FakeOutput();
      const p = runLogin([], { KNOWHUB_API_KEY: 'k-decline' }, { input, output });
      await answerPrompt(input, output, /服务器 IP: /, '127.0.0.1\r');
      await answerPrompt(input, output, /服务器端口 \[6060\]: /, `${mock.port}\r`);
      await answerPrompt(input, output, /用户名: /, 'nobody\r');
      await answerPrompt(input, output, /密码: /, 'pw-secret\r');
      await waitFor(() => /是否注册该账号/.test(output.text), '注册确认提示');
      assert.match(output.text, /默认不注册/);
      const mark = output.text.length;
      input.emit('data', Buffer.from('\r'));
      await waitFor(() => /用户名: /.test(output.text.slice(mark)), '重新询问用户名');
      input.emit('data', Buffer.from('\r'));
      await assert.rejects(p, /login 失败: 401 authentication failed/);

      assert.equal(mock.accRequests().length, 0);
      assert.ok(!/服务器 IP: /.test(output.text.slice(mark)), '重试不重新询问服务器配置');
      assert.equal(existsSync(userPaths(home).credentials), false);
      assert.equal(existsSync(userPaths(home).db), false);
      assert.equal(loadApiKey(home), null);
    } finally {
      await mock.close();
    }
  });

  await ok('登录 401 不注册后重新输入正确用户名/密码：登录成功且不重复询问服务器配置', async () => {
    const goodSecret = Buffer.from('alice:good-pw').toString('base64');
    const mock = await startMockTinodeWs({
      onLogin: (l) =>
        l.secret === goodSecret
          ? {
              code: 200,
              text: 'ok',
              params: { user: 'usrMock01', token: 'tok-mock-01', expires: '2030-01-01' },
            }
          : { code: 401, text: 'authentication failed' },
    });
    try {
      process.env.HOME = join(tmp, 'login-retry');
      const home = knowhubHome();
      const input = new FakeInput(true);
      const output = new FakeOutput();
      const p = runLogin([], { KNOWHUB_API_KEY: 'k-retry' }, { input, output });
      await answerPrompt(input, output, /服务器 IP: /, '127.0.0.1\r');
      await answerPrompt(input, output, /服务器端口 \[6060\]: /, `${mock.port}\r`);
      await answerPrompt(input, output, /用户名: /, 'alice\r');
      await answerPrompt(input, output, /密码: /, 'wrong-pw\r');
      await waitFor(() => /是否注册该账号/.test(output.text), '注册确认提示');
      const mark = output.text.length;
      input.emit('data', Buffer.from('\r'));
      await waitFor(() => /用户名: /.test(output.text.slice(mark)), '重新询问用户名');
      input.emit('data', Buffer.from('alice\r'));
      await waitFor(() => /密码: /.test(output.text.slice(mark)), '重新询问密码');
      input.emit('data', Buffer.from('good-pw\r'));
      await p;

      assert.match(output.text.slice(mark), /登录成功：alice -> usrMock01/);
      assert.ok(!/服务器 IP: /.test(output.text.slice(mark)), '不重新询问服务器配置');
      assert.equal(mock.requests.filter((r) => r.login).length, 2, '共两次登录尝试');
      assert.equal(loadServerUrl(home), mock.url);
      assert.equal(loadCredentials(userPaths(home).credentials, 'usrMock01')?.token, 'tok-mock-01');
      assert.equal(loadApiKey(home), 'k-retry');
    } finally {
      await mock.close();
    }
  });

  await ok('登录 401 询问注册答 y 但账号已存在（409）：提示账号已存在并回到重新输入，不落盘', async () => {
    const mock = await startMockTinodeWs({
      onLogin: () => ({ code: 401, text: 'authentication failed' }),
      onAcc: () => ({ code: 409, text: 'duplicate credential' }),
    });
    try {
      process.env.HOME = join(tmp, 'login-dup');
      const home = knowhubHome();
      const input = new FakeInput(true);
      const output = new FakeOutput();
      const p = runLogin([], { KNOWHUB_API_KEY: 'k-dup' }, { input, output });
      await answerPrompt(input, output, /服务器 IP: /, '127.0.0.1\r');
      await answerPrompt(input, output, /服务器端口 \[6060\]: /, `${mock.port}\r`);
      await answerPrompt(input, output, /用户名: /, 'exists\r');
      await answerPrompt(input, output, /密码: /, 'wrong-pw\r');
      await waitFor(() => /是否注册该账号/.test(output.text), '注册确认提示');
      const mark = output.text.length;
      input.emit('data', Buffer.from('y\r'));
      await waitFor(() => /账号已存在，注册未完成/.test(output.text.slice(mark)), '409 提示');
      await waitFor(() => /用户名: /.test(output.text.slice(mark)), '重新询问用户名');
      input.emit('data', Buffer.from('\r'));
      await assert.rejects(p, /login 失败: 401 authentication failed/);

      assert.equal(mock.accRequests().length, 1);
      assert.ok(!/服务器 IP: /.test(output.text.slice(mark)), '不重新询问服务器配置');
      assert.equal(existsSync(userPaths(home).credentials), false);
      assert.equal(existsSync(userPaths(home).db), false);
      assert.equal(loadApiKey(home), null);
    } finally {
      await mock.close();
    }
  });

  await ok('导引非法端口：invalid_params，不触网', async () => {
    const mock = await startMockTinodeWs();
    try {
      process.env.HOME = join(tmp, 'login-badport');
      const input = new FakeInput(true);
      const output = new FakeOutput();
      const outcome = runLogin([], { KNOWHUB_API_KEY: 'k-bad' }, { input, output }).then(
        () => null,
        (e) => e,
      );
      await answerPrompt(input, output, /服务器 IP: /, '127.0.0.1\r');
      await answerPrompt(input, output, /服务器端口 \[6060\]: /, 'abc\r');
      const err = await outcome;
      assert.ok(err instanceof Error);
      assert.match(err.message, /invalid_params: 服务器端口须为 1-65535/);
      assert.equal(mock.requests.length, 0);
    } finally {
      await mock.close();
    }
  });

  await ok('独立入口 node dist/login.js 可运行（参数错误时非零退出）', () => {
    const entry = fileURLToPath(new URL('../dist/login.js', import.meta.url));
    const r = spawnSync(process.execPath, [entry, '--ws-url'], {
      env: { ...process.env, HOME: join(tmp, 'login-entry'), KNOWHUB_API_KEY: 'k-entry' },
      encoding: 'utf8',
    });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /invalid_params: --ws-url 缺少值/);
  });
} catch (e) {
  console.error('unexpected', e);
  process.exitCode = 1;
} finally {
  process.env.HOME = ORIGINAL_HOME;
  rmSync(tmp, { recursive: true, force: true });
}

assert.equal(process.env.HOME, ORIGINAL_HOME);
console.log(`\nlogin.smoke: ${n} checks passed`);
