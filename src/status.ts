/**
 * knowhub 未读状态生产：<projectRoot>/status.json {unread, from, subject, ts, display, drained}。
 *
 * - engine onMessage 回调写入：per-topic maxSeq 推进，unread = Σ max(0, maxSeq - drainedSeq)。
 * - drained(topic, seq)：browse 排空后推进本地已读 seq，unread 随之减少；drained 持久化在
 *   status.json，configureStatus 启动/切根时恢复，onMessage 忽略 seq<=drained 的 backfill 重放。
 * - from/subject/ts 取当前仍未读的最新一条消息（subject = 首行截 40 字）。
 * - display 缺省 true；configureStatus 启动时读回；setDisplay 供 statusline-display 切换。
 * - 原子写（临时文件 + rename）；不联网、不查库（statusline 只读本文件）。
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { MessageRecord } from './im/index.js';
import { atomicWriteFile } from './paths.js';

export interface StatusFile {
  unread: number;
  from: string;
  subject: string;
  ts: string;
  display: boolean;
  /** 每个 topic 已排空（已读）的最大 seq；重启后据此屏蔽 backfill 重放（idempotent）。 */
  drained: Record<string, number>;
  [key: string]: unknown;
}

const SUBJECT_MAX = 40;

let configuredRoot: string | null = null;
let display = true;
let maxSeq = new Map<string, number>();
let drainedSeq = new Map<string, number>();
/** 每个 topic 当前未读的最新一条（seq > drainedSeq 时保留）。 */
let lastUnread = new Map<string, { seq: number; from: string; subject: string; ts: string }>();

function statusPath(root: string): string {
  return join(root, 'status.json');
}

function atomicWriteJson(path: string, value: unknown): void {
  atomicWriteFile(path, JSON.stringify(value, null, 2));
}

function readStatusRaw(root: string): Record<string, unknown> | null {
  let raw: string;
  try {
    raw = readFileSync(statusPath(root), 'utf8');
  } catch {
    return null;
  }
  try {
    const v = JSON.parse(raw) as unknown;
    if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
    return v as Record<string, unknown>;
  } catch {
    return null;
  }
}

/** 从持久化 status.json 恢复 per-topic drained（只接受正整数 seq；缺失/非法忽略）。 */
function restoreDrained(existing: Record<string, unknown> | null): Map<string, number> {
  const out = new Map<string, number>();
  const raw = existing?.drained;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [topic, seq] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof topic === 'string' && topic !== '' && typeof seq === 'number' && Number.isFinite(seq) && seq > 0) {
      out.set(topic, seq);
    }
  }
  return out;
}

/**
 * 配置当前项目根并读回持久化的 display 标志（缺省 true）与 per-topic drained。
 * 同一根重复调用（如 engineOptions 探测）只刷新 display、保留未读计数；
 * 切换到不同根才重置内存计数，并从该根已有 status.json 恢复 drained（重启后屏蔽重放）。
 */
export function configureStatus(projectRoot: string): void {
  const existing = readStatusRaw(projectRoot);
  display = typeof existing?.display === 'boolean' ? existing.display : true;
  if (configuredRoot === projectRoot) return;
  configuredRoot = projectRoot;
  maxSeq = new Map();
  drainedSeq = restoreDrained(existing);
  lastUnread = new Map();
}

function firstLineSubject(content: string): string {
  const line = String(content ?? '').split(/\r?\n/, 1)[0] ?? '';
  return line.trim().slice(0, SUBJECT_MAX);
}

function computeUnread(): number {
  let total = 0;
  for (const [topic, mx] of maxSeq) {
    const dr = drainedSeq.get(topic) ?? 0;
    total += Math.max(0, mx - dr);
  }
  return total;
}

/** 取当前仍未读的最新一条消息（按 ts 比较，ts 缺失时按到达顺序）。 */
function latestUnread(): { from: string; subject: string; ts: string } | null {
  let best: { from: string; subject: string; ts: string } | null = null;
  for (const [topic, entry] of lastUnread) {
    if (entry.seq <= (drainedSeq.get(topic) ?? 0)) continue;
    if (!best || best.ts === '' || entry.ts === '' || entry.ts >= best.ts) {
      best = { from: entry.from, subject: entry.subject, ts: entry.ts };
    }
  }
  return best;
}

function persist(): void {
  if (!configuredRoot) return;
  // 跨进程：statusline-display CLI 是独立进程，可能已改盘上的 display 标志；
  // 每次落盘前从磁盘重读 display，避免用本进程启动时的旧值把切换覆盖回去。
  const existing = readStatusRaw(configuredRoot);
  if (typeof existing?.display === 'boolean') display = existing.display;
  const latest = latestUnread();
  const drainedOut: Record<string, number> = {};
  for (const [topic, seq] of drainedSeq) {
    if (seq > 0) drainedOut[topic] = seq;
  }
  const data: StatusFile = {
    unread: computeUnread(),
    from: latest?.from ?? '',
    subject: latest?.subject ?? '',
    ts: latest?.ts ?? '',
    display,
    drained: drainedOut,
  };
  atomicWriteJson(statusPath(configuredRoot), data);
}

/** engine onMessage 回调：更新 per-topic maxSeq 与未读最新消息并原子写 status.json。 */
export function onMessage(m: MessageRecord): void {
  if (!configuredRoot) return;
  const topic = m.topic;
  const seq = m.seq;
  if (typeof topic !== 'string' || typeof seq !== 'number' || !Number.isFinite(seq)) return;
  const dr = drainedSeq.get(topic) ?? 0;
  // 重启后 backfill 会重放历史消息（含自己 noecho 发布的消息）：seq 不超过已持久化的 drained 一律忽略。
  if (seq <= dr) return;
  maxSeq.set(topic, Math.max(maxSeq.get(topic) ?? 0, seq));
  if (seq > dr) {
    const prev = lastUnread.get(topic);
    if (!prev || prev.ts === '' || m.ts === '' || m.ts >= prev.ts) {
      lastUnread.set(topic, {
        seq,
        from: m.from_uid ?? '',
        subject: firstLineSubject(m.content),
        ts: m.ts ?? '',
      });
    }
  }
  persist();
}

/** browse 排空后推进本地已读 seq（单调不减），重算未读并原子写 status.json。 */
export function drained(topic: string, seq: number): void {
  if (!configuredRoot) return;
  if (typeof topic !== 'string' || typeof seq !== 'number' || !Number.isFinite(seq)) return;
  drainedSeq.set(topic, Math.max(drainedSeq.get(topic) ?? 0, seq));
  const entry = lastUnread.get(topic);
  if (entry && entry.seq <= (drainedSeq.get(topic) ?? 0)) lastUnread.delete(topic);
  persist();
}

/** 切换某项目 status.json 的 display 标志（保留其它字段；文件缺失时创建最小结构）。 */
export function setDisplay(projectRoot: string, show: boolean): void {
  const path = statusPath(projectRoot);
  let base: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      base = parsed as Record<string, unknown>;
    }
  } catch {
    /* 文件缺失或损坏：以最小结构重建 */
  }
  const next = {
    unread: 0,
    from: '',
    subject: '',
    ts: '',
    ...base,
    display: show,
  };
  atomicWriteJson(path, next);
  if (configuredRoot === projectRoot) display = show;
}
