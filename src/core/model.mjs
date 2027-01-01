// 归一化模型：core 只认这里描述的形状，provider 负责把自己的原始记录翻译过来。
// 新增来源（Codex 等）时只要产出同样的 trace，core 的泳道 / 汇总 / 成本 / 界面都不用改。
//
// trace = {
//   id, source,                    // 会话 id、来源（provider id）
//   file,                          // 主文件路径（展示与排错用）
//   meta: { title, customTitle, cwd, gitBranch, version, entrypoint, project },
//   start, end,                    // 会话首末时刻（ms）
//   lines, bytes,                  // 主文件行数、全部文件字节数
//   billed: null | {               // 官方计费快照；没有就填 null，core 会退化成「只有估算」
//     startTime, totalCostUSD, totalAPIDuration, totalToolDuration,
//     byModel: { [model]: { input, output, cacheRead, cacheCreate, costUSD } },
//   },
//   parts: [{                      // 泳道来源：主线程 + 每个子代理 / 工作流 agent
//     laneId, kind: 'main' | 'subagent' | 'workflow-agent',
//     label, agentId, runId, agentType, spawnDepth, finished, stoppedByUser, model,
//     parentToolUseId,             // 权威父子关系；没有就留空，core 会按下面的线索推断
//     ownToolUseIds: [调用 id],    // 本 part 自己发出的调用（兜底推断用）
//     start, end,
//     spans: [span], prompts: [{ ts, text, len, human }], events: [{ ts, subtype }],
//   }],
//   workflows: [{ id, runId, label, start, end }],   // 工作流 run 泳道；没有就空数组
// }
//
// events 的 subtype 由 provider 决定；core 只识别两个通用事件用于汇总计数：
// compact_boundary（上下文压缩）与 model_fallback（模型回退）。
//
// span（模型请求）= { kind: 'llm', lane, id, start, end, dur, startExact, startQuality,
//   model, requestedModel, querySource, usage: { input, output, cacheRead, cacheCreate },
//   blocks, toolUseIds, stopReason, effort, attributionSkill, attributionAgent,
//   isApiError, thinkingMs, requestRef, noResponse }
//
// span（工具调用）= { kind: 'tool', lane, id, toolUseId, name, summary,
//   readonly, edit, delegation,    // 工具语义标志：由 provider 判定，core / 界面不再按名字猜
//   editKind: 'write' | 'patch' | null,   // edit 为真时，整文件写入还是局部补丁
//   file, added, removed,
//   start, end, dur, startExact, startFrom, startQuality,
//   isError, denied, denial, permission, resultBytes, streamMs, requestRef,
//   spawnedAgentId, runId, async, status, resolvedModel, pending }
//
// startQuality: 'exact'（有权威起始时刻）| 'inferred'（由同批调用推得）| 'bound'（只有上界）

export const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

export const short = (s, n = 80) => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > n ? t.slice(0, n) + '…' : t;
};

// token 相对价格权重：只决定「官方总额」怎么按 token 结构分摊到每个请求。
// 真实单价来自 provider 给的 billed.byModel[model].costUSD。
export const TOKEN_WEIGHTS = { input: 1, output: 5, cacheCreate: 1.25, cacheRead: 0.1 };

export const USAGE_KEYS = ['input', 'output', 'cacheRead', 'cacheCreate'];

export const emptyUsage = () => ({ input: 0, output: 0, cacheRead: 0, cacheCreate: 0 });

// 路径归一化：同一文件可能以 D:\x\y 与 /d/x/y 两种写法出现，先拉平再比较
export function flatPath(p) {
  let s = String(p).trim().replace(/\\/g, '/');
  const m = s.match(/^\/([A-Za-z])\/(.*)$/);
  if (m) s = `${m[1]}:/${m[2]}`;
  return s.replace(/^([A-Za-z]):/, (_, d) => d.toUpperCase() + ':');
}
