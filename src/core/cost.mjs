// 逐请求成本：官方只给会话总额，这里按 token 权重把它分摊到每个请求。
// 权重只决定比例，单价由 provider 给的官方分模型成本反推，所以总额不会变。
import { num, TOKEN_WEIGHTS } from './model.mjs';

const weighted = (u) =>
  num(u.input) * TOKEN_WEIGHTS.input +
  num(u.output) * TOKEN_WEIGHTS.output +
  num(u.cacheCreate) * TOKEN_WEIGHTS.cacheCreate +
  num(u.cacheRead) * TOKEN_WEIGHTS.cacheRead;

// 每个模型的「加权 token 单价」= 官方成本 / 加权 token 量
export function costRates(billed) {
  const rates = {};
  if (!billed) return rates;
  for (const [model, u] of Object.entries(billed.byModel || {})) {
    const w = weighted(u);
    rates[model] = w > 0 ? num(u.costUSD) / w : null;
  }
  return rates;
}

export function estimateCost(usage, model, rates) {
  const rate = rates[model];
  return rate == null ? null : weighted(usage) * rate;
}
