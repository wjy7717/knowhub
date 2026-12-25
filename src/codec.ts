/**
 * 知识消息编解码与过滤（纯函数，无第三方依赖，不碰文件系统）。
 *
 * 序列化格式（2026-12-25 定稿：标题 + 正文 + 分类，走 SDK Drafty.parse）：
 *   第 1 行 = 标题；第 2..n-1 行 = 正文；末行 = 分类标签 `#事实`/`#技能`/`#画像`。
 *   发送时交 SDK tinode.publish（字符串），由 Drafty.parse 自动拼成 Drafty；
 *   接收端 IM 层把 Drafty 的 BR 还原为 \n 得回字符串，本模块按行拆 title/body/category。
 *
 * 条目鉴别：末行必须是唯一合法分类标签；无分类/多个/非法/缺正文 → 一律 skip（人类聊天被跳过）。
 * 写入侧约束：标题单行 ≤80（空白压单空格）、正文非空、分类为 fact/skill/profile。
 */

export type Category = 'fact' | 'skill' | 'profile';

export const CATEGORY_TO_TAG: Record<Category, string> = {
  fact: '#事实',
  skill: '#技能',
  profile: '#画像',
};
const TAG_TO_CATEGORY: Record<string, Category> = {
  '#事实': 'fact',
  '#技能': 'skill',
  '#画像': 'profile',
};

export const TITLE_MAX = 80;

/** 解析后的知识条目（不含消息元数据）。 */
export interface ParsedEntry {
  category: Category;
  title: string;
  body: string;
}

/** 带消息元数据、可直接展示/过滤的条目。 */
export interface Entry extends ParsedEntry {
  ts: string;
  from_uid: string;
  seq: number;
}

export interface RawMessage {
  content: string;
  ts: string;
  from_uid: string;
  seq: number;
}

export interface FilterOptions {
  keyword?: string;
  date_from?: string;
  date_to?: string;
  category?: Category;
  offset?: number;
  limit?: number;
}

export interface FilterResult {
  entries: Entry[];
  total: number;
  skipped: number;
}

/** 标题归一化：空白压成单空格并去首尾空白（不截断，长度校验由调用方另行检查）。 */
export function normalizeTitle(title: string): string {
  return title.replace(/\s+/g, ' ').trim();
}

/**
 * 编码知识条目为 markdown 字符串（交 SDK Drafty.parse）：
 * 第 1 行标题、中间正文、末行分类标签 `#事实/#技能/#画像`。
 * 标题应已通过 normalizeTitle 与长度校验。
 */
export function encodeEntry(e: ParsedEntry): string {
  const title = normalizeTitle(e.title);
  const tag = CATEGORY_TO_TAG[e.category];
  return `${title}\n${e.body}\n${tag}`;
}

/**
 * 解析单条消息（内容为 IM 层把 Drafty BR 还原为 \n 后的字符串）。
 * 规则：末行恰为一个合法分类标签；首行标题非空且 ≤80 码点；中间正文非空。任一不满足 → null。
 * 注意：SDK Drafty.parse 会剥掉成对 markdown 定界符（`…`/`**…**`/`_…_`/`~~…~~`），还原的正文已不含它们。
 */
export function parseEntry(content: string): ParsedEntry | null {
  if (typeof content !== 'string' || content === '') return null;
  const lines = content.split('\n');
  while (lines.length > 0 && lines[lines.length - 1].trim() === '') lines.pop();
  if (lines.length < 3) return null;
  const category = TAG_TO_CATEGORY[lines[lines.length - 1].trim()];
  if (!category) return null;
  const title = lines[0].trim();
  if (title === '' || Array.from(title).length > TITLE_MAX) return null;
  const body = lines.slice(1, -1).join('\n');
  if (body.trim() === '') return null;
  return { category, title, body };
}

// ---------------------------------------------------------------------------
// 过滤
// ---------------------------------------------------------------------------

function cmpTs(a: string, b: string): number {
  const na = Date.parse(a);
  const nb = Date.parse(b);
  if (Number.isFinite(na) && Number.isFinite(nb)) return na === nb ? 0 : na < nb ? -1 : 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

/** 日期过滤边界：纯日期字符串按 UTC 当日 00:00:00 / 23:59:59.999 展开；完整 ISO 原样。 */
function boundaryMs(s: string, endOfDay: boolean): number {
  const v = s.trim();
  const full = DATE_ONLY.test(v) ? `${v}${endOfDay ? 'T23:59:59.999Z' : 'T00:00:00.000Z'}` : v;
  return Date.parse(full);
}

/**
 * 解析原始消息并按关键词/日期/分类过滤，ts 降序（同 ts 按 seq 降序）分页。
 * 无 latest-wins、无墓碑、无过期。skipped = 不合规（含人类聊天）消息数。
 */
export function filterEntries(raw: RawMessage[], opts: FilterOptions): FilterResult {
  let skipped = 0;
  const keyword = opts.keyword !== undefined ? opts.keyword.toLowerCase() : undefined;
  const fromMs = opts.date_from !== undefined ? boundaryMs(opts.date_from, false) : undefined;
  const toMs = opts.date_to !== undefined ? boundaryMs(opts.date_to, true) : undefined;

  const entries: Entry[] = [];
  for (const msg of raw) {
    const parsed = parseEntry(msg.content);
    if (!parsed) {
      skipped++;
      continue;
    }
    if (opts.category !== undefined && parsed.category !== opts.category) continue;
    if (keyword !== undefined) {
      const hay = `${parsed.title}\n${parsed.body}`.toLowerCase();
      if (!hay.includes(keyword)) continue;
    }
    if (fromMs !== undefined && Number.isFinite(fromMs)) {
      const t = Date.parse(msg.ts);
      if (Number.isFinite(t) && t < fromMs) continue;
    }
    if (toMs !== undefined && Number.isFinite(toMs)) {
      const t = Date.parse(msg.ts);
      if (Number.isFinite(t) && t > toMs) continue;
    }
    entries.push({
      category: parsed.category,
      title: parsed.title,
      body: parsed.body,
      ts: msg.ts,
      from_uid: msg.from_uid,
      seq: msg.seq,
    });
  }

  entries.sort((a, b) => cmpTs(b.ts, a.ts) || b.seq - a.seq);

  const total = entries.length;
  const offset =
    opts.offset !== undefined && Number.isFinite(opts.offset) ? Math.max(0, Math.floor(opts.offset)) : 0;
  const page =
    opts.limit !== undefined && Number.isFinite(opts.limit)
      ? entries.slice(offset, offset + Math.max(0, Math.floor(opts.limit)))
      : entries.slice(offset);
  return { entries: page, total, skipped };
}
