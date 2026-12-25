/**
 * knowhub 落盘路径与自有配置（config.json）存取。
 *
 * 用户级根：~/.qwen/knowhub（engine 的 im.user.db/im.credentials.json + knowhub 自有 config.json/projects/）。
 * 项目级根：<项目>/.qwen/knowhub（engine 的 im.project.db + knowhub 的 status.json）。
 * 路径只依赖 os.homedir() 与调用方传入的 workspace，不读其它 env（便于测试隔离 HOME）。
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { BUILTIN_API_KEY } from './builtin.js';

/** 原子写文本文件（临时文件 + rename；自动建目录；可选 mode）。status.ts 与 cli.ts 共用。 */
export function atomicWriteFile(path: string, content: string, mode?: number): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`;
  writeFileSync(tmp, content, mode === undefined ? undefined : { mode });
  renameSync(tmp, path);
}

/** 用户级根目录：join(homedir(), '.qwen', 'knowhub')。 */
export function knowhubHome(): string {
  return join(homedir(), '.qwen', 'knowhub');
}

/** 项目级根目录：join(workspace, '.qwen', 'knowhub')。 */
export function projectRoot(workspace: string): string {
  return join(workspace, '.qwen', 'knowhub');
}

function configPath(home: string): string {
  return join(home, 'config.json');
}

/** config.json 结构：只承载部署级 api_key（不含用户凭据/口令）。 */
interface KnowhubConfig {
  api_key?: string;
  [key: string]: unknown;
}

function readConfig(home: string): KnowhubConfig {
  const path = configPath(home);
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw e;
  }
  let v: unknown;
  try {
    v = JSON.parse(raw) as unknown;
  } catch (e) {
    // 损坏文件读时即抛错，不静默当 {}：避免下一次 saveApiKey 覆盖冲掉原内容。
    throw new Error(`config.json 损坏（${path}）：${(e as Error).message}`);
  }
  if (!v || typeof v !== 'object' || Array.isArray(v)) {
    throw new Error(`config.json 格式非法（${path}）：应为 JSON 对象`);
  }
  return v as KnowhubConfig;
}

/** 读 api_key：文件缺失或字段缺失/空 → null；文件损坏抛错。 */
export function loadApiKey(home: string): string | null {
  const cfg = readConfig(home);
  const key = cfg.api_key;
  if (typeof key !== 'string' || key.trim() === '') return null;
  return key;
}

/** 编译时内置的 API key；源码占位符或空值视为未内置。 */
export function builtinApiKey(): string | null {
  const key = typeof BUILTIN_API_KEY === 'string' ? BUILTIN_API_KEY.trim() : '';
  if (key === '' || key.includes('__KNOWHUB_BUILTIN_API_KEY__')) return null;
  return key;
}

/** 原子写 config.json 的 api_key（临时文件 + rename，0600；保留文件里其它键）。 */
export function saveApiKey(home: string, key: string): void {
  if (typeof key !== 'string' || key.trim() === '') {
    throw new Error('invalid_params: api_key 不能为空');
  }
  const cfg = readConfig(home);
  const next: KnowhubConfig = { ...cfg, api_key: key };
  const path = configPath(home);
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`;
  writeFileSync(tmp, JSON.stringify(next, null, 2), { mode: 0o600 });
  renameSync(tmp, path);
}
