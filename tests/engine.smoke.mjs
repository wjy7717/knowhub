// engine 接入层冒烟（离线，不连 Tinode）：paths 解析/原子写、engineOptions 配置与账号探测、getEngine 错误映射。
// 运行：cd knowhub && npm run build && node tests/engine.smoke.mjs
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Registry, userPaths } from '../dist/im/index.js';
import { knowhubHome, loadApiKey, projectRoot, saveApiKey } from '../dist/paths.js';
import { currentUid, engineOptions, getEngine } from '../dist/engine.js';

let n = 0;
const ok = (name, fn) => {
  fn();
  n++;
  console.log(`  ok ${name}`);
};
const rejects = async (name, fn, re) => {
  await assert.rejects(fn, re);
  n++;
  console.log(`  ok ${name}`);
};

const tmp = mkdtempSync(join(tmpdir(), 'knowhub-engine-'));
const ORIGINAL_HOME = process.env.HOME;

try {
  // HOME 隔离：homedir() 每次读 $HOME（POSIX）；绝不触碰真实 ~/.qwen/knowhub
  const homeA = join(tmp, 'homeA');
  process.env.HOME = homeA;
  const ws = join(tmp, 'ws1');

  ok('knowhubHome/projectRoot 按 HOME 与 workspace 解析', () => {
    assert.equal(knowhubHome(), join(homeA, '.qwen', 'knowhub'));
    assert.equal(projectRoot(ws), join(ws, '.qwen', 'knowhub'));
  });

  ok('loadApiKey 缺失 config.json → null；saveApiKey 原子写 0600 并回读', () => {
    const home = knowhubHome();
    assert.equal(loadApiKey(home), null);
    saveApiKey(home, 'key-abc');
    assert.equal(loadApiKey(home), 'key-abc');
    const cfg = join(home, 'config.json');
    assert.equal(statSync(cfg).mode & 0o777, 0o600);
    assert.deepEqual(JSON.parse(readFileSync(cfg, 'utf8')), { api_key: 'key-abc' });
  });

  ok('saveApiKey 空值拒绝', () => {
    assert.throws(() => saveApiKey(join(tmp, 'emptyhome'), '  '), /api_key|invalid_params/);
  });

  // ---- 无 config.json → not_configured（指向登录 CLI） ----
  {
    const homeB = join(tmp, 'homeB');
    process.env.HOME = homeB;
    ok('无 config.json → engineOptions 抛 not_configured 指向登录 CLI', () => {
      assert.throws(() => engineOptions(ws), (e) => {
        assert.match(e.message, /not_configured/);
        assert.match(e.message, /node dist\/cli\.js login/);
        return true;
      });
      assert.equal(existsSync(join(knowhubHome(), 'im.user.db')), false, '不得创建库文件');
    });
    await rejects('getEngine 透传 not_configured（不联网）', () => getEngine(ws), /not_configured/);
  }

  // ---- 有 api_key 无账号 → not_logged_in（不创建任何文件） ----
  {
    const homeC = join(tmp, 'homeC');
    process.env.HOME = homeC;
    saveApiKey(knowhubHome(), 'key-c');
    ok('有 api_key 无账号 → engineOptions 抛 not_logged_in 指向登录 CLI 且不落库', () => {
      assert.throws(() => engineOptions(ws), (e) => {
        assert.match(e.message, /not_logged_in/);
        assert.match(e.message, /node dist\/cli\.js login/);
        return true;
      });
      assert.equal(existsSync(join(knowhubHome(), 'im.user.db')), false, '无账号时不得创建 im.user.db');
    });
    await rejects('getEngine 透传 not_logged_in（不联网）', () => getEngine(ws), /not_logged_in/);
  }

  // ---- 播种账号 → 返回选项（不联网、不提前建项目目录） ----
  {
    const homeD = join(tmp, 'homeD');
    process.env.HOME = homeD;
    const rootD = knowhubHome();
    mkdirSync(rootD, { recursive: true });
    const reg = new Registry(userPaths(rootD).db);
    reg.addOrActivateAccount('usrTest1', 'ws://127.0.0.1:6060/v0/channels');
    reg.close();
    saveApiKey(rootD, 'key-d');

    const wsD = join(tmp, 'wsD');
    ok('播种账号 → engineOptions 返回 userRoot/projectRoot/apiKey/onMessage', () => {
      const opts = engineOptions(wsD);
      assert.equal(opts.userRoot, knowhubHome());
      assert.equal(opts.userRoot, join(homeD, '.qwen', 'knowhub'));
      assert.equal(opts.projectRoot, projectRoot(wsD));
      assert.equal(opts.apiKey, 'key-d');
      assert.equal(typeof opts.onMessage, 'function');
      assert.equal(existsSync(join(knowhubHome(), 'im.user.db')), true, 'im.user.db 在 knowhubHome');
      assert.equal(existsSync(projectRoot(wsD)), false, 'engineOptions 不创建项目目录（纯探测）');
    });

    ok('currentUid 返回 app.userId', () => {
      const fakeApp = {
        get userId() {
          return 'usrTest1';
        },
      };
      assert.equal(currentUid(fakeApp), 'usrTest1');
    });

    ok('engineOptions 不写凭据等额外文件', () => {
      assert.equal(existsSync(join(knowhubHome(), 'config.json')), true);
      assert.equal(existsSync(join(knowhubHome(), 'im.credentials.json')), false);
    });
  }
} catch (e) {
  console.error('unexpected', e);
  process.exitCode = 1;
} finally {
  process.env.HOME = ORIGINAL_HOME;
  rmSync(tmp, { recursive: true, force: true });
}

assert.equal(process.env.HOME, ORIGINAL_HOME);
console.log(`\nengine.smoke: ${n} checks passed`);
