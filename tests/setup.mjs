// 真机 e2e 前置：把真实账号的 api_key / token 只读播种到「隔离 HOME」，绝不打印任何密钥。
//
// 用法（模块）：
//   import { seedHome, seedConfigOnly, setActiveAccount } from './setup.mjs';
//   const seeded = await seedHome(tempHome, { sourceHome: REAL_HOME });
// 用法（CLI）：
//   node tests/setup.mjs <targetHome>
//
// 来源优先级（sourceHome 默认 env KNOWHUB_E2E_SOURCE_HOME 或当前 ~）：
//   api_key : TINODE_API_KEY_SALT（现场重算，同 agent-tinode tests）> KNOWHUB_API_KEY
//             > <sourceHome>/.qwen/agent-im/config.json 的 api_key
//   账号 qwen  : TINODE_PASSWORD（现场 agent-tinode login() 走真机 basic 登录取 token）
//                > TINODE_TOKEN + TINODE_UID > 只读复用既有凭据（credentials/<uid>.json 或 im.credentials.json）
//   账号 qwen2 : TINODE_PASSWORD3 > TINODE_TOKEN3 + TINODE_UID3 > 只读复用既有凭据
//   服务器地址 : TINODE_WS_URL > 默认 ws://127.0.0.1:6060/v0/channels
//
// 播种目标（knowhub 用户级根 = <home>/.qwen/knowhub）：
//   config.json         api_key（saveApiKey，0600）
//   im.credentials.json token（saveCredentials，0600；只存 token，不落口令）
//   im.user.db          accounts 行（addOrActivateAccount + setAccountHost；qwen 置 active）
// 绝不触碰真实 ~/.qwen/knowhub 或真实项目目录；seedHome 首行即拒绝把 targetHome 指向真实 home。

import { createHmac } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  Registry,
  credentialLogins,
  loadCredentials,
  login,
  saveCredentials,
  userPaths,
} from '../dist/im/index.js';
import { saveApiKey } from '../dist/paths.js';

export const DEFAULT_WS_URL = 'ws://127.0.0.1:6060/v0/channels';

const ACCOUNT_SPECS = [
  {
    key: 'primary',
    loginEnv: 'TINODE_LOGIN',
    loginDefault: 'qwen',
    passwordEnv: 'TINODE_PASSWORD',
    tokenEnv: 'TINODE_TOKEN',
    uidEnv: 'TINODE_UID',
  },
  {
    key: 'second',
    loginEnv: 'TINODE_LOGIN3',
    loginDefault: 'qwen2',
    passwordEnv: 'TINODE_PASSWORD3',
    tokenEnv: 'TINODE_TOKEN3',
    uidEnv: 'TINODE_UID3',
  },
];

function sourceRoots(opts = {}) {
  const sourceHome = resolve(opts.sourceHome ?? process.env.KNOWHUB_E2E_SOURCE_HOME ?? homedir());
  const sourceAgentImRoot = resolve(
    opts.sourceAgentImRoot ?? join(sourceHome, '.qwen', 'agent-im'),
  );
  return { sourceHome, sourceAgentImRoot };
}

/** 由服务端 salt 现场重算 api_key（与 agent-tinode tests/integration/accounts.mjs 一致；不落盘）。 */
function apiKeyFromSalt(saltB64) {
  const salt = Buffer.from(saltB64, 'base64');
  const h = Buffer.alloc(8);
  h.writeUInt8(1, 0);
  h.writeUInt32LE(0, 1);
  h.writeUInt16LE(1, 5);
  h.writeUInt8(0, 7);
  return Buffer.concat([h, createHmac('md5', salt).update(h).digest()]).toString('base64url');
}

/** 部署级 api_key（不打印值）；缺失时抛出可操作报错。 */
function readSourceApiKey(sourceAgentImRoot) {
  const salt = process.env.TINODE_API_KEY_SALT;
  if (salt && salt.trim() !== '') return apiKeyFromSalt(salt);
  const envKey = process.env.KNOWHUB_API_KEY;
  if (envKey && envKey.trim() !== '') return envKey.trim();
  try {
    const cfg = JSON.parse(readFileSync(join(sourceAgentImRoot, 'config.json'), 'utf8'));
    if (cfg && typeof cfg.api_key === 'string' && cfg.api_key.trim() !== '') return cfg.api_key;
  } catch {
    /* 缺失/损坏：落到统一报错 */
  }
  throw new Error(
    `缺少 api_key：请设置 TINODE_API_KEY_SALT（或 KNOWHUB_API_KEY），或保留 ${sourceAgentImRoot}/config.json 里的 api_key`,
  );
}

/** 只读复用既有凭据：① 旧布局 credentials/<uid>.json ② 新布局 im.credentials.json；按 login 匹配。 */
function findExistingCredentials(sourceAgentImRoot, loginName) {
  const legacyDir = join(sourceAgentImRoot, 'credentials');
  if (existsSync(legacyDir)) {
    for (const f of readdirSync(legacyDir)) {
      if (!f.endsWith('.json')) continue;
      const uid = f.slice(0, -'.json'.length);
      try {
        const c = JSON.parse(readFileSync(join(legacyDir, f), 'utf8'));
        if (c && c.login === loginName && typeof c.token === 'string' && c.token) {
          return { uid, token: c.token, expires: c.expires };
        }
      } catch {
        /* 跳过损坏文件 */
      }
    }
  }
  const paths = userPaths(sourceAgentImRoot);
  if (existsSync(paths.credentials)) {
    const logins = credentialLogins(paths.credentials);
    for (const [uid, l] of Object.entries(logins)) {
      if (l !== loginName) continue;
      const c = loadCredentials(paths.credentials, uid);
      if (c?.token) return { uid, token: c.token, expires: c.expires };
    }
  }
  return null;
}

/** 解析两账号来源（只解析，不落盘、不联网；password 路径在 seed 时才联网登录）。 */
function resolveAccounts(sourceAgentImRoot) {
  return ACCOUNT_SPECS.map((spec) => {
    const loginName = (process.env[spec.loginEnv] ?? spec.loginDefault).trim();
    const password = process.env[spec.passwordEnv];
    if (password !== undefined && password !== '') {
      return { key: spec.key, login: loginName, password, source: 'login' };
    }
    const token = process.env[spec.tokenEnv];
    const uid = process.env[spec.uidEnv];
    if (token && uid) {
      return { key: spec.key, login: loginName, uid, token, source: 'env-token' };
    }
    const existing = findExistingCredentials(sourceAgentImRoot, loginName);
    if (existing) {
      return {
        key: spec.key,
        login: loginName,
        uid: existing.uid,
        token: existing.token,
        expires: existing.expires,
        source: 'existing',
      };
    }
    throw new Error(
      `账号 ${loginName} 无可用凭据：请设置 ${spec.passwordEnv}（现场登录）或 ${spec.tokenEnv}+${spec.uidEnv}，` +
        `或保留既有凭据文件（credentials/<uid>.json 或 im.credentials.json）`,
    );
  });
}

function guardTargetHome(target, sourceHome) {
  const resolved = resolve(target);
  // 同时拦截「继承的 $HOME」与被测进程改 HOME 后 os.homedir() 指向的系统真实 home（读 passwd）
  const realSystemHome = resolve(userInfo().homedir);
  if (resolved === sourceHome || resolved === realSystemHome) {
    throw new Error(`拒绝把真实 home 当隔离目标：${resolved}`);
  }
  return resolved;
}

/**
 * 播种隔离 HOME：api_key + 两账号 token + accounts 行（qwen 置 active）。
 * 返回 { home, knowhubDir, wsUrl, accounts: { primary, second, list } }（绝不含 api_key/token）。
 */
export async function seedHome(home, opts = {}) {
  const { sourceHome, sourceAgentImRoot } = sourceRoots(opts);
  const target = guardTargetHome(home, sourceHome);
  const knowhubDir = join(target, '.qwen', 'knowhub');
  const wsUrl = opts.wsUrl ?? process.env.TINODE_WS_URL ?? DEFAULT_WS_URL;
  const apiKey = readSourceApiKey(sourceAgentImRoot);
  const specs = resolveAccounts(sourceAgentImRoot);

  saveApiKey(knowhubDir, apiKey);
  const paths = userPaths(knowhubDir);
  const resolved = [];
  for (const acc of specs) {
    if (acc.source === 'login') {
      const r = await login({
        userRoot: knowhubDir,
        wsUrl,
        apiKey,
        login: acc.login,
        password: acc.password,
      });
      resolved.push({ key: acc.key, login: acc.login, uid: r.uid, source: acc.source });
    } else {
      const creds = { login: acc.login, token: acc.token };
      if (acc.expires !== undefined) creds.expires = acc.expires;
      saveCredentials(paths.credentials, acc.uid, creds);
      resolved.push({ key: acc.key, login: acc.login, uid: acc.uid, source: acc.source });
    }
  }

  const reg = new Registry(paths.db);
  try {
    for (const a of resolved) {
      reg.addOrActivateAccount(a.uid, wsUrl);
      reg.setAccountHost(a.uid, wsUrl);
    }
    const primary = resolved.find((a) => a.key === 'primary');
    if (primary) reg.addOrActivateAccount(primary.uid, wsUrl); // primary 置 active
  } finally {
    reg.close();
  }

  const byKey = Object.fromEntries(resolved.map((a) => [a.key, { login: a.login, uid: a.uid, source: a.source }]));
  return {
    home: target,
    knowhubDir,
    wsUrl,
    accounts: { primary: byKey.primary, second: byKey.second, list: resolved },
  };
}

/** 只写 api_key（不写凭据/账号）：用于 e2e 验证「已配置未登录 → not_logged_in 且不建库」。 */
export function seedConfigOnly(home, opts = {}) {
  const { sourceHome, sourceAgentImRoot } = sourceRoots(opts);
  const target = guardTargetHome(home, sourceHome);
  const knowhubDir = join(target, '.qwen', 'knowhub');
  saveApiKey(knowhubDir, readSourceApiKey(sourceAgentImRoot));
  return { home: target, knowhubDir };
}

/** 切换 im.user.db 里的 active 账号（跨进程共享；构造新 engine 前调用）。 */
export function setActiveAccount(home, uid, wsUrl = DEFAULT_WS_URL) {
  const knowhubDir = join(resolve(home), '.qwen', 'knowhub');
  const reg = new Registry(userPaths(knowhubDir).db);
  try {
    reg.addOrActivateAccount(uid, wsUrl);
  } finally {
    reg.close();
  }
}

const isMain =
  process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const target = process.argv[2];
  if (!target) {
    console.error('用法: node tests/setup.mjs <targetHome>');
    process.exit(2);
  }
  seedHome(target)
    .then((r) => {
      for (const a of r.accounts.list) {
        console.log(`  ${a.login} -> ${a.uid} (${a.source})`);
      }
      console.log(`seeded isolated home: ${r.home}`);
    })
    .catch((e) => {
      console.error('setup 失败:', e instanceof Error ? e.message : String(e));
      process.exit(1);
    });
}
