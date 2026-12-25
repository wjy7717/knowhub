// 真机注册用例（真实 Tinode 服务端）：{acc} 建号 + 立即登录 → basic 重登同 uid → token 会话可用
// → 同名重注册被拒且零落盘。
// 运行：node tests/register.e2e.mjs（凭据/api_key 播种同 setup.mjs；需要可达 Tinode）。
// 注意副作用：会在服务端留下随机 regtest* 测试账号（删除需服务端 root，不自动清理）。
// 服务端不可达时打印 BLOCKED 并以非零码退出，不伪造结果。

import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connect } from 'node:net';
import { AgentApp, loadCredentials, login, register, userPaths } from '../dist/im/index.js';
import { DEFAULT_WS_URL, seedConfigOnly } from './setup.mjs';

const wsUrl = process.env.TINODE_WS_URL?.trim() || DEFAULT_WS_URL;

function probeServer(url, timeoutMs = 5000) {
  return new Promise((res, rej) => {
    let u;
    try {
      u = new URL(url);
    } catch {
      rej(new Error(`ws 地址非法: ${url}`));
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

const base = mkdtempSync(join(tmpdir(), 'knowhub-register-e2e-'));
let failed = 0;
let createdLogin = null;
const pass = (id, msg) => console.log(`PASS ${id} ${msg}`);
const fail = (id, msg) => {
  failed++;
  console.log(`FAIL ${id} ${msg}`);
};

try {
  let seeded;
  try {
    seeded = seedConfigOnly(base);
  } catch (e) {
    console.log(
      `BLOCKED register-e2e: 播种 api_key 失败：${e instanceof Error ? e.message : String(e)}`,
    );
    process.exit(1);
  }
  try {
    await probeServer(wsUrl);
  } catch (e) {
    console.log(
      `BLOCKED register-e2e: 真实 Tinode 服务端不可达（${wsUrl}）：${e instanceof Error ? e.message : String(e)}`,
    );
    process.exit(1);
  }

  const apiKey = JSON.parse(readFileSync(join(seeded.knowhubDir, 'config.json'), 'utf8')).api_key;
  // 服务端 basic 登录名约束：字母/数字/./_（不含 '-'），2–32 字符；口令至少 6 位。
  const accountLogin = `regtest${Date.now()}${randomBytes(2).toString('hex')}`;
  const password = `pw${randomBytes(8).toString('hex')}`;
  const userA = seeded.knowhubDir;
  const userB = join(base, 'userB');
  const userC = join(base, 'userC');
  let uid = null;

  try {
    const r = await register({ userRoot: userA, wsUrl, apiKey, login: accountLogin, password });
    uid = r.uid;
    createdLogin = accountLogin;
    if (typeof r.uid !== 'string' || !r.uid.startsWith('usr')) {
      throw new Error(`register 返回非法 uid: ${JSON.stringify(r.uid)}`);
    }
    if (typeof r.token !== 'string' || r.token.length === 0) {
      throw new Error('register 未返回 token');
    }
    const creds = loadCredentials(userPaths(userA).credentials, r.uid);
    if (!creds || creds.login !== accountLogin || creds.token !== r.token) {
      throw new Error('register 后凭据未正确落盘');
    }
    if (JSON.stringify(creds).includes(password)) throw new Error('凭据不得含明文口令');
    pass('REG1', `register 建号成功：${accountLogin} -> ${r.uid}（凭据已落盘）`);

    const again = await login({ userRoot: userB, wsUrl, apiKey, login: accountLogin, password });
    if (again.uid !== r.uid) {
      throw new Error(`basic 重登 uid 不一致：${again.uid} != ${r.uid}`);
    }
    pass('REG2', `新账号 basic 重登成功：${again.uid}`);

    const app = new AgentApp({ userRoot: userA, projectRoot: null, apiKey });
    try {
      await app.start();
      if (app.userId !== r.uid) throw new Error(`token 会话 userId 不一致：${app.userId} != ${r.uid}`);
      pass('REG3', `token 会话可用：${r.uid}`);
    } finally {
      app.close();
    }

    let dupMessage = '';
    try {
      await register({ userRoot: userC, wsUrl, apiKey, login: accountLogin, password });
    } catch (e) {
      dupMessage = e instanceof Error ? e.message : String(e);
    }
    if (!/^acc 失败: \d+/.test(dupMessage)) {
      throw new Error(`同名重注册应被服务端拒绝并透传，实际：${dupMessage || '（未抛错）'}`);
    }
    if (existsSync(userC)) throw new Error('重名失败不得落盘');
    pass('REG4', `同名重注册被拒且零落盘：${dupMessage}`);
  } catch (e) {
    fail('REG', `注册流程失败：${e instanceof Error ? e.message : String(e)}`);
  }
} finally {
  if (createdLogin) {
    console.log(
      `\n提示：服务端已留下测试账号 ${createdLogin}（删除需服务端 root，脚本不自动清理）。`,
    );
  }
  rmSync(base, { recursive: true, force: true });
}

console.log(`\nregister.e2e: ${failed === 0 ? 'passed' : `${failed} failed`}`);
process.exit(failed === 0 ? 0 : 1);
