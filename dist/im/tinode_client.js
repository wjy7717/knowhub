/**
 * Tinode 协议适配层（基于官方 tinode-sdk 的传输/会话/重连，走低层发包方法与 onRawMessage 收包）。
 *
 * 设计要点：
 * - 不创建 SDK Topic 对象：规避自动 noteRecv、内置缓存；发送走 SDK publish（字符串 → createMessage 自动 Drafty.parse）。
 * - 接收把 {data}.content 从 Drafty 对象还原为字符串（BR→\n、取 txt），上层拿字符串。
 * - 收包用 onRawMessage 同步路由（ctrl/pres/meta/data）到本模块自己的 activeGets/descRequests，无时序竞态。
 * - 错误统一映射为 `${label}: ${code} ${text}`，保留 403 permission denied 等子串供上层/测试匹配。
 * - 重连：SDK 断线只重连传输并重发 hi，不自动重登录/重订阅 → onConnect 里重新握手（login + sub me + 重订阅 topics）。
 */
import { createRequire } from 'node:module';
/** token 失效（不存明文口令、不自动重登）时的统一提示。 */
export const REAUTH_HINT = 'token 失效或未登录：请重新登录';
const LOGIN_TIMEOUT_MS = 20000;
const CONNECT_TIMEOUT_MS = 10000;
const REQ_TIMEOUT_MS = 15000;
let sdkLoaded = false;
let TinodeCtor;
/** 惰性加载 tinode-sdk 并做 Node 环境注入（WebSocket provider + IndexedDB 最小 stub），只做一次。 */
export function loadSdk() {
    if (!sdkLoaded) {
        const require = createRequire(import.meta.url);
        const sdk = require('tinode-sdk');
        TinodeCtor = sdk.Tinode;
        TinodeCtor.setNetworkProviders(globalThis.WebSocket, null);
        // SDK 即使 persist:false 构造也会调 deleteDatabase()；给最小 stub 即可（不启用 IndexedDB 持久化）。
        TinodeCtor.setDatabaseProvider({
            deleteDatabase() {
                const req = {};
                queueMicrotask(() => req.onsuccess?.());
                return req;
            },
            open() {
                throw new Error('tinode-sdk persist disabled');
            },
        });
        sdkLoaded = true;
    }
    return TinodeCtor;
}
export function parseWsUrl(wsUrl) {
    let u;
    try {
        u = new URL(wsUrl);
    }
    catch {
        throw new Error(`invalid_params: wsUrl 非法（${wsUrl}）`);
    }
    if (u.protocol !== 'ws:' && u.protocol !== 'wss:') {
        throw new Error(`invalid_params: wsUrl 协议须为 ws:// 或 wss://（${wsUrl}）`);
    }
    if (!u.host) {
        throw new Error(`invalid_params: wsUrl 缺少主机（${wsUrl}）`);
    }
    return { host: u.host, secure: u.protocol === 'wss:' };
}
export function commCodeText(e) {
    const err = e;
    const code = typeof err?.code === 'number' ? err.code : 'unknown';
    let text = typeof err?.message === 'string' ? err.message : String(e);
    // SDK 的 CommError.message 自带 ` (<code>)` 后缀；剥掉避免与前置 code 重复。
    if (typeof err?.code === 'number') {
        const suffix = ` (${err.code})`;
        if (text.endsWith(suffix))
            text = text.slice(0, -suffix.length);
    }
    return `${code} ${text}`;
}
function errText(e) {
    return e instanceof Error ? e.message : String(e);
}
/**
 * 把 {data}.content 还原为字符串：Drafty 对象按 fmt 的 BR 把占位空格还原为 \n
 * （Drafty.parse 剥掉的成对 markdown 定界符无法恢复）；纯字符串原样。
 */
function draftyContentToText(content) {
    if (typeof content === 'string')
        return content;
    if (content && typeof content === 'object' && !Array.isArray(content)) {
        const d = content;
        if (typeof d.txt === 'string') {
            const chars = Array.from(d.txt);
            if (Array.isArray(d.fmt)) {
                const brs = [];
                for (const f of d.fmt) {
                    if (f && typeof f === 'object' && f.tp === 'BR') {
                        const at = f.at;
                        if (typeof at === 'number' && Number.isInteger(at))
                            brs.push(at);
                    }
                }
                brs.sort((a, b) => b - a);
                for (const at of brs) {
                    if (at >= 0 && at < chars.length)
                        chars[at] = '\n';
                }
            }
            return chars.join('');
        }
    }
    return content == null ? '' : String(content);
}
export class TinodeClient {
    wsUrl;
    apiKey;
    token;
    ua;
    onData;
    tinode = null;
    activeGets = new Map();
    descRequests = [];
    subRequests = [];
    uid = null;
    topics = new Set(['me']);
    connectDeferred = null;
    closed = false;
    constructor(opts) {
        this.wsUrl = opts.wsUrl;
        this.apiKey = opts.apiKey;
        this.token = opts.token;
        this.ua = opts.ua ?? 'knowhub/0.1';
        this.onData = opts.onData;
    }
    get userId() {
        return this.uid;
    }
    /** 建立连接；连不上时报错退出（不无限重试，失败由调用方下次重试）。 */
    connect() {
        const Ctor = loadSdk();
        const { host, secure } = parseWsUrl(this.wsUrl);
        const tinode = new Ctor({
            appName: this.ua,
            host,
            secure,
            apiKey: this.apiKey,
            transport: 'ws',
            platform: 'web',
        });
        try {
            tinode.enableLogging(false);
        }
        catch {
            /* 日志开关失败不影响连接 */
        }
        try {
            tinode.setHumanLanguage?.('ZH');
        }
        catch {
            /* ignore */
        }
        this.tinode = tinode;
        tinode.onRawMessage = (data) => this.handleMessage(data);
        tinode.onConnect = () => {
            void this.onSdkConnect();
        };
        return new Promise((resolve, reject) => {
            let settled = false;
            const timer = setTimeout(() => {
                if (settled)
                    return;
                settled = true;
                this.connectDeferred = null;
                try {
                    tinode.disconnect();
                }
                catch {
                    /* ignore */
                }
                reject(new Error(`连接超时 ${CONNECT_TIMEOUT_MS}ms：${this.wsUrl} 不可达（检查服务器地址/端口与网络）`));
            }, CONNECT_TIMEOUT_MS);
            this.connectDeferred = {
                resolve: () => {
                    if (settled)
                        return;
                    settled = true;
                    clearTimeout(timer);
                    resolve();
                },
                reject: (e) => {
                    if (settled)
                        return;
                    settled = true;
                    clearTimeout(timer);
                    reject(e);
                },
            };
            tinode.connect().catch((e) => {
                this.connectDeferred?.reject(new Error(`连接失败：${errText(e)}`));
            });
        });
    }
    close() {
        this.closed = true;
        try {
            this.tinode?.disconnect();
        }
        catch {
            /* ignore */
        }
        this.tinode = null;
    }
    async onSdkConnect() {
        if (this.closed)
            return;
        const deferred = this.connectDeferred;
        try {
            await this.handshake();
            this.connectDeferred = null;
            deferred?.resolve();
        }
        catch (e) {
            if (deferred) {
                this.connectDeferred = null;
                deferred.reject(e);
            }
            /* 重连场景（无 deferred）：握手失败静默，等待下一次重连 */
        }
    }
    async handshake() {
        await this.login();
        await this.rawSubscribe('me');
        for (const t of this.topics) {
            if (t === 'me')
                continue;
            try {
                await this.rawSubscribe(t);
            }
            catch {
                /* 已退群/群已删：不阻塞其余订阅 */
            }
        }
    }
    async login() {
        const token = this.token;
        if (!token)
            throw new Error(`login 失败：${REAUTH_HINT}（无 token）`);
        let ctrl;
        try {
            ctrl = await this.tinode.loginToken(token);
        }
        catch (e) {
            throw new Error(`login 失败：${REAUTH_HINT}（${commCodeText(e)}）`);
        }
        if ((ctrl.code ?? 200) >= 400) {
            throw new Error(`login 失败：${REAUTH_HINT}（${ctrl.code ?? 'unknown'} ${ctrl.text ?? ''}）`);
        }
        const uid = this.tinode.getCurrentUserID();
        if (!uid)
            throw new Error('login 未返回 user');
        this.uid = uid;
    }
    async call(label, fn) {
        try {
            return await fn();
        }
        catch (e) {
            throw new Error(`${label}: ${commCodeText(e)}`);
        }
    }
    /** 收到任意 WS 帧：同步路由（不依赖 SDK 的 setTimeout 延迟分发）。 */
    handleMessage(text) {
        let msg;
        try {
            msg = JSON.parse(text);
        }
        catch {
            return;
        }
        if (msg.ctrl)
            return;
        if (msg.meta) {
            const t = msg.meta.topic;
            if (msg.meta.desc) {
                const i = this.descRequests.findIndex((r) => r.topic === t);
                const idx = i >= 0 ? i : 0;
                const waiter = this.descRequests[idx];
                if (waiter) {
                    clearTimeout(waiter.timer);
                    this.descRequests.splice(idx, 1);
                    waiter.resolve(msg.meta.desc);
                }
            }
            if (Array.isArray(msg.meta.sub)) {
                const i = this.subRequests.findIndex((r) => r.topic === t);
                const idx = i >= 0 ? i : 0;
                const waiter = this.subRequests[idx];
                if (waiter) {
                    clearTimeout(waiter.timer);
                    this.subRequests.splice(idx, 1);
                    waiter.resolve(msg.meta.sub);
                }
            }
            return;
        }
        if (msg.data) {
            msg.data.content = draftyContentToText(msg.data.content);
            const topic = msg.data.topic;
            // {get data} 的应答是不带 id 的 {data} 帧：该 topic 有 get 在飞时只归 getData 收集，不送 onData。
            const active = topic ? this.activeGets.get(topic) : undefined;
            if (active) {
                active.push(msg.data);
                return;
            }
            this.onData?.(msg.data);
        }
    }
    /** 取用户/主题描述（what="desc"）：在线状态、last_seen、public、acs/defacs 等。 */
    getUserDesc(topic) {
        return new Promise((resolve) => {
            const entry = {
                topic,
                resolve,
                timer: setTimeout(() => {
                    const i = this.descRequests.indexOf(entry);
                    if (i >= 0)
                        this.descRequests.splice(i, 1);
                    resolve(null);
                }, REQ_TIMEOUT_MS),
            };
            this.descRequests.push(entry);
            // 服务端只回 {meta}、不回带 id 的 ctrl；SDK getMeta 的 promise 会在 5s 后过期，这里吞掉其 rejection。
            const p = this.tinode?.getMeta(topic, { what: 'desc' });
            if (p)
                void p.catch(() => { });
        });
    }
    /** 设置 fnd 搜索查询（{set topic="fnd" desc:{public:"<query>"}}）。查询只匹配 tags。 */
    async setFndQuery(query) {
        const ctrl = await this.call('set fnd 查询失败', () => this.tinode.setMeta('fnd', { desc: { public: query } }));
        if ((ctrl.code ?? 200) >= 400) {
            throw new Error(`set fnd 查询失败: ${ctrl.code} ${ctrl.text ?? ''}`);
        }
    }
    /** 取 fnd 搜索结果（{get topic="fnd" what="sub"} → {meta.sub}）；无结果/超时返回空数组。 */
    getFndSubs() {
        return new Promise((resolve) => {
            const entry = {
                topic: 'fnd',
                resolve,
                timer: setTimeout(() => {
                    const i = this.subRequests.indexOf(entry);
                    if (i >= 0)
                        this.subRequests.splice(i, 1);
                    resolve([]);
                }, REQ_TIMEOUT_MS),
            };
            this.subRequests.push(entry);
            const p = this.tinode?.getMeta('fnd', { what: 'sub' });
            if (p)
                void p.catch(() => { });
        });
    }
    // ---- 业务封装 ----
    /** 发送 sub 并登记重订阅集合；返回真实 topic 名（建群时从 ctrl.topic 读 grpXXX）。 */
    async rawSubscribe(topic) {
        const ctrl = await this.call(`sub ${topic} 失败`, () => this.tinode.subscribe(topic));
        if ((ctrl.code ?? 200) >= 400) {
            throw new Error(`sub ${topic} 失败: ${ctrl.code} ${ctrl.text ?? ''}`);
        }
        const real = ctrl.topic ?? topic;
        this.topics.add(real);
        return real;
    }
    async subscribe(topic) {
        return this.rawSubscribe(topic);
    }
    /** 发送消息（字符串，交 SDK 的 publish → createMessage 自动 Drafty.parse 拼装）；返回分配的 seq。 */
    async publish(topic, content) {
        const ctrl = await this.call(`pub ${topic} 失败`, () => this.tinode.publish(topic, content, true));
        if ((ctrl.code ?? 200) >= 400) {
            throw new Error(`pub ${topic} 失败: ${ctrl.code} ${ctrl.text ?? ''}`);
        }
        const seq = ctrl.params?.seq;
        return typeof seq === 'number' ? seq : null;
    }
    /**
     * 拉取历史（what="data"）：{get data since/before/limit}。
     * data 帧先到并经 onRawMessage 同步收集到本次调用；等 SDK getMeta 的 ctrl promise 收尾。
     */
    async getData(topic, opts) {
        const collected = [];
        this.activeGets.set(topic, collected);
        try {
            const ctrl = await this.call(`get ${topic} 失败`, () => this.tinode.getMeta(topic, { what: 'data', data: opts }));
            if ((ctrl.code ?? 200) >= 400) {
                throw new Error(`get ${topic} 失败: ${ctrl.code} ${ctrl.text ?? ''}`);
            }
            return collected;
        }
        finally {
            this.activeGets.delete(topic);
        }
    }
    /** 群订阅邀请/改成员 given 权限（set sub，SetSub user+mode）；mode 必须含 J。 */
    async setSub(topic, userUid, mode = 'JRW') {
        const ctrl = await this.call(`set sub ${topic}/${userUid} 失败`, () => this.tinode.setMeta(topic, { sub: { user: userUid, mode } }));
        if ((ctrl.code ?? 200) >= 400) {
            throw new Error(`set sub ${topic}/${userUid} 失败: ${ctrl.code} ${ctrl.text ?? ''}`);
        }
    }
    /** 改自己的 want（set sub 不带 user）；不需要 attach。effective = want & given。 */
    async setSelfSubMode(topic, mode) {
        const ctrl = await this.call(`set self sub ${topic} 失败`, () => this.tinode.setMeta(topic, { sub: { mode } }));
        if ((ctrl.code ?? 200) >= 400) {
            throw new Error(`set self sub ${topic} 失败: ${ctrl.code} ${ctrl.text ?? ''}`);
        }
    }
    /** 删消息：{del what="msg" hard delseq}。delseq 区间为 [low, hi)，单条传 {low}；hard 默认 true。 */
    async delMessages(topic, delseq, hard = true) {
        const ctrl = await this.call(`del msg ${topic} 失败`, () => this.tinode.delMessages(topic, delseq, hard));
        if ((ctrl.code ?? 200) >= 400) {
            throw new Error(`del msg ${topic} 失败: ${ctrl.code} ${ctrl.text ?? ''}`);
        }
        const del = ctrl.params?.del;
        return { clear: typeof del === 'number' ? del : null };
    }
    /** 解散群 topic：{del what="topic" hard=true}（必须 hard=true 才真删）。 */
    async delTopic(topic) {
        const ctrl = await this.call(`del topic ${topic} 失败`, () => this.tinode.delTopic(topic, true));
        if ((ctrl.code ?? 200) >= 400) {
            throw new Error(`del topic ${topic} 失败: ${ctrl.code} ${ctrl.text ?? ''}`);
        }
    }
    /** 移除群成员订阅：{del what="sub" user}（需 A，不封禁；不能移除 owner/自己）。要求会话已 attach。 */
    async delSub(topic, userUid) {
        const ctrl = await this.call(`del sub ${topic}/${userUid} 失败`, () => this.tinode.delSubscription(topic, userUid));
        if ((ctrl.code ?? 200) >= 400) {
            throw new Error(`del sub ${topic}/${userUid} 失败: ${ctrl.code} ${ctrl.text ?? ''}`);
        }
    }
    /** 从重连重订阅集合中移除 topic（群已解散时用）。 */
    forget(topic) {
        this.topics.delete(topic);
    }
    /** 设置 topic 描述（建群后收紧 defacs 以禁止自由加入）。 */
    async setDesc(topic, desc) {
        const ctrl = await this.call(`set desc ${topic} 失败`, () => this.tinode.setMeta(topic, { desc }));
        if ((ctrl.code ?? 200) >= 400) {
            throw new Error(`set desc ${topic} 失败: ${ctrl.code} ${ctrl.text ?? ''}`);
        }
    }
    /** 设置 topic tags（{set what="tags"}）：给知识库群打类型标记（如 knowhub:lib），可经 fnd 发现。 */
    async setTags(topic, tags) {
        const ctrl = await this.call(`set tags ${topic} 失败`, () => this.tinode.setMeta(topic, { tags }));
        if ((ctrl.code ?? 200) >= 400) {
            throw new Error(`set tags ${topic} 失败: ${ctrl.code} ${ctrl.text ?? ''}`);
        }
    }
    /** 已读回执（{note} 无 id、无 ctrl，fire-and-forget，不等待响应）。 */
    noteRead(topic, seq) {
        try {
            this.tinode?.note(topic, 'read', seq);
        }
        catch {
            /* ignore */
        }
    }
    /** 退订/退群（leave unsub=true）。 */
    async leave(topic) {
        try {
            const ctrl = await this.call(`leave ${topic} 失败`, () => this.tinode.leave(topic, true));
            if ((ctrl.code ?? 200) >= 400)
                throw new Error(`leave ${topic} 失败: ${ctrl.code}`);
        }
        finally {
            this.topics.delete(topic);
        }
    }
}
