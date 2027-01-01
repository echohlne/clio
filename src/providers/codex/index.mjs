// Codex 适配器占位：接口与 Claude 适配器一致，接上只需要补 list / load。
// 会话目录按 Codex CLI 的常见布局猜测（~/.codex/sessions），接入前需要实测确认；
// 在确认之前只报告目录是否存在，不解析任何文件。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const id = 'codex';
export const label = 'Codex';
export const implemented = false;
export const note = '适配器未实现：会话文件格式待确认';

export function root() {
  return path.join(os.homedir(), '.codex', 'sessions');
}

export function available(dir) {
  try { return fs.statSync(dir).isDirectory(); } catch { return false; }
}

export function list() {
  return [];
}

export async function load() {
  throw new Error('codex adapter not implemented');
}
