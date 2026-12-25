/**
 * knowhub 登录导引程序（纯 TS，编译为 dist/login.js）。
 *
 * 交互填写服务器 IP、服务器端口默认 6060、用户名、密码；启动时提示 Ctrl+F 切焦点与独立终端运行方式；
 * 登录 401 时询问是否注册（默认不注册），拒绝后重新输入用户名/密码。
 * 等价于 `node dist/cli.js login`，也可传 `--ws-url`/`--login`/`--api-key` 非交互运行。
 */
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runLogin } from './cli.js';
export { runLogin } from './cli.js';
const isMain = process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
    runLogin(process.argv.slice(2)).catch((e) => {
        console.error(e instanceof Error ? e.message : String(e));
        process.exit(1);
    });
}
