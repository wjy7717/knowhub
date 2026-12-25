/**
 * knowhub 配置自检：只读本地配置，不联网、不打印密钥、不改文件。
 * 检查 api_key、服务器地址（im.credentials.json 的 serverUrl）、登录账号与凭据，
 * 输出结论与下一步命令，供 /knowhub:login 引导用户配置服务器或登录。
 */

import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { builtinApiKey, knowhubHome, loadApiKey } from './paths.js';
import {
  Registry,
  loadCredentials,
  loadServerUrl,
  parseWsUrl,
  userPaths,
  type AccountRecord,
} from './im/index.js';

export type CheckAction = 'configure_server' | 'login' | 'ready';

export interface CheckResult {
  ok: boolean;
  action: CheckAction;
  home: string;
  items: {
    apiKey: { ok: boolean; detail: string };
    serverUrl: { ok: boolean; path: string; value: string | null; detail: string };
    account: { ok: boolean; uid?: string; login?: string; detail: string };
  };
}

// 注：serverUrl.path 指向 im.credentials.json（与 token 同文件）。

const CONFIG_FILE = 'config.json';

/** 读本地配置并判断下一步：缺/坏服务器地址 → configure_server；缺 api_key 或未登录 → login；否则 ready。 */
export function checkConfig(home: string = knowhubHome()): CheckResult {
  const paths = userPaths(home);

  let apiKeyOk = false;
  let apiKeyDetail: string;
  try {
    if (loadApiKey(home)) {
      apiKeyOk = true;
      apiKeyDetail = `已配置（${CONFIG_FILE}）`;
    } else if (builtinApiKey()) {
      apiKeyOk = true;
      apiKeyDetail = '已内置（编译时）';
    } else {
      apiKeyDetail = `未配置（${home}/${CONFIG_FILE}）`;
    }
  } catch (e) {
    apiKeyDetail = `读取失败：${(e as Error).message}`;
  }

  let serverUrlOk = false;
  let serverUrlValue: string | null = null;
  let serverUrlDetail: string;
  try {
    serverUrlValue = loadServerUrl(home);
    if (!serverUrlValue) {
      serverUrlDetail = `未配置（${paths.credentials} 的 serverUrl）`;
    } else {
      try {
        parseWsUrl(serverUrlValue);
        serverUrlOk = true;
        serverUrlDetail = `已配置 ${serverUrlValue}`;
      } catch (e) {
        serverUrlDetail = `无效：${(e as Error).message}`;
      }
    }
  } catch (e) {
    serverUrlDetail = `读取失败：${(e as Error).message}`;
  }

  let accountOk = false;
  let accountUid: string | undefined;
  let accountLogin: string | undefined;
  let accountDetail = '未登录（尚无账号）';
  if (existsSync(paths.db)) {
    let account: AccountRecord | null = null;
    let readError: string | null = null;
    try {
      const reg = new Registry(paths.db);
      try {
        account = reg.getActiveAccount();
      } finally {
        reg.close();
      }
    } catch (e) {
      readError = `读取账号失败：${(e as Error).message}`;
    }
    if (readError !== null) {
      accountDetail = readError;
    } else if (!account) {
      accountDetail = '未登录（没有 active 账号）';
    } else {
      accountUid = account.uid;
      try {
        const creds = loadCredentials(paths.credentials, account.uid);
        if (!creds) {
          accountDetail = `未登录（账号 ${account.uid} 缺少凭据）`;
        } else if (!creds.token) {
          accountDetail = `未登录（账号 ${account.uid} 缺少 token）`;
        } else if (isExpired(creds.expires)) {
          accountDetail = `未登录（账号 ${account.uid} 的 token 已过期）`;
        } else {
          accountOk = true;
          accountLogin = creds.login;
          accountDetail = `已登录 ${creds.login}（${account.uid}）`;
        }
      } catch (e) {
        accountDetail = `读取凭据失败：${(e as Error).message}`;
      }
    }
  }

  const action: CheckAction = !serverUrlOk
    ? 'configure_server'
    : !apiKeyOk || !accountOk
      ? 'login'
      : 'ready';

  return {
    ok: action === 'ready',
    action,
    home,
    items: {
      apiKey: { ok: apiKeyOk, detail: apiKeyDetail },
      serverUrl: {
        ok: serverUrlOk,
        path: paths.credentials,
        value: serverUrlValue,
        detail: serverUrlDetail,
      },
      account: {
        ok: accountOk,
        ...(accountUid !== undefined ? { uid: accountUid } : {}),
        ...(accountLogin !== undefined ? { login: accountLogin } : {}),
        detail: accountDetail,
      },
    },
  };
}

function isExpired(expires: string | undefined): boolean {
  if (!expires) return false;
  const t = Date.parse(expires);
  return !Number.isNaN(t) && t <= Date.now();
}

/** 渲染自检结果与下一步（不包含任何密钥/token）。 */
export function renderCheck(result: CheckResult): string {
  const mark = (ok: boolean) => (ok ? 'OK' : 'FAIL');
  const title =
    result.action === 'configure_server'
      ? '需要配置服务器'
      : result.action === 'login'
        ? '需要登录'
        : '配置正常';
  const steps =
    result.action === 'configure_server'
      ? [
          '在终端运行：node dist/login.js',
          '按引导填写服务器 IP、服务器端口（默认 6060）、用户名、密码；服务器地址会与 token 同存 im.credentials.json',
          '完成后可运行 node dist/cli.js check 复核配置',
        ]
      : result.action === 'login'
        ? [
            '在终端运行：node dist/login.js',
            '按引导填写服务器 IP、服务器端口（默认 6060）、用户名、密码；登录失败时会询问是否注册账号',
          ]
        : ['配置正常，可直接使用 /knowhub:* 命令'];
  return [
    `knowhub 配置自检（${result.home}）`,
    `[${mark(result.items.apiKey.ok)}] API key：${result.items.apiKey.detail}`,
    `[${mark(result.items.serverUrl.ok)}] 服务器地址：${result.items.serverUrl.detail}`,
    `[${mark(result.items.account.ok)}] 登录账号：${result.items.account.detail}`,
    `结论：${title}`,
    '下一步：',
    ...steps.map((s) => `- ${s}`),
    '',
  ].join('\n');
}

export interface CheckIO {
  output?: { write: (s: string) => unknown };
}

export async function runCheck(
  _argv: string[] = [],
  _env: NodeJS.ProcessEnv = process.env,
  io?: CheckIO,
): Promise<void> {
  const out = io?.output ?? process.stdout;
  out.write(renderCheck(checkConfig(knowhubHome())));
}

const isMain =
  process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  runCheck().catch((e) => {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(1);
  });
}
