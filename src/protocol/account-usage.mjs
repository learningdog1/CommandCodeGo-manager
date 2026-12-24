// 账号用量面板数据源:对齐 command-code CLI 的 fetchUsageData 四连请求
// (dist 反查 @1.56.0,1.100.3 复核未变):/v1/whoami → /v1/billing/credits + /v1/billing/subscriptions
// → /v1/usage/summary?since=订阅当期开始。产出三个维度的数据:
//   · 模板条(5 小时滚动 / 周):credits 响应的 windowLimits,used/cap 均为「条」数;
//   · 模板条(月度):credits 只给剩余 monthlyCredits,需按套餐总额表换算已用;
//   · 信用余额与期账累计:credits 三池余额 + usage/summary 的当期统计。
// 纪律:GET 快照纯读缓存、绝触达上游;只有显式「刷新」才发上游请求;
// 单端点失败不拦整账号(与 CLI 的 errors 数组同款,部分数据照常展示)。
import { CFG } from '../config.mjs';
import { log } from '../log.mjs';
import { cliApiHeaders } from './upstream.mjs';
import { ROUTES } from './routes.mjs';
import { parseUpgradeRequired, noteUpgradeRequired, UPGRADE_REQUIRED_LOG } from './version-gate.mjs';
import { listUpstreamKeys, getUpstreamKeyById, renameUpstreamKey, getPinnedUpstreamKeyId, setPinnedUpstreamKeyId } from '../store/keys.mjs';
import { syncFromWindowLimits, syncFromCredits, getWindowState, clearWindowBlock } from './window-state.mjs';

// 账户展示名:commandcode 账户名(userName)优先,退回邮箱前缀,再退回通用默认。
// 导入与存量迁移都用它命名上游 key,避免一排「CommandCode CLI 登录」分不清谁是谁。
const DEFAULT_KEY_NAMES = new Set(['CommandCode CLI 登录', 'CommandCode 账户']);
function accountDisplayName(whoami) {
  if (whoami?.userName) return whoami.userName;
  const email = whoami?.email;
  if (email && email.includes('@')) return email.slice(0, email.indexOf('@'));
  return 'CommandCode 账户';
}

// 套餐 → 月度信用总额(CLI 的 Xn 表):月度模板条的上限从这里来。
// credits 接口只报剩余;未知套餐(上游新档位)时 total=null,前端退化为只显示剩余。
const PLAN_TOTAL_CREDITS = {
  'individual-go': 10, 'individual-goat': 70, 'individual-pro': 30, 'individual-pro-v1': 80,
  'individual-provider': 15, 'individual-max': 150, 'individual-ultra': 300, 'teams-pro': 40,
};
// CLI 的 er 表:套餐 id → 展示名。
const PLAN_DISPLAY = {
  'individual-go': 'Go', 'individual-goat': 'GOAT', 'individual-pro': 'Pro', 'individual-pro-v1': 'Pro',
  'individual-provider': 'Provider', 'individual-max': 'Max', 'individual-ultra': 'Ultra', 'teams-pro': 'Teams Pro',
};

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

// 身份头走 CLI 的 buildCommandApiHeaders(cliApiHeaders):真机的用量四连就是这个客户端发的 ——
// 带 x-cli-surface、不带 x-project-slug(项目 slug 只出现在 generate 的鉴权头上)。
// 原先照 generate 的头拼:多带了项目 slug、又缺 x-cli-surface,与真机这两条话路都不像。
async function usageGet(route, params, apiKey) {
  const qs = params
    ? '?' + new URLSearchParams(Object.entries(params).filter(([, v]) => v != null)).toString()
    : '';
  const res = await fetch(`${CFG.apiBase}${route}${qs}`, {
    headers: cliApiHeaders(apiKey, { cmdZdr: !!CFG.zdr }),
    // /alpha 计费四件套走的是上游业务后端而非边缘缓存,上游繁忙时实测 TTFB 15s+
    // (2026-09-30 抓包:whoami 15.4s / subscriptions 15.2s,均正常返回 200)。
    // 10s 会把「慢但成功」误杀成全端点超时(管理页「部分失败」黄条),放宽到 30s。
    signal: AbortSignal.timeout(30_000),
  });
  // 401 单独说明:撞的是上游版本门槛时,面板上每一行都会是 401 —— 只写 "HTTP 401"
  // 会让运维以为所有账号一起失效了(issue #17 的现场),必须点明是代理该升级。
  if (!res.ok) {
    if (res.status === 401) {
      const gate = parseUpgradeRequired(401, await res.text().catch(() => ''));
      if (gate) {
        if (noteUpgradeRequired(gate)) {
          log('error', UPGRADE_REQUIRED_LOG, { route, minVersion: gate.minVersion, upstreamMessage: gate.message });
        }
        throw new Error(`HTTP 401 (upgrade_required: upstream requires CLI ${gate.minVersion ?? '≥ newer'}; update this proxy)`);
      }
    }
    throw new Error(`HTTP ${res.status}`);
  }
  return res.json();
}

/** 拉取单账号全量用量。返回 { data, errors }:端点级失败进 errors(不抛),硬异常向上抛。 */
async function fetchAccountUsage(apiKey) {
  const errors = [];

  // 先 whoami 拿 orgId —— 团队账号后续三个接口都要带;个人账号为 null
  let whoami = null;
  try { whoami = await usageGet(ROUTES.WHOAMI, { limits: '1' }, apiKey); }
  catch (e) { errors.push(`whoami: ${e.message}`); }
  const orgId = whoami?.org?.id ?? null;

  const [creditsBody, subsBody] = await Promise.all([
    usageGet(ROUTES.BILLING_CREDITS, { orgId }, apiKey).catch(e => { errors.push(`credits: ${e.message}`); return null; }),
    usageGet(ROUTES.BILLING_SUBSCRIPTIONS, { orgId }, apiKey).catch(e => { errors.push(`subscriptions: ${e.message}`); return null; }),
  ]);

  // 期账累计:since = 订阅当期开始(订阅接口失败时缺 since,上游回落自身默认口径)
  const since = subsBody?.data?.currentPeriodStart ?? null;
  let summary = null;
  try { summary = await usageGet(ROUTES.USAGE_SUMMARY, { orgId, since }, apiKey); }
  catch (e) { errors.push(`summary: ${e.message}`); }

  const sub = subsBody?.data ?? null;
  // 四个端点全失败 = 会话失效/网络不通,整行按失败处理(带空 data 的「成功」会误导刷新计数)
  if (!whoami && !creditsBody && !subsBody && !summary) throw new Error(errors.join('; '));
  const planId = typeof sub?.planId === 'string' ? sub.planId : null;  const monthlyTotal = sub?.status === 'active' ? (PLAN_TOTAL_CREDITS[planId] ?? null) : null;
  const monthlyRemaining = num(creditsBody?.credits?.monthlyCredits);
  const periodEnd = sub?.currentPeriodEnd ?? null;

  return {
    data: {
      whoami: {
        userName: whoami?.user?.userName ?? whoami?.user?.name ?? null,
        email: whoami?.user?.email ?? null,
        orgId,
      },
      plan: sub ? {
        id: planId,
        name: PLAN_DISPLAY[planId] ?? planId,
        status: typeof sub.status === 'string' ? sub.status : null,
        cancelAtPeriodEnd: sub.cancelAtPeriodEnd === true,
        currentPeriodStart: sub.currentPeriodStart ?? null,
        currentPeriodEnd: periodEnd,
        daysRemaining: periodEnd
          ? Math.max(0, Math.ceil((Date.parse(periodEnd) - Date.now()) / 86_400_000))
          : null,
        monthlyTotal,
      } : null,
      credits: creditsBody?.credits ? {
        monthly: monthlyRemaining,
        purchased: num(creditsBody.credits.purchasedCredits),
        free: num(creditsBody.credits.freeCredits),
        totalRemaining: monthlyRemaining + num(creditsBody.credits.purchasedCredits) + num(creditsBody.credits.freeCredits),
        belowThreshold: creditsBody.credits.belowThreshold === true,
        // 月度模板条的派生值:总额来自套餐表,已用 = 总额 - 剩余(CLI getCreditDepletionPct 同款)
        monthlyTotal,
        monthlyUsed: monthlyTotal != null ? Math.max(0, Math.min(monthlyTotal, monthlyTotal - monthlyRemaining)) : null,
      } : null,
      // 原样透传:{ limited, exceeded, fiveHour/weekly: { used, cap, exceeded, resetAt(ms) } }
      windowLimits: creditsBody?.windowLimits ?? null,
      period: summary ? {
        totalCount: num(summary.totalCount),
        completedCount: num(summary.completedCount),
        failedCount: num(summary.failedCount),
        successRate: num(summary.successRate),
        totalCost: num(summary.totalCost),
        averageCost: num(summary.averageCost),
        totalTokensIn: num(summary.totalTokensIn),
        totalTokensOut: num(summary.totalTokensOut),
        totalTokens: num(summary.totalTokens),
        totalCredits: num(summary.totalCredits),
        totalMonthlyCredits: num(summary.totalMonthlyCredits),
        totalPurchasedCredits: num(summary.totalPurchasedCredits),
        totalFreeCredits: num(summary.totalFreeCredits),
        periodBasis: typeof summary.periodBasis === 'string' ? summary.periodBasis : null,
      } : null,
    },
    errors: errors.length ? errors : null,
  };
}

// ── 缓存与刷新编排 ─────────────────────────────────────────
// id → { data, error, fetchedAt }。进程内缓存,重启即空,靠手动刷新回填。
const cache = new Map();
// 进行中的刷新去重:同一账号并发点刷新只发一串上游请求
const inflight = new Map();

function rowOf(key, entry, pinnedId) {
  return {
    id: key.id, name: key.name, status: key.status,
    fetchedAt: entry?.fetchedAt ?? null,
    error: entry?.error ?? null,
    data: entry?.data ?? null,
    // 是否为「切到此账号」固定的承接账号(路由优先级最高,见 auth.mjs)
    pinned: key.id === pinnedId,
    // 运行时窗口状态(轮转的依据):live=请求侧 429 标记,usage=刷新同步
    windowState: getWindowState(key.id),
  };
}

async function refreshKey(key) {
  const running = inflight.get(key.id);
  if (running) return running;
  const p = (async () => {
    let entry;
    try {
      const { data, errors } = await fetchAccountUsage(key.api_key);
      // 部分端点失败:数据保留展示,error 带明细(前端黄条提示)
      entry = { data, error: errors ? errors.join('; ') : null, fetchedAt: Date.now() };
    } catch (e) {
      entry = { data: null, error: e.message, fetchedAt: Date.now() };
      log('warn', 'Account usage refresh failed', { keyId: key.id, error: e.message });
    }
    cache.set(key.id, entry);
    // 窗口状态与用量数据同步:到顶 → 标记到 resetAt;已释放 → 清除(live 标记随之收敛)
    syncFromWindowLimits(key.id, entry.data?.windowLimits ?? null);
    syncFromCredits(key.id, entry.data ?? null);
    // 任一端点拿到数据 = 这把 key 能过上游鉴权:解除 401 轮转打上的 invalid 标记
    // (用户删除重导入新 key / 上游恢复该凭据后,账号立即回链,不必等 1 小时重探)
    if (entry.data) clearWindowBlock(key.id, 'invalid');
    // 默认名迁移:导入时未取到账户名的 key,拿到 whoami 后按 commandcode 账户名重命名
    // (用户自定义的名称不动 —— 只认两条默认名)
    let out = key;
    if (entry.data?.whoami && DEFAULT_KEY_NAMES.has(key.name)) {
      const displayName = accountDisplayName(entry.data.whoami);
      if (displayName !== key.name) {
        try {
          await renameUpstreamKey(key.id, displayName);
          log('info', 'Upstream key renamed to account name', { keyId: key.id, name: displayName });
          out = { ...key, name: displayName };
        } catch (e) {
          log('warn', 'Upstream key rename failed', { keyId: key.id, error: e.message });
        }
      }
    }
    return { key: out, entry };
  })();
  inflight.set(key.id, p);
  try { return await p; } finally { inflight.delete(key.id); }
}

/** 快照(纯读缓存,不发上游请求):所有上游 key + 各自缓存数据。 */
export async function accountUsageSnapshot() {
  const keys = await listUpstreamKeys();
  const pinnedId = await getPinnedUpstreamKeyId();
  return { rows: keys.map(k => rowOf(k, cache.get(k.id), pinnedId)) };
}

/**
 * 刷新:id 指定单账号,否则全部启用账号(并发 3,账号多时不突发)。
 * 返回 { rows, refreshed, failed } 或 { notFound: true }(单账号不存在/已停用)。
 */
export async function refreshAccountUsage(id) {
  const pinnedId = await getPinnedUpstreamKeyId();
  if (id != null) {
    const key = await getUpstreamKeyById(id);
    if (!key) return { notFound: true };
    const { key: finalKey, entry } = await refreshKey(key);
    return {
      rows: [rowOf(finalKey, entry, pinnedId)],
      refreshed: entry.data ? 1 : 0,
      failed: entry.data ? 0 : 1,
    };
  }
  const actives = (await listUpstreamKeys()).filter(k => k.status === 'active');
  const rows = [];
  let refreshed = 0, failed = 0;
  const CONCURRENCY = 3;
  for (let i = 0; i < actives.length; i += CONCURRENCY) {
    const batch = actives.slice(i, i + CONCURRENCY);
    const results = await Promise.all(batch.map(async k => {
      const full = await getUpstreamKeyById(k.id);
      return full ? refreshKey(full) : null;
    }));
    batch.forEach((k, j) => {
      const r = results[j];
      if (!r) return;
      rows.push(rowOf(r.key, r.entry, pinnedId));
      if (r.entry.data) refreshed++; else failed++;
    });
  }
  return { rows, refreshed, failed };
}

/**
 * 固定承接账户(管理界面「切到此账号」):id 非空时新请求优先使用该账户
 * (高于客户端密钥绑定,持久化跨重启);额度/窗口不可用时按常规可用性规则
 * 兜底,恢复后自动回到该账户。id=null 取消固定,恢复按绑定路由。
 * 返回全量行与固定信息;账户不存在/已停用返回 { notFound: true }。
 */
export async function pinAccount(id) {
  if (id != null) {
    const key = await getUpstreamKeyById(id);
    if (!key) return { notFound: true };
    await setPinnedUpstreamKeyId(id);
    log('info', 'Account pinned for routing', { upstreamKeyId: id });
  } else {
    await setPinnedUpstreamKeyId(null);
    log('info', 'Account pin cleared');
  }
  const { rows } = await accountUsageSnapshot();
  return { rows, pinned: id != null ? (rows.find(r => r.id === id) ? { id, name: rows.find(r => r.id === id).name } : null) : null };
}

// ── 自动定时刷新 ───────────────────────────────────────────
// 服务启动即刷一次(node:sqlite 同步初始化,此刻密钥已可读,面板开机即有数据),
// 之后按 CFG.accountUsageRefreshMs 间隔轮询全部启用账号。0/非法值 = 关闭;
// 运行时经设置页改配置即时生效(每 15s 检查一次到期,无需重启)。
// unref:定时器不阻止进程退出(测试/CLI 场景随退随停)。
let lastAutoRefreshAt = 0;
function autoRefreshTick() {
  const ms = Number(CFG.accountUsageRefreshMs);
  if (!Number.isFinite(ms) || ms <= 0) return;
  if (Date.now() - lastAutoRefreshAt < ms) return;
  lastAutoRefreshAt = Date.now();
  refreshAccountUsage(null).catch(() => {});
}
autoRefreshTick();
const autoRefreshTimer = setInterval(autoRefreshTick, 15_000);
autoRefreshTimer.unref?.();
