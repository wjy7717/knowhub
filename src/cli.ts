/**
 * knowhub 登录/登出 CLI（编译为 dist/cli.js，用 `node dist/cli.js login|logout ...` 运行）。
 *
 * - 登录：`node dist/login.js [--ws-url U] [--login L] [--api-key K]`，也可经 `node dist/cli.js login`。
 *   交互导引依次询问服务器 IP、服务器端口默认 6060（拼成 ws://host:port/v0/channels）、
 *   用户名与密码；交互启动时提示 Ctrl+F 切焦点与独立终端运行方式；登录 401 时询问是否注册
 *   该账号（默认不注册），拒绝后重新输入用户名/密码而不回到服务器配置。api_key 属部署配置，按 --api-key /
 *   KNOWHUB_API_KEY / 已存 config.json / 编译时内置 key 读取，不向用户询问。
 *   密码隐藏输入（TTY raw 无回显；非 TTY 可回落 TINODE_PASSWORD），调内置 IM 层 `login()`，
 *   只存 token（凭据不落明文口令）、不打印 password/token/api_key。
 * - 注册：`node dist/cli.js register [--ws-url U] [--login L] [--api-key K] [--tag T]...`
 *   参数解析/隐藏密码/api_key 落盘规则同 login；调内置 IM 层 `register()`（{acc} 建号 + 立即登录），
 *   成功后新账号置为当前 active 账号；服务端错误（409 重名/300 要求验证等）原样透传。
 * - 登出：`node dist/cli.js logout [--uid U]`（缺省 active），用户级操作，
 *   必须 TTY 交互二次确认（非 TTY 拒绝、无绕过），取消不做任何改动。
 * - 注销账号：`node dist/cli.js delete-account [--uid U] [--ws-url U] [--api-key K]`
 *   （缺省 active）——展示摘要与不可逆警告 → TTY 二次确认 → 隐藏输入口令重验 →
 *   调内置 IM 层 `deleteAccount()`（`{del what:"user" hard:true}` 自删服务端账号），
 *   成功后一并清理本地凭据与账号记录。
 * - `main(argv, env)` 可被测试 import 调用（isMain 守卫避免副作用）。
 * - statusLine：`node dist/cli.js statusline-install`（原子写宿主 settings.json 的 ui.statusLine
 *   指向本插件 dist/statusline.js 绝对路径，提示重启）；`node dist/cli.js statusline-display <on|off>`
 *   （写项目 status.json 的 display 标志；workspace = KNOWHUB_WORKSPACE 否则 cwd）。
 * - 项目名：`node dist/cli.js project-name <name> [--workspace W]`（无 git origin 时落
 *   `<workspace>/.qwen/knowhub/project-name.txt`；workspace = --workspace > KNOWHUB_WORKSPACE > cwd）。
 */

import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  Registry,
  loadCredentials,
  loadServerUrl,
  login,
  logout,
  register,
  deleteAccount,
  userPaths,
  type AccountRecord,
} from './im/index.js';
import {
  atomicWriteFile,
  builtinApiKey,
  knowhubHome,
  loadApiKey,
  projectRoot,
  saveApiKey,
} from './paths.js';
import { runCheck } from './check.js';
import { setProjectName } from './state.js';
import { setDisplay } from './status.js';

export type HiddenInput = {
  isTTY?: boolean;
  isRaw?: boolean;
  setRawMode?: (b: boolean) => unknown;
  resume?: () => void;
  pause?: () => void;
  on?: (ev: string, fn: (chunk: unknown) => void) => unknown;
  removeListener?: (ev: string, fn: (chunk: unknown) => void) => unknown;
};

export type HiddenOutput = { write: (s: string) => unknown };

export interface CliIO {
  input?: HiddenInput;
  output?: HiddenOutput;
}

const USAGE =
  '用法：node dist/cli.js check | ' +
  'node dist/login.js | node dist/cli.js login [--ws-url U] [--login L] [--api-key K] | ' +
  'node dist/cli.js register [--ws-url U] [--login L] [--api-key K] [--tag T]... | ' +
  'node dist/cli.js delete-account [--uid U] [--ws-url U] [--api-key K] | ' +
  'node dist/cli.js logout [--uid U] | ' +
  'node dist/cli.js statusline-install | node dist/cli.js statusline-display <on|off> | ' +
  'node dist/cli.js project-name <name> [--workspace W]';

function defaultInput(): HiddenInput {
  return process.stdin as unknown as HiddenInput;
}

function defaultOutput(): HiddenOutput {
  return process.stdout as unknown as HiddenOutput;
}

type ReadLineOptions = {
  input: HiddenInput;
  output: HiddenOutput;
  /** 进入 raw mode 读字符（隐藏输入用）；结束时恢复进入前的 raw 状态。 */
  raw: boolean;
  /** 手动回显输入字符（raw 模式下终端不回显，需要时由调用方开启）。 */
  echo: boolean;
  /** 去掉首尾空白（可见输入用；口令/隐藏输入不去空白）。 */
  trim: boolean;
};

/**
 * 逐字符读一行的公共实现：输出提示符、`\r`/`\n` 结束、退格删除、Ctrl+C 清理后以 130 退出。
 * raw mode 下 Enter 不会由终端回显换行，这里补写 `\n`，避免后续输出接到提示行尾。
 */
function readLine(
  prompt: string,
  { input, output, raw, echo, trim }: ReadLineOptions,
): Promise<string> {
  output.write(prompt);
  return new Promise<string>((resolve) => {
    let buf = '';
    const prev = input.isRaw;
    if (raw) input.setRawMode?.(true);
    input.resume?.();
    const cleanup = () => {
      input.removeListener?.('data', handler);
      if (raw) input.setRawMode?.(prev ?? false);
      input.pause?.();
    };
    function handler(chunk: unknown): void {
      const s = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
      let done = false;
      for (const ch of s) {
        if (ch === '\r' || ch === '\n') {
          done = true;
          break;
        }
        if (ch === '\x7f' || ch === '\b') {
          if (echo && buf.length > 0) output.write('\b \b');
          buf = buf.slice(0, -1);
          continue;
        }
        if (ch === '\x03') {
          cleanup();
          process.exit(130);
        }
        if (echo) output.write(ch);
        buf += ch;
      }
      if (done) {
        if (raw) output.write('\n');
        cleanup();
        resolve(trim ? buf.trim() : buf);
      }
    }
    input.on?.('data', handler);
  });
}

/**
 * 隐藏输入：TTY raw mode 读字符、不回显；退格删除、回车结束（补写换行）；
 * Ctrl+C 恢复终端后以 130 退出。非 TTY 走 fallback（无 fallback 报错，不挂起）。
 */
export function readHiddenPassword(
  prompt: string,
  opts?: { input?: HiddenInput; output?: HiddenOutput; fallback?: () => Promise<string> },
): Promise<string> {
  const input = opts?.input ?? defaultInput();
  const output = opts?.output ?? defaultOutput();
  if (!input.isTTY) {
    if (!opts?.fallback) return Promise.reject(new Error('invalid_input: 非 TTY 无法隐藏输入'));
    return opts.fallback();
  }
  return readLine(prompt, { input, output, raw: true, echo: false, trim: false });
}

/** 交互确认读一行（正常回显，非敏感输入）；非 TTY 拒绝——登出/注销必须交互二次确认，无绕过。 */
export function confirmLine(
  prompt: string,
  input: HiddenInput,
  output: HiddenOutput,
  nonTTYError = 'invalid_input: 登出需交互二次确认，请在终端（TTY）运行 node dist/cli.js logout',
): Promise<string> {
  if (!input.isTTY) {
    return Promise.reject(new Error(nonTTYError));
  }
  return readLine(prompt, { input, output, raw: false, echo: false, trim: true });
}

/** 可见输入一行（服务器地址 / 用户名等非敏感项）；非 TTY 拒绝（要求用参数或 env 提供）。 */
export function askLine(prompt: string, opts?: { input?: HiddenInput; output?: HiddenOutput }): Promise<string> {
  const input = opts?.input ?? defaultInput();
  const output = opts?.output ?? defaultOutput();
  if (!input.isTTY) {
    return Promise.reject(
      new Error('invalid_input: 非 TTY 需通过参数或环境变量提供（--ws-url/--login/--api-key）'),
    );
  }
  return readLine(prompt, { input, output, raw: false, echo: false, trim: true });
}

/** 取 `--name value` 参数值；缺值（或后续又是 `--flag`）视为参数错误。 */
function flagValue(argv: string[], name: string): string | undefined {
  const i = argv.indexOf(name);
  if (i < 0) return undefined;
  const v = argv[i + 1];
  if (v === undefined || v.startsWith('--')) {
    throw new Error(`invalid_params: ${name} 缺少值`);
  }
  return v;
}

function nonEmpty(v: string | undefined): string | undefined {
  if (v === undefined) return undefined;
  const t = v.trim();
  return t !== '' ? t : undefined;
}

const DEFAULT_SERVER_PORT = '6060';

interface ServerEndpoint {
  host: string;
  port: string;
  secure: boolean;
}

function parseStoredEndpoint(wsUrl: string | null): ServerEndpoint | null {
  if (!wsUrl) return null;
  try {
    const u = new URL(wsUrl);
    if (u.protocol !== 'ws:' && u.protocol !== 'wss:') return null;
    if (!u.hostname) return null;
    return {
      host: u.hostname,
      port: u.port || DEFAULT_SERVER_PORT,
      secure: u.protocol === 'wss:',
    };
  } catch {
    return null;
  }
}

function validateServerHost(hostRaw: string): string {
  const host = hostRaw.trim();
  if (host === '') throw new Error('invalid_params: 服务器 IP 不能为空');
  if (/\s/.test(host) || /[/?#@]/.test(host)) {
    throw new Error(`invalid_params: 服务器 IP 非法（${hostRaw}）`);
  }
  return host;
}

function validateServerPort(portRaw: string): string {
  const port = portRaw.trim();
  if (!/^\d+$/.test(port)) throw new Error(`invalid_params: 服务器端口须为 1-65535 的整数（${portRaw}）`);
  const n = Number(port);
  if (!Number.isInteger(n) || n < 1 || n > 65535) {
    throw new Error(`invalid_params: 服务器端口须为 1-65535 的整数（${portRaw}）`);
  }
  return String(n);
}

/** 把服务器 IP 与端口拼成完整连接地址：ws://host:port/v0/channels。 */
export function buildServerUrl(hostRaw: string, portRaw: string, secure = false): string {
  const host = validateServerHost(hostRaw);
  const port = validateServerPort(portRaw);
  const urlHost = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
  const wsUrl = `${secure ? 'wss' : 'ws'}://${urlHost}:${port}/v0/channels`;
  try {
    new URL(wsUrl);
  } catch {
    throw new Error(`invalid_params: 服务器 IP 非法（${hostRaw}）`);
  }
  return wsUrl;
}

/**
 * 服务器地址导引：--ws-url > TINODE_WS_URL > 交互询问服务器 IP / 端口（默认 6060）。
 * 已有 serverUrl 时先询问是否修改，答否则直接沿用并跳到下一步；非 TTY 无参数时回落已存值。
 */
async function resolveAuthServerUrl(
  argv: string[],
  env: NodeJS.ProcessEnv,
  home: string,
  input: HiddenInput,
  output: HiddenOutput,
): Promise<string> {
  const explicit = nonEmpty(flagValue(argv, '--ws-url')) ?? nonEmpty(env.TINODE_WS_URL);
  if (explicit) return explicit;
  const stored = nonEmpty(loadServerUrl(home) ?? undefined);
  if (!input.isTTY) {
    if (stored) return stored;
    return (await askLine('服务器 IP: ', { input, output })).trim();
  }
  const saved = parseStoredEndpoint(stored ?? null);
  if (saved && stored) {
    const existingUrl = buildServerUrl(saved.host, saved.port, saved.secure);
    const ans = await confirmLine(
      `检测到已配置服务器：${existingUrl}，是否需要修改服务器 IP/端口？[y/N] `,
      input,
      output,
    );
    if (!/^(y|yes|是)$/i.test(ans)) return existingUrl;
  }
  const defaultHost = saved?.host ?? '';
  const defaultPort = saved?.port ?? DEFAULT_SERVER_PORT;
  const hostLine = await askLine(
    defaultHost ? `服务器 IP [${defaultHost}]: ` : '服务器 IP: ',
    { input, output },
  );
  const host = hostLine.trim() || defaultHost;
  if (!host) throw new Error('invalid_params: 服务器 IP 不能为空');
  const portLine = await askLine(`服务器端口 [${defaultPort}]: `, { input, output });
  const port = portLine.trim() || defaultPort;
  return buildServerUrl(host, port, saved?.secure ?? false);
}

function isAuthFailure(message: string): boolean {
  return /^login 失败: 401\b/.test(message) || /authentication failed/i.test(message);
}

/**
 * 部署级 api_key：--api-key > env KNOWHUB_API_KEY > 已存 ~/.qwen/knowhub/config.json > 编译时内置 key。
 * 不向终端用户询问 API key。
 */
function deploymentApiKey(argv: string[], env: NodeJS.ProcessEnv, home: string): string {
  const stored = loadApiKey(home);
  const apiKey =
    nonEmpty(flagValue(argv, '--api-key')) ??
    nonEmpty(env.KNOWHUB_API_KEY) ??
    nonEmpty(stored ?? undefined) ??
    nonEmpty(builtinApiKey() ?? undefined);
  if (!apiKey) {
    throw new Error(
      'not_configured: 缺少部署级 api_key，请由部署侧配置 KNOWHUB_API_KEY、~/.qwen/knowhub/config.json 或构建时内置',
    );
  }
  return apiKey;
}

/** 取可重复 `--name value` 的全部值（每次缺值/后跟 `--flag` 视为参数错误）。 */
function flagValues(argv: string[], name: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] !== name) continue;
    const v = argv[i + 1];
    if (v === undefined || v.startsWith('--')) {
      throw new Error(`invalid_params: ${name} 缺少值`);
    }
    out.push(v);
  }
  return out;
}

/** 成功后按需落盘 api_key：编译时内置 key 不写 config.json，显式/环境覆盖才保存。 */
function persistApiKeyAfterSuccess(home: string, apiKey: string, storedApiKey: string | null): void {
  if (apiKey === storedApiKey) return;
  if (builtinApiKey() !== null && apiKey === builtinApiKey()) return;
  saveApiKey(home, apiKey);
}

/** 交互终端提示：告诉用户 Ctrl+F 切焦点到当前 shell，以及如何独立运行登录程序。 */
function writeLoginInteractiveHint(output: HiddenOutput): void {
  const knowhubDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  output.write(
    '提示：若键盘输入未进入本程序，请按 Ctrl+F 把输入焦点切到当前 shell；' +
      `也可在独立终端运行：cd ${knowhubDir} && node dist/login.js\n`,
  );
}

/** 登录导引：服务器 IP/端口（默认 6060）→ 用户名 → 密码；登录 401 时询问是否注册（默认否），拒绝后重新输入用户名/密码。 */
export async function runLogin(
  argv: string[],
  env: NodeJS.ProcessEnv = process.env,
  io?: CliIO,
): Promise<void> {
  const input = io?.input ?? defaultInput();
  const output = io?.output ?? defaultOutput();
  const home = knowhubHome();

  const storedApiKey = loadApiKey(home);
  const apiKey = deploymentApiKey(argv, env, home);

  if (input.isTTY) writeLoginInteractiveHint(output);

  const wsUrl = await resolveAuthServerUrl(argv, env, home, input, output);

  let loginName = nonEmpty(flagValue(argv, '--login')) ?? nonEmpty(env.TINODE_LOGIN);
  const envPassword = nonEmpty(env.TINODE_PASSWORD);
  let lastAuthError: Error | null = null;

  for (;;) {
    if (!loginName) {
      const entered = (await askLine('用户名: ', { input, output })).trim();
      if (!entered) {
        if (lastAuthError) throw lastAuthError;
        throw new Error('invalid_params: 用户名不能为空');
      }
      loginName = entered;
    }

    const password = await readHiddenPassword('密码: ', {
      input,
      output,
      fallback: envPassword !== undefined ? async () => envPassword : undefined,
    });
    if (!password) {
      if (lastAuthError) throw lastAuthError;
      throw new Error('invalid_params: 密码不能为空');
    }

    let result: { uid: string; token: string; expires?: string };
    try {
      result = await login({ userRoot: home, wsUrl, apiKey, login: loginName, password });
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      // Tinode basic 登录对「账号不存在」与「密码错误」返回同一个 401；交互时询问是否注册（默认否），交由 409 区分已存在。
      if (!input.isTTY || !isAuthFailure(message)) throw e;
      lastAuthError = e instanceof Error ? e : new Error(message);
      const ans = await confirmLine(
        '登录失败：账号不存在或密码错误。是否注册该账号？[y/N]（默认不注册） ',
        input,
        output,
      );
      if (/^y(es)?$/i.test(ans)) {
        try {
          const reg = await register({ userRoot: home, wsUrl, apiKey, login: loginName, password });
          persistApiKeyAfterSuccess(home, apiKey, storedApiKey);
          output.write(`注册成功：${loginName} -> ${reg.uid}\n`);
          return;
        } catch (re) {
          const regMsg = re instanceof Error ? re.message : String(re);
          if (!/^acc 失败: 409\b/.test(regMsg)) throw re;
          output.write(`账号已存在，注册未完成：${regMsg}；请核对密码后重新登录。\n`);
        }
      }
      output.write('请重新输入用户名和密码（用户名直接回车结束）。\n');
      loginName = '';
      continue;
    }
    // 只在登录成功后落盘 api_key：中止/失败的登录不覆盖已存 config.json
    persistApiKeyAfterSuccess(home, apiKey, storedApiKey);
    output.write(`登录成功：${loginName} -> ${result.uid}\n`);
    return;
  }
}

/** 注册导引：服务器 IP/端口（默认 6060）→ 用户名 → 密码（可选 --tag）→ 调内置 IM 层 `register()`。 */
export async function runRegister(
  argv: string[],
  env: NodeJS.ProcessEnv = process.env,
  io?: CliIO,
): Promise<void> {
  const input = io?.input ?? defaultInput();
  const output = io?.output ?? defaultOutput();
  const home = knowhubHome();

  const storedApiKey = loadApiKey(home);
  const apiKey = deploymentApiKey(argv, env, home);

  const wsUrl = await resolveAuthServerUrl(argv, env, home, input, output);

  let loginName = nonEmpty(flagValue(argv, '--login')) ?? nonEmpty(env.TINODE_LOGIN);
  if (!loginName) loginName = (await askLine('用户名: ', { input, output })).trim();
  if (!loginName) throw new Error('invalid_params: 用户名不能为空');

  const tagList = flagValues(argv, '--tag').map((t) => t.trim());
  if (tagList.some((t) => t === '')) throw new Error('invalid_params: --tag 不能为空');

  const envPassword = nonEmpty(env.TINODE_PASSWORD);
  const password = await readHiddenPassword('密码: ', {
    input,
    output,
    fallback: envPassword !== undefined ? async () => envPassword : undefined,
  });
  if (!password) throw new Error('invalid_params: 密码不能为空');

  const result = await register({
    userRoot: home,
    wsUrl,
    apiKey,
    login: loginName,
    password,
    ...(tagList.length > 0 ? { tags: tagList } : {}),
  });
  // 只在注册成功后落盘 api_key：中止/失败的注册不覆盖已存 config.json
  persistApiKeyAfterSuccess(home, apiKey, storedApiKey);
  output.write(`注册成功：${loginName} -> ${result.uid}\n`);
}

/** 登出流程：定位账号（--uid 否则 active）→ 展示摘要 → TTY 二次确认 → 调内置 IM 层 `logout()`。 */
export async function runLogout(
  argv: string[],
  _env: NodeJS.ProcessEnv = process.env,
  io?: CliIO,
): Promise<void> {
  const input = io?.input ?? defaultInput();
  const output = io?.output ?? defaultOutput();
  const home = knowhubHome();
  const paths = userPaths(home);

  // 不建库：库文件不存在即视为无已登录账号
  if (!existsSync(paths.db)) throw new Error('not_logged_in: 无已登录账号，无需登出');

  const uidFlag = flagValue(argv, '--uid');
  if (uidFlag !== undefined && uidFlag.trim() === '') {
    throw new Error('invalid_params: --uid 不能为空');
  }
  const uid = uidFlag?.trim();
  const reg = new Registry(paths.db);
  let target: AccountRecord | null;
  try {
    target = uid ? reg.getAccount(uid) : reg.getActiveAccount();
  } finally {
    reg.close();
  }
  if (!target) {
    throw new Error(
      uid ? `not_found: 账号 ${uid} 不存在` : 'not_logged_in: 无已登录账号，无需登出',
    );
  }

  let loginName = '';
  try {
    loginName = loadCredentials(paths.credentials, target.uid)?.login ?? '';
  } catch {
    /* 凭据文件缺失/损坏时只显示 (未知)，不阻止登出 */
  }
  const serverUrl = loadServerUrl(home);
  output.write(
    `即将登出账号：${loginName || '(未知)'} (${target.uid})${serverUrl ? ` @ ${serverUrl}` : ''}\n`,
  );
  output.write('这是用户级操作：删除本地 token 与账号记录，影响所有项目；运行中的会话重启后才生效。\n');
  const ans = await confirmLine('确认登出？[y/N] ', input, output);
  if (!/^y(es)?$/i.test(ans)) {
    output.write('已取消，未做任何改动。\n');
    return;
  }
  logout(home, target.uid);
  output.write(`已登出 ${target.uid}。重新登录请运行 node dist/login.js\n`);
}

/** 注销账号流程：定位账号（--uid 否则 active）→ 摘要 + 不可逆警告 → TTY 二次确认 → 隐藏口令重验 → 调 `deleteAccount()`。 */
export async function runDeleteAccount(
  argv: string[],
  env: NodeJS.ProcessEnv = process.env,
  io?: CliIO,
): Promise<void> {
  const input = io?.input ?? defaultInput();
  const output = io?.output ?? defaultOutput();
  const home = knowhubHome();
  const paths = userPaths(home);

  if (!existsSync(paths.db)) throw new Error('not_logged_in: 无已登录账号，无需注销');

  const uidFlag = flagValue(argv, '--uid');
  if (uidFlag !== undefined && uidFlag.trim() === '') {
    throw new Error('invalid_params: --uid 不能为空');
  }
  const uid = uidFlag?.trim();
  const reg = new Registry(paths.db);
  let target: AccountRecord | null;
  try {
    target = uid ? reg.getAccount(uid) : reg.getActiveAccount();
  } finally {
    reg.close();
  }
  if (!target) {
    throw new Error(
      uid ? `not_found: 账号 ${uid} 不存在` : 'not_logged_in: 无已登录账号，无需注销',
    );
  }

  let loginName = '';
  try {
    loginName = loadCredentials(paths.credentials, target.uid)?.login ?? '';
  } catch {
    /* 凭据损坏时下方统一报错 */
  }
  if (!loginName) {
    throw new Error(`not_found: 账号 ${target.uid} 缺少凭据（login），无法注销；请重新登录后再试`);
  }

  const storedApiKey = loadApiKey(home);
  const apiKey = deploymentApiKey(argv, env, home);

  const wsUrl =
    nonEmpty(flagValue(argv, '--ws-url')) ??
    nonEmpty(env.TINODE_WS_URL) ??
    nonEmpty(loadServerUrl(home) ?? undefined);
  if (!wsUrl) {
    throw new Error(
      `invalid_params: 缺少服务器地址（--ws-url / TINODE_WS_URL / ${userPaths(home).credentials} 的 serverUrl）`,
    );
  }

  output.write(`即将注销账号：${loginName} (${target.uid}) @ ${wsUrl}\n`);
  output.write(
    '不可逆：将删除服务端账号、其名下群与全部消息、所有订阅关系；本地凭据与账号记录一并删除。\n',
  );
  const ans = await confirmLine(
    '确认注销？[y/N] ',
    input,
    output,
    'invalid_input: 注销需交互二次确认，请在终端（TTY）运行 node dist/cli.js delete-account',
  );
  if (!/^y(es)?$/i.test(ans)) {
    output.write('已取消，未做任何改动。\n');
    return;
  }

  const envPassword = nonEmpty(env.TINODE_PASSWORD);
  const password = await readHiddenPassword('口令: ', {
    input,
    output,
    fallback: envPassword !== undefined ? async () => envPassword : undefined,
  });
  if (!password) throw new Error('invalid_params: 口令不能为空');

  const result = await deleteAccount({
    userRoot: home,
    wsUrl,
    apiKey,
    login: loginName,
    password,
    uid: target.uid,
  });
  output.write(`已注销账号：${loginName} -> ${result.uid}\n`);
}

/**
 * 安装 statusLine：把宿主 settings.json 的 ui.statusLine 指向本插件 dist/statusline.js 绝对路径。
 * 原子写并保留 settings.json 其它键；改 command 需重启会话才可靠生效。
 */
export async function runStatuslineInstall(
  _argv: string[],
  _env: NodeJS.ProcessEnv = process.env,
  io?: CliIO,
): Promise<void> {
  const output = io?.output ?? defaultOutput();
  const distDir = dirname(fileURLToPath(import.meta.url));
  const scriptPath = join(distDir, 'statusline.js');
  const command = `node ${/\s/.test(scriptPath) ? JSON.stringify(scriptPath) : scriptPath}`;
  const settingsPath = join(homedir(), '.qwen', 'settings.json');

  let settings: Record<string, unknown> = {};
  if (existsSync(settingsPath)) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(settingsPath, 'utf8')) as unknown;
    } catch (e) {
      throw new Error(`invalid_state: ${settingsPath} 不是有效 JSON（${(e as Error).message}）`);
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error(`invalid_state: ${settingsPath} 应为 JSON 对象`);
    }
    settings = parsed as Record<string, unknown>;
  }
  const prevUi = settings.ui;
  const ui =
    prevUi && typeof prevUi === 'object' && !Array.isArray(prevUi)
      ? { ...(prevUi as Record<string, unknown>) }
      : {};
  ui.statusLine = { type: 'command', command, refreshInterval: 3 };
  const next = { ...settings, ui };
  atomicWriteFile(settingsPath, JSON.stringify(next, null, 2) + '\n');
  output.write(
    `已写入 ${settingsPath} 的 ui.statusLine：${command}\n` +
      '改 command 配置需重启会话才可靠生效，请重启当前会话。\n',
  );
}

/** 切换本项目未读提示显示：`statusline-display <on|off>`（写项目 status.json 的 display 标志）。 */
export async function runStatuslineDisplay(
  argv: string[],
  env: NodeJS.ProcessEnv = process.env,
  io?: CliIO,
): Promise<void> {
  const output = io?.output ?? defaultOutput();
  const arg = (argv[0] ?? '').trim();
  if (arg !== 'on' && arg !== 'off') {
    throw new Error('invalid_params: statusline-display 需要参数 on 或 off');
  }
  const ws = env.KNOWHUB_WORKSPACE?.trim() || process.cwd();
  const root = projectRoot(ws);
  setDisplay(root, arg === 'on');
  output.write(
    arg === 'on'
      ? `未读提示已开启（${join(root, 'status.json')}），下一 tick 生效。\n`
      : `未读提示已隐藏（${join(root, 'status.json')}），下一 tick 生效。\n`,
  );
}

/**
 * 落盘项目名（无 git origin 时项目键的回退来源）：`project-name <name> [--workspace W]`。
 * workspace 优先级：--workspace > env KNOWHUB_WORKSPACE > process.cwd()。
 */
export async function runProjectName(
  argv: string[],
  env: NodeJS.ProcessEnv = process.env,
  io?: CliIO,
): Promise<void> {
  const output = io?.output ?? defaultOutput();
  const name = (argv[0] ?? '').trim();
  if (name === '' || name.startsWith('--')) {
    throw new Error('invalid_params: project-name 需要项目名参数（node dist/cli.js project-name <name>）');
  }
  const wsFlag = nonEmpty(flagValue(argv, '--workspace'));
  const ws = wsFlag ?? (env.KNOWHUB_WORKSPACE?.trim() || process.cwd());
  setProjectName(ws, name);
  const normalized = name.trim().toLowerCase();
  output.write(
    `已写入项目名 "${normalized}"（${projectRoot(ws)}/project-name.txt）；之后本项目的工具调用无需再传 project。\n`,
  );
}

/** CLI 入口（可测试 import）：`check` / `login` / `register` / `delete-account` / `logout` / `statusline-install` / `statusline-display` / `project-name`。 */
export async function main(
  argv: string[] = process.argv.slice(2),
  env: NodeJS.ProcessEnv = process.env,
  io?: CliIO,
): Promise<void> {
  const cmd = argv[0];
  if (cmd === 'check') return runCheck(argv.slice(1), env, io);
  if (cmd === 'login') return runLogin(argv.slice(1), env, io);
  if (cmd === 'register') return runRegister(argv.slice(1), env, io);
  if (cmd === 'delete-account') return runDeleteAccount(argv.slice(1), env, io);
  if (cmd === 'logout') return runLogout(argv.slice(1), env, io);
  if (cmd === 'statusline-install') return runStatuslineInstall(argv.slice(1), env, io);
  if (cmd === 'statusline-display') return runStatuslineDisplay(argv.slice(1), env, io);
  if (cmd === 'project-name') return runProjectName(argv.slice(1), env, io);
  throw new Error(`invalid_params: 未知命令 ${cmd ?? '(空)'}；${USAGE}`);
}

const isMain = (() => {
  const arg = process.argv[1];
  if (!arg) return false;
  try {
    return realpathSync(arg) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();
if (isMain) {
  main().catch((e) => {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(1);
  });
}
