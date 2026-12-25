/**
 * knowhub statusLine 入口（编译为 dist/statusline.js，宿主 ui.statusLine command 模式调用）。
 *
 * - 只读本地缓存文件（不联网、不查库）：KNOWHUB_STATUS_CACHE 否则 <cwd>/.qwen/knowhub/status.json。
 * - stdin 是宿主传入的会话 JSON，只取 model.display_name（去掉前导 `[...] ` 前缀）；坏/空输入容忍。
 * - 分支：缺失→「○ knowhub 未接入」；display=false→「○ 未读提示已隐藏」；损坏→「⚠ 状态缓存损坏」；
 *   unread>0→「⬤ knowhub 未读 N · from: subject · ts」；否则「○ knowhub 无未读」。
 * - 第一行永远非空、总行数 ≤2；第二行仅在取到模型名时输出。
 */
import { readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
/** 读全部 stdin（TTY/无输入时按空串处理，避免挂起）。 */
export async function readStdin() {
    const stdin = process.stdin;
    if (stdin.isTTY)
        return '';
    const chunks = [];
    try {
        for await (const chunk of stdin) {
            chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
        }
    }
    catch {
        /* 读 stdin 失败按空输入处理 */
    }
    return Buffer.concat(chunks).toString('utf8');
}
/** 从宿主 stdin JSON 取模型名；解析失败/缺失 → 空串；去掉 `[...] ` 前缀。 */
export function modelFromStdin(raw) {
    if (!raw || raw.trim() === '')
        return '';
    try {
        const v = JSON.parse(raw);
        if (!v || typeof v !== 'object')
            return '';
        const model = v.model;
        if (!model || typeof model !== 'object')
            return '';
        const name = model.display_name;
        if (typeof name !== 'string')
            return '';
        return name.replace(/^\[[^\]]*\]\s*/, '').trim();
    }
    catch {
        return '';
    }
}
/** 缓存路径：env KNOWHUB_STATUS_CACHE > $PWD/.qwen/knowhub/status.json。 */
export function statusCachePath(cwd = process.cwd()) {
    const fromEnv = process.env.KNOWHUB_STATUS_CACHE;
    if (fromEnv && fromEnv.trim() !== '')
        return fromEnv;
    return join(cwd, '.qwen', 'knowhub', 'status.json');
}
/** 渲染两行以内文案：首行（未读状态）+ 可选第二行（模型名）。 */
export function renderStatusLine(cachePath, model) {
    let first;
    let raw;
    try {
        raw = readFileSync(cachePath, 'utf8');
    }
    catch (e) {
        if (e.code === 'ENOENT') {
            first = '○ knowhub 未接入';
            return model ? [first, model] : [first];
        }
        first = '⚠ 状态缓存损坏';
        return model ? [first, model] : [first];
    }
    let data;
    try {
        const v = JSON.parse(raw);
        if (!v || typeof v !== 'object' || Array.isArray(v))
            throw new Error('not object');
        data = v;
    }
    catch {
        first = '⚠ 状态缓存损坏';
        return model ? [first, model] : [first];
    }
    if (data.display === false) {
        first = '○ 未读提示已隐藏';
    }
    else {
        const unread = data.unread;
        if (typeof unread !== 'number' || !Number.isFinite(unread) || unread < 0) {
            first = '⚠ 状态缓存损坏';
        }
        else if (unread > 0) {
            const from = typeof data.from === 'string' ? data.from : '';
            const subject = typeof data.subject === 'string' ? data.subject : '';
            const ts = typeof data.ts === 'string' ? data.ts : '';
            first = `⬤ knowhub 未读 ${unread} · ${from}: ${subject} · ${ts}`;
        }
        else {
            first = '○ knowhub 无未读';
        }
    }
    return model ? [first, model] : [first];
}
async function main() {
    const stdin = await readStdin();
    const model = modelFromStdin(stdin);
    const lines = renderStatusLine(statusCachePath(), model);
    process.stdout.write(lines.join('\n') + '\n');
}
const isMain = (() => {
    const arg = process.argv[1];
    if (!arg)
        return false;
    try {
        return realpathSync(arg) === realpathSync(fileURLToPath(import.meta.url));
    }
    catch {
        return false;
    }
})();
if (isMain) {
    main().catch(() => {
        // 兜底：statusLine 任何异常都必须输出可见文案（不超过 2 行）
        process.stdout.write('⚠ 状态缓存损坏\n');
    });
}
