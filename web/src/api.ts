// Admin API 客户端(H1:管理界面已取消 token,API 仅监听回环地址,
// 服务端以 Origin 校验挡跨站修改请求)。
// 容器/公网部署会设 CCP_ADMIN_TOKEN:服务端启用 Bearer 鉴权后,这里统一
// 附带 localStorage 里的令牌;401 由 AppShell 捕获并渲染令牌输入门。
// 所有页面的数据获取/变更都走这里,类型即前后端契约。

const TOKEN_KEY = 'ccp_admin_token';

export function adminToken(): string {
  return localStorage.getItem(TOKEN_KEY) ?? '';
}
export function setAdminToken(t: string) {
  if (t) localStorage.setItem(TOKEN_KEY, t);
  else localStorage.removeItem(TOKEN_KEY);
}
/** SSE 专用:EventSource 无法带自定义头,token 走查询参数(服务端同样接受) */
export function tokenQuery(prefix = '?'): string {
  const t = adminToken();
  return t ? `${prefix}token=${encodeURIComponent(t)}` : '';
}

export class ApiError extends Error {
  status: number;
  /** 服务端错误体原样保留(如 409 删除冲突的 {error, bound}),调用方免二次取数 */
  body: unknown;
  constructor(message: string, status: number, body?: unknown) {
    super(message);
    this.status = status;
    this.body = body;
  }
}

export async function api<T = unknown>(path: string, opts: { method?: string; body?: unknown } = {}): Promise<T> {
  const token = adminToken();
  const res = await fetch(path, {
    method: opts.method ?? 'GET',
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    let msg = text;
    let body: unknown;
    try { const j = JSON.parse(text); msg = j.error ?? text; body = j; } catch { /* 保留原文 */ }
    throw new ApiError(String(msg) || `HTTP ${res.status}`, res.status, body);
  }
  return res.json() as Promise<T>;
}

// ── 契约类型(与 src/admin/api.mjs 对应) ────────────────────
export interface Overview {
  version: string;
  startedAt: number;
  uptimeSec: number;
  host: string;
  port: number;
  apiBase: string;
  zdr: boolean;
  inflight: number;
  degraded: boolean;
  keys: {
    upstream: { total: number; active: number };
    client: { total: number; active: number };
  };
  today: { requests: number; errors: number; inputTokens: number; outputTokens: number; cachedTokens: number };
  last24h: { from: number; to: number; buckets: { ts: number; requests: number; tokens: number }[] };
  modelCount: number;
  drift: { lastCheckedAt: number | null; latestVersion: string | null; protocolVersion: string; changed: boolean; lastError: string | null };
  // 对外自称的 Command Code CLI 版本;upgradeGate 是上游版本门槛(401 upgrade_required)的命中留痕:
  // hitAt 非 null = 上游要求的最低版本高于本代理,该升级的是本代理而不是换上游密钥(issue #17)
  cliVersion?: string;
  upgradeGate?: { hitAt: number | null; minVersion: string | null; message: string | null };
}

export interface RequestRow {
  id: number; ts: number; endpoint: string; proxy_key: string | null; upstream_key_id: number | null;
  upstream_name?: string | null;
  model: string | null; status_code: number | null; stream: number; duration_ms: number | null;
  input_tokens: number; output_tokens: number; cached_tokens: number;
  finish_reason: string | null; error_type: string | null; client_disconnected: number;
}

export interface UpstreamKey {
  id: number; name: string; api_key: string; status: string;
  created_at: number; last_used_at: number | null;
}

export interface ClientKey {
  id: number; name: string; key_prefix: string; upstream_key_id: number;
  upstream_name?: string | null; status: string; created_at: number; last_used_at: number | null;
}

export interface UsageRow {
  day?: string; model?: string; key_id?: number | null; key_name?: string;
  input_tokens: number; output_tokens: number; cached_tokens: number; requests: number;
}

export interface Settings {
  port?: number; host?: string; apiBase?: string; projectSlug?: string;
  logFile?: string; logLevel?: string; zdr?: boolean; useProviderModels?: boolean;
  modelRefreshIntervalMs?: number; accountUsageRefreshMs?: number; allowDirectUpstreamKey?: boolean; logRetentionDays?: number;
  emptySystemPlaceholder?: boolean; dataDir?: string;
  /** 被环境变量固定的键(容器部署的 HOST/PORT 等):改配置文件不生效,UI 应禁改 */
  envPinned?: string[];
}

export interface ModelItem {
  id: string; object?: string; created?: number; owned_by?: string;
  plan?: 'go' | 'pro' | 'goat' | 'max' | 'team' | null;
}

export interface FingerprintReport {
  ts: number; ok: boolean; status?: number; error?: string;
}

export interface FingerprintKeyRow {
  keyPrefix: string;
  createdAt: number | null;
  thumbmark: string | null;
  machineIdHash: string | null;
  macCount: number;
  osUserHash: string | null;
  hostnameHash: string | null;
  gitEmailHash: string | null;
  cpuModel: string | null;
  cpuCount: number | null;
  memGiB: number | null;
  timezone: string | null;
  nextInitAt: number | null;
  fingerprintReport: FingerprintReport | null;
  lifecycleReport: FingerprintReport | null;
}

export interface FingerprintsInfo {
  profile: {
    platform: string; arch: string; osRelease: string;
    projectDir: string; projectSlug: string;
    fingerprintSalt: boolean; refreshEvery: string;
  };
  keys: FingerprintKeyRow[];
}

// ── 账号用量(/v1/billing + /v1/usage 的管理侧投影) ──
export interface WindowLimit {
  used: number; cap: number; exceeded: boolean; resetAt: number;
}
export interface AccountUsageData {
  whoami: { userName: string | null; email: string | null; orgId: string | null };
  plan: {
    id: string | null; name: string | null; status: string | null; cancelAtPeriodEnd: boolean;
    currentPeriodStart: string | null; currentPeriodEnd: string | null;
    daysRemaining: number | null; monthlyTotal: number | null;
  } | null;
  credits: {
    monthly: number; purchased: number; free: number; totalRemaining: number; belowThreshold: boolean;
    monthlyTotal: number | null; monthlyUsed: number | null;
  } | null;
  windowLimits: { limited: boolean; exceeded: boolean | null; fiveHour: WindowLimit | null; weekly: WindowLimit | null } | null;
  period: {
    totalCount: number; completedCount: number; failedCount: number; successRate: number;
    totalCost: number; averageCost: number;
    totalTokensIn: number; totalTokensOut: number; totalTokens: number;
    totalCredits: number; totalMonthlyCredits: number; totalPurchasedCredits: number; totalFreeCredits: number;
    periodBasis: string | null;
  } | null;
}
export interface AccountUsageRow {
  id: number; name: string; status: string;
  fetchedAt: number | null; error: string | null; data: AccountUsageData | null;
  pinned?: boolean;
  windowState?: { blocked: boolean; source: 'live' | 'usage' | null; window: string | null; until: number | null };
}

export const fetchAccountUsage = () => api<{ rows: AccountUsageRow[] }>('/admin/api/account-usage');
export const refreshAccountUsage = (id?: number) =>
  api<{ rows: AccountUsageRow[]; refreshed: number; failed: number }>('/admin/api/account-usage/refresh',
    { method: 'POST', body: id !== undefined ? { id } : {} });
export const pinAccount = (id: number | null) =>
  api<{ rows: AccountUsageRow[]; pinned: { id: number; name: string } | null }>('/admin/api/account-usage/pin',
    { method: 'POST', body: { id } });

export const fetchOverview = () => api<Overview>('/admin/api/overview');
export const fetchLogs = (qs = '') => api<{ rows: RequestRow[]; total: number }>(`/admin/api/logs${qs}`);
export const fetchUsage = (qs = '') => api<{ rows: UsageRow[] }>(`/admin/api/usage${qs}`);
export const fetchUpstreamKeys = () => api<{ rows: UpstreamKey[] }>('/admin/api/upstream-keys');
export const batchImportUpstreamKeys = (text: string) =>
  api<{ created: { id: number; name: string }[]; existing: { id: number; name: string }[]; unmatchedLines: number }>(
    '/admin/api/upstream-keys/batch', { method: 'POST', body: { text } });
export const fetchClientKeys = () => api<{ rows: ClientKey[] }>('/admin/api/client-keys');
export const fetchSettings = () => api<Settings>('/admin/api/settings');
export const putSettings = (patch: Partial<Settings>) =>
  api<{ ok: boolean; restartRequired?: string[]; ignored?: string[] }>('/admin/api/settings', { method: 'PUT', body: patch });
export const refreshModels = () =>
  api<{ source: 'upstream' | 'builtin'; count: number; reason?: string }>('/admin/api/models/refresh', { method: 'POST' });
export const fetchFingerprints = () => api<FingerprintsInfo>('/admin/api/fingerprints');
