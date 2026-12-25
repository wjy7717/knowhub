// 构建后把 API key 写入 dist/builtin.js：KNOWHUB_BUILTIN_API_KEY > KNOWHUB_API_KEY > 官方 demo 默认 key。
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const DEFAULT_DEMO_API_KEY = 'AQEAAAABAAD_rAp4DJh05a1HAwFT3A6K';
const MARKER = '__KNOWHUB_BUILTIN_API_KEY__';
const file = join(process.cwd(), 'dist', 'builtin.js');

const source = readFileSync(file, 'utf8');
if (!source.includes(MARKER)) {
  throw new Error(`dist/builtin.js 缺少占位符 ${MARKER}`);
}
const value =
  process.env.KNOWHUB_BUILTIN_API_KEY ?? process.env.KNOWHUB_API_KEY ?? DEFAULT_DEMO_API_KEY;
if (/[\r\n]/.test(value)) {
  throw new Error('内置 API key 不能包含换行');
}
const escaped = JSON.stringify(value.trim()).slice(1, -1);
writeFileSync(file, source.replace(MARKER, escaped), 'utf8');
