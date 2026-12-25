/**
 * 数据模型：消息对象（单字符串消息）。身份一律用 Tinode uid（登录协议给出）。
 */

/** read/history 通用消息对象。 */
export interface MessageRecord {
  topic: string;
  seq: number;
  ts: string;
  from_uid: string;
  content: string;
}
