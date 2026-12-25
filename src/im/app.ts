/**
 * 精简 IM 编排层：组合 config/registry/tinode_client/inbox，暴露 knowhub 用到的群与消息操作。
 * 根路径与 apiKey 全部经构造参数注入；身份在登录后由协议给出（ctrl.params.user → client.userId）。
 * 磁盘布局、错误码与既有语义保持不变（not_subscribed/no_project/not_found/invalid_params/403…）。
 */

import { existsSync, mkdirSync } from 'node:fs';
import { basename } from 'node:path';
import { randomUUID } from 'node:crypto';
import { loadCredentials, loadServerUrl, projectPaths, userPaths, type ProjectPaths } from './config.js';
import { Registry, type AccountRecord } from './registry.js';
import { assertSubscriptionTopic, EMPTY_SUBSCRIPTIONS, type Subscriptions } from './subscriptions.js';
import { TinodeClient } from './tinode_client.js';
import { Inbox } from './inbox.js';
import type { MessageRecord } from './models.js';

export interface AgentAppOptions {
  /** 用户级根目录（宿主注入；无默认目录）。 */
  userRoot: string;
  /** 项目级根目录；缺省/空 → 无项目空间（消息/订阅/群类操作报 no_project）。 */
  projectRoot?: string | null;
  /** 宿主注入的部署级 API key。 */
  apiKey: string;
  /** 显式账号 uid；缺省用 active 账号。 */
  uid?: string;
  /** 新消息到达回调（只推新消息，不含订阅状态）。 */
  onMessage?: (m: MessageRecord) => void;
}

/** 把升序去重的 seq 列表合并为 delseq 区间（[low, hi)，单条传 {low}）。 */
function toDelseq(seqs: number[]): Array<{ low: number; hi?: number }> {
  const out: Array<{ low: number; hi?: number }> = [];
  let start = seqs[0];
  let prev = seqs[0];
  for (let i = 1; i <= seqs.length; i++) {
    const s = seqs[i];
    if (i < seqs.length && s === prev + 1) {
      prev = s;
      continue;
    }
    out.push(prev === start ? { low: start } : { low: start, hi: prev + 1 });
    if (i < seqs.length) {
      start = s;
      prev = s;
    }
  }
  return out;
}

export class AgentApp {
  readonly userRoot: string;
  /** 用户级库：accounts 等。 */
  readonly registry: Registry;
  readonly client: TinodeClient;
  /** 项目级路径；projectRoot 未注入时为 null（只订 me，消息/订阅/群类操作报 no_project）。 */
  readonly projectPaths: ProjectPaths | null;
  private readonly apiKey: string;
  private readonly account: AccountRecord;
  /** 项目级库：groups / memberships / cursors / subscriptions（每项目一份，游标互不影响）。 */
  private readonly project: Registry | null;
  private readonly inbox: Inbox | null;
  /** 已 attach 的 topic，避免重复订阅。 */
  private subscribed = new Set<string>();
  /** attach 失败的 topic（已退群等）：不再每次重试。 */
  private failed = new Set<string>();
  private closed = false;

  constructor(opts: AgentAppOptions) {
    if (!opts || typeof opts.userRoot !== 'string' || opts.userRoot.trim() === '') {
      throw new Error('invalid_params: userRoot 必填（宿主注入）');
    }
    if (typeof opts.apiKey !== 'string' || opts.apiKey.trim() === '') {
      throw new Error('invalid_params: apiKey 必填（宿主注入）');
    }
    this.userRoot = opts.userRoot;
    this.apiKey = opts.apiKey;
    const user = userPaths(opts.userRoot);

    // 无账号时不创建任何文件：先探测既有用户库，确认账号后才打开/建库。
    const wantUid = opts.uid;
    let account: AccountRecord | null = null;
    if (existsSync(user.db)) {
      const probe = new Registry(user.db);
      try {
        account = wantUid ? probe.getAccount(wantUid) : probe.getActiveAccount();
      } finally {
        probe.close();
      }
    }
    if (!account) {
      throw new Error(
        wantUid
          ? `no_account: accounts 表里没有 uid=${wantUid}，请先登录该账号`
          : 'no_account: 尚无登录账号，请先完成登录',
      );
    }
    this.account = account;
    const wsUrl = loadServerUrl(opts.userRoot);
    if (!wsUrl) {
      throw new Error(
        `not_configured: 缺少服务器地址（${user.credentials} 的 serverUrl），请先完成登录或在该文件配置服务器地址`,
      );
    }
    this.registry = new Registry(user.db);

    const projectRoot =
      typeof opts.projectRoot === 'string' && opts.projectRoot.trim() !== '' ? opts.projectRoot : null;
    const projPaths = projectRoot ? projectPaths(projectRoot) : null;
    if (projPaths) mkdirSync(projPaths.dir, { recursive: true });
    this.projectPaths = projPaths;
    this.project = projPaths ? new Registry(projPaths.db) : null;

    const creds = loadCredentials(user.credentials, account.uid);
    this.client = new TinodeClient({
      wsUrl,
      apiKey: this.apiKey,
      token: creds?.token,
      ua: projectRoot ? `knowhub/0.1 (${basename(projectRoot)})` : 'knowhub/0.1',
      onData: (d) => this.inbox?.ingest(d),
    });
    this.inbox = this.project
      ? new Inbox({ registry: this.project, client: this.client, onMessage: opts.onMessage })
      : null;
  }

  /** 释放资源：关闭连接与两个 Registry（幂等）。 */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.client.close();
    } catch {
      /* 关闭失败不阻塞其余资源释放 */
    }
    try {
      this.project?.close();
    } catch {
      /* ignore */
    }
    try {
      this.registry.close();
    } catch {
      /* ignore */
    }
  }

  /** 身份只认协议给出的 uid；未登录时抛错而不是回落到本地存储。 */
  get userId(): string {
    const u = this.client.userId;
    if (!u) throw new Error('not_logged_in: 尚未取得身份（uid）');
    return u;
  }

  private projectDb(): Registry {
    if (!this.project) {
      throw new Error('no_project: 未指定项目空间（宿主未注入 projectRoot），该操作不可用');
    }
    return this.project;
  }

  private inboxOrThrow(): Inbox {
    if (!this.inbox) {
      throw new Error('no_project: 未指定项目空间（宿主未注入 projectRoot），该操作不可用');
    }
    return this.inbox;
  }

  /** 现查订阅表：经 API 增删后下一次收发即生效，不需要重启。 */
  private subs(): Subscriptions {
    return this.project ? this.project.listSubscriptions() : { ...EMPTY_SUBSCRIPTIONS };
  }

  async start(): Promise<void> {
    await this.client.connect();
    const uid = this.userId;
    if (uid !== this.account.uid) {
      throw new Error(`account_mismatch: 凭据登录得到 ${uid}，与账号记录 ${this.account.uid} 不符，请重新登录`);
    }
    // 登记登录结果（照 tindroid addOrActivateAccount）：置为上次登录账号。
    this.registry.addOrActivateAccount(uid);
    // 离线恢复：只挂 me + 本项目订阅表的订阅项，按项目游标补拉缺口。
    await this.attachSubscriptions();
  }

  /** 项目级订阅（用户级只有 me，登录握手时已 attach）。列表为空 = 除 me 外什么都不订。 */
  private subscriptionTopics(): string[] {
    const s = this.subs();
    return [...s.peers, ...s.groups];
  }

  private async attachSubscriptions(): Promise<void> {
    const topics = this.subscriptionTopics();
    for (const t of topics) {
      if (this.failed.has(t)) continue;
      try {
        await this.client.subscribe(t);
        this.subscribed.add(t);
      } catch {
        this.failed.add(t); // 已退群/对方账号已删：不阻塞其余订阅，也不每次重试
      }
    }
    for (const t of topics) {
      if (!this.subscribed.has(t)) continue;
      try {
        await this.inboxOrThrow().backfill(t);
      } catch {
        /* 补缺失败不阻塞启动 */
      }
    }
  }

  /** 补齐订阅列表里尚未 attach 的项。 */
  private async syncSubscriptions(): Promise<void> {
    for (const t of this.subscriptionTopics()) {
      if (this.subscribed.has(t) || this.failed.has(t)) continue;
      try {
        await this.client.subscribe(t);
        this.subscribed.add(t);
        await this.inboxOrThrow().backfill(t);
      } catch {
        this.failed.add(t); // 订阅失败（已退群等）不再每次重试
      }
    }
  }

  // ---- 消息 ----

  async readMessages(opts: { topic?: string; wait_seconds?: number; limit?: number }): Promise<MessageRecord[]> {
    await this.syncSubscriptions();
    return this.inboxOrThrow().readMessages(opts);
  }

  // ---- 订阅 API（存项目库 subscriptions 表；不自行全量订阅） ----

  listSubscriptions(): { peers: string[]; groups: string[] } {
    return this.projectDb().listSubscriptions();
  }

  subscribe(topics: string[]): { added: string[]; current: { peers: string[]; groups: string[] } } {
    const db = this.projectDb();
    const unique = [...new Set(topics)];
    for (const t of unique) assertSubscriptionTopic(t); // 先全部校验，非法前缀不改表
    const before = db.listSubscriptions();
    const beforeSet = new Set([...before.peers, ...before.groups]);
    for (const t of unique) db.addSubscription(t);
    const current = db.listSubscriptions();
    const added = unique.filter((t) => !beforeSet.has(t));
    for (const t of added) this.failed.delete(t);
    return { added, current };
  }

  unsubscribe(topics: string[]): { removed: string[]; current: { peers: string[]; groups: string[] } } {
    const db = this.projectDb();
    const before = db.listSubscriptions();
    const beforeSet = new Set([...before.peers, ...before.groups]);
    const unique = [...new Set(topics)];
    for (const t of unique) db.removeSubscription(t);
    const current = db.listSubscriptions();
    const removed = unique.filter((t) => beforeSet.has(t));
    for (const t of removed) {
      this.subscribed.delete(t);
      this.failed.add(t);
      void this.client.leave(t).catch(() => {
        /* 退订请求失败不阻塞；本地已从表移除 */
      });
    }
    return { removed, current };
  }

  // ---- 历史 ----

  /**
   * 查历史：始终直取服务端 {get data}，不落盘、不推进游标。
   * 服务端按 seq 降序返回且单次上限 100：取区间 [since, before) 内最新 limit 条，
   * limit > 100 时从上界向下分块拉取；返回按 seq 升序。
   */
  async getHistory(opts: { topic: string; since?: number; before?: number; limit?: number }): Promise<{ topic: string; messages: MessageRecord[] }> {
    const CHUNK_MAX = 100;
    const limit = Math.min(Math.max(opts.limit ?? 32, 1), 1000);
    const seen = new Set<number>();
    const messages: MessageRecord[] = [];
    let before = opts.before;
    while (messages.length < limit) {
      const ask = Math.min(limit - messages.length, CHUNK_MAX);
      const rows = await this.client.getData(opts.topic, { since: opts.since, before, limit: ask });
      const got = rows
        .filter((r): r is typeof r & { seq: number } => typeof r.seq === 'number')
        .filter((r) => opts.since === undefined || r.seq >= opts.since)
        .filter((r) => before === undefined || r.seq < before)
        .filter((r) => !seen.has(r.seq));
      if (got.length === 0) break;
      for (const r of got) {
        seen.add(r.seq);
        messages.push({
          topic: r.topic ?? opts.topic,
          seq: r.seq,
          ts: r.ts ?? '',
          from_uid: r.from ?? '',
          content: String(r.content ?? ''),
        });
      }
      const minSeq = Math.min(...got.map((r) => r.seq));
      if (minSeq <= 1) break;
      if (opts.since !== undefined && minSeq <= opts.since) break;
      if (before !== undefined && minSeq >= before) break;
      before = minSeq;
    }
    messages.sort((a, b) => a.seq - b.seq);
    return { topic: opts.topic, messages };
  }

  // ---- 消息删除与权限 / 群生命周期与成员管理 ----

  /** attach 到 topic（幂等）；{del msg/sub} 要求会话已 attach。 */
  private async attach(topic: string): Promise<void> {
    await this.client.subscribe(topic);
    this.subscribed.add(topic);
  }

  /**
   * 确保当前账号对 topic 的 effective 权限含 bit（如 D/A/O）。
   * Tinode 权限 = want & given：若 given 已含该位而 want 未含，自请求 want=given；仍无则返回 false。
   */
  private async ensurePermission(topic: string, bit: string): Promise<{ ok: boolean; mode: string }> {
    let acs = (await this.client.getUserDesc(topic))?.acs;
    if (acs?.mode?.includes(bit)) return { ok: true, mode: acs.mode };
    const given = acs?.given;
    if (given && given.includes(bit) && acs?.want !== given) {
      await this.client.setSelfSubMode(topic, given);
      acs = (await this.client.getUserDesc(topic))?.acs;
      if (acs?.mode?.includes(bit)) return { ok: true, mode: acs.mode };
    }
    return { ok: false, mode: acs?.mode ?? '' };
  }

  /** 硬删消息（仅硬删，需 D）：服务端无 D 时会静默降级软删，故先确认权限。 */
  async deleteMessages(topic: string, seqs: number[]): Promise<{ topic: string; deleted: number[]; clear: number | null }> {
    if (!Array.isArray(seqs) || seqs.length === 0) throw new Error('invalid_params: seqs 不能为空');
    if (seqs.some((s) => !Number.isInteger(s) || s < 1)) throw new Error('invalid_params: seqs 必须是正整数');
    const unique = [...new Set(seqs)].sort((a, b) => a - b);
    await this.attach(topic);
    const perm = await this.ensurePermission(topic, 'D');
    if (!perm.ok) {
      throw new Error(
        `403 permission denied: delete_messages 仅支持硬删，需要 D 权限（当前 acs.mode=${perm.mode || '无'}）`,
      );
    }
    const { clear } = await this.client.delMessages(topic, toDelseq(unique), true);
    return { topic, deleted: unique, clear };
  }

  /** 软删消息（原生软删 hard=false，仅自己隐藏；需 R，无需 D）。 */
  async softDeleteMessages(topic: string, seqs: number[]): Promise<{ topic: string; deleted: number[]; clear: number | null }> {
    if (!Array.isArray(seqs) || seqs.length === 0) throw new Error('invalid_params: seqs 不能为空');
    if (seqs.some((s) => !Number.isInteger(s) || s < 1)) throw new Error('invalid_params: seqs 必须是正整数');
    const unique = [...new Set(seqs)].sort((a, b) => a - b);
    await this.attach(topic);
    const { clear } = await this.client.delMessages(topic, toDelseq(unique), false);
    return { topic, deleted: unique, clear };
  }

  /** owner 改成员 given 权限（uid+mode）与/或群默认 defacs；mode='N' 即封禁。 */
  async setGroupAccess(
    topic: string,
    opts: { uid?: string; mode?: string; defacs?: { auth: string; anon: string } },
  ): Promise<{ topic: string; changed: { uid?: string; mode?: string; defacs?: { auth: string; anon: string } } }> {
    if (!topic.startsWith('grp')) throw new Error(`invalid_topic: 群 topic 必须以 grp 开头（收到 ${topic}）`);
    if ((opts.uid === undefined) !== (opts.mode === undefined)) {
      throw new Error('invalid_params: uid 与 mode 必须成对提供');
    }
    if (opts.uid !== undefined && (!opts.uid.trim() || opts.mode === undefined || !opts.mode.trim())) {
      throw new Error('invalid_params: uid 与 mode 不能为空');
    }
    if (opts.defacs && (!opts.defacs.auth || !opts.defacs.anon)) {
      throw new Error('invalid_params: defacs 需同时提供 auth 与 anon');
    }
    if (!opts.uid && !opts.defacs) {
      throw new Error('invalid_params: 需提供 uid+mode 或 defacs 至少一组');
    }
    await this.attach(topic);
    const perm = await this.ensurePermission(topic, 'O');
    if (!perm.ok) {
      throw new Error(`403 permission denied: set_group_access 仅 owner 可用（当前 acs.mode=${perm.mode || '无'}）`);
    }
    const changed: { uid?: string; mode?: string; defacs?: { auth: string; anon: string } } = {};
    if (opts.uid !== undefined && opts.mode !== undefined) {
      await this.client.setSub(topic, opts.uid, opts.mode);
      changed.uid = opts.uid;
      changed.mode = opts.mode;
    }
    if (opts.defacs) {
      await this.client.setDesc(topic, { defacs: { auth: opts.defacs.auth, anon: opts.defacs.anon } });
      changed.defacs = opts.defacs;
    }
    return { topic, changed };
  }

  /** 解散群：{del what="topic" hard=true}；非 owner 会被服务端当 leave，故先查 O。 */
  async deleteGroup(groupId: string): Promise<{ ok: true }> {
    const db = this.projectDb();
    const g = db.getGroup(groupId);
    if (!g) throw new Error(`not_found: group ${groupId}`);
    const perm = await this.ensurePermission(g.tinode_topic, 'O');
    if (!perm.ok) {
      throw new Error(`403 permission denied: 仅群 owner 可解散群（当前 acs.mode=${perm.mode || '无'}）`);
    }
    await this.client.delTopic(g.tinode_topic);
    db.deleteGroup(groupId);
    db.removeSubscription(g.tinode_topic);
    this.subscribed.delete(g.tinode_topic);
    this.failed.delete(g.tinode_topic);
    this.client.forget(g.tinode_topic);
    return { ok: true };
  }

  /** 移除群成员（需 A，不封禁；不能移除 owner/自己）。 */
  async removeFromGroup(groupId: string, uid: string): Promise<{ ok: true }> {
    const db = this.projectDb();
    const g = db.getGroup(groupId);
    if (!g) throw new Error(`not_found: group ${groupId}`);
    if (uid === this.userId) throw new Error('invalid_params: 不能移除自己（退群请用 leave_group）');
    if (db.getRole(groupId, uid) === 'owner') throw new Error('invalid_params: 不能移除群 owner');
    await this.attach(g.tinode_topic);
    const perm = await this.ensurePermission(g.tinode_topic, 'A');
    if (!perm.ok) {
      throw new Error(`403 permission denied: 移除成员需要 A 权限（当前 acs.mode=${perm.mode || '无'}）`);
    }
    await this.client.delSub(g.tinode_topic, uid);
    db.removeMembership(groupId, uid);
    return { ok: true };
  }

  // ---- 群组 ----

  async createGroup(
    title: string,
    project: string | undefined,
    uids?: string[],
    visibility: 'private' | 'public' = 'private',
    publicDesc?: Record<string, unknown>,
    tags?: string[],
  ): Promise<{
    group_id: string;
    tinode_topic: string;
    visibility: 'private' | 'public';
    needs_subscription: true;
  }> {
    const db = this.projectDb();
    const me = this.userId;
    const temp = `new${randomUUID().slice(0, 8)}`;
    const topic = await this.client.subscribe(temp);
    // 公开/私有的差别就是 defacs 有没有 J：private=无 J 且无 S；public=JRWPS。
    const defacs =
      visibility === 'public' ? { auth: 'JRWPS', anon: 'N' } : { auth: 'RW', anon: 'N' };
    // 群名片（desc.public，订阅者可见、仅 owner 可改）与 defacs 一次 set；未给名片则只设 defacs。
    await this.client.setDesc(topic, publicDesc ? { defacs, public: publicDesc } : { defacs });
    // 类型标记 tags（如 knowhub:lib）：服务端索引、可经 fnd 发现；未给则不打。
    if (tags && tags.length > 0) await this.client.setTags(topic, tags);
    const groupId = randomUUID();
    db.createGroup({
      group_id: groupId,
      tinode_topic: topic,
      project: project ?? '',
      title,
      created_by: me,
    });
    db.addMembership(groupId, me, 'owner');
    if (uids) {
      for (const uid of uids) {
        try {
          await this.client.setSub(topic, uid);
          db.addMembership(groupId, uid, 'member');
        } catch {
          /* 邀请失败不影响建群 */
        }
      }
    }
    // 建群不自动写入订阅表（需经 subscribe API 加入后才会收群消息）。
    return { group_id: groupId, tinode_topic: topic, visibility, needs_subscription: true };
  }

  async inviteToGroup(groupId: string, uids: string[]): Promise<{ invited: string[]; failed: Array<{ uid: string; reason: string }> }> {
    const g = this.projectDb().getGroup(groupId);
    if (!g) throw new Error(`not_found: group ${groupId}`);
    const invited: string[] = [];
    const failed: Array<{ uid: string; reason: string }> = [];
    for (const uid of uids) {
      try {
        await this.client.setSub(g.tinode_topic, uid);
        this.projectDb().addMembership(groupId, uid, 'member');
        invited.push(uid);
      } catch (e) {
        failed.push({ uid, reason: (e as Error).message });
      }
    }
    return { invited, failed };
  }

  /**
   * 发现公开知识库：用给定 tag 经 Tinode fnd 检索（查询只匹配 tags），仅保留公开库
   * （fnd 结果的 acs.mode 由群 defacs 推得，含 J 即公开；私有库过滤掉）。
   * 返回 [{topic, name(public.fn), remote?(public.remote)}]；keyword 仅对结果做本地子串过滤。
   */
  async discoverLibs(
    opts: { tag: string; keyword?: string },
  ): Promise<Array<{ topic: string; name: string; remote?: string }>> {
    await this.client.subscribe('fnd');
    await this.client.setFndQuery(opts.tag);
    const subs = await this.client.getFndSubs();
    const kw = opts.keyword?.trim().toLowerCase() ?? '';
    const out: Array<{ topic: string; name: string; remote?: string }> = [];
    for (const s of subs) {
      const topic = typeof s.topic === 'string' ? s.topic : '';
      if (!topic) continue;
      const mode = typeof s.acs?.mode === 'string' ? s.acs.mode : '';
      if (!mode.includes('J')) continue;
      const pub = s.public && typeof s.public === 'object' ? (s.public as Record<string, unknown>) : {};
      const name = typeof pub.fn === 'string' ? pub.fn : '';
      const remote = typeof pub.remote === 'string' ? pub.remote : undefined;
      if (kw && !`${name} ${remote ?? ''} ${topic}`.toLowerCase().includes(kw)) continue;
      out.push(remote ? { topic, name, remote } : { topic, name });
    }
    return out;
  }

  /** 入群：凭已被授予的成员资格订阅群 topic（非成员 403），成功后登记本项目库并补缺。 */
  async joinGroup(
    topic: string,
    opts: { title?: string; project?: string } = {},
  ): Promise<{
    group_id: string;
    tinode_topic: string;
    title: string | null;
    role: string;
    visibility: 'private' | 'public';
    needs_subscription: true;
  }> {
    if (!topic.startsWith('grp')) throw new Error(`invalid_topic: 群 topic 必须以 grp 开头（收到 ${topic}）`);
    const db = this.projectDb();
    const real = await this.client.subscribe(topic);
    this.subscribed.add(real);
    let g = db.getGroupByTopic(real);
    if (!g) {
      db.createGroup({
        group_id: randomUUID(),
        tinode_topic: real,
        project: opts.project ?? '',
        title: opts.title ?? '',
        created_by: this.userId,
      });
      g = db.getGroupByTopic(real) as typeof g;
    }
    if (!g) throw new Error(`internal: 入群登记失败 ${real}`);
    if (!db.getRole(g.group_id, this.userId)) {
      db.addMembership(g.group_id, this.userId, 'member');
    }
    await this.inboxOrThrow().backfill(real);
    // 公开/私有 = defacs.auth 是否含 J；取不到 desc 时保守判私有。
    const defacsAuth = (await this.client.getUserDesc(real))?.defacs?.auth ?? '';
    const visibility: 'private' | 'public' = defacsAuth.includes('J') ? 'public' : 'private';
    return {
      group_id: g.group_id,
      tinode_topic: real,
      title: g.title,
      role: db.getRole(g.group_id, this.userId) ?? 'member',
      visibility,
      needs_subscription: true,
    };
  }

  async sendGroupMessage(groupId: string, message: string): Promise<{ topic: string; seq: number | null; ts: string }> {
    const db = this.projectDb();
    const g = db.getGroup(groupId);
    if (!g) throw new Error(`not_found: group ${groupId}`);
    if (!this.subs().groups.includes(g.tinode_topic)) {
      throw new Error(
        `not_subscribed: 群 ${g.tinode_topic} 不在本项目的订阅列表，不能发消息（须经 subscribe API 加入订阅）`,
      );
    }
    await this.client.subscribe(g.tinode_topic);
    this.subscribed.add(g.tinode_topic);
    const seq = await this.client.publish(g.tinode_topic, message);
    const ts = new Date().toISOString();
    return { topic: g.tinode_topic, seq, ts };
  }

  async leaveGroup(groupId: string): Promise<{ ok: true }> {
    const db = this.projectDb();
    const g = db.getGroup(groupId);
    if (!g) throw new Error(`not_found: group ${groupId}`);
    try {
      await this.client.leave(g.tinode_topic);
    } catch {
      /* 取消订阅失败仍移除本地成员关系 */
    }
    db.removeMembership(groupId, this.userId);
    this.subscribed.delete(g.tinode_topic);
    this.failed.add(g.tinode_topic); // 订阅列表仍留着该项，但已退群：不再尝试重新 attach
    return { ok: true };
  }
}
