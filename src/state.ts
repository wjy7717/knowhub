/**
 * 项目键与绑定状态（knowhub 自有本地状态）。
 *
 * - 项目键：优先 git remote origin 归一化为 host+路径（去 scheme/用户/端口/尾 .git、小写）；
 *   无 origin 时回退到项目目录内 `project-name.txt`（由 setProjectName 原子写入）；
 *   两者皆无 → 回退到工作区目录名（basename 小写）——**建库不要求本地有 git 仓库**；
 *   仅目录名为空（退化）才抛 `no_project_key`。setProjectName 仍可手动覆盖。
 * - readGitInfo：有 git 仓库时提取 {repoName, remote} 供建库写群名片（desc.public）与默认库名。
 * - 绑定状态：`<home>/projects/<uid>.json` = `{ "<项目键>": { libs: [...], bound: string|null } }`，
 *   原子写（临时文件 + rename）。文件/条目缺失视为 `{ libs: [], bound: null }`。
 */

import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { projectRoot } from './paths.js';

/** 知识库登记项（项目内绑定状态的最小元数据）。 */
export interface Lib {
  group_id: string;
  topic: string;
  title: string;
  visibility: 'private' | 'public';
  created_at: string;
  last_browse: string;
}

/** 单个项目键的绑定状态。 */
export interface ProjectState {
  libs: Lib[];
  bound: string | null;
}

// ---------------------------------------------------------------------------
// 项目键
// ---------------------------------------------------------------------------

/** 读 git remote origin.url；命令失败（非仓库/无 origin/超时）→ null。 */
function readGitOrigin(workspace: string): string | null {
  try {
    const out = execFileSync('git', ['config', '--get', 'remote.origin.url'], {
      cwd: workspace,
      timeout: 3000,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const v = out.trim();
    return v === '' ? null : v;
  } catch {
    return null;
  }
}

/**
 * 归一化 remote URL：去 scheme、去 userinfo、去端口、去尾 `.git`、去尾斜杠、小写，保留 host+path。
 * `git@host:path`、`ssh://user@host:port/path`、`https://host/path` 归一到同一 `host/path`。
 * 本地路径（file:// 或无 scheme 路径）按路径归一化（保留绝对路径前导 `/`）。
 */
function normalizeOriginUrl(raw: string): string {
  let s = raw.trim();
  if (s === '') return '';
  let host = '';
  let path = '';
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) {
    s = s.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '');
    const slash = s.indexOf('/');
    let authority = slash === -1 ? s : s.slice(0, slash);
    path = slash === -1 ? '' : s.slice(slash);
    const at = authority.lastIndexOf('@');
    if (at !== -1) authority = authority.slice(at + 1);
    if (authority.startsWith('[')) {
      // IPv6 字面量 [::1]:port
      const close = authority.indexOf(']');
      if (close !== -1) authority = authority.slice(0, close + 1);
    } else {
      authority = authority.replace(/:\d+$/, '');
    }
    host = authority;
  } else {
    // scp-like: [user@]host:path
    const scp = /^(?:[^@/]+@)?([^:/]+):(.*)$/.exec(s);
    if (scp) {
      host = scp[1];
      path = '/' + scp[2].replace(/^\/+/, '');
    } else {
      // 本地路径
      return s.replace(/\/+$/, '').replace(/\.git$/i, '').toLowerCase();
    }
  }
  path = path.replace(/\/+$/, '').replace(/\.git$/i, '').replace(/\/+$/, '');
  return (host ? `${host}${path}` : path).toLowerCase();
}

function projectNamePath(workspace: string): string {
  return join(projectRoot(workspace), 'project-name.txt');
}

function readStoredProjectName(workspace: string): string | null {
  let raw: string;
  try {
    raw = readFileSync(projectNamePath(workspace), 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw e;
  }
  const v = raw.trim().toLowerCase();
  return v === '' ? null : v;
}

/**
 * 当前 workspace 的项目键：git remote origin 归一化优先；无 origin 时读 project-name.txt；
 * 都没有 → 回退工作区目录名（basename 小写）——建库不要求本地有 git 仓库；
 * 仅目录名为空（退化）才抛 `no_project_key`。
 */
export function projectKey(workspace: string): string {
  const origin = readGitOrigin(workspace);
  if (origin !== null) {
    const key = normalizeOriginUrl(origin);
    if (key !== '') return key;
  }
  const stored = readStoredProjectName(workspace);
  if (stored !== null) return stored;
  const dirName = basename(workspace).trim().toLowerCase();
  if (dirName !== '' && dirName !== '.' && dirName !== '..') return dirName;
  throw new Error('no_project_key: 无法从 git origin / project-name.txt / 工作区目录名得到项目键，请用 setProjectName 指定');
}

/** 是否为 git 仓库（含无 origin 的本地仓库）；命令失败 → false。 */
function isGitRepo(workspace: string): boolean {
  try {
    execFileSync('git', ['rev-parse', '--is-inside-work-tree'], {
      cwd: workspace,
      timeout: 3000,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return true;
  } catch {
    return false;
  }
}

/** 建库可用的 git 信息：仓库名 + remote URL；非 git 仓库 → null。 */
export interface GitInfo {
  repoName: string;
  /** 原始 remote origin URL；无 origin 的本地仓库为 null。 */
  remote: string | null;
}

/**
 * 提取 git 信息供建库写群名片与默认库名：
 * 有 origin → repoName 取归一化 host+path 的末段（去 .git），remote 取原始 origin URL；
 * 无 origin 但确是 git 仓库 → repoName 取工作区目录名、remote=null；非 git 仓库 → null。
 */
export function readGitInfo(workspace: string): GitInfo | null {
  const origin = readGitOrigin(workspace);
  if (origin !== null) {
    const normalized = normalizeOriginUrl(origin);
    const seg = normalized.split('/').filter((s) => s !== '').pop() ?? '';
    const repoName = seg !== '' ? seg : basename(workspace).trim().toLowerCase();
    if (repoName !== '') return { repoName, remote: origin };
  }
  if (isGitRepo(workspace)) {
    const dirName = basename(workspace).trim().toLowerCase();
    if (dirName !== '' && dirName !== '.' && dirName !== '..') return { repoName: dirName, remote: null };
  }
  return null;
}

/** 为无 origin 的项目写入用户给定的项目名（落 `<projectRoot>/project-name.txt`，原子写；归一化为小写）。 */
export function setProjectName(workspace: string, name: string): void {
  if (typeof name !== 'string') {
    throw new Error('invalid_params: 项目名必须是字符串');
  }
  const normalized = name.trim().toLowerCase();
  if (normalized === '') {
    throw new Error('invalid_params: 项目名不能为空');
  }
  if (/[\r\n\0]/.test(normalized)) {
    throw new Error('invalid_params: 项目名不能包含换行或控制字符');
  }
  atomicWrite(projectNamePath(workspace), `${normalized}\n`);
}

// ---------------------------------------------------------------------------
// 绑定状态存储
// ---------------------------------------------------------------------------

function atomicWrite(path: string, content: string, mode?: number): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`;
  writeFileSync(tmp, content, mode === undefined ? undefined : { mode });
  renameSync(tmp, path);
}

function stateFilePath(home: string, uid: string): string {
  if (typeof uid !== 'string' || uid.trim() === '' || uid === '.' || uid === '..' || /[\\/]/.test(uid)) {
    throw new Error('invalid_params: uid 非法');
  }
  return join(home, 'projects', `${uid}.json`);
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isLib(v: unknown): v is Lib {
  if (!isRecord(v)) return false;
  return (
    typeof v.group_id === 'string' &&
    typeof v.topic === 'string' &&
    typeof v.title === 'string' &&
    (v.visibility === 'private' || v.visibility === 'public') &&
    typeof v.created_at === 'string' &&
    typeof v.last_browse === 'string'
  );
}

function normalizeState(entry: unknown): ProjectState {
  if (!isRecord(entry)) return { libs: [], bound: null };
  const libs = Array.isArray(entry.libs) ? entry.libs.filter(isLib).map((l) => ({ ...l })) : [];
  const bound = typeof entry.bound === 'string' && entry.bound !== '' ? entry.bound : null;
  return { libs, bound };
}

type StateFile = Record<string, unknown>;

function readStateFile(home: string, uid: string): StateFile {
  const path = stateFilePath(home, uid);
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
    throw new Error(`projects/${uid}.json 损坏（${path}）：${(e as Error).message}`);
  }
  if (!isRecord(v)) {
    throw new Error(`projects/${uid}.json 格式非法（${path}）：应为 JSON 对象`);
  }
  return v;
}

function writeStateFile(home: string, uid: string, file: StateFile): void {
  atomicWrite(stateFilePath(home, uid), JSON.stringify(file, null, 2), 0o600);
}

/** 读某个项目键的绑定状态；文件/条目缺失 → `{ libs: [], bound: null }`。 */
export function readState(home: string, uid: string, key: string): ProjectState {
  const file = readStateFile(home, uid);
  const st = normalizeState(file[key]);
  return { libs: st.libs.map((l) => ({ ...l })), bound: st.bound };
}

function validateLib(lib: Lib): void {
  if (!isRecord(lib)) {
    throw new Error('invalid_params: lib 必须是对象');
  }
  if (typeof lib.group_id !== 'string' || lib.group_id.trim() === '') {
    throw new Error('invalid_params: lib.group_id 不能为空');
  }
  if (typeof lib.topic !== 'string' || lib.topic.trim() === '') {
    throw new Error('invalid_params: lib.topic 不能为空');
  }
  if (typeof lib.title !== 'string') {
    throw new Error('invalid_params: lib.title 必须是字符串');
  }
  if (lib.visibility !== 'private' && lib.visibility !== 'public') {
    throw new Error('invalid_params: lib.visibility 只能是 private 或 public');
  }
  if (typeof lib.created_at !== 'string' || typeof lib.last_browse !== 'string') {
    throw new Error('invalid_params: lib.created_at / lib.last_browse 必须是字符串');
  }
}

/**
 * 追加（或覆盖）一个库到项目键；bind=true 同时设为绑定库。
 * 按 topic 与 group_id 双键去重：group_id 是 engine 本地（每 workspace 的 im.project.db）id，
 * 同一项目键在不同克隆目录下可能有不同的本地 group_id；按 topic 覆盖旧条目并把指向旧
 * group_id 的 bound 一并改指新 id（跨克隆自动修复后不产生重复 libs）。
 */
export function addLib(home: string, uid: string, key: string, lib: Lib, bind: boolean): void {
  validateLib(lib);
  const file = readStateFile(home, uid);
  const state = normalizeState(file[key]);
  const copy: Lib = { ...lib };
  const prevBound = state.bound;
  const next: Lib[] = [];
  let replaced = false;
  for (const l of state.libs) {
    if (l.topic === lib.topic || l.group_id === lib.group_id) {
      if (!replaced) {
        next.push(copy);
        replaced = true;
      }
      continue;
    }
    next.push(l);
  }
  if (!replaced) next.push(copy);
  state.libs = next;
  if (prevBound !== null && !state.libs.some((l) => l.group_id === prevBound)) {
    // 原先绑定的旧 group_id 被同 topic 新条目替换：绑定跟随到新 id
    state.bound = lib.group_id;
  }
  if (bind) state.bound = lib.group_id;
  file[key] = state;
  writeStateFile(home, uid, file);
}

/** 从项目键移除库；若它是当前绑定库则一并解绑。条目/库不存在时不动文件。 */
export function removeLib(home: string, uid: string, key: string, groupId: string): void {
  const file = readStateFile(home, uid);
  if (!(key in file)) return;
  const state = normalizeState(file[key]);
  const before = state.libs.length;
  state.libs = state.libs.filter((l) => l.group_id !== groupId);
  const wasBound = state.bound === groupId;
  if (state.libs.length === before && !wasBound) return;
  if (wasBound) state.bound = null;
  file[key] = state;
  writeStateFile(home, uid, file);
}

/** 切换绑定库；groupId 不在本项目库列表 → `invalid_params`。 */
export function setBound(home: string, uid: string, key: string, groupId: string): void {
  const file = readStateFile(home, uid);
  const state = normalizeState(file[key]);
  if (!state.libs.some((l) => l.group_id === groupId)) {
    throw new Error(
      `invalid_params: group_id ${groupId} 不在本项目（${key}）的库列表中，请先 memory_create_lib 建库或 memory_import 导入`,
    );
  }
  state.bound = groupId;
  file[key] = state;
  writeStateFile(home, uid, file);
}

/** 取当前绑定库；未绑定或绑定项缺失 → `not_bound`（指向建库/绑定入口）。 */
export function boundLib(home: string, uid: string, key: string): Lib {
  const state = readState(home, uid, key);
  if (state.bound === null) {
    throw new Error(
      `not_bound: 当前项目（${key}）尚未绑定知识库，请先 memory_create_lib 建库并绑定，或用 memory_bind 绑定已有库`,
    );
  }
  const lib = state.libs.find((l) => l.group_id === state.bound);
  if (!lib) {
    throw new Error(
      `not_bound: 当前项目（${key}）绑定的库 ${state.bound} 不在库列表中，请用 memory_bind 重新绑定或 memory_libs 查看`,
    );
  }
  return { ...lib };
}

/** 更新该库的 last_browse = 当前 ISO 时间；库不在列表 → `invalid_params`。 */
export function touchBrowse(home: string, uid: string, key: string, groupId: string): void {
  const file = readStateFile(home, uid);
  const state = normalizeState(file[key]);
  const lib = state.libs.find((l) => l.group_id === groupId);
  if (!lib) {
    throw new Error(`invalid_params: group_id ${groupId} 不在本项目（${key}）的库列表中`);
  }
  lib.last_browse = new Date().toISOString();
  file[key] = state;
  writeStateFile(home, uid, file);
}
