/**
 * 项目级订阅的纯函数辅助。
 *
 * 订阅只存项目库 `im.project.db` 的 subscriptions 表（topic PK, kind peer|group），
 * 初始为空、经 API 管理；本模块只做归一化/前缀校验/增删变换，不碰文件系统。
 * 用户级订阅固定为 me（登录握手内完成），不在此表里。
 */

export interface Subscriptions {
  /** p2p 对端 uid（usr…） */
  peers: string[];
  /** 群 topic（grp…） */
  groups: string[];
}

export const EMPTY_SUBSCRIPTIONS: Subscriptions = { peers: [], groups: [] };

function onlyStrings(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x.length > 0) : [];
}

function uniqueSorted(xs: string[]): string[] {
  return [...new Set(xs)].sort();
}

/** 归一化：去重排序、过滤类型不符的项；不校验前缀（读侧宽容）。 */
export function normalizeSubscriptions(raw: unknown): Subscriptions {
  const o = (raw ?? {}) as Record<string, unknown>;
  return {
    peers: uniqueSorted(onlyStrings(o.peers)),
    groups: uniqueSorted(onlyStrings(o.groups)),
  };
}

/** 目标是否在订阅列表里（peers 与 groups 分开存，但按 topic 判断）。 */
export function hasSubscription(subs: Subscriptions, topic: string): boolean {
  return subs.peers.includes(topic) || subs.groups.includes(topic);
}

/** 校验订阅项前缀：p2p 必须 usr，群必须 grp。 */
export function assertSubscriptionTopic(topic: string): 'peer' | 'group' {
  if (/^usr\S+$/.test(topic)) return 'peer';
  if (/^grp\S+$/.test(topic)) return 'group';
  throw new Error(`invalid_topic: 订阅项必须是 usr 开头的 uid 或 grp 开头的群 topic（收到 ${topic}）`);
}
