/**
 * 存储路径与凭据文件存取。
 *
 * 根路径全部由宿主注入（用户级根 + 项目级根），不读 env、不提供默认目录。
 * 统一命名 `im.<域>.<扩展名>`：用户级 `im.user.db` + `im.credentials.json`，项目级 `im.project.db`。
 * 凭据文件 `{serverUrl?, accounts: Record<uid, Credentials>}`：服务器地址与 token 同文件保存，
 * 恒 0600、不存 password；兼容读取旧版平铺 `Record<uid, Credentials>`。
 */
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
export function userPaths(userRoot) {
    const dir = userRoot;
    return {
        dir,
        db: join(dir, 'im.user.db'),
        credentials: join(dir, 'im.credentials.json'),
    };
}
export function projectPaths(projectRoot) {
    const dir = projectRoot;
    return { dir, db: join(dir, 'im.project.db') };
}
function isPlainObject(v) {
    return !!v && typeof v === 'object' && !Array.isArray(v);
}
function readCredentialsFile(path) {
    let raw;
    try {
        raw = readFileSync(path, 'utf8');
    }
    catch (e) {
        // 只有不存在才当空文件；其它读取错误（权限等）向上抛，避免 save 时静默覆盖丢凭据。
        if (e.code === 'ENOENT')
            return { accounts: {} };
        throw e;
    }
    let v;
    try {
        v = JSON.parse(raw);
    }
    catch (e) {
        // 损坏文件读时即抛错（不静默当 {}）：否则下一次 saveCredentials 会把其他账号 token 一并抹掉。
        throw new Error(`凭据文件损坏（${path}）：${e.message}`);
    }
    if (!isPlainObject(v)) {
        throw new Error(`凭据文件格式非法（${path}）：应为 {serverUrl?, accounts:{uid: Credentials}} 对象`);
    }
    const parseAccounts = (src) => {
        const accounts = {};
        for (const [uid, c] of Object.entries(src)) {
            if (isPlainObject(c) && typeof c.login === 'string')
                accounts[uid] = c;
        }
        return accounts;
    };
    if (Object.hasOwn(v, 'accounts')) {
        if (!isPlainObject(v.accounts)) {
            throw new Error(`凭据文件格式非法（${path}）：accounts 应为 uid → Credentials 对象`);
        }
        if (v.serverUrl !== undefined && typeof v.serverUrl !== 'string') {
            throw new Error(`凭据文件格式非法（${path}）：serverUrl 应为字符串`);
        }
        const serverUrl = typeof v.serverUrl === 'string' && v.serverUrl.trim() !== '' ? v.serverUrl.trim() : undefined;
        return serverUrl
            ? { serverUrl, accounts: parseAccounts(v.accounts) }
            : { accounts: parseAccounts(v.accounts) };
    }
    // 兼容旧版平铺 Record<uid, Credentials>
    return { accounts: parseAccounts(v) };
}
/** 原子写整个凭据文件（临时文件 + rename；临时文件恒 0600）。 */
function writeCredentialsFile(path, file) {
    mkdirSync(dirname(path), { recursive: true });
    const tmp = `${path}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`;
    const out = {};
    if (file.serverUrl !== undefined)
        out.serverUrl = file.serverUrl;
    out.accounts = file.accounts;
    writeFileSync(tmp, JSON.stringify(out, null, 2), { mode: 0o600 });
    renameSync(tmp, path);
}
function normalizeServerUrl(url) {
    const value = typeof url === 'string' ? url.trim() : '';
    if (value === '')
        throw new Error('invalid_params: 服务器地址不能为空');
    if (/[\r\n]/.test(value))
        throw new Error('invalid_params: 服务器地址不能包含换行');
    return value;
}
export function loadCredentials(path, uid) {
    const file = readCredentialsFile(path);
    const c = file.accounts[uid];
    if (!c || typeof c !== 'object' || typeof c.login !== 'string')
        return null;
    return c;
}
/** 整文件读-改-写（只改目标 uid，保留其他账号与 serverUrl；可同时更新 serverUrl）。 */
export function saveCredentials(path, uid, creds, serverUrl) {
    const file = readCredentialsFile(path);
    file.accounts[uid] = creds;
    if (serverUrl !== undefined)
        file.serverUrl = normalizeServerUrl(serverUrl);
    writeCredentialsFile(path, file);
}
/** 删除指定 uid 凭据；删完既无账号也无服务器地址时删除整个文件。 */
export function deleteCredentials(path, uid) {
    const file = readCredentialsFile(path);
    if (!Object.hasOwn(file.accounts, uid))
        return;
    delete file.accounts[uid];
    if (Object.keys(file.accounts).length === 0 && file.serverUrl === undefined) {
        rmSync(path, { force: true });
        return;
    }
    writeCredentialsFile(path, file);
}
/** uid → login 映射（列表展示用）；文件缺失返回 {}，文件损坏抛错（不静默吞）。 */
export function credentialLogins(path) {
    const file = readCredentialsFile(path);
    const out = {};
    for (const [uid, c] of Object.entries(file.accounts)) {
        if (c && typeof c === 'object' && typeof c.login === 'string')
            out[uid] = c.login;
    }
    return out;
}
/** 读用户级服务器地址（存 im.credentials.json 的 serverUrl）：缺失/空 → null；文件损坏抛错。 */
export function loadServerUrl(userRoot) {
    const file = readCredentialsFile(userPaths(userRoot).credentials);
    if (!file.serverUrl)
        return null;
    const value = file.serverUrl.trim();
    return value === '' ? null : value;
}
/** 原子写用户级服务器地址到 im.credentials.json 的 serverUrl（保留 accounts 与 token）。 */
export function saveServerUrl(userRoot, url) {
    const path = userPaths(userRoot).credentials;
    const file = readCredentialsFile(path);
    file.serverUrl = normalizeServerUrl(url);
    writeCredentialsFile(path, file);
}
