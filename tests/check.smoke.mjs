// 配置自检冒烟（离线、HOME 隔离）：检查 api_key / im.credentials.json 的 serverUrl / 登录账号与凭据，
// 以及按结论输出的引导（配置服务器 / 登录 / 已就绪）与 CLI check 入口。
// 运行：cd knowhub && npm run build && node tests/check.smoke.mjs
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkConfig, renderCheck } from '../dist/check.js';
import { main } from '../dist/cli.js';
import {
  Registry,
  saveCredentials,
  saveServerUrl,
  userPaths,
} from '../dist/im/index.js';
import { knowhubHome, saveApiKey } from '../dist/paths.js';

let n = 0;
const ok = async (name, fn) => {
  await fn();
  n++;
  console.log(`  ok ${name}`);
};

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

const tmp = mkdtempSync(join(tmpdir(), 'knowhub-check-'));
const ORIGINAL_HOME = process.env.HOME;

const seed = (homeName, { apiKey, serverUrl, accounts = [] } = {}) => {
  process.env.HOME = join(tmp, homeName);
  const root = knowhubHome();
  mkdirSync(root, { recursive: true });
  if (apiKey !== undefined) saveApiKey(root, apiKey);
  if (serverUrl !== undefined) saveServerUrl(root, serverUrl);
  if (accounts.length > 0) {
    const paths = userPaths(root);
    const reg = new Registry(paths.db);
    try {
      for (const a of accounts) {
        reg.addOrActivateAccount(a.uid);
        if (a.creds !== undefined) saveCredentials(paths.credentials, a.uid, a.creds);
      }
    } finally {
      reg.close();
    }
  }
  return root;
};

try {
  await ok('空配置：结论需要配置服务器，引导配置 im.credentials.json 的 serverUrl 或 login --ws-url', () => {
    seed('empty');
    const result = checkConfig();
    assert.equal(result.action, 'configure_server');
    assert.equal(result.ok, false);
    assert.equal(result.items.serverUrl.ok, false);
    assert.equal(result.items.apiKey.ok, false);
    assert.equal(result.items.account.ok, false);
    const text = renderCheck(result);
    assert.match(text, /结论：需要配置服务器/);
    assert.match(text, /im\.credentials\.json/);
    assert.match(text, /serverUrl/);
    assert.match(text, /ws:\/\/host:port\/v0\/channels/);
    assert.match(text, /node dist\/cli\.js login --ws-url/);
    assert.match(text, /node dist\/cli\.js check/);
  });

  await ok('服务器地址非法（非 ws/wss）：结论需要配置服务器，明细标无效', () => {
    seed('bad-url', { serverUrl: 'http://127.0.0.1:6060/v0/channels' });
    const result = checkConfig();
    assert.equal(result.action, 'configure_server');
    assert.equal(result.items.serverUrl.ok, false);
    assert.match(result.items.serverUrl.detail, /无效/);
    assert.match(renderCheck(result), /协议须为 ws:\/\/ 或 wss:\/\//);
  });

  await ok('服务器地址已配置但无 api_key / 账号：结论需要登录，引导终端 login', () => {
    seed('server-only', { serverUrl: 'ws://127.0.0.1:6060/v0/channels' });
    const result = checkConfig();
    assert.equal(result.action, 'login');
    assert.equal(result.items.serverUrl.ok, true);
    assert.equal(result.items.apiKey.ok, false);
    assert.equal(result.items.account.ok, false);
    const text = renderCheck(result);
    assert.match(text, /结论：需要登录/);
    assert.match(text, /在终端运行：node dist\/cli\.js login/);
  });

  await ok('服务器地址 + api_key 但无账号：结论需要登录', () => {
    seed('no-account', {
      apiKey: 'api-key-secret',
      serverUrl: 'ws://127.0.0.1:6060/v0/channels',
    });
    const result = checkConfig();
    assert.equal(result.action, 'login');
    assert.equal(result.items.apiKey.ok, true);
    assert.equal(result.items.account.ok, false);
    assert.match(result.items.account.detail, /未登录/);
    assert.ok(!renderCheck(result).includes('api-key-secret'), '自检输出不打印 api_key');
  });

  await ok('有账号但缺凭据 / 凭据过期：结论需要登录', () => {
    seed('missing-creds', {
      apiKey: 'k',
      serverUrl: 'ws://127.0.0.1:6060/v0/channels',
      accounts: [{ uid: 'usrNoCred' }],
    });
    let result = checkConfig();
    assert.equal(result.action, 'login');
    assert.equal(result.items.account.ok, false);
    assert.match(result.items.account.detail, /缺少凭据/);

    seed('expired-creds', {
      apiKey: 'k',
      serverUrl: 'ws://127.0.0.1:6060/v0/channels',
      accounts: [
        {
          uid: 'usrOld',
          creds: { login: 'old', token: 'tok-old', expires: '2020-01-01' },
        },
      ],
    });
    result = checkConfig();
    assert.equal(result.action, 'login');
    assert.match(result.items.account.detail, /已过期/);
  });

  await ok('全部配置正常：结论配置正常，展示账号但不泄露 token', () => {
    seed('ready', {
      apiKey: 'api-key-secret',
      serverUrl: 'ws://127.0.0.1:6060/v0/channels',
      accounts: [
        {
          uid: 'usrGood',
          creds: { login: 'alice', token: 'token-secret', expires: '2030-01-01' },
        },
      ],
    });
    const result = checkConfig();
    assert.equal(result.action, 'ready');
    assert.equal(result.ok, true);
    assert.equal(result.items.account.uid, 'usrGood');
    assert.equal(result.items.account.login, 'alice');
    const text = renderCheck(result);
    assert.match(text, /结论：配置正常/);
    assert.match(text, /已登录 alice（usrGood）/);
    assert.ok(!text.includes('token-secret'), '自检输出不打印 token');
    assert.ok(!text.includes('api-key-secret'), '自检输出不打印 api_key');
  });

  await ok('CLI check（main 命令路由）输出自检结果', async () => {
    seed('cli-check', { serverUrl: 'ws://127.0.0.1:6060/v0/channels' });
    const out = new FakeOutput();
    await main(['check'], {}, { output: out });
    assert.match(out.text, /knowhub 配置自检/);
    assert.match(out.text, /结论：需要登录/);
  });
} catch (e) {
  console.error('unexpected', e);
  process.exitCode = 1;
} finally {
  process.env.HOME = ORIGINAL_HOME;
  rmSync(tmp, { recursive: true, force: true });
}

assert.equal(process.env.HOME, ORIGINAL_HOME);
console.log(`\ncheck.smoke: ${n} checks passed`);
