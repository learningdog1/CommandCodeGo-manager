// 上游路由表:逐项对齐 command-code@1.100.3 dist/cli.mjs 的端点常量表(eo)。
// 1.95.0 起 CLI 由 /alpha 改打 /v1(CHANGELOG 1.95.0:"the CLI now calls the API at /v1")。
// 版本号升到 ≥1.96.0 之后还打 /alpha,就是「自称新版、走旧路」—— 路由与
// x-command-code-version 必须一起换,否则形状与版本号不自洽(upstream.mjs 头注释)。
// 各端点的负载形状(信封 / 指纹 / lifecycle / 用量四件套)在 1.53.1 → 1.100.3 之间
// 逐字未变(逐函数 diff 过 buildServerConfig、toWire*、buildMachineFingerprint、
// trackLifecycleEvent、fetchUsage*),所以这里只换前缀,各调用方的 body 不动。
const CC_API_PREFIX = '/v1';

const ROUTES = Object.freeze({
  GENERATE: `${CC_API_PREFIX}/generate`,
  FINGERPRINT_RECORD: `${CC_API_PREFIX}/fingerprint/record`,
  LIFECYCLE_EVENTS: `${CC_API_PREFIX}/lifecycle-events`,
  WHOAMI: `${CC_API_PREFIX}/whoami`,
  BILLING_CREDITS: `${CC_API_PREFIX}/billing/credits`,
  BILLING_SUBSCRIPTIONS: `${CC_API_PREFIX}/billing/subscriptions`,
  USAGE_SUMMARY: `${CC_API_PREFIX}/usage/summary`,
});

// Provider API 的模型表不在上面的前缀下(它是另一条 OpenAI 兼容面,见 models.mjs);
// 真机 CLI 1.96+ 拉的是公开目录 /provider/v1/models?view=client(不带鉴权、形状不同),
// 本代理用的仍是需要 GOAT 及以上套餐的鉴权列表,形状 { data: [{ id }] }。
const PROVIDER_MODELS = '/provider/v1/models';

export { CC_API_PREFIX, ROUTES, PROVIDER_MODELS };
