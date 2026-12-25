// 零依赖极简 WebSocket 服务器：仅供离线测试模拟 Tinode 的 hi / acc / login 响应。
// 用法：const mock = await startMockTinodeWs({ onAcc: (acc) => ({ code, text, params }) });
//       register({ wsUrl: mock.url, ... })
// 只实现本测试需要的最小 RFC6455 子集（文本帧收发、握手、close）。

import { createServer } from 'node:http';
import { createHash } from 'node:crypto';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function encodeServerFrame(text) {
  const payload = Buffer.from(text, 'utf8');
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.from([0x81, len]);
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x81;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x81;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

/** 从客户端字节流拆出完整帧（客户端帧带 mask）。 */
function readClientFrames(buffer) {
  const frames = [];
  let offset = 0;
  for (;;) {
    if (buffer.length - offset < 2) break;
    const b0 = buffer[offset];
    const b1 = buffer[offset + 1];
    const opcode = b0 & 0x0f;
    const masked = (b1 & 0x80) !== 0;
    let len = b1 & 0x7f;
    let p = offset + 2;
    if (len === 126) {
      if (buffer.length - p < 2) break;
      len = buffer.readUInt16BE(p);
      p += 2;
    } else if (len === 127) {
      if (buffer.length - p < 8) break;
      len = Number(buffer.readBigUInt64BE(p));
      p += 8;
    }
    let mask = null;
    if (masked) {
      if (buffer.length - p < 4) break;
      mask = buffer.subarray(p, p + 4);
      p += 4;
    }
    if (buffer.length - p < len) break;
    const raw = Buffer.from(buffer.subarray(p, p + len));
    if (mask) for (let i = 0; i < raw.length; i++) raw[i] ^= mask[i % 4];
    frames.push({ opcode, payload: raw });
    offset = p + len;
  }
  return { frames, rest: buffer.subarray(offset) };
}

const DEFAULT_ACC = {
  code: 200,
  text: 'ok',
  params: { user: 'usrMock01', token: 'tok-mock-01', expires: '2030-01-01' },
};

/**
 * 启动 mock Tinode WS 服务器（127.0.0.1 随机端口）。
 * @param {{
 *   onAcc?: (acc: object) => { code?: number, text?: string, params?: object },
 *   onLogin?: (login: object) => { code?: number, text?: string, params?: object },
 *   onDel?: (del: object) => { code?: number, text?: string },
 * }} [opts]
 */
export async function startMockTinodeWs(opts = {}) {
  const requests = [];
  let socket = null;
  const server = createServer((req, res) => {
    res.writeHead(404);
    res.end();
  });

  server.on('upgrade', (req, sock) => {
    socket = sock;
    const key = req.headers['sec-websocket-key'] ?? '';
    const accept = createHash('sha1').update(key + WS_GUID).digest('base64');
    sock.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    sock.on('error', () => {});
    let buffer = Buffer.alloc(0);
    sock.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      const { frames, rest } = readClientFrames(buffer);
      buffer = rest;
      for (const f of frames) {
        if (f.opcode === 0x8) {
          try {
            sock.end();
          } catch {
            /* ignore */
          }
          continue;
        }
        if (f.opcode !== 0x1) continue;
        let msg;
        try {
          msg = JSON.parse(f.payload.toString('utf8'));
        } catch {
          continue;
        }
        requests.push(msg);
        handle(msg, sock);
      }
    });
  });

  function send(sock, obj) {
    try {
      sock.write(encodeServerFrame(JSON.stringify(obj)));
    } catch {
      /* ignore */
    }
  }

  function handle(msg, sock) {
    if (msg.hi) {
      send(sock, {
        ctrl: { id: msg.hi.id, code: 200, text: 'ok', params: { ver: '0.25', build: 'mock' } },
      });
      return;
    }
    if (msg.login) {
      const reply =
        typeof opts.onLogin === 'function'
          ? opts.onLogin(msg.login)
          : (opts.onLogin ?? {
              code: 200,
              text: 'ok',
              params: { user: 'usrMock01', token: 'tok-mock-01', expires: '2030-01-01' },
            });
      const ctrl = { id: msg.login.id, code: reply.code ?? 200, text: reply.text ?? 'ok' };
      if (reply.params !== undefined) ctrl.params = reply.params;
      send(sock, { ctrl });
      return;
    }
    if (msg.del) {
      const reply =
        typeof opts.onDel === 'function' ? opts.onDel(msg.del) : (opts.onDel ?? { code: 200, text: 'ok' });
      send(sock, { ctrl: { id: msg.del.id, code: reply.code ?? 200, text: reply.text ?? 'ok' } });
      return;
    }
    if (msg.acc) {
      const reply = typeof opts.onAcc === 'function' ? opts.onAcc(msg.acc) : (opts.onAcc ?? DEFAULT_ACC);
      const ctrl = {
        id: msg.acc.id,
        code: reply.code ?? 200,
        text: reply.text ?? 'ok',
      };
      if (reply.params !== undefined) ctrl.params = reply.params;
      send(sock, { ctrl });
    }
  }

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  return {
    url: `ws://127.0.0.1:${port}/v0/channels`,
    port,
    requests,
    accRequests: () => requests.filter((r) => r.acc).map((r) => r.acc),
    delRequests: () => requests.filter((r) => r.del).map((r) => r.del),
    close: () =>
      new Promise((resolve) => {
        try {
          socket?.destroy();
        } catch {
          /* ignore */
        }
        server.close(() => resolve());
      }),
  };
}
