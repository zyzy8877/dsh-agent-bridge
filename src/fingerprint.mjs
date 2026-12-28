import { createHash } from 'node:crypto';

// 内容指纹：同一个 requestId 重放时据此判断内容是否与原请求一致，终审记录据此判断是否仍对应当前的工作。
// 按 JSON 序列化结果计算，键的顺序不同即视为不同；已落库的指纹依赖这一算法，不能更换。
export const fingerprint = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
