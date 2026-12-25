// 真机注销账号用例（真实 Tinode 服务端）：register 临时账号 → deleteAccount 自删
// → 本地凭据/账号行已清 → 该账号 basic 登录失败（401）。成功时不在服务端遗留账号。
// 运行：node tests/delete-account.e2e.mjs（凭据/api_key 播种同 setup.mjs；需要可达 Tinode）。
// 失败/服务端拒删时可能留下 delacct* 账号（删除需服务端 root）。

import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connect } from 'node:net';
import {
  Registry,
  deleteAccount,
  loadCredentials,
  login,
  register,
  userPaths,
} from '../dist/im/index.js';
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

const base = mkdtempSync(join(tmpdir(), 'knowhub-delete-e2e-'));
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
      `BLOCKED delete-account-e2e: 播种 api_key 失败：${e instanceof Error ? e.message : String(e)}`,
    );
    process.exit(1);
  }
  try {
    await probeServer(wsUrl);
  } catch (e) {
    console.log(
      `BLOCKED delete-account-e2e: 真实 Tinode 服务端不可达（${wsUrl}）：${e instanceof Error ? e.message : String(e)}`,
    );
    process.exit(1);
  }

  const apiKey = JSON.parse(readFileSync(join(seeded.knowhubDir, 'config.json'), 'utf8')).api_key;
  const userRoot = seeded.knowhubDir;
  const accountLogin = `delacct${Date.now()}${randomBytes(2).toString('hex')}`;
  const password = `pw${randomBytes(8).toString('hex')}`;
  let uid = null;

  try {
    const reg = await register({ userRoot, wsUrl, apiKey, login: accountLogin, password });
    uid = reg.uid;
    createdLogin = accountLogin;

    try {
      const del = await deleteAccount({ userRoot, wsUrl, apiKey, login: accountLogin, password, uid });
      if (del.uid !== uid) throw new Error(`deleteAccount 返回 uid 不一致：${del.uid} != ${uid}`);
      pass('DEL1', `deleteAccount 成功：${accountLogin} -> ${uid}`);
      createdLogin = null; // 服务端已删，无需提示遗留
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (/422|policy violation/.test(msg)) {
        console.log(
          `BLOCKED delete-account-e2e: 服务端禁止自助删号（${msg}；可能配置了 permanent_accounts）`,
        );
        process.exit(1);
      }
      throw e;
    }

    const paths = userPaths(userRoot);
    if (loadCredentials(paths.credentials, uid) !== null) throw new Error('本地凭据未清理');
    const rg = new Registry(paths.db);
    try {
      if (rg.getAccount(uid) !== null || rg.getActiveAccount() !== null) {
        throw new Error('本地 accounts 行未清理');
      }
    } finally {
      rg.close();
    }
    pass('DEL2', '本地凭据与 accounts 行已清理');

    let loginErr = '';
    try {
      await login({ userRoot, wsUrl, apiKey, login: accountLogin, password });
    } catch (e) {
      loginErr = e instanceof Error ? e.message : String(e);
    }
    if (!loginErr) throw new Error('已注销账号仍能 basic 登录（服务端未删除？）');
    if (!/^login 失败: /.test(loginErr)) throw new Error(`注销后登录错误非预期：${loginErr}`);
    pass('DEL3', `已注销账号无法再登录：${loginErr}`);
  } catch (e) {
    fail('DEL', `注销流程失败：${e instanceof Error ? e.message : String(e)}`);
  }
} finally {
  if (createdLogin) {
    console.log(
      `\n提示：服务端可能留下了测试账号 ${createdLogin}（删除需服务端 root，脚本不自动清理）。`,
    );
  }
  rmSync(base, { recursive: true, force: true });
}

console.log(`\ndelete-account.e2e: ${failed === 0 ? 'passed' : `${failed} failed`}`);
process.exit(failed === 0 ? 0 : 1);
