/**
 * knowhub 的 14 个 `memory_*` MCP 工具业务实现（与 MCP 传输解耦，可注入 stub 引擎做离线冒烟）。
 *
 * 契约见 `docs/记忆插件设计.md` §6：
 * - 每个工具可选 `project?`；省略时取当前 workspace 的项目键（`projectKey`：git origin → project-name.txt → 工作区目录名；建库不要求 git 仓库）。
 * - 写入/读取作用于该项目当前绑定库（`state.boundLib`，未绑定抛 `not_bound`）。
 * - 身份 = 当前登录 uid（`currentUid(engine)`）。
 * - 知识消息 = 标题 + 正文 + 分类标签（`codec.encodeEntry`；走 SDK Drafty.parse）；不做敏感值拦截。
 * - `memory_browse` 直取服务端全量历史（`getHistory` 分页），按首行拆标题/正文、末行拆分类；浏览模式标 `new` + 更新 `last_browse`
 *   + `readMessages` 排空 + `status.drained`；搜索模式不改 `last_browse`/`new`。
 * - `memory_delete` 入参 seq：默认 Tinode 原生软删（仅自己隐藏，需 R）；`hard=true` 原生硬删（全员，需 D）。
 */

import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { z } from 'zod';
import type { AgentApp, MessageRecord } from './im/index.js';
import {
  encodeEntry,
  filterEntries,
  normalizeTitle,
  TITLE_MAX,
  type Entry,
} from './codec.js';
import { currentUid } from './engine.js';
import { atomicWriteFile, knowhubHome } from './paths.js';
import {
  addLib,
  boundLib,
  projectKey as defaultProjectKey,
  readGitInfo,
  readState,
  removeLib,
  setBound,
  touchBrowse,
  type Lib,
} from './state.js';
import { drained as statusDrained } from './status.js';

export interface ToolDeps {
  /** 当前工作区目录（项目键与项目空间解析）。 */
  workspace: string;
  /** 获取（并启动）engine 单例；测试可注入 stub。 */
  getEngine: (workspace: string) => Promise<AgentApp>;
  /** 用户级根目录；缺省 `knowhubHome()`（测试可注入）。 */
  home?: string;
  /** 当前时间 ISO；缺省 `new Date().toISOString()`。 */
  now?: () => string;
  /** 项目键解析；缺省 `state.projectKey`。 */
  projectKey?: (workspace: string) => string;
  /** 未读排空回调；缺省 `status.drained`。 */
  drained?: (topic: string, seq: number) => void;
}

export interface ToolDef {
  name: string;
  description: string;
  schema: z.ZodObject<z.ZodRawShape>;
  handler: (args: unknown) => Promise<unknown>;
}

const HISTORY_PAGE = 1000;
const READ_DRAIN_LIMIT = 1000;

const projectParam = z.string().optional();

/** 知识库群类型标记 tag（Tinode tags，服务端索引、可经 fnd 发现；前缀 knowhub 为命名空间）。 */
const LIB_TYPE_TAG = 'knowhub:lib';

function parseArgs<T>(schema: z.ZodType<T>, raw: unknown): T {
  const r = schema.safeParse(raw);
  if (!r.success) {
    const detail = r.error.issues
      .map((i) => `${i.path.length > 0 ? i.path.join('.') : '(root)'}: ${i.message}`)
      .join('; ');
    throw new Error(`invalid_params: ${detail}`);
  }
  return r.data;
}

function nowDefault(): string {
  return new Date().toISOString();
}

function resolveProjectKey(deps: ToolDeps, project?: string): string {
  if (project !== undefined) {
    const p = project.trim().toLowerCase();
    if (p === '') throw new Error('invalid_params: project 不能为空');
    return p;
  }
  return (deps.projectKey ?? defaultProjectKey)(deps.workspace);
}

async function resolveCtx(
  deps: ToolDeps,
  project?: string,
): Promise<{ app: AgentApp; uid: string; key: string; home: string; nowISO: string }> {
  const app = await deps.getEngine(deps.workspace);
  const uid = currentUid(app);
  const key = resolveProjectKey(deps, project);
  const home = deps.home ?? knowhubHome();
  const nowISO = (deps.now ?? nowDefault)();
  return { app, uid, key, home, nowISO };
}

/** 分页拉取 topic 全量历史（before=上一页最小 seq，直到空页或 minSeq<=1）。返回行按 seq 升序拼接。 */
async function fetchAllHistory(app: AgentApp, topic: string): Promise<MessageRecord[]> {
  const all: MessageRecord[] = [];
  let before: number | undefined;
  for (;;) {
    const opts: { topic: string; before?: number; limit: number } = { topic, limit: HISTORY_PAGE };
    if (before !== undefined) opts.before = before;
    const page = await app.getHistory(opts);
    const msgs = page.messages ?? [];
    if (msgs.length === 0) break;
    all.push(...msgs);
    const seqs = msgs
      .map((m) => m.seq)
      .filter((s): s is number => typeof s === 'number' && Number.isFinite(s));
    if (seqs.length === 0) break;
    const minSeq = Math.min(...seqs);
    if (minSeq <= 1) break;
    if (before !== undefined && minSeq >= before) break;
    before = minSeq;
  }
  return all;
}

/** 浏览模式判「新」：空 last_browse ⇒ 全是新；否则按时间比较（Date.parse 优先，非 ISO 回退字符串比较）。 */
function isNewerThan(ts: string, lastBrowse: string): boolean {
  if (lastBrowse === '') return true;
  const nts = Date.parse(ts);
  const nlb = Date.parse(lastBrowse);
  if (Number.isFinite(nts) && Number.isFinite(nlb)) return nts > nlb;
  return ts > lastBrowse;
}

/**
 * 跨克隆/换工作区时本地绑定失效的典型错误：project DB 无该群（not_found: group）、未订阅
 * （not_subscribed）；getHistory 未 attach/非成员时服务端只回泛化 403 permission denied，
 * 该签名需显式 allow403 才视为可修复（避免把 delete/set_access 等 403 权限拒绝误当绑定失效）。
 */
function isBindingLost(err: unknown, allow403: boolean): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  if (/^(not_found: group |not_subscribed: )/.test(msg)) return true;
  return allow403 && /403 permission denied/.test(msg);
}

/** 按 topic 重新加入知识库并订阅，把项目键里的 lib 更新为本地 group_id（addLib 按 topic 去重并跟随绑定）。 */
async function rejoinLib(
  app: AgentApp,
  lib: Lib,
  ctx: { uid: string; key: string; home: string },
): Promise<Lib> {
  const joined = await app.joinGroup(lib.topic, { title: lib.title, project: `memory:${ctx.key}` });
  const topic = joined.tinode_topic || lib.topic;
  await app.subscribe([topic]);
  const healed: Lib = {
    ...lib,
    group_id: joined.group_id,
    topic,
    title: lib.title || joined.title || '',
    visibility: joined.visibility === 'public' ? 'public' : lib.visibility,
  };
  addLib(ctx.home, ctx.uid, ctx.key, healed, false);
  return healed;
}

/**
 * 包装依赖本地 group_id / 订阅的操作：若因跨克隆本地绑定失效（group not_found / not_subscribed /
 * getHistory 403），自动 joinGroup + subscribe 修复绑定后重试一次；修复也失败时给出可操作提示。
 */
async function withBindingHeal<T>(
  app: AgentApp,
  lib: Lib,
  ctx: { uid: string; key: string; home: string },
  op: (lib: Lib) => Promise<T>,
  opts: { healOn403?: boolean } = {},
): Promise<{ value: T; lib: Lib }> {
  try {
    return { value: await op(lib), lib };
  } catch (e) {
    if (!isBindingLost(e, opts.healOn403 === true)) throw e;
    let healed: Lib;
    try {
      healed = await rejoinLib(app, lib, ctx);
    } catch (he) {
      const msg = e instanceof Error ? e.message : String(e);
      const hmsg = he instanceof Error ? he.message : String(he);
      throw new Error(`${msg}；自动重新绑定失败：${hmsg}（可运行 /knowhub:import 凭 topic 重新导入该库）`);
    }
    return { value: await op(healed), lib: healed };
  }
}

/** 排空该 topic 未读：循环 readMessages 直到空，然后 status.drained(topic, maxSeq)。 */
async function drainUnread(
  app: AgentApp,
  topic: string,
  history: MessageRecord[],
  deps: ToolDeps,
): Promise<void> {
  let maxSeq = 0;
  for (const m of history) {
    if (typeof m.seq === 'number' && m.seq > maxSeq) maxSeq = m.seq;
  }
  if (typeof app.readMessages === 'function') {
    for (;;) {
      const batch = await app.readMessages({ topic, limit: READ_DRAIN_LIMIT });
      if (!Array.isArray(batch) || batch.length === 0) break;
      for (const m of batch) {
        if (typeof m.seq === 'number' && m.seq > maxSeq) maxSeq = m.seq;
      }
    }
  }
  (deps.drained ?? statusDrained)(topic, maxSeq);
}

// ---------------------------------------------------------------------------
// memory_export 的 Markdown 渲染
// ---------------------------------------------------------------------------

const exportEntrySchema = z.object({
  category: z.enum(['fact', 'skill', 'profile']).optional(),
  title: z.string().min(1),
  body: z.string().min(1),
});

type ExportEntry = z.infer<typeof exportEntrySchema>;

const EXPORT_NAME_MAX = 64;
const EXPORT_DESC_MAX = 64;

/** 类别映射：知识 category → 宿主 PROJECT 记忆 category（固定三项）。 */
const CATEGORY_TO_HOST: Record<string, string> = {
  fact: 'project_introduction',
  skill: 'practice_standard',
  profile: 'basic_information',
};

function truncateChars(s: string, max: number): string {
  return Array.from(s).slice(0, max).join('');
}

/** 标题 → 文件名安全串（≤64 字符，无路径分隔/控制符、无前导点，非 MEMORY）；不可用 → null（计入 skipped）。 */
function sanitizeExportKey(raw: string): string | null {
  if (typeof raw !== 'string') return null;
  const s = raw.trim();
  if (s === '') return null;
  let out = s.replace(/[\\/:*?"<>|\x00-\x1f\x7f]/g, '_');
  out = truncateChars(out, EXPORT_NAME_MAX);
  out = out.replace(/^\.+/, '').replace(/\.+$/, '').trim();
  if (out === '' || out === '.' || out === '..') return null;
  // 不手改 MEMORY.md（索引由宿主运行时生成）
  const upper = out.toUpperCase();
  if (upper === 'MEMORY' || upper === 'MEMORY.MD') return null;
  return out;
}

/** YAML 标量：仅在必要（空/特殊开头/`: `/` #`/保留值）时 JSON 引号。 */
function yamlScalar(v: string): string {
  const s = v.replace(/\r?\n/g, ' ').trim();
  if (s === '') return '""';
  if (
    /^[~*&!|>%@`'"[\]{},#-]/.test(s) ||
    /:\s/.test(s) ||
    /\s#/.test(s) ||
    /^(true|false|null|yes|no|on|off)$/i.test(s)
  ) {
    return JSON.stringify(s);
  }
  return s;
}

/** YAML 双引号串（自由文本/列表项）。 */
function yamlQuote(v: string): string {
  return JSON.stringify(v.replace(/\r?\n/g, ' ').trim());
}

function renderMemoryFile(e: ExportEntry, safeName: string): string {
  const category = CATEGORY_TO_HOST[e.category ?? 'fact'] ?? CATEGORY_TO_HOST.fact;
  const summary = truncateChars(normalizeTitle(e.title), EXPORT_DESC_MAX);
  const keywords = [safeName, e.category ?? 'fact'];
  const fm = [
    '---',
    `name: ${yamlScalar(safeName)}`,
    `description: ${yamlQuote(summary)}`,
    'type: project',
    `category: ${category}`,
    `keywords: [${keywords.map(yamlQuote).join(', ')}]`,
    `usage_scenarios: [${yamlQuote(summary)}]`,
    '---',
  ].join('\n');
  return `${fm}\n\n${e.body}\n`;
}

/** memory_root 不得指向 USER 记忆根：basename 或其父目录名为 user 均拒绝。 */
function isUserMemoryRoot(rootAbs: string): boolean {
  return (
    basename(rootAbs).toLowerCase() === 'user' ||
    basename(dirname(rootAbs)).toLowerCase() === 'user'
  );
}

// ---------------------------------------------------------------------------
// 工具定义
// ---------------------------------------------------------------------------

export function createTools(deps: ToolDeps): ToolDef[] {
  const tool = <T extends z.ZodRawShape>(
    name: string,
    description: string,
    shape: T,
    fn: (args: z.infer<z.ZodObject<T>>, deps: ToolDeps) => Promise<unknown> | unknown,
  ): ToolDef => {
    const schema = z.object(shape);
    return {
      name,
      description,
      schema,
      handler: async (raw: unknown) => {
        const args = parseArgs(schema, raw);
        return fn(args, deps);
      },
    };
  };

  return [
    // ---- 建库 ----
    tool(
      'memory_create_lib',
      '建知识库（群即知识库）：createGroup → subscribe → 登记本项目 libs 并绑定。visibility=private（默认，仅受邀）/public（凭 topic 可入）。公开库（public）建库会给群打类型 tag `knowhub:lib`（可经 fnd 发现、供 discovery 检索）；私有库不打。name 可选：有 git 仓库时默认取仓库名，并把 {fn,remote} 写群名片 desc.public；无 git 且未给 name 报 invalid_params',
      {
        name: z.string().min(1).optional(),
        visibility: z.enum(['private', 'public']).default('private'),
        project: projectParam,
      },
      async (a) => {
        const { app, uid, key, home, nowISO } = await resolveCtx(deps, a.project);
        // 有 git 仓库时库名默认取仓库名（用户可改），并把 {fn, remote} 写群名片 desc.public。
        const git = readGitInfo(deps.workspace);
        const name = a.name ?? git?.repoName;
        if (!name) throw new Error('invalid_params: name 必填（当前无 git 仓库可推导库名，请给库名）');
        const nameCard = git ? { fn: git.repoName, ...(git.remote ? { remote: git.remote } : {}) } : undefined;
        const created = await app.createGroup(
          name,
          `memory:${key}`,
          undefined,
          a.visibility,
          nameCard,
          a.visibility === 'public' ? [LIB_TYPE_TAG] : undefined,
        );
        await app.subscribe([created.tinode_topic]);
        const visibility = created.visibility ?? a.visibility;
        const lib: Lib = {
          group_id: created.group_id,
          topic: created.tinode_topic,
          title: name,
          visibility,
          created_at: nowISO,
          last_browse: '',
        };
        addLib(home, uid, key, lib, true);
        return { group_id: created.group_id, topic: created.tinode_topic, visibility, bound: true };
      },
    ),

    // ---- 绑定切换 ----
    tool(
      'memory_bind',
      '切换当前项目绑定的知识库（group_id 须在本项目库列表中）',
      { group_id: z.string().min(1), project: projectParam },
      async (a) => {
        const { uid, key, home } = await resolveCtx(deps, a.project);
        setBound(home, uid, key, a.group_id);
        return { bound: a.group_id };
      },
    ),

    // ---- 库列表 ----
    tool(
      'memory_libs',
      '列出当前项目登记的知识库与当前绑定（读 projects/<uid>.json + 当前项目键）',
      { project: projectParam },
      async (a) => {
        const { uid, key, home } = await resolveCtx(deps, a.project);
        const st = readState(home, uid, key);
        return { uid, project: key, libs: st.libs, bound: st.bound };
      },
    ),

    // ---- 写入知识 ----
    tool(
      'memory_put',
      '向当前绑定库写入一条知识（标题 + 正文 + 分类标签；走 SDK Drafty.parse）；未绑定报 not_bound。标题单行 ≤80、正文非空；不做敏感值拦截',
      {
        category: z.enum(['fact', 'skill', 'profile']),
        title: z.string().min(1),
        body: z.string().min(1),
        project: projectParam,
      },
      async (a) => {
        const { app, uid, key: project, home } = await resolveCtx(deps, a.project);
        const lib = boundLib(home, uid, project);
        const title = normalizeTitle(a.title);
        if (title === '') throw new Error('invalid_params: title 不能为空');
        if (Array.from(title).length > TITLE_MAX) {
          throw new Error(`invalid_params: title 超过 ${TITLE_MAX} 码点`);
        }
        if (a.body.trim() === '') throw new Error('invalid_params: body 不能为空');
        const text = encodeEntry({ category: a.category, title, body: a.body });
        const ctx = { uid, key: project, home };
        const { value: sent, lib: usedLib } = await withBindingHeal(app, lib, ctx, (l) =>
          app.sendGroupMessage(l.group_id, text),
        );
        return { category: a.category, title, group_id: usedLib.group_id, seq: sent.seq, ts: sent.ts };
      },
    ),

    // ---- 浏览 / 搜索 ----
    tool(
      'memory_browse',
      '浏览或搜索当前绑定库：直取服务端全量历史 → 按首行拆标题/正文、末行拆分类 → 关键词/日期/分类过滤 → ts 降序分页。浏览模式（无 keyword/日期）标 new 并更新 last_browse 与排空未读；搜索模式不更新 last_browse',
      {
        keyword: z.string().optional(),
        date_from: z.string().optional(),
        date_to: z.string().optional(),
        category: z.enum(['fact', 'skill', 'profile']).optional(),
        offset: z.number().int().min(0).optional(),
        limit: z.number().int().min(1).optional(),
        project: projectParam,
      },
      async (a) => {
        const { app, uid, key, home } = await resolveCtx(deps, a.project);
        const lib = boundLib(home, uid, key);
        const ctx = { uid, key, home };
        const { value: rawMsgs, lib: usedLib } = await withBindingHeal(
          app,
          lib,
          ctx,
          (l) => fetchAllHistory(app, l.topic),
          { healOn403: true },
        );
        const filterOpts = {
          keyword: a.keyword,
          date_from: a.date_from,
          date_to: a.date_to,
          category: a.category,
        };
        const searchMode =
          a.keyword !== undefined || a.date_from !== undefined || a.date_to !== undefined;
        let entries: Array<Entry & { new?: boolean }>;
        let total: number;
        let skipped: number;
        let newCount = 0;
        if (searchMode) {
          const filtered = filterEntries(rawMsgs, {
            ...filterOpts,
            offset: a.offset,
            limit: a.limit,
          });
          entries = filtered.entries;
          total = filtered.total;
          skipped = filtered.skipped;
        } else {
          // 浏览模式：new 标记与 new_count 覆盖「分页前」的完整过滤结果集，再按 offset/limit 切片
          const full = filterEntries(rawMsgs, filterOpts);
          const marked = full.entries.map((e) => {
            const isNew = isNewerThan(e.ts, lib.last_browse);
            if (isNew) newCount++;
            return { ...e, new: isNew };
          });
          const offset =
            a.offset !== undefined && Number.isFinite(a.offset) ? Math.max(0, Math.floor(a.offset)) : 0;
          entries =
            a.limit !== undefined && Number.isFinite(a.limit)
              ? marked.slice(offset, offset + Math.max(0, Math.floor(a.limit)))
              : marked.slice(offset);
          total = full.total;
          skipped = full.skipped;
          touchBrowse(home, uid, key, usedLib.group_id);
        }
        await drainUnread(app, usedLib.topic, rawMsgs, deps);
        return {
          project: key,
          group_id: usedLib.group_id,
          total,
          entries,
          skipped,
          new_count: newCount,
        };
      },
    ),

    // ---- 删除（Tinode 原生软删 / 硬删） ----
    tool(
      'memory_delete',
      '删除消息：入参 seq。默认软删（Tinode 原生软删，仅自己隐藏，需 R）；hard=true 硬删（Tinode 原生硬删，全员清空，需 D 权限，403 透传）',
      {
        seq: z.number().int().min(1),
        hard: z.boolean().optional(),
        project: projectParam,
      },
      async (a) => {
        const { app, uid, key: project, home } = await resolveCtx(deps, a.project);
        const lib = boundLib(home, uid, project);
        const ctx = { uid, key: project, home };
        if (a.hard === true) {
          const { value: res } = await withBindingHeal(app, lib, ctx, (l) =>
            app.deleteMessages(l.topic, [a.seq]),
          );
          return { seq: a.seq, deleted: res.deleted, hard: true };
        }
        const { value: res } = await withBindingHeal(app, lib, ctx, (l) =>
          app.softDeleteMessages(l.topic, [a.seq]),
        );
        return { seq: a.seq, deleted: res.deleted, hard: false };
      },
    ),

    // ---- 权限配置（owner） ----
    tool(
      'memory_set_access',
      'owner 专用：改成员权限（uid+mode 成对，如授 D=JRWPD）与/或群默认 defacs（auth+anon）；两组至少一组',
      {
        uid: z.string().optional(),
        mode: z.string().optional(),
        defacs: z.object({ auth: z.string(), anon: z.string() }).optional(),
        project: projectParam,
      },
      async (a) => {
        if ((a.uid === undefined) !== (a.mode === undefined)) {
          throw new Error('invalid_params: uid 与 mode 必须成对提供');
        }
        if (a.uid !== undefined && (a.uid.trim() === '' || (a.mode ?? '').trim() === '')) {
          throw new Error('invalid_params: uid 与 mode 不能为空');
        }
        if (a.defacs !== undefined && (a.defacs.auth.trim() === '' || a.defacs.anon.trim() === '')) {
          throw new Error('invalid_params: defacs 需同时提供非空 auth 与 anon');
        }
        if (a.uid === undefined && a.defacs === undefined) {
          throw new Error('invalid_params: 需提供 uid+mode 或 defacs 至少一组');
        }
        const { app, uid, key, home } = await resolveCtx(deps, a.project);
        const lib = boundLib(home, uid, key);
        const opts: { uid?: string; mode?: string; defacs?: { auth: string; anon: string } } = {};
        if (a.uid !== undefined && a.mode !== undefined) {
          opts.uid = a.uid;
          opts.mode = a.mode;
        }
        if (a.defacs !== undefined) opts.defacs = a.defacs;
        const { value: res } = await withBindingHeal(app, lib, { uid, key, home }, (l) =>
          app.setGroupAccess(l.topic, opts),
        );
        return { topic: res.topic, changed: res.changed };
      },
    ),

    // ---- 分享（邀请） ----
    tool(
      'memory_share',
      '分享知识库：邀请 uid 列表入群（inviteToGroup，仅 owner）；两种库都走邀请',
      { uids: z.array(z.string().min(1)).min(1), project: projectParam },
      async (a) => {
        const { app, uid, key, home } = await resolveCtx(deps, a.project);
        const lib = boundLib(home, uid, key);
        const { value: res } = await withBindingHeal(app, lib, { uid, key, home }, (l) =>
          app.inviteToGroup(l.group_id, a.uids),
        );
        return { invited: res.invited, failed: res.failed };
      },
    ),

    // ---- 导入（跨机/重装） ----
    tool(
      'memory_import',
      '凭群 topic 导入知识库：joinGroup → subscribe → 登记本项目 libs（bind 决定是否设 bound）',
      {
        topic: z.string().min(1),
        title: z.string().optional(),
        project: projectParam,
        bind: z.boolean().optional(),
      },
      async (a) => {
        const { app, uid, key, home, nowISO } = await resolveCtx(deps, a.project);
        const joinOpts: { title?: string; project?: string } = { project: `memory:${key}` };
        if (a.title !== undefined) joinOpts.title = a.title;
        const joined = await app.joinGroup(a.topic, joinOpts);
        await app.subscribe([joined.tinode_topic]);
        const visibility: 'private' | 'public' =
          joined.visibility === 'public' ? 'public' : 'private';
        const title = a.title ?? joined.title ?? '';
        const lib: Lib = {
          group_id: joined.group_id,
          topic: joined.tinode_topic,
          title,
          visibility,
          created_at: nowISO,
          last_browse: '',
        };
        addLib(home, uid, key, lib, a.bind === true);
        const st = readState(home, uid, key);
        return {
          group_id: joined.group_id,
          topic: joined.tinode_topic,
          bound: st.bound === joined.group_id,
        };
      },
    ),

    // ---- 导出宿主 PROJECT 记忆 ----
    tool(
      'memory_export',
      '把条目转成宿主 PROJECT 记忆（<memory_root>/project/<name>.md，YAML frontmatter：name/description/type=project/category/keywords/usage_scenarios + 正文）写入；未给 entries 则导出绑定库全部条目；文件名取标题（重名后出覆盖）；只写 PROJECT、不写 USER、不手改 MEMORY.md',
      {
        entries: z.array(exportEntrySchema).optional(),
        memory_root: z.string().min(1),
        project: projectParam,
      },
      async (a) => {
        // 相对路径按工作区（deps.workspace）解析，而非进程 cwd
        const rootAbs = isAbsolute(a.memory_root)
          ? resolve(a.memory_root)
          : resolve(deps.workspace, a.memory_root);
        if (isUserMemoryRoot(rootAbs)) {
          throw new Error('invalid_params: memory_export 只写 PROJECT 记忆根，不写 USER');
        }
        let list: ExportEntry[];
        if (a.entries !== undefined) {
          list = a.entries;
        } else {
          const { app, uid, key, home } = await resolveCtx(deps, a.project);
          const lib = boundLib(home, uid, key);
          const { value: rawMsgs } = await withBindingHeal(
            app,
            lib,
            { uid, key, home },
            (l) => fetchAllHistory(app, l.topic),
            { healOn403: true },
          );
          const all = filterEntries(rawMsgs, {});
          list = all.entries.map((e) => ({ category: e.category, title: e.title, body: e.body }));
        }

        // 按标题去重：同标题后出现覆盖前者（无稳定键）
        const byName = new Map<string, ExportEntry>();
        for (const e of list) byName.set(normalizeTitle(e.title), e);

        const written: string[] = [];
        const skipped: string[] = [];
        for (const [title, e] of byName) {
          const safe = sanitizeExportKey(title);
          if (safe === null) {
            skipped.push(title);
            continue;
          }
          atomicWriteFile(join(rootAbs, 'project', `${safe}.md`), renderMemoryFile(e, safe));
          written.push(title);
        }
        return { written, skipped };
      },
    ),

    // ---- 解散库（owner，不可逆） ----
    tool(
      'memory_dissolve_lib',
      '解散知识库（owner，不可逆）：deleteGroup → 清本地 libs/解绑 → unsubscribe。group_id 缺省当前绑定库',
      { group_id: z.string().min(1).optional(), project: projectParam },
      async (a) => {
        const { app, uid, key, home } = await resolveCtx(deps, a.project);
        const st = readState(home, uid, key);
        let lib: Lib;
        if (a.group_id !== undefined) {
          const found = st.libs.find((l) => l.group_id === a.group_id);
          if (!found) {
            throw new Error(
              `invalid_params: group_id ${a.group_id} 不在本项目（${key}）的库列表中`,
            );
          }
          lib = found;
        } else {
          lib = boundLib(home, uid, key);
        }
        const wasBound = st.bound === lib.group_id;
        const { lib: used } = await withBindingHeal(app, lib, { uid, key, home }, (l) =>
          app.deleteGroup(l.group_id),
        );
        removeLib(home, uid, key, used.group_id);
        await app.unsubscribe([used.topic]);
        return { ok: true, group_id: used.group_id, unbound: wasBound };
      },
    ),

    // ---- 移出成员（不封禁） ----
    tool(
      'memory_kick',
      '移出群成员（removeFromGroup，需 A，不能移除 owner/自己）；不封禁——公开库被移出者凭 topic 仍可回群',
      { uid: z.string().min(1), project: projectParam },
      async (a) => {
        const { app, uid: self, key, home } = await resolveCtx(deps, a.project);
        const lib = boundLib(home, self, key);
        await withBindingHeal(app, lib, { uid: self, key, home }, (l) =>
          app.removeFromGroup(l.group_id, a.uid),
        );
        return { ok: true, uid: a.uid };
      },
    ),

    // ---- 封禁 / 解除封禁 ----
    tool(
      'memory_ban',
      '封禁成员（setGroupAccess mode=N，持久；unban=true 改回 JRW 解除）；独立于 memory_kick',
      { uid: z.string().min(1), unban: z.boolean().optional(), project: projectParam },
      async (a) => {
        const { app, uid: self, key, home } = await resolveCtx(deps, a.project);
        const lib = boundLib(home, self, key);
        const unban = a.unban === true;
        const mode = unban ? 'JRW' : 'N';
        await withBindingHeal(app, lib, { uid: self, key, home }, (l) =>
          app.setGroupAccess(l.topic, { uid: a.uid, mode }),
        );
        return { ok: true, uid: a.uid, banned: !unban };
      },
    ),

    // ---- 发现公开知识库（Tinode fnd + knowhub:lib tag） ----
    tool(
      'memory_discover_libs',
      '发现公开知识库：用 knowhub:lib tag 经 Tinode fnd 检索公开知识库，返回 {libs:[{topic, name, remote?}]}（仅公开库；keyword 按 name/remote/topic 本地子串过滤——fnd 查询只匹配 tags）。只列候选，导入用 /knowhub:import 或 memory_import(topic)',
      { keyword: z.string().optional() },
      async (a) => {
        const app = await deps.getEngine(deps.workspace);
        const libs = await app.discoverLibs({ tag: LIB_TYPE_TAG, keyword: a.keyword });
        return { libs };
      },
    ),
  ];
}

export const TOOL_NAMES = [
  'memory_create_lib',
  'memory_bind',
  'memory_libs',
  'memory_put',
  'memory_browse',
  'memory_delete',
  'memory_set_access',
  'memory_share',
  'memory_import',
  'memory_export',
  'memory_dissolve_lib',
  'memory_kick',
  'memory_ban',
  'memory_discover_libs',
] as const;
