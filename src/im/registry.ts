/**
 * 精简 Registry：node:sqlite(WAL) 实现，唯一接触协作业务数据的模块。
 * 两库同构：用户级 `im.user.db`（accounts）与项目级 `im.project.db`
 * （groups/memberships/cursors/subscriptions）均建表、按约定分用。
 * 身份一律用 Tinode uid（登录协议给出），幂等建表。
 * accounts 表照 tindroid AccountDb 策略：uid 唯一 + last_active 标记上次登录账号；
 * 服务器地址与 token 同存于用户级 im.credentials.json（serverUrl），不随账号表存储。
 */

import { DatabaseSync } from 'node:sqlite';
import { basename, dirname } from 'node:path';
import { saveServerUrl } from './config.js';
import { assertSubscriptionTopic, type Subscriptions } from './subscriptions.js';

/** 本地登录账号（登录结果，不是用户配置的身份）。 */
export interface AccountRecord {
  uid: string;
  last_active: number;
}

export interface GroupRecord {
  group_id: string;
  tinode_topic: string;
  project: string | null;
  title: string | null;
  created_by: string | null;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS accounts(
  uid TEXT PRIMARY KEY, last_active INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS groups(
  group_id TEXT PRIMARY KEY, tinode_topic TEXT NOT NULL, project TEXT,
  title TEXT, created_by TEXT);
CREATE TABLE IF NOT EXISTS memberships(
  group_id TEXT, uid TEXT, role TEXT, PRIMARY KEY(group_id, uid));
CREATE TABLE IF NOT EXISTS cursors(
  uid TEXT, topic TEXT, last_seq INTEGER, PRIMARY KEY(uid, topic));
CREATE TABLE IF NOT EXISTS subscriptions(
  topic TEXT PRIMARY KEY, kind TEXT NOT NULL);
`;

const ACCOUNTS_INDEX = 'CREATE INDEX IF NOT EXISTS accounts_active ON accounts(last_active);';

/** 旧项目库的 messages 表在取消消息缓存后不再需要，打开时删除残留表。 */
const DROP_MESSAGES = 'DROP TABLE IF EXISTS messages;';

export class Registry {
  private readonly db: DatabaseSync;

  constructor(dbPath: string) {
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode=WAL');
    this.db.exec('PRAGMA busy_timeout=5000');
    this.db.exec(SCHEMA);
    this.migrateLegacyAccounts(dbPath);
    this.db.exec(ACCOUNTS_INDEX);
    this.db.exec(DROP_MESSAGES);
  }

  /**
   * 旧用户库 accounts 含 host_uri；服务器地址已移至同目录 im.credentials.json 的 serverUrl。
   * 迁移前把旧 host_uri 写入凭据文件，再移除宿主列，保持 accounts 只记录 uid/last_active。
   */
  private migrateLegacyAccounts(dbPath: string): void {
    const cols = this.db.prepare('PRAGMA table_info(accounts)').all() as Array<{ name?: unknown }>;
    if (!cols.some((c) => String(c.name) === 'host_uri')) return;
    const row = this.db
      .prepare(
        `SELECT host_uri FROM accounts
         WHERE host_uri IS NOT NULL AND TRIM(host_uri) <> ''
         ORDER BY last_active DESC LIMIT 1`,
      )
      .get() as { host_uri?: unknown } | undefined;
    const legacy = typeof row?.host_uri === 'string' ? row.host_uri.trim() : '';
    if (legacy && basename(dbPath) === 'im.user.db') {
      saveServerUrl(dirname(dbPath), legacy);
    }
    this.db.exec('BEGIN');
    try {
      this.db.exec(
        'CREATE TABLE accounts_new(uid TEXT PRIMARY KEY, last_active INTEGER NOT NULL DEFAULT 0)',
      );
      this.db.exec(
        'INSERT INTO accounts_new(uid, last_active) SELECT uid, COALESCE(last_active, 0) FROM accounts',
      );
      this.db.exec('DROP TABLE accounts');
      this.db.exec('ALTER TABLE accounts_new RENAME TO accounts');
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  close(): void {
    this.db.close();
  }

  // ---- accounts（照 tindroid addOrActivateAccount / getActiveAccount）----

  /** 登录成功后调用：先全部去活，再按 uid 置活（不存在则插入）。 */
  addOrActivateAccount(uid: string): void {
    this.db.exec('BEGIN');
    try {
      this.db.exec('UPDATE accounts SET last_active=0');
      this.db
        .prepare(
          `INSERT INTO accounts(uid, last_active) VALUES(?,1)
           ON CONFLICT(uid) DO UPDATE SET last_active=1`,
        )
        .run(uid);
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  private rowToAccount(r: Record<string, unknown>): AccountRecord {
    return {
      uid: String(r.uid),
      last_active: Number(r.last_active ?? 0),
    };
  }

  getActiveAccount(): AccountRecord | null {
    const r = this.db.prepare('SELECT * FROM accounts WHERE last_active=1 LIMIT 1').get();
    return r ? this.rowToAccount(r as Record<string, unknown>) : null;
  }

  getAccount(uid: string): AccountRecord | null {
    const r = this.db.prepare('SELECT * FROM accounts WHERE uid=?').get(uid);
    return r ? this.rowToAccount(r as Record<string, unknown>) : null;
  }

  /** 登出：删除账号记录（凭据文件由调用方删除）。 */
  removeAccount(uid: string): void {
    this.db.prepare('DELETE FROM accounts WHERE uid=?').run(uid);
  }

  // ---- groups / memberships ----

  createGroup(g: GroupRecord): void {
    this.db
      .prepare('INSERT OR REPLACE INTO groups(group_id, tinode_topic, project, title, created_by) VALUES(?,?,?,?,?)')
      .run(g.group_id, g.tinode_topic, g.project, g.title, g.created_by);
  }

  getGroup(groupId: string): GroupRecord | null {
    const r = this.db.prepare('SELECT * FROM groups WHERE group_id=?').get(groupId);
    return r ? (r as unknown as GroupRecord) : null;
  }

  /** 按 Tinode topic 查群：被邀请方本地可能还没有记录，入群时按 topic 幂等登记。 */
  getGroupByTopic(tinodeTopic: string): GroupRecord | null {
    const r = this.db.prepare('SELECT * FROM groups WHERE tinode_topic=?').get(tinodeTopic);
    return r ? (r as unknown as GroupRecord) : null;
  }

  /** 解散群后的本地清理：删群、全部成员关系与该 topic 的全部游标。返回被删的群记录（不存在返回 null）。 */
  deleteGroup(groupId: string): GroupRecord | null {
    const g = this.getGroup(groupId);
    if (!g) return null;
    this.db.prepare('DELETE FROM memberships WHERE group_id=?').run(groupId);
    this.db.prepare('DELETE FROM cursors WHERE topic=?').run(g.tinode_topic);
    this.db.prepare('DELETE FROM groups WHERE group_id=?').run(groupId);
    return g;
  }

  getRole(groupId: string, uid: string): string | null {
    const r = this.db.prepare('SELECT role FROM memberships WHERE group_id=? AND uid=?').get(groupId, uid);
    return r ? (r as unknown as { role: string }).role : null;
  }

  addMembership(groupId: string, uid: string, role: string): void {
    this.db
      .prepare('INSERT OR REPLACE INTO memberships(group_id, uid, role) VALUES(?,?,?)')
      .run(groupId, uid, role);
  }

  removeMembership(groupId: string, uid: string): void {
    this.db.prepare('DELETE FROM memberships WHERE group_id=? AND uid=?').run(groupId, uid);
  }

  // ---- cursors ----

  getCursor(uid: string, topic: string): number {
    const r = this.db.prepare('SELECT last_seq FROM cursors WHERE uid=? AND topic=?').get(uid, topic);
    return r ? Number((r as { last_seq: number }).last_seq) : 0;
  }

  setCursor(uid: string, topic: string, seq: number): void {
    this.db
      .prepare('INSERT OR REPLACE INTO cursors(uid, topic, last_seq) VALUES(?,?,?)')
      .run(uid, topic, seq);
  }

  // ---- subscriptions（项目级：subscriptions 表）----

  listSubscriptions(): Subscriptions {
    const rows = this.db.prepare('SELECT topic, kind FROM subscriptions ORDER BY topic').all() as Array<{
      topic: string;
      kind: string;
    }>;
    const peers: string[] = [];
    const groups: string[] = [];
    for (const r of rows) {
      const topic = String(r.topic);
      const kind = String(r.kind);
      if (kind === 'group') groups.push(topic);
      else peers.push(topic);
    }
    return { peers: peers.sort(), groups: groups.sort() };
  }

  addSubscription(topic: string): void {
    const kind = assertSubscriptionTopic(topic);
    this.db
      .prepare('INSERT INTO subscriptions(topic, kind) VALUES(?,?) ON CONFLICT(topic) DO UPDATE SET kind=excluded.kind')
      .run(topic, kind);
  }

  removeSubscription(topic: string): void {
    this.db.prepare('DELETE FROM subscriptions WHERE topic=?').run(topic);
  }
}
