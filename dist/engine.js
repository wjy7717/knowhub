/**
 * engine 接入层：进程内使用内置精简 IM 层（AgentApp），根路径与 apiKey 均由此注入。
 *
 * - 用户级根 = knowhubHome()；项目级根 = projectRoot(workspace)；apiKey = config.json 的 api_key。
 * - 错误语义：未配置 api_key → not_configured；无登录账号 → not_logged_in；均指向登录 CLI。
 * - getEngine 懒构造单例（按 workspace 缓存，同一 workspace 重复调用返回同一已启动 app）。
 * - onMessage 接 status.onMessage：更新未读计数并原子写项目 status.json。
 */
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { AgentApp, Registry, loadServerUrl, userPaths } from './im/index.js';
import { builtinApiKey, knowhubHome, loadApiKey, projectRoot } from './paths.js';
import { configureStatus, onMessage } from './status.js';
const LOGIN_HINT = '请先运行 node dist/login.js';
/**
 * 纯探测：校验 api_key 与登录账号后构造 AgentAppOptions（不联网、不创建库/目录）。
 * 供 getEngine 使用，也可在离线冒烟中直接断言选项。
 */
export function engineOptions(workspace) {
    if (typeof workspace !== 'string' || workspace.trim() === '') {
        throw new Error('no_workspace: 未注入项目工作区（KNOWHUB_WORKSPACE），无法定位项目空间');
    }
    const home = knowhubHome();
    const apiKey = loadApiKey(home) ?? builtinApiKey();
    if (!apiKey) {
        throw new Error(`not_configured: 缺少 api_key（${home}/config.json），${LOGIN_HINT}`);
    }
    // 账号探测：无库文件或库中无 active 账号都算未登录（不建库、不落半份状态）。
    const userDb = userPaths(home).db;
    let hasAccount = false;
    if (existsSync(userDb)) {
        const probe = new Registry(userDb);
        try {
            hasAccount = probe.getActiveAccount() !== null;
        }
        finally {
            probe.close();
        }
    }
    if (!hasAccount) {
        throw new Error(`not_logged_in: 尚无登录账号，${LOGIN_HINT}`);
    }
    const serverUrl = loadServerUrl(home);
    if (!serverUrl) {
        throw new Error(`not_configured: 缺少服务器地址（${userPaths(home).credentials} 的 serverUrl），${LOGIN_HINT} 或在文件中写入服务器地址`);
    }
    const project = projectRoot(workspace);
    configureStatus(project);
    return {
        userRoot: home,
        projectRoot: project,
        apiKey,
        onMessage: (m) => onMessage(m),
    };
}
/** 按 workspace 缓存的已启动 app（懒构造单例）；启动失败不缓存，下次可重试。 */
const engines = new Map();
/** 获取（并启动）当前 workspace 的 engine 单例。 */
export function getEngine(workspace) {
    const key = resolve(workspace);
    const existing = engines.get(key);
    if (existing)
        return existing;
    const startup = (async () => {
        const opts = engineOptions(workspace);
        const app = new AgentApp(opts);
        try {
            await app.start();
        }
        catch (e) {
            app.close();
            const msg = e.message ?? String(e);
            if (/^(no_account|not_logged_in|account_mismatch)/.test(msg)) {
                throw new Error(`${msg}（${LOGIN_HINT}）`);
            }
            throw e;
        }
        return app;
    })();
    engines.set(key, startup);
    startup.catch(() => {
        if (engines.get(key) === startup)
            engines.delete(key);
    });
    return startup;
}
/** 当前登录身份（协议给出的 uid；未登录抛 not_logged_in）。 */
export function currentUid(app) {
    return app.userId;
}
