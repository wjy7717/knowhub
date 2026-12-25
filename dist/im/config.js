/**
 * 存储路径与凭据文件存取。
 *
 * 根路径全部由宿主注入（用户级根 + 项目级根），不读 env、不提供默认目录。
 * 统一命名 `im.<域>.<扩展名>`：用户级 `im.user.db` + `im.credentials.json`，项目级 `im.project.db`。
 * 凭据整文件 `Record<uid, Credentials>`，恒 0600、不存 password。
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
function readCredentialsFile(path) {
    let raw;
    try {
        raw = readFileSync(path, 'utf8');
    }
    catch (e) {
        // 只有不存在才当空文件；其它读取错误（权限等）向上抛，避免 save 时静默覆盖丢凭据。
        if (e.code === 'ENOENT')
            return {};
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
    if (!v || typeof v !== 'object' || Array.isArray(v)) {
        throw new Error(`凭据文件格式非法（${path}）：应为 uid → Credentials 对象`);
    }
    return v;
}
/** 原子写整个凭据文件（临时文件 + rename；临时文件恒 0600）。 */
function writeCredentialsFile(path, all) {
    mkdirSync(dirname(path), { recursive: true });
    const tmp = `${path}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`;
    writeFileSync(tmp, JSON.stringify(all, null, 2), { mode: 0o600 });
    renameSync(tmp, path);
}
export function loadCredentials(path, uid) {
    const all = readCredentialsFile(path);
    const c = all[uid];
    if (!c || typeof c !== 'object' || typeof c.login !== 'string')
        return null;
    return c;
}
/** 整文件 Record<uid,Credentials> 读-改-写（只改目标 uid，保留其他账号）。 */
export function saveCredentials(path, uid, creds) {
    const all = readCredentialsFile(path);
    all[uid] = creds;
    writeCredentialsFile(path, all);
}
/** 删除指定 uid 凭据；删完无任何键时删除整个文件。 */
export function deleteCredentials(path, uid) {
    const all = readCredentialsFile(path);
    if (!Object.hasOwn(all, uid))
        return;
    delete all[uid];
    if (Object.keys(all).length === 0) {
        rmSync(path, { force: true });
        return;
    }
    writeCredentialsFile(path, all);
}
/** uid → login 映射（列表展示用）；文件缺失返回 {}，文件损坏抛错（不静默吞）。 */
export function credentialLogins(path) {
    const all = readCredentialsFile(path);
    const out = {};
    for (const [uid, c] of Object.entries(all)) {
        if (c && typeof c === 'object' && typeof c.login === 'string')
            out[uid] = c.login;
    }
    return out;
}
