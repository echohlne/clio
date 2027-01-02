// 来源注册表：新增来源只要在这里加一行，core 与界面都不用改。
// 每个 provider 都要导出：id / label / implemented / root() / available(dir) / list(dir) / load(entry)，
// 可选 note / raw(entry, { toolUseId }) / search(entry, q)。load 返回的必须是 core/model.mjs 描述的归一化 trace。
import * as claude from './claude/index.mjs';
import * as codex from './codex/index.mjs';

export const providers = [claude, codex];
