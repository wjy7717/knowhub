// 登录/登出 CLI 冒烟（离线、HOME 隔离，不连 Tinode）：隐藏输入/确认行/参数解析/logout 流程。
// 运行：cd knowhub && npm run build && node tests/cli.smoke.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { fileURLToPath } from 'node:url';
import {
  Registry,
  loadCredentials,
  loadServerUrl,
  saveCredentials,
  saveServerUrl,
  userPaths,
} from '../dist/im/index.js';
import { askLine, confirmLine, main, readHiddenPassword } from '../dist/cli.js';
import { knowhubHome, loadApiKey, projectRoot, saveApiKey } from '../dist/paths.js';
import { projectKey } from '../dist/state.js';

let n = 0;
const ok = async (name, fn) => {
  await fn();
  n++;
  console.log(`  ok ${name}`);
};
const rejects = async (name, fn, re) => {
  await assert.rejects(fn, re);
  n++;
  console.log(`  ok ${name}`);
};

class FakeInput extends EventEmitter {
  constructor(isTTY = true) {
    super();
    this.isTTY = isTTY;
    this.isRaw = false;
    this.rawCalls = [];
  }
  setRawMode(v) {
    this.isRaw = v;
    this.rawCalls.push(v);
    return this;
  }
  resume() {}
  pause() {}
}

class FakeOutput {
  constructor() {
    this.writes = [];
  }
  write(s) {
    this.writes.push(s);
    return true;
  }
  get text() {
    return this.writes.join('');
  }
}

const nonTTY = () => new FakeInput(false);

const tmp = mkdtempSync(join(tmpdir(), 'knowhub-cli-'));
const ORIGINAL_HOME = process.env.HOME;

/** 播种用户级库：按给定顺序调用 addOrActivateAccount，最后一个为 active；服务器地址按需写入 im.credentials.json。 */
const seedHome = (homeName, accounts, serverUrl) => {
  process.env.HOME = join(tmp, homeName);
  const root = knowhubHome();
  mkdirSync(root, { recursive: true });
  const paths = userPaths(root);
  const reg = new Registry(paths.db);
  try {
    for (const a of accounts) {
      reg.addOrActivateAccount(a.uid);
      if (a.creds !== undefined) saveCredentials(paths.credentials, a.uid, a.creds);
    }
  } finally {
    reg.close();
  }
  const url = serverUrl ?? accounts.find((a) => a.host_uri)?.host_uri;
  if (url) saveServerUrl(root, url);
  return { root, paths };
};

try {
  // ================= readHiddenPassword =================
  await ok('隐藏输入：逐字符/退格/回车、不回显、raw mode 恢复、回车补换行', async () => {
    const input = new FakeInput();
    const output = new FakeOutput();
    const p = readHiddenPassword('口令: ', { input, output });
    input.emit('data', Buffer.from('a'));
    input.emit('data', Buffer.from('b'));
    input.emit('data', Buffer.from('\x7f'));
    input.emit('data', Buffer.from('c'));
    input.emit('data', Buffer.from('\r'));
    assert.equal(await p, 'ac');
    assert.equal(input.isRaw, false, '退出后 raw 必须恢复为 false');
    assert.deepEqual(input.rawCalls, [true, false]);
    assert.equal(input.listenerCount('data'), 0, 'listener 已移除');
    assert.equal(output.text, '口令: \n', '只输出提示符与回车换行，不回显输入字符');
    assert.ok(output.text.endsWith('\n'), 'raw mode 回车后补写换行，后续输出不接在提示行尾');
    assert.ok(!output.text.includes('a') && !output.text.includes('c'));
  });

  await ok('隐藏输入：Ctrl+C 恢复 raw 后以 130 退出', async () => {
    const input = new FakeInput();
    const output = new FakeOutput();
    readHiddenPassword('口令: ', { input, output });
    const origExit = process.exit;
    let exitCode = null;
    process.exit = (c) => {
      exitCode = c;
      throw new Error('__process_exit__');
    };
    try {
      assert.throws(() => input.emit('data', Buffer.from('\x03')), /__process_exit__/);
    } finally {
      process.exit = origExit;
    }
    assert.equal(exitCode, 130);
    assert.equal(input.isRaw, false);
    assert.deepEqual(input.rawCalls, [true, false]);
    assert.equal(input.listenerCount('data'), 0);
  });

  await rejects(
    '隐藏输入：非 TTY 无 fallback → invalid_input',
    () => readHiddenPassword('口令: ', { input: nonTTY(), output: new FakeOutput() }),
    /invalid_input/,
  );

  await ok('隐藏输入：非 TTY 走 fallback', async () => {
    const output = new FakeOutput();
    const v = await readHiddenPassword('口令: ', {
      input: nonTTY(),
      output,
      fallback: async () => 'fromEnv',
    });
    assert.equal(v, 'fromEnv');
    assert.equal(output.text, '', '非 TTY 不输出提示符');
  });

  // ================= confirmLine / askLine =================
  await rejects(
    'confirmLine：非 TTY 拒绝（invalid_input，无输出）',
    () => confirmLine('确认登出？[y/N] ', nonTTY(), new FakeOutput()),
    /invalid_input/,
  );

  await ok('confirmLine：TTY 输入多块字符直到换行，返回 trim 结果', async () => {
    const input = new FakeInput();
    const output = new FakeOutput();
    const p = confirmLine('确认登出？[y/N] ', input, output);
    assert.equal(output.text, '确认登出？[y/N] ');
    input.emit('data', Buffer.from(' ye'));
    input.emit('data', Buffer.from('s '));
    input.emit('data', Buffer.from('\n'));
    assert.equal(await p, 'yes');
    assert.equal(input.listenerCount('data'), 0);
    assert.equal(input.isRaw, false, 'confirmLine 不改 raw mode');
  });

  await ok('confirmLine：退格删除与回车结束', async () => {
    const input = new FakeInput();
    const p = confirmLine('? ', input, new FakeOutput());
    input.emit('data', Buffer.from('yx\x7f\r'));
    assert.equal(await p, 'y');
  });

  await rejects(
    'askLine：非 TTY 拒绝（invalid_input）',
    () => askLine('账号: ', { input: nonTTY(), output: new FakeOutput() }),
    /invalid_input/,
  );

  await ok('askLine：TTY 逐字输入并 trim', async () => {
    const input = new FakeInput();
    const output = new FakeOutput();
    const p = askLine('账号: ', { input, output });
    assert.equal(output.text, '账号: ');
    input.emit('data', Buffer.from(' ag'));
    input.emit('data', Buffer.from('ent \r'));
    assert.equal(await p, 'agent');
    assert.equal(input.listenerCount('data'), 0);
  });

  // ================= logout 流程 =================
  {
    const h = seedHome(
      'homeLogout',
      [
        { uid: 'usrB', creds: { login: 'bob', token: 'tokB' } },
        { uid: 'usrA', creds: { login: 'alice', token: 'tokA', expires: '2030-01-01' } },
      ],
      'ws://a:6060/v0/channels',
    );
    const activeNow = () => {
      const r = new Registry(h.paths.db);
      try {
        return r.getActiveAccount();
      } finally {
        r.close();
      }
    };
    const getAccount = (uid) => {
      const r = new Registry(h.paths.db);
      try {
        return r.getAccount(uid);
      } finally {
        r.close();
      }
    };

    await rejects(
      'logout：非 TTY 拒绝（invalid_input），凭据与账号均不动',
      () => main(['logout'], {}, { input: nonTTY(), output: new FakeOutput() }),
      /invalid_input/,
    );
    assert.equal(loadCredentials(h.paths.credentials, 'usrA')?.token, 'tokA');
    assert.equal(loadServerUrl(h.root), 'ws://a:6060/v0/channels');
    assert.equal(activeNow()?.uid, 'usrA');

    await ok('logout：摘要展示 login/uid/服务器地址，答 n 取消且不做任何改动', async () => {
      const input = new FakeInput();
      const output = new FakeOutput();
      const p = main(['logout'], {}, { input, output });
      input.emit('data', Buffer.from('n\r'));
      await p;
      assert.match(output.text, /alice/);
      assert.match(output.text, /usrA/);
      assert.match(output.text, /ws:\/\/a:6060\/v0\/channels/);
      assert.match(output.text, /已取消/);
      assert.ok(!output.text.includes('tokA'), '不打印 token');
      assert.equal(loadCredentials(h.paths.credentials, 'usrA')?.login, 'alice');
      assert.equal(loadCredentials(h.paths.credentials, 'usrA')?.token, 'tokA');
      assert.equal(loadCredentials(h.paths.credentials, 'usrB')?.login, 'bob');
      assert.equal(loadServerUrl(h.root), 'ws://a:6060/v0/channels');
      assert.equal(getAccount('usrB')?.uid, 'usrB');
      assert.equal(activeNow()?.uid, 'usrA');
    });

    await ok('logout：答 y 调 logout 删目标凭据与 accounts 行（其他账号保留）', async () => {
      const input = new FakeInput();
      const output = new FakeOutput();
      const p = main(['logout'], {}, { input, output });
      input.emit('data', Buffer.from('y'));
      input.emit('data', Buffer.from('\r'));
      await p;
      assert.match(output.text, /已登出 usrA/);
      assert.equal(loadCredentials(h.paths.credentials, 'usrA'), null);
      assert.equal(loadCredentials(h.paths.credentials, 'usrB')?.login, 'bob', '其他账号凭据保留');
      assert.equal(getAccount('usrA'), null);
      assert.equal(getAccount('usrB')?.uid, 'usrB', '其他账号记录保留');
      assert.equal(activeNow(), null, 'active 账号行已删除');
    });
  }

  {
    const h2 = seedHome(
      'homeUid',
      [
        { uid: 'usrA', creds: { login: 'alice', token: 'tokA' } },
        { uid: 'usrB', creds: { login: 'bob', token: 'tokB' } },
      ],
      'ws://a:6060/v0/channels',
    );
    const reg = () => new Registry(h2.paths.db);

    await ok('logout --uid：按 uid 定位非 active 账号，答 yes 生效且 active 不受影响', async () => {
      const input = new FakeInput();
      const output = new FakeOutput();
      const p = main(['logout', '--uid', 'usrA'], {}, { input, output });
      input.emit('data', Buffer.from('yes\n'));
      await p;
      assert.match(output.text, /alice/);
      assert.match(output.text, /\(usrA\)/);
      assert.match(output.text, /已登出 usrA/);
      assert.equal(loadCredentials(h2.paths.credentials, 'usrA'), null);
      assert.equal(loadCredentials(h2.paths.credentials, 'usrB')?.token, 'tokB');
      const r = reg();
      try {
        assert.equal(r.getAccount('usrA'), null);
        assert.equal(r.getAccount('usrB')?.uid, 'usrB');
        assert.equal(r.getActiveAccount()?.uid, 'usrB', 'active 仍是 usrB');
      } finally {
        r.close();
      }
    });

    await rejects(
      'logout --uid 不存在 → not_found',
      () => main(['logout', '--uid', 'usrNope'], {}, { input: nonTTY(), output: new FakeOutput() }),
      /not_found/,
    );

    await rejects(
      'logout --uid 缺值 → invalid_params',
      () => main(['logout', '--uid'], {}, { input: new FakeInput(), output: new FakeOutput() }),
      /invalid_params/,
    );

    await rejects(
      'logout --uid 空字符串 → invalid_params（不得回落 active）',
      () => main(['logout', '--uid', ''], {}, { input: new FakeInput(), output: new FakeOutput() }),
      /invalid_params/,
    );
  }

  {
    const h3 = seedHome('homeAnon', [{ uid: 'usrZ' }]);
    await ok('logout：凭据缺失时摘要显示 (未知)，空回车视为取消', async () => {
      const input = new FakeInput();
      const output = new FakeOutput();
      const p = main(['logout'], {}, { input, output });
      input.emit('data', Buffer.from('\r'));
      await p;
      assert.match(output.text, /\(未知\)/);
      assert.match(output.text, /usrZ/);
      assert.match(output.text, /已取消/);
      assert.equal(existsSync(h3.paths.credentials), false, '不改动/不创建凭据文件');
      const r = new Registry(h3.paths.db);
      try {
        assert.equal(r.getAccount('usrZ')?.uid, 'usrZ');
      } finally {
        r.close();
      }
    });
  }

  await rejects(
    'logout：无用户级库 → not_logged_in 且不建库',
    () => {
      process.env.HOME = join(tmp, 'homeEmptyLogout');
      return main(['logout'], {}, { input: nonTTY(), output: new FakeOutput() });
    },
    /not_logged_in/,
  );
  assert.equal(existsSync(join(knowhubHome(), 'im.user.db')), false, '不得创建 im.user.db');

  await rejects(
    'logout：库存在但无账号 → not_logged_in',
    () => {
      process.env.HOME = join(tmp, 'homeNoAccounts');
      mkdirSync(knowhubHome(), { recursive: true });
      const r = new Registry(userPaths(knowhubHome()).db);
      r.close();
      return main(['logout'], {}, { input: nonTTY(), output: new FakeOutput() });
    },
    /not_logged_in/,
  );

  // ================= login 流程（离线校验，不触网） =================
  {
    process.env.HOME = join(tmp, 'homeLogin1');
    await rejects(
      'login：无 api_key 且非 TTY → invalid_input，不写 config/库',
      () => main(['login'], {}, { input: nonTTY(), output: new FakeOutput() }),
      /invalid_input/,
    );
    assert.equal(loadApiKey(knowhubHome()), null);
    assert.equal(existsSync(join(knowhubHome(), 'im.user.db')), false);
  }

  {
    process.env.HOME = join(tmp, 'homeLogin2');
    await rejects(
      'login --api-key：中止的登录不落盘 api_key（缺 login 非 TTY → invalid_input，不触网）',
      () => main(['login', '--api-key', 'k-flag', '--ws-url', 'ws://127.0.0.1:1/v0/channels'], {}, { input: nonTTY(), output: new FakeOutput() }),
      /invalid_input/,
    );
    assert.equal(loadApiKey(knowhubHome()), null);
    assert.equal(existsSync(join(knowhubHome(), 'im.user.db')), false);
    assert.equal(existsSync(join(knowhubHome(), 'im.credentials.json')), false);
  }

  {
    process.env.HOME = join(tmp, 'homeLoginTrim');
    await rejects(
      'login --api-key：中止的登录不落盘 api_key（首尾空白同样不写）',
      () =>
        main(
          ['login', '--api-key', '  k-trim  ', '--ws-url', '  ws://127.0.0.1:1/v0/channels  '],
          {},
          { input: nonTTY(), output: new FakeOutput() },
        ),
      /invalid_input/,
    );
    assert.equal(loadApiKey(knowhubHome()), null);
    assert.equal(existsSync(join(knowhubHome(), 'im.user.db')), false);
  }

  {
    process.env.HOME = join(tmp, 'homeLogin3');
    const out = new FakeOutput();
    await rejects(
      'login env(KNOWHUB_API_KEY/TINODE_WS_URL/TINODE_LOGIN) 无 TINODE_PASSWORD 非 TTY → invalid_input（不触网、不泄露 api_key、不落盘）',
      () =>
        main(
          ['login'],
          {
            KNOWHUB_API_KEY: 'k-env-secret',
            TINODE_WS_URL: 'ws://127.0.0.1:1/v0/channels',
            TINODE_LOGIN: 'agentX',
          },
          { input: nonTTY(), output: out },
        ),
      /invalid_input/,
    );
    assert.equal(loadApiKey(knowhubHome()), null);
    assert.ok(!out.text.includes('k-env-secret'), '不打印 api_key');
    assert.equal(existsSync(join(knowhubHome(), 'im.user.db')), false);
  }

  {
    process.env.HOME = join(tmp, 'homeLoginKeep');
    saveApiKey(knowhubHome(), 'k-old');
    await rejects(
      'login：新 --api-key 不因中止登录覆盖已存值',
      () =>
        main(
          ['login', '--api-key', 'k-new', '--ws-url', 'ws://127.0.0.1:1/v0/channels', '--login', 'agentY'],
          {},
          { input: nonTTY(), output: new FakeOutput() },
        ),
      /invalid_input/,
    );
    assert.equal(loadApiKey(knowhubHome()), 'k-old', '中止登录保留原 api_key');
  }

  await ok('login：导引输入服务器 IP/端口（默认 6060）+ 隐藏 api_key；用户名留空中止不落盘', async () => {
    process.env.HOME = join(tmp, 'homeLoginHidden');
    const input = new FakeInput();
    const output = new FakeOutput();
    const p = main(['login'], {}, { input, output });
    await new Promise((r) => setImmediate(r));
    input.emit('data', Buffer.from('192.0.2.10\r'));
    await new Promise((r) => setImmediate(r));
    input.emit('data', Buffer.from('\r'));
    await new Promise((r) => setImmediate(r));
    input.emit('data', Buffer.from('k-secret-xyz\r'));
    await new Promise((r) => setImmediate(r));
    input.emit('data', Buffer.from('\r'));
    await assert.rejects(p, /invalid_params: 用户名不能为空/);
    assert.ok(!output.text.includes('k-secret-xyz'), 'api_key 隐藏输入（不回显）');
    assert.match(output.text, /服务器 IP: /);
    assert.match(output.text, /服务器端口 \[6060\]: /);
    assert.match(output.text, /API key: /);
    assert.match(output.text, /用户名: /);
    assert.equal(loadApiKey(knowhubHome()), null, '中止登录不落 api_key');
  });

  {
    process.env.HOME = join(tmp, 'homeLogin4');
    saveApiKey(knowhubHome(), 'k-stored');
    await rejects(
      'login：已有 config api_key 时不再询问，--ws-url/--login 齐全但非 TTY 无口令 → invalid_input',
      () => main(['login', '--ws-url', 'ws://127.0.0.1:1/v0/channels', '--login', 'agentY'], {}, { input: nonTTY(), output: new FakeOutput() }),
      /invalid_input/,
    );
    assert.equal(loadApiKey(knowhubHome()), 'k-stored');
    // 已有 api_key 时密码读取先于任何网络；无库/凭据落盘
    assert.equal(existsSync(join(knowhubHome(), 'im.user.db')), false);
  }

  await rejects(
    'login：--ws-url 缺值 → invalid_params',
    () => {
      process.env.HOME = join(tmp, 'homeLogin5');
      saveApiKey(knowhubHome(), 'k5');
      return main(['login', '--ws-url'], {}, { input: new FakeInput(), output: new FakeOutput() });
    },
    /invalid_params/,
  );

  await ok('project-name：落盘 project-name.txt（--workspace / env KNOWHUB_WORKSPACE / 缺省 cwd），projectKey 可读', async () => {
    process.env.HOME = join(tmp, 'homeProjName');
    const wsPN = join(tmp, 'wsProjName');
    mkdirSync(wsPN, { recursive: true });
    const out = new FakeOutput();
    await main(['project-name', '  My-Local-Proj ', '--workspace', wsPN], {}, { output: out });
    assert.match(out.text, /my-local-proj/);
    assert.equal(projectKey(wsPN), 'my-local-proj');
    assert.equal(readFileSync(join(projectRoot(wsPN), 'project-name.txt'), 'utf8').trim(), 'my-local-proj');

    const wsPN2 = join(tmp, 'wsProjNameEnv');
    mkdirSync(wsPN2, { recursive: true });
    await main(['project-name', 'Env-Proj'], { KNOWHUB_WORKSPACE: wsPN2 }, { output: new FakeOutput() });
    assert.equal(projectKey(wsPN2), 'env-proj');

    // 独立进程（真实 CLI 入口）同样可用
    const wsPN3 = join(tmp, 'wsProjNameSpawn');
    mkdirSync(wsPN3, { recursive: true });
    const cliPath = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
    const r = spawnSync(process.execPath, [cliPath, 'project-name', 'Spawn-Proj', '--workspace', wsPN3], {
      env: { ...process.env, HOME: join(tmp, 'homeProjNameSpawn') },
      encoding: 'utf8',
    });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(projectKey(wsPN3), 'spawn-proj');
  });

  await rejects(
    'project-name 缺参数 → invalid_params',
    () => main(['project-name'], {}, { output: new FakeOutput() }),
    /invalid_params/,
  );
  await rejects(
    'project-name 空名 → invalid_params（不落盘）',
    () => {
      const wsPN4 = join(tmp, 'wsProjNameEmpty');
      mkdirSync(wsPN4, { recursive: true });
      return main(['project-name', '   ', '--workspace', wsPN4], {}, { output: new FakeOutput() });
    },
    /invalid_params/,
  );

  await rejects(
    '未知命令 → invalid_params（含用法）',
    () => main(['bogus'], {}, { input: new FakeInput(), output: new FakeOutput() }),
    /invalid_params/,
  );

  await ok('isMain：经符号链接入口仍识别为主模块并执行 main', async () => {
    const link = join(tmp, 'cli-link.js');
    symlinkSync(fileURLToPath(new URL('../dist/cli.js', import.meta.url)), link);
    const home = join(tmp, 'homeSymlink');
    const r = spawnSync(process.execPath, [link, 'bogus'], {
      env: { ...process.env, HOME: home },
      input: '',
      encoding: 'utf8',
    });
    assert.equal(r.status, 1, '主模块经符号链接运行应执行 main 并以 1 退出');
    assert.match(r.stderr, /invalid_params/);
  });

  await rejects(
    '空命令 → invalid_params',
    () => main([], {}, { input: new FakeInput(), output: new FakeOutput() }),
    /invalid_params/,
  );

  console.log(`\ncli.smoke: ${n} checks passed`);
} catch (e) {
  console.error('unexpected', e);
  process.exitCode = 1;
} finally {
  process.env.HOME = ORIGINAL_HOME;
  rmSync(tmp, { recursive: true, force: true });
}

assert.equal(process.env.HOME, ORIGINAL_HOME);
