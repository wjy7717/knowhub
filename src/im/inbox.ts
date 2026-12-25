/**
 * 消息缓冲、seq 游标持久化、wait 长轮询、onMessage 回调。
 * 取消消息缓存层：消息只入内存 buffer（不落盘），历史由 getHistory 直取服务端。
 * 身份取登录协议给出的 uid（client.userId），不在本地存储身份。
 */

import type { Registry } from './registry.js';
import type { TinodeClient } from './tinode_client.js';
import type { MessageRecord } from './models.js';

export interface InboxOptions {
  registry: Registry;
  client: TinodeClient;
  /** 新消息到达回调：每条新入缓冲的 (topic,seq) 触发一次（推送与 backfill 均算；去重仅限当前缓冲）。 */
  onMessage?: (m: MessageRecord) => void;
}

type ServerData = {
  topic?: string;
  seq?: number;
  ts?: string;
  from?: string;
  head?: Record<string, unknown>;
  content?: unknown;
};

const WAIT_MAX_SECONDS = 60;

export class Inbox {
  private readonly registry: Registry;
  private readonly client: TinodeClient;
  private readonly onMessage?: (m: MessageRecord) => void;
  private buffer: MessageRecord[] = [];
  private waiters: Array<{ fire: () => void; timer: NodeJS.Timeout }> = [];

  constructor(opts: InboxOptions) {
    this.registry = opts.registry;
    this.client = opts.client;
    this.onMessage = opts.onMessage;
  }

  /** 登录完成后才有身份；未登录时不入缓冲。 */
  private get uid(): string | null {
    return this.client.userId;
  }

  /**
   * 收到 {data}：入缓冲并唤醒等待者；新 (topic,seq) 触发 onMessage 一次。
   * 去重只针对当前缓冲内容：同一 (topic,seq) 已在 buffer 里时不重复入队/触发；
   * 一旦被 readMessages 排空，同 (topic,seq) 再次到达仍会重新入缓冲并触发 onMessage。
   */
  ingest(data: ServerData): void {
    const uid = this.uid;
    const topic = data.topic;
    const seq = data.seq;
    if (!uid || !topic || typeof seq !== 'number') return;
    const record: MessageRecord = {
      topic,
      seq,
      ts: data.ts ?? '',
      from_uid: data.from ?? '',
      content: String(data.content ?? ''),
    };

    if (!this.buffer.some((m) => m.topic === topic && m.seq === seq)) {
      this.buffer.push(record);
      if (this.onMessage) {
        try {
          this.onMessage(record);
        } catch {
          /* 宿主回调异常不影响主流程 */
        }
      }
    }
    this.wakeWaiters();
  }

  private wakeWaiters(): void {
    for (const w of this.waiters) {
      clearTimeout(w.timer);
      w.fire();
    }
    this.waiters = [];
  }

  private waitForMessage(seconds: number): Promise<void> {
    if (this.buffer.length > 0) return Promise.resolve();
    const secs = Math.min(Math.max(seconds, 0), WAIT_MAX_SECONDS);
    return new Promise<void>((resolve) => {
      const entry = { fire: resolve, timer: setTimeout(() => {
        this.waiters = this.waiters.filter((w) => w !== entry);
        resolve();
      }, secs * 1000) };
      this.waiters.push(entry);
    });
  }

  /** 排空缓冲（可按 topic），推进游标并回已读；返回按 (topic, seq) 排序的消息。 */
  async readMessages(opts: { topic?: string; wait_seconds?: number; limit?: number } = {}): Promise<MessageRecord[]> {
    const uid = this.uid;
    if (!uid) throw new Error('not_logged_in: 尚未取得身份（uid）');
    if ((opts.wait_seconds ?? 0) > 0 && this.buffer.length === 0) {
      await this.waitForMessage(opts.wait_seconds!);
    }
    const all = this.buffer;
    this.buffer = [];
    const filtered = opts.topic ? all.filter((m) => m.topic === opts.topic) : all;
    const others = opts.topic ? all.filter((m) => m.topic !== opts.topic) : [];
    const limit = Math.max(opts.limit ?? 50, 1);
    const taken = filtered.slice(0, limit);
    const remaining = filtered.slice(limit);
    this.buffer = [...others, ...remaining];

    const maxByTopic = new Map<string, number>();
    for (const m of taken) maxByTopic.set(m.topic, Math.max(maxByTopic.get(m.topic) ?? 0, m.seq));
    for (const [t, s] of maxByTopic) {
      const cur = this.registry.getCursor(uid, t);
      if (s > cur) this.registry.setCursor(uid, t, s);
      try {
        await this.client.noteRead(t, s);
      } catch {
        /* 已读回执失败不阻塞读取 */
      }
    }
    taken.sort((a, b) => (a.topic === b.topic ? a.seq - b.seq : a.topic < b.topic ? -1 : 1));
    return taken;
  }

  /** 按游标从服务端补拉一个 topic 的缺口。 */
  async backfill(topic: string): Promise<number> {
    const uid = this.uid;
    if (!uid) throw new Error('not_logged_in: 尚未取得身份（uid）');
    const since = this.registry.getCursor(uid, topic) + 1;
    const rows = await this.client.getData(topic, { since, limit: 100 });
    for (const r of rows) this.ingest(r as ServerData);
    return rows.length;
  }
}
