// 上游「客户端版本门槛」(本仓库 issue #17:用不了了,版本受限)。
// 自 CLI 1.96.0 起,上游对 Go 套餐强制最低客户端版本:低于门槛的请求一律
//   401 {"error":{"code":"upgrade_required","message":"This version of Command Code is no
//        longer supported. Upgrade to the latest version (1.96.0 or later) …","minVersion":…}}
// CLI 1.100.3 的 parseUpgradeRequiredError 读的就是 code === "upgrade_required" + minVersion,
// 并把它归为 terminal(同一版本重试无意义,只会触发自动更新)。
// 对本代理有两层含义,缺一不可:
//   ① 它是**代理自身**过期,不是某把 key 失效 —— 换 key 解决不了,更不能把每把 key
//      都标成 invalid(rotation.mjs 的 401 分支必须先排除它);
//   ② 上游报文里的 "run `cmd update`" 是给真机用户看的,代理用户照做没用,
//      透给下游时要说明该升级的是本代理。
// 这里只放纯函数 + 一个状态对象:不 import 任何带定时器/网络的模块,便于单元测试直接引用。
const UPGRADE_REQUIRED_CODE = 'upgrade_required';
// 报文未必带 code(门槛刚上线时只有 message):退回措辞面
const UPGRADE_REQUIRED_HINT = /no longer supported|upgrade to the latest version|upgrade_required/i;
const MIN_VERSION_IN_TEXT = /(\d+\.\d+\.\d+)\s+or later/i;

/** "1.96.0" → [1, 96, 0];预发布标签忽略;非法返回 null。 */
export function parseSemver(version) {
  const m = /^\s*v?(\d+)\.(\d+)\.(\d+)/.exec(String(version ?? ''));
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

/** 语义化版本比较:a<b → -1,a=b → 0,a>b → 1;任一侧非法按 0 处理。 */
export function compareSemver(a, b) {
  const x = parseSemver(a) ?? [0, 0, 0];
  const y = parseSemver(b) ?? [0, 0, 0];
  for (let i = 0; i < 3; i++) {
    if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
  }
  return 0;
}

/**
 * 识别上游的「版本过低」错误。status/bodyText 取自上游原始响应(状态码 + 报文)。
 * 命中返回 { minVersion, message },minVersion 取不到时为 null;不是这类错误返回 null。
 */
export function parseUpgradeRequired(status, bodyText) {
  const text = String(bodyText ?? '');
  let parsed = null;
  try { parsed = JSON.parse(text); } catch { /* 非 JSON(含 SSE 多行)按文本兜底 */ }
  const err = parsed?.error ?? parsed ?? null;
  const code = String(err?.code ?? parsed?.code ?? '');
  const message = String(err?.message ?? parsed?.message ?? (parsed ? '' : text.trim()));
  const byCode = code === UPGRADE_REQUIRED_CODE;
  if (!byCode && !(status === 401 && UPGRADE_REQUIRED_HINT.test(message))) return null;
  const minVersion = typeof err?.minVersion === 'string' && err.minVersion.trim()
    ? err.minVersion.trim()
    : (MIN_VERSION_IN_TEXT.exec(message)?.[1] ?? null);
  return { minVersion, message: message || UPGRADE_REQUIRED_CODE };
}

// 最近一次撞到门槛的留痕(供管理界面/排障):null = 本次进程内未撞到。
export const upgradeGate = { hitAt: null, minVersion: null, message: null };

// 面向运维的告警文案。门槛可能先被任何一条话路观察到(启动时的账号用量刷新、探活、
// generate 轮转……),所以「只告警一次」必须跨调用点成立:谁先观察到(noteUpgradeRequired
// 返回 true),谁负责打这一条 —— 不能只在 rotation.mjs 里打,否则用量刷新先撞过之后,
// 请求路径上的那条告警就永远被去重掉,日志里只剩一行干巴巴的 401。
export const UPGRADE_REQUIRED_LOG = 'Upstream rejected the emulated CLI version (401 upgrade_required) — update this proxy';

/** 记录一次门槛命中。首次或门槛变化时返回 true(调用方据此只打一条告警,不刷屏)。 */
export function noteUpgradeRequired(info) {
  const changed = upgradeGate.hitAt === null || info.minVersion !== upgradeGate.minVersion;
  upgradeGate.hitAt = Date.now();
  upgradeGate.minVersion = info.minVersion;
  upgradeGate.message = info.message;
  return changed;
}

/** 上游重新放行后清除留痕(门槛被上游回滚,或此前的命中是误判);无事可清返回 false。 */
export function clearUpgradeRequired() {
  if (upgradeGate.hitAt === null) return false;
  upgradeGate.hitAt = null;
  upgradeGate.minVersion = null;
  upgradeGate.message = null;
  return true;
}

/** 透给下游的说明:保留上游原文,再点明该升级的是本代理。 */
export function upgradeRequiredMessage(minVersion) {
  const need = minVersion ? ` ≥ ${minVersion}` : '';
  return ` — the upstream now requires Command Code CLI${need}; this proxy's emulated CLI version is below that floor.`
    + ' Updating the upstream key will not help: upgrade this proxy (commandcodego-manager) to a release aligned with the newer CLI.';
}
