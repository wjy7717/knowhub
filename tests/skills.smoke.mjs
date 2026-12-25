// skills + 斜杠命令静态冒烟（离线，不联网、不 link）：
// - skills/manage：disable-model-invocation:true；allowedTools（allow 授权，非限制）= 14 个 mcp__knowhub__memory_* + ask_user_question + run_shell_command；写入公约 1–6。
// - skills/recall：model-invocable（无 disable-model-invocation:true）；allowedTools 只有 agent（前台派 knowhub-recall subagent 执行只读召回）。
// - agents/knowhub-recall.md：扩展 subagent（model: fast / tools 仅 memory_browse / background: false），recall 派它执行只读检索。
// - skills/ask：仅用户斜杠调用的入口路由（disable-model-invocation:true，无 allowedTools）；只提示不代触发，地图覆盖 16 命令 + manage/recall。
// - commands/knowhub/ 16 个命令（相对路径 knowhub/<名>.md → 注册名 /knowhub:<name>，避免与内置 /delete 等裸命令冲突）：
//   全部 disable-model-invocation:true（模型不可调用）+ frontmatter description + 正文；引用正确工具名与 ask_user_question；
//   登录引导 node dist/cli.js login；关键流程关键字（预览一次/二次确认/分页 ≤4/二级菜单/不可逆/逻辑删物理删等）。
//   login / delete-account 是 onboarding 例外：不引用 memory_* 工具，改为引导配置自检、终端登录/配置服务器或注销 CLI。
// 运行：node tests/skills.smoke.mjs
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => readFileSync(join(root, rel), 'utf8');

let n = 0;
const ok = (name, fn) => {
  fn();
  n++;
  console.log(`  ok ${name}`);
};

/** 解析 frontmatter（仅本插件使用的简单 YAML 子集：scalar 与 `- item` 列表）。 */
function parseFrontmatter(text) {
  const m = /^---\n([\s\S]*?)\n---\n?/.exec(text);
  if (!m) return null;
  const data = {};
  let currentList = null;
  for (const rawLine of m[1].split('\n')) {
    const line = rawLine.replace(/\r$/, '');
    if (line.trim() === '' || line.trim().startsWith('#')) continue;
    const listItem = /^\s+-\s+(.*)$/.exec(line);
    if (listItem && currentList) {
      data[currentList].push(listItem[1].trim());
      continue;
    }
    const kv = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
    assert.ok(kv, `frontmatter 行无法解析: ${JSON.stringify(line)}`);
    const [, key, val] = kv;
    if (val.trim() === '') {
      data[key] = [];
      currentList = key;
    } else {
      const scalar = val.trim();
      // 按 YAML 语义处理裸布尔（loader 的 schema 要求 boolean；带引号会被解析为字符串而 schema 拒绝）
      data[key] = scalar === 'true' ? true : scalar === 'false' ? false : scalar;
      currentList = null;
    }
  }
  return { data, body: text.slice(m[0].length) };
}

const ALL_TOOLS = [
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
];

// MCP 工具在宿主侧的规范名：mcp__<server>__<tool>（server 名 = qwen-extension.json 的 mcpServers.knowhub）
const MCP_PREFIX = 'mcp__knowhub__';
const ALL_MCP_TOOLS = ALL_TOOLS.map((t) => `${MCP_PREFIX}${t}`);

// ---------------------------------------------------------------------------
// skills
// ---------------------------------------------------------------------------
const manage = (() => {
  assert.ok(existsSync(join(root, 'skills/manage/SKILL.md')), 'skills/manage/SKILL.md 存在');
  const raw = read('skills/manage/SKILL.md');
  const fm = parseFrontmatter(raw);
  assert.ok(fm, 'manage 有 frontmatter');
  return { raw, ...fm };
})();

ok('manage frontmatter: name/description 有效，disable-model-invocation=true', () => {
  assert.equal(manage.data.name, 'manage');
  assert.match(manage.data.name, /^[\p{L}\p{N}_:.-]+$/u);
  assert.ok(typeof manage.data.description === 'string' && manage.data.description.length > 0);
  assert.equal(manage.data['disable-model-invocation'], true);
});

ok('manage allowedTools（allow 授权）= 14 个 mcp__knowhub__memory_* + ask_user_question + run_shell_command', () => {
  const tools = manage.data.allowedTools;
  assert.ok(Array.isArray(tools), 'allowedTools 是列表');
  assert.deepEqual(
    [...tools].sort(),
    [...ALL_MCP_TOOLS, 'ask_user_question', 'run_shell_command'].sort(),
  );
  for (const t of ALL_MCP_TOOLS) assert.ok(tools.includes(t), `allowedTools 含 ${t}`);
  for (const t of ALL_TOOLS) assert.ok(!tools.includes(t), `allowedTools 不用裸名 ${t}（MCP 规则须 mcp__knowhub__*）`);
  assert.match(manage.body, /allow 授权/);
  assert.match(manage.body, /不是权限限制/);
  assert.match(manage.body, /不是硬运行时隔离/);
});

ok('manage 正文含写入公约 1–6 与第 7 条（写入手动且预览一次）', () => {
  const b = manage.body;
  // 1 数据不是对话
  assert.match(b, /数据不是对话/);
  assert.match(b, /不回复.*不追问.*不触发讨论/);
  // 2 标题 + 正文 + 分类标签；无 key/latest-wins/墓碑/过期
  assert.match(b, /标题 \+ 正文 \+ 分类标签/);
  assert.match(b, /无 latest-wins/);
  assert.match(b, /无墓碑/);
  // 3 一条知识一个事实、自包含、先查近义
  assert.match(b, /一条知识一个事实.*自包含/);
  assert.match(b, /推送前先查近义条目/);
  // 4 敏感信息自行避免，无 TS 拦截
  assert.match(b, /敏感信息自行避免入库/);
  assert.match(b, /无 TS 拦截/);
  // 5 只写 PROJECT、不写 USER、不手改 MEMORY.md、按标题去重
  assert.match(b, /只写 PROJECT、不写 USER/);
  assert.match(b, /不手改\s*`?MEMORY\.md`?/);
  assert.match(b, /按标题去重/);
  // 6 删除用 Tinode 原生（软删/硬删）+ 更新发新消息
  assert.match(b, /Tinode 原生/);
  assert.match(b, /软删/);
  assert.match(b, /硬删/);
  assert.match(b, /`hard=true`/);
  assert.match(b, /需 D 权限/);
  assert.match(b, /更新＝发新消息/);
  // 7 写入手动且预览一次
  assert.match(b, /写入手动且预览一次/);
  // 其他公约
  assert.match(b, /node dist\/cli\.js login/);
  assert.match(b, /node dist\/cli\.js project-name/);
  assert.match(b, /no_project_key/);
  assert.match(b, /not_logged_in/);
  assert.match(b, /ask_user_question/);
});

const recall = (() => {
  assert.ok(existsSync(join(root, 'skills/recall/SKILL.md')), 'skills/recall/SKILL.md 存在');
  const raw = read('skills/recall/SKILL.md');
  const fm = parseFrontmatter(raw);
  assert.ok(fm, 'recall 有 frontmatter');
  return { raw, ...fm };
})();

ok('recall frontmatter: name/description 有效，model-invocable（无 disable-model-invocation:true）', () => {
  assert.equal(recall.data.name, 'recall');
  assert.match(recall.data.name, /^[\p{L}\p{N}_:.-]+$/u);
  assert.ok(typeof recall.data.description === 'string' && recall.data.description.length > 0);
  assert.notEqual(recall.data['disable-model-invocation'], true);
  assert.ok(!('disable-model-invocation' in recall.data), 'recall 不设置 disable-model-invocation');
});

ok('recall allowedTools（allow 授权）仅 agent（主模型只派 subagent，不 inline browse）', () => {
  assert.deepEqual(recall.data.allowedTools, ['agent']);
});

ok('recall 正文：派 knowhub-recall subagent（前台）+ 注入上下文 + 只读 + 错误处理 + 与手动读取共存', () => {
  const b = recall.body;
  assert.match(b, /模型.*自主/);
  assert.match(b, /knowhub-recall/);
  assert.match(b, /subagent_type/);
  assert.match(b, /run_in_background:\s*false/);
  assert.match(b, /拆.*关键词/);
  assert.match(b, /memory_browse/);
  assert.match(b, /注入当前上下文/);
  assert.match(b, /直接说结论/);
  assert.match(b, /不要用括号加备注/);
  assert.match(b, /只读不写/);
  assert.match(b, /不写宿主记忆|绝不自动写宿主记忆/);
  assert.match(b, /按分类过滤/);
  assert.match(b, /\/knowhub:read/);
  assert.match(b, /共存/);
  assert.match(b, /node dist\/cli\.js login/);
});

const recallAgent = (() => {
  assert.ok(existsSync(join(root, 'agents/knowhub-recall.md')), 'agents/knowhub-recall.md 存在');
  const raw = read('agents/knowhub-recall.md');
  const fm = parseFrontmatter(raw);
  assert.ok(fm, 'knowhub-recall 有 frontmatter');
  return { raw, ...fm };
})();

ok('recall subagent frontmatter：name 合法（无冒号）/ model=fast / tools 仅 memory_browse / background=false', () => {
  assert.equal(recallAgent.data.name, 'knowhub-recall');
  assert.match(recallAgent.data.name, /^[\p{L}\p{N}_-]+$/u, 'agent 名符合宿主 AGENT_TYPE_PATTERN（字母/数字/_/-，无冒号）');
  assert.ok(typeof recallAgent.data.description === 'string' && recallAgent.data.description.length > 0);
  assert.equal(recallAgent.data.model, 'fast');
  assert.deepEqual(recallAgent.data.tools, [`${MCP_PREFIX}memory_browse`]);
  assert.equal(recallAgent.data.background, false);
});

ok('recall subagent 正文：只读召回（拆关键词 / 搜索模式 / 只返回相关条目 / 只读 / 不编造）', () => {
  const b = recallAgent.body;
  assert.match(b, /拆关键词/);
  assert.match(b, /memory_browse/);
  assert.match(b, /搜索模式/);
  assert.match(b, /相关条目/);
  assert.match(b, /直接说结论/);
  assert.match(b, /不要用括号加备注/);
  assert.match(b, /只读/);
  assert.match(b, /不要编造/);
});

const ask = (() => {
  assert.ok(existsSync(join(root, 'skills/ask/SKILL.md')), 'skills/ask/SKILL.md 存在');
  const raw = read('skills/ask/SKILL.md');
  const fm = parseFrontmatter(raw);
  assert.ok(fm, 'ask 有 frontmatter');
  return { raw, ...fm };
})();

ok('ask frontmatter: name/description 有效，disable-model-invocation=true（仅用户斜杠调用的路由）', () => {
  assert.equal(ask.data.name, 'ask');
  assert.match(ask.data.name, /^[\p{L}\p{N}_:.-]+$/u);
  assert.ok(typeof ask.data.description === 'string' && ask.data.description.length > 0);
  assert.equal(ask.data['disable-model-invocation'], true);
});

ok('ask 是纯路由：不授予 allowedTools，正文声明只提示不代触发 + 描述前读原文', () => {
  assert.ok(!('allowedTools' in ask.data), 'ask 不设 allowedTools（只 hint，不 fire 工具）');
  assert.match(ask.body, /只提示.*不代触发/);
  assert.match(ask.body, /无法替用户触发/);
  assert.match(ask.body, /描述前先读原文/);
  assert.match(ask.body, /commands\/knowhub/);
});

// ---------------------------------------------------------------------------
// commands
// ---------------------------------------------------------------------------
const COMMANDS = {
  create: {
    tools: ['memory_create_lib'],
    must: [/private/, /public/, /绑定/, /knowhub:lib/],
  },
  discover: {
    tools: ['memory_discover_libs', 'memory_import'],
    must: [/公开/, /fnd/, /knowhub:lib/, /memory_import/],
  },
  libs: {
    tools: ['memory_libs', 'memory_bind'],
    must: [/分页/, /当前绑定/, /≤4/],
  },
  push: {
    tools: ['memory_put', 'memory_browse'],
    must: [/预览一次/, /确认写入/, /ask_user_question/, /查重|同键/],
  },
  browse: {
    tools: ['memory_browse', 'memory_export'],
    must: [/二级菜单/, /读取/, /返回/, /注入当前上下文/, /new/, /last_browse/, /≤4/],
  },
  read: {
    tools: ['memory_browse', 'memory_export'],
    must: [/拆关键词|关键词/, /date_from|日期范围/, /摘要/, /注入当前上下文/, /PROJECT/, /{{args}}/],
  },
  update: {
    tools: ['memory_browse', 'memory_put'],
    must: [/预览一次/, /memory_put/, /新消息/],
  },
  delete: {
    tools: ['memory_browse', 'memory_delete'],
    must: [/二次确认/, /软删/, /硬删/, /hard=true/, /D 权限/, /权限配置|\/knowhub:access/],
  },
  access: {
    tools: ['memory_set_access'],
    must: [/owner/, /JRWPD/, /JRW/, /defacs/, /mode/],
  },
  dissolve: {
    tools: ['memory_libs', 'memory_dissolve_lib'],
    must: [/二次确认/, /不可逆/, /删除.*全部消息与.*成员/],
  },
  kick: {
    tools: ['memory_libs', 'memory_kick'],
    must: [/公开/, /topic/, /自助回群/, /封禁/, /\/knowhub:ban/],
  },
  ban: {
    tools: ['memory_libs', 'memory_ban'],
    must: [/unban=true/, /mode=N/, /解除/, /user is banned/],
  },
  share: {
    tools: ['memory_libs', 'memory_share'],
    must: [/手输|输入.*uid/, /整库全历史/, /收不回/, /踢人|\/knowhub:kick/, /封禁|\/knowhub:ban/],
  },
  import: {
    tools: ['memory_libs', 'memory_import'],
    must: [/topic/, /bind/, /绑定/, /owner/],
  },
  login: {
    onboarding: true,
    tools: [],
    must: [
      /node dist\/cli\.js check/,
      /im\.credentials\.json/,
      /serverUrl/,
      /node dist\/cli\.js login/,
      /不要.*对话框|绝不.*对话框/,
      /终端/,
      /\/knowhub:create/,
    ],
  },
  'delete-account': {
    onboarding: true,
    tools: [],
    must: [/node dist\/cli\.js delete-account/, /不可逆/, /不要.*对话框|绝不.*对话框/, /终端/],
  },
};

const EXPECTED_COMMANDS = Object.keys(COMMANDS);
const COMMANDS_DIR = 'commands/knowhub';
ok('commands/knowhub/ 恰好包含 16 个命令文件（create,libs,discover,push,browse,read,update,delete,access,dissolve,kick,ban,share,import,login,delete-account）；commands/ 根下无散落文件', () => {
  assert.equal(EXPECTED_COMMANDS.length, 16);
  const top = readdirSync(join(root, 'commands'), { withFileTypes: true });
  assert.deepEqual(
    top.map((e) => `${e.isDirectory() ? 'd' : 'f'}:${e.name}`),
    ['d:knowhub'],
    'commands/ 根下只应有 knowhub 子目录（裸命令会被注册成 /create 等，且 /delete 与内置冲突）',
  );
  const entries = readdirSync(join(root, COMMANDS_DIR), { withFileTypes: true })
    .filter((e) => !e.name.startsWith('.'))
    .map((e) => `${e.isDirectory() ? 'd' : 'f'}:${e.name}`)
    .sort();
  assert.deepEqual(entries, [...EXPECTED_COMMANDS].map((n) => `f:${n}.md`).sort());
  for (const name of EXPECTED_COMMANDS) {
    assert.ok(existsSync(join(root, COMMANDS_DIR, `${name}.md`)), `${COMMANDS_DIR}/${name}.md 存在`);
  }
});

for (const [name, spec] of Object.entries(COMMANDS)) {
  ok(`command ${name}: disable-model-invocation + frontmatter description + 工具/ask_user_question/登录引导/关键流程`, () => {
    const raw = read(`${COMMANDS_DIR}/${name}.md`);
    const fm = parseFrontmatter(raw);
    assert.ok(fm, `${name} 有 frontmatter`);
    assert.equal(
      fm.data['disable-model-invocation'],
      true,
      `${name} frontmatter disable-model-invocation: true（模型不可调用写命令）`,
    );
    assert.ok(
      typeof fm.data.description === 'string' && fm.data.description.trim().length > 0,
      `${name} frontmatter description 非空`,
    );
    assert.ok(fm.body.trim().length > 0, `${name} 正文非空`);
    assert.match(fm.body, new RegExp(`/knowhub:${name}(\\s|$)`), `${name} 正文标题/引用名与 /knowhub:${name} 对齐`);
    assert.match(fm.body, /ask_user_question/, `${name} 使用 ask_user_question`);
    if (!spec.onboarding) {
      assert.match(fm.body, /node dist\/cli\.js login/, `${name} 含登录引导`);
      assert.match(fm.body, /node dist\/cli\.js project-name/, `${name} 含项目名落盘 CLI 引导`);
      assert.match(fm.body, /not_logged_in/, `${name} 处理未登录错误`);
    }
    for (const t of spec.tools) {
      assert.ok(fm.body.includes(t), `${name} 引用工具 ${t}`);
    }
    for (const re of spec.must) {
      assert.match(fm.body, re, `${name} 正文匹配 ${re}`);
    }
  });
}

ok('14 个 memory_* 工具在 commands 中被引用覆盖（按命令映射）', () => {
  const covered = new Set(Object.values(COMMANDS).flatMap((s) => s.tools));
  for (const t of ALL_TOOLS) assert.ok(covered.has(t), `工具 ${t} 被命令覆盖`);
});

ok('ask 路由地图覆盖 16 个命令 + manage/recall 两个 skill', () => {
  for (const name of EXPECTED_COMMANDS) {
    assert.ok(ask.body.includes(`/knowhub:${name}`), `ask 地图含 /knowhub:${name}`);
  }
  assert.match(ask.body, /skills\/manage/, 'ask 地图含 skills/manage');
  assert.match(ask.body, /skills\/recall/, 'ask 地图含 skills/recall');
});

ok('commands 不引用不存在的 memory_* 工具名', () => {
  const known = new Set(ALL_TOOLS);
  const nonTools = new Set(['memory_root']); // 工具入参名，不是工具
  for (const name of EXPECTED_COMMANDS) {
    const raw = read(`${COMMANDS_DIR}/${name}.md`);
    for (const m of raw.matchAll(/memory_[a-z_]+/g)) {
      assert.ok(known.has(m[0]) || nonTools.has(m[0]), `${name}.md 中出现未知工具名 ${m[0]}`);
    }
  }
  for (const raw of [manage.raw, recall.raw, ask.raw, recallAgent.raw]) {
    for (const m of raw.matchAll(/memory_[a-z_]+/g)) {
      assert.ok(known.has(m[0]) || nonTools.has(m[0]), `skills 中出现未知工具名 ${m[0]}`);
    }
  }
});

ok('qwen-extension.json 仍是合法清单（skills/commands 走自动发现，无需登记字段）', () => {
  const manifest = JSON.parse(read('qwen-extension.json'));
  assert.equal(manifest.name, 'knowhub');
  assert.ok(manifest.mcpServers?.knowhub, 'mcpServers.knowhub 存在');
  // 自动发现路径：skills/<name>/SKILL.md 与 commands/**/*.md 无需 manifest 字段
  assert.ok(!('skills' in manifest) && !('commands' in manifest));
});

console.log(`\nskills.smoke: ${n} checks passed`);
