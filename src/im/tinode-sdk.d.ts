/**
 * tinode-sdk（官方 UMD 包，无自带类型）的最小类型声明：只覆盖 knowhub 用到的方法与回调子集。
 */
declare module 'tinode-sdk' {
  export interface Ctrl {
    id?: string;
    code?: number;
    text?: string;
    topic?: string;
    params?: Record<string, unknown>;
  }

  export class CommError extends Error {
    code?: number;
  }

  export interface TinodeConfig {
    appName?: string;
    host?: string;
    apiKey?: string;
    transport?: 'ws' | 'lp';
    secure?: boolean;
    platform?: string;
    persist?: boolean;
  }

  export class Tinode {
    constructor(config: TinodeConfig, onComplete?: () => void);
    static setNetworkProviders(wsProvider: unknown, xhrProvider: unknown): void;
    static setDatabaseProvider(idbProvider: unknown): void;
    static getVersion(): string;

    connect(host?: string): Promise<void>;
    reconnect(force?: boolean): void;
    disconnect(): void;
    isConnected(): boolean;
    isAuthenticated(): boolean;
    getCurrentUserID(): string | null | undefined;
    getNextUniqueId(): string;
    setHumanLanguage(hl: string): void;
    enableLogging(enabled: boolean, trimLongStrings?: boolean): void;

    loginToken(token: string, cred?: unknown): Promise<Ctrl>;
    loginBasic(uname: string, password: string, cred?: unknown): Promise<Ctrl>;
    createAccountBasic(
      username: string,
      password: string,
      params?: { tags?: string[]; defacs?: { auth?: string; anon?: string } },
    ): Promise<Ctrl>;
    subscribe(topicName: string, getParams?: unknown, setParams?: unknown): Promise<Ctrl>;
    leave(topic: string, unsub?: boolean): Promise<Ctrl>;
    publishMessage(pub: unknown, attachments?: unknown): Promise<Ctrl>;
    publish(topicName: string, content: unknown, noEcho?: boolean): Promise<Ctrl>;
    getMeta(topic: string, params: unknown): Promise<Ctrl>;
    setMeta(topic: string, params: unknown): Promise<Ctrl>;
    delMessages(topic: string, ranges: Array<{ low: number; hi?: number }>, hard?: boolean): Promise<Ctrl>;
    delTopic(topicName: string, hard?: boolean): Promise<Ctrl>;
    delSubscription(topicName: string, user: string): Promise<Ctrl>;
    delCurrentUser(hard: boolean): Promise<Ctrl>;
    note(topicName: string, what: string, seq: number): void;

    onRawMessage?: (data: string) => void;
    onMessage?: (pkt: unknown) => void;
    onCtrlMessage?: (ctrl: Ctrl) => void;
    onDataMessage?: (data: unknown) => void;
    onMetaMessage?: (meta: unknown) => void;
    onPresMessage?: (pres: unknown) => void;
    onInfoMessage?: (info: unknown) => void;
    onConnect?: () => void;
    onDisconnect?: (err: unknown) => void;
    onLogin?: (code: number, text?: string) => void;
  }
}
