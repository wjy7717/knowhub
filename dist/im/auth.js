/**
 * 登录/注册/登出/注销 API（基于官方 tinode-sdk 的一次性短连接）。
 *
 * 只做协议与落盘：接收账号密码走 basic 登录、`{acc}` 建号或 `{del what:"user"}` 自删（20s 超时），
 * 成功后写/删凭据文件与 accounts 行；交互（隐藏口令、TTY 二次确认）由 knowhub CLI 实现，本模块不做 TTY。
 */
import { existsSync } from 'node:fs';
import { saveCredentials, deleteCredentials, userPaths } from './config.js';
import { Registry } from './registry.js';
import { commCodeText, loadSdk, parseWsUrl } from './tinode_client.js';
/** 一次性短连接 basic 登录：hi → login basic，返回服务端 params 的 uid/token/expires。 */
function basicLogin(opts) {
    return new Promise((resolve, reject) => {
        const Ctor = loadSdk();
        const { host, secure } = parseWsUrl(opts.wsUrl);
        const tinode = new Ctor({
            appName: 'knowhub/0.1',
            host,
            secure,
            apiKey: opts.apiKey,
            transport: 'ws',
            platform: 'web',
        });
        try {
            tinode.enableLogging(false);
        }
        catch {
            /* ignore */
        }
        let settled = false;
        const finish = (err, val) => {
            if (settled)
                return;
            settled = true;
            clearTimeout(timer);
            try {
                tinode.disconnect();
            }
            catch {
                /* ignore */
            }
            if (err)
                reject(err);
            else
                resolve(val);
        };
        const timer = setTimeout(() => finish(new Error('连接超时：服务器不可达（20s）')), 20000);
        tinode.onConnect = () => {
            void (async () => {
                try {
                    const ctrl = await tinode.loginBasic(opts.login, opts.password);
                    // 仅 200 为成功：3xx（如要求补充验证）与 4xx 均视为失败
                    if ((ctrl.code ?? 200) !== 200) {
                        finish(new Error(`login 失败: ${ctrl.code ?? 'unknown'} ${ctrl.text ?? ''}`));
                        return;
                    }
                    const p = ctrl.params ?? {};
                    const uid = typeof p.user === 'string' ? p.user : '';
                    if (!uid) {
                        finish(new Error('login 未返回 user'));
                        return;
                    }
                    finish(null, {
                        uid,
                        token: typeof p.token === 'string' ? p.token : undefined,
                        expires: typeof p.expires === 'string' ? p.expires : undefined,
                    });
                }
                catch (e) {
                    finish(new Error(`login 失败: ${commCodeText(e)}`));
                }
            })();
        };
        tinode.connect().catch(() => finish(new Error('连接超时：服务器不可达（20s）')));
    });
}
/** 认证成功后落盘：凭据文件（0600，不存明文口令）+ accounts 行（host_uri 绑定）。 */
function persistAccount(userRoot, wsUrl, loginName, r) {
    const paths = userPaths(userRoot);
    saveCredentials(paths.credentials, r.uid, { login: loginName, token: r.token, expires: r.expires });
    const reg = new Registry(paths.db);
    try {
        reg.addOrActivateAccount(r.uid, wsUrl);
        reg.setAccountHost(r.uid, wsUrl);
    }
    finally {
        reg.close();
    }
}
/** 登录：basic 首登 → 保存凭据（0600）+ accounts 行；不存明文口令；无 token 抛错。 */
export async function login(opts) {
    const r = await basicLogin({
        wsUrl: opts.wsUrl,
        apiKey: opts.apiKey,
        login: opts.login,
        password: opts.password,
    });
    if (!r.token)
        throw new Error('login 未返回 token（服务端配置？）');
    persistAccount(opts.userRoot, opts.wsUrl, opts.login, { uid: r.uid, token: r.token, expires: r.expires });
    return { uid: r.uid, token: r.token, expires: r.expires };
}
/**
 * 一次性短连接注册：hi → acc{user:'new', scheme:'basic', secret:b64(login:password), login:true}，
 * 返回服务端 params 的 uid/token/expires。tags/defacs 未传时报文不出现对应键。
 */
function registerAccount(opts) {
    return new Promise((resolve, reject) => {
        const Ctor = loadSdk();
        const { host, secure } = parseWsUrl(opts.wsUrl);
        const tinode = new Ctor({
            appName: 'knowhub/0.1',
            host,
            secure,
            apiKey: opts.apiKey,
            transport: 'ws',
            platform: 'web',
        });
        try {
            tinode.enableLogging(false);
        }
        catch {
            /* ignore */
        }
        let settled = false;
        const finish = (err, val) => {
            if (settled)
                return;
            settled = true;
            clearTimeout(timer);
            try {
                tinode.disconnect();
            }
            catch {
                /* ignore */
            }
            if (err)
                reject(err);
            else
                resolve(val);
        };
        const timer = setTimeout(() => finish(new Error('连接超时：服务器不可达（20s）')), 20000);
        tinode.onConnect = () => {
            void (async () => {
                try {
                    const params = {};
                    if (opts.tags !== undefined)
                        params.tags = opts.tags;
                    if (opts.defacs !== undefined)
                        params.defacs = opts.defacs;
                    const hasParams = Object.keys(params).length > 0;
                    const ctrl = hasParams
                        ? await tinode.createAccountBasic(opts.login, opts.password, params)
                        : await tinode.createAccountBasic(opts.login, opts.password);
                    // 仅 200 为成功：3xx（如要求补充验证）与 4xx 均视为失败
                    if ((ctrl.code ?? 200) !== 200) {
                        finish(new Error(`acc 失败: ${ctrl.code ?? 'unknown'} ${ctrl.text ?? ''}`));
                        return;
                    }
                    const p = ctrl.params ?? {};
                    const uid = typeof p.user === 'string' ? p.user : '';
                    if (!uid) {
                        finish(new Error('acc 未返回 user'));
                        return;
                    }
                    finish(null, {
                        uid,
                        token: typeof p.token === 'string' ? p.token : undefined,
                        expires: typeof p.expires === 'string' ? p.expires : undefined,
                    });
                }
                catch (e) {
                    finish(new Error(`acc 失败: ${commCodeText(e)}`));
                }
            })();
        };
        tinode.connect().catch(() => finish(new Error('连接超时：服务器不可达（20s）')));
    });
}
/**
 * 注册：{acc} 建号 + 立即登录（login:true）；落盘与 login 相同（0600 凭据 + accounts 行）。
 * 参数面为通用最小集：login/password 必填，可选 tags（fnd 发现）与 defacs（p2p 默认权限）。
 * 服务端失败（重名 409、要求验证 300、禁止注册 403 等）原样透传；任何失败路径不落盘。
 */
export async function register(opts) {
    const { login: loginName, password, tags, defacs } = opts;
    if (typeof loginName !== 'string' || !loginName)
        throw new Error('invalid_params: login 必填');
    if (loginName.includes(':'))
        throw new Error("invalid_params: login 不得含 ':'");
    if (typeof password !== 'string' || !password)
        throw new Error('invalid_params: password 必填');
    if (tags !== undefined && (!Array.isArray(tags) || tags.some((t) => typeof t !== 'string' || !t))) {
        throw new Error('invalid_params: tags 须为非空字符串数组');
    }
    if (defacs !== undefined) {
        if (typeof defacs !== 'object' || defacs === null)
            throw new Error('invalid_params: defacs 须为对象');
        if (defacs.auth !== undefined && typeof defacs.auth !== 'string') {
            throw new Error('invalid_params: defacs.auth 须为字符串');
        }
        if (defacs.anon !== undefined && typeof defacs.anon !== 'string') {
            throw new Error('invalid_params: defacs.anon 须为字符串');
        }
    }
    const r = await registerAccount({
        wsUrl: opts.wsUrl,
        apiKey: opts.apiKey,
        login: loginName,
        password,
        tags,
        defacs,
    });
    if (!r.token)
        throw new Error('acc 未返回 token（服务端配置？）');
    persistAccount(opts.userRoot, opts.wsUrl, loginName, { uid: r.uid, token: r.token, expires: r.expires });
    return { uid: r.uid, token: r.token, expires: r.expires };
}
/**
 * 一次性短连接注销：hi → login basic →（校验 uid）→ del{what:'user', hard:true}。
 * 服务端删除当前账号（鉴权记录、名下群/消息、订阅关系、用户记录），不可逆。
 */
function deleteAccountServer(opts) {
    return new Promise((resolve, reject) => {
        const Ctor = loadSdk();
        const { host, secure } = parseWsUrl(opts.wsUrl);
        const tinode = new Ctor({
            appName: 'knowhub/0.1',
            host,
            secure,
            apiKey: opts.apiKey,
            transport: 'ws',
            platform: 'web',
        });
        try {
            tinode.enableLogging(false);
        }
        catch {
            /* ignore */
        }
        let settled = false;
        const finish = (err, val) => {
            if (settled)
                return;
            settled = true;
            clearTimeout(timer);
            try {
                tinode.disconnect();
            }
            catch {
                /* ignore */
            }
            if (err)
                reject(err);
            else
                resolve(val);
        };
        const timer = setTimeout(() => finish(new Error('连接超时：服务器不可达（20s）')), 20000);
        tinode.onConnect = () => {
            void (async () => {
                let uid;
                try {
                    const ctrl = await tinode.loginBasic(opts.login, opts.password);
                    if ((ctrl.code ?? 200) !== 200) {
                        finish(new Error(`login 失败: ${ctrl.code ?? 'unknown'} ${ctrl.text ?? ''}`));
                        return;
                    }
                    const p = ctrl.params ?? {};
                    uid = typeof p.user === 'string' ? p.user : '';
                    if (!uid) {
                        finish(new Error('login 未返回 user'));
                        return;
                    }
                }
                catch (e) {
                    finish(new Error(`login 失败: ${commCodeText(e)}`));
                    return;
                }
                // 先校验身份再删：uid 不符时不得发 del（防误删他人账号）。
                if (opts.uid !== undefined && uid !== opts.uid) {
                    finish(new Error(`account_mismatch: 登录得到 ${uid}，与目标账号 ${opts.uid} 不符，未删除任何数据`));
                    return;
                }
                try {
                    // SDK delCurrentUser 成功时 resolve undefined（不返回 ctrl）；失败（>=400）才 reject CommError。
                    await tinode.delCurrentUser(true);
                    finish(null, { uid });
                }
                catch (e) {
                    finish(new Error(`del user 失败: ${commCodeText(e)}`));
                }
            })();
        };
        tinode.connect().catch(() => finish(new Error('连接超时：服务器不可达（20s）')));
    });
}
/**
 * 注销账号：basic 口令重验 →（可选 uid 校验）→ `{del what:'user', hard:true}` 自删服务端账号；
 * 成功后删本地凭据条目 + accounts 行（同 logout）。任何失败路径不删本地数据。
 * 服务端若配置 permanent_accounts 会拒删并回 422 policy violation（原样透传）。
 */
export async function deleteAccount(opts) {
    const { login: loginName, password } = opts;
    if (typeof loginName !== 'string' || !loginName)
        throw new Error('invalid_params: login 必填');
    if (loginName.includes(':'))
        throw new Error("invalid_params: login 不得含 ':'");
    if (typeof password !== 'string' || !password)
        throw new Error('invalid_params: password 必填');
    const r = await deleteAccountServer({
        wsUrl: opts.wsUrl,
        apiKey: opts.apiKey,
        login: loginName,
        password,
        uid: opts.uid,
    });
    logout(opts.userRoot, r.uid);
    return { uid: r.uid };
}
/** 登出（用户级）：删目标 uid 凭据 + accounts 行；幂等；不碰项目数据。 */
export function logout(userRoot, uid) {
    const paths = userPaths(userRoot);
    deleteCredentials(paths.credentials, uid);
    if (!existsSync(paths.db))
        return;
    const reg = new Registry(paths.db);
    try {
        reg.removeAccount(uid);
    }
    finally {
        reg.close();
    }
}
