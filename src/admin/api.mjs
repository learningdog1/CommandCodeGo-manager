// Admin REST API:挂 /admin/api/*,供 Web 管理界面调用。
// 鉴权:可选 token —— 设了 CCP_ADMIN_TOKEN(容器/公网部署)才启用 Bearer 校验,
// 不设则维持原行为(免登录,回环/受信网络,H1)。写操作另有**同源 Origin 校验**
// 挡浏览器跨站请求(CSRF,issue #2):Origin 必须与请求自身的 Host 一致;
// curl/本机桌面不带 Origin,不受影响。
import { readFileSync } from 'node:fs';
import { timingSafeEqual } from 'node:crypto';
import { CFG, saveConfig, configPath, dataDir, defaults, applyEnvOverrides, envPinnedKeys } from '../config.mjs';
import { log } from '../log.mjs';
import { readBody } from '../http/body.mjs';
import { sendJSON } from '../http/respond.mjs';
import { subscribe } from '../telemetry.mjs';
import { isDegraded } from '../store/db.mjs';
import {
  listUpstreamKeys, createUpstreamKey, setUpstreamKeyStatus, deleteUpstreamKey,
  getUpstreamKeyById, listClientKeys, createClientKey, setClientKeyStatus, deleteClientKey,
  findUpstreamKeyByApiKey, maskKey,
} from '../store/keys.mjs';
import { detectCliAuth, extractUserKeys } from '../cli-auth.mjs';
import { listRequests, summarizeSince, summarizeLast24Hours } from '../store/requests.mjs';
import { usageSummary } from '../store/usage.mjs';
import { driftStatus, cliApiHeaders, CC_VERSION } from '../protocol/upstream.mjs';
import { ROUTES } from '../protocol/routes.mjs';
import { upgradeGate, parseUpgradeRequired, noteUpgradeRequired, UPGRADE_REQUIRED_LOG } from '../protocol/version-gate.mjs';
import { keyStateStore } from '../protocol/keystate.mjs';
import { accountUsageSnapshot, refreshAccountUsage, pinAccount } from '../protocol/account-usage.mjs';
import { clearWindowBlock } from '../protocol/window-state.mjs';
import { DEVICE_PROFILE, slugifyProjectPath } from '../protocol/fingerprint.mjs';
import { MODELS } from '../protocol/models.mjs';

// 版本号:bundle 打包时由 esbuild define 内联(scripts/bundle.mjs);
// 开发态与容器运行态读根 package.json(Dockerfile 已将其拷入 /app),失败退 'unknown'。
const APP_VERSION = process.env.CCP_APP_VERSION ?? (() => {
  try { return JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf-8')).version; }
  catch { return 'unknown'; }
})();

const startedAt = Date.now();

// ── 可选 admin token 鉴权(仅 CCP_ADMIN_TOKEN 存在时启用;容器部署用它保护公网管理面)──
// Bearer 头为主;SSE(EventSource 无法带自定义头)允许 ?token= 查询参数。
// timingSafeEqual 防时序侧信道;长度先比,timingSafeEqual 要求等长。
const ADMIN_TOKEN = process.env.CCP_ADMIN_TOKEN ?? '';
export const adminTokenEnabled = !!ADMIN_TOKEN;

function adminTokenOk(req, url) {
  if (!ADMIN_TOKEN) return true;
  const auth = String(req.headers.authorization ?? '');
  const bearer = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  const given = bearer || url.searchParams.get('token') || '';
  const a = Buffer.from(given);
  const b = Buffer.from(ADMIN_TOKEN);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function createAdminApi({ getInflight = () => 0 } = {}) {
  function end(res, status, data) { sendJSON(res, status, data); }

  async function handleAdmin(req, res, url) {
    const path = url.pathname.replace(/^\/admin\/api/, '');

    // token 鉴权先于一切(含 Origin 校验):token 本身就是 CSRF 免疫的凭据,
    // 而未带 token 的请求无论同源跨源都进不来
    if (!adminTokenOk(req, url)) {
      return end(res, 401, { error: 'admin token required' });
    }

    // 写操作的 CSRF 防线 = 同源 Origin 校验(issue #2):浏览器跨站请求会带
    // Origin,与请求自身的 Host 不一致即拒绝;本机桌面与 curl 无 Origin 不受影响;
    // 局域网用 http://<本机IP>:<port> 打开管理页时 Origin 与 Host 一致,可正常操作。
    // ('null'/非法 Origin —— 沙箱 iframe、file:// 等 —— 一律按跨站处理)
    const origin = req.headers.origin;
    if (origin && req.method !== 'GET' && req.method !== 'HEAD') {
      let sameOrigin = false;
      try {
        const requestHost = req.headers.host || 'localhost';
        sameOrigin = new URL(origin).host === new URL(`http://${requestHost}`).host;
      } catch { /* 非法 Origin 视为跨站 */ }
      if (!sameOrigin) {
        return end(res, 403, { error: 'cross-origin write rejected' });
      }
    }

    // ── 总览 ──
    if (req.method === 'GET' && path === '/overview') {
      const dayStart = new Date(); dayStart.setHours(0, 0, 0, 0);
      const today = await summarizeSince(dayStart.getTime());
      const ups = await listUpstreamKeys();
      const clients = await listClientKeys();
      return end(res, 200, {
        version: APP_VERSION,
        startedAt, uptimeSec: Math.round((Date.now() - startedAt) / 1000),
        host: CFG.host, port: CFG.port, apiBase: CFG.apiBase,
        zdr: !!CFG.zdr,
        inflight: getInflight(),
        degraded: isDegraded(),
        keys: {
          upstream: { total: ups.length, active: ups.filter(k => k.status === 'active').length },
          client: { total: clients.length, active: clients.filter(k => k.status === 'active').length },
        },
        today,
        last24h: await summarizeLast24Hours(),
        modelCount: MODELS.length,
        drift: { ...driftStatus },
        // 对外自称的 CLI 版本,与上游版本门槛的命中留痕(管理面据此提示「该升级的是本代理」)
        cliVersion: CC_VERSION,
        upgradeGate: { ...upgradeGate },
      });
    }

    // ── 日志 ──
    if (req.method === 'GET' && path === '/logs') {
      const result = await listRequests({
        limit: url.searchParams.get('limit') ?? undefined,
        offset: url.searchParams.get('offset') ?? undefined,
        endpoint: url.searchParams.get('endpoint') ?? undefined,
        statusCode: url.searchParams.get('status') ?? undefined,
        keyId: url.searchParams.get('keyId') ?? undefined,
        fromTs: url.searchParams.get('from') ?? undefined,
        toTs: url.searchParams.get('to') ?? undefined,
      });
      return end(res, 200, result);
    }

    // ── 实时日志(SSE,复用 telemetry 总线) ──
    if (req.method === 'GET' && path === '/logs/stream') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        'Connection': 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      res.write(': connected\n\n');
      const unsubscribe = subscribe((event) => {
        try { res.write(`data: ${JSON.stringify(event)}\n\n`); } catch {}
      });
      const heartbeat = setInterval(() => {
        try { res.write(': ping\n\n'); } catch {}
      }, 15_000);
      heartbeat.unref?.();
      res.on('close', () => { unsubscribe(); clearInterval(heartbeat); });
      return;
    }

    // ── 用量 ──
    if (req.method === 'GET' && path === '/usage') {
      const rows = await usageSummary({
        from: url.searchParams.get('from') ?? undefined,
        to: url.searchParams.get('to') ?? undefined,
        groupBy: url.searchParams.get('groupBy') ?? 'day',
      });
      return end(res, 200, { rows });
    }

    // ── 账号用量(快照纯读内存缓存;仅显式刷新触达上游,见下) ──
    if (req.method === 'GET' && path === '/account-usage') {
      return end(res, 200, await accountUsageSnapshot());
    }
    if (req.method === 'POST' && path === '/account-usage/refresh') {
      const body = await readBody(req).catch(() => null);
      const id = Number(body?.id);
      const r = await refreshAccountUsage(Number.isInteger(id) && id > 0 ? id : null);
      if (r.notFound) return end(res, 404, { error: 'upstream key not found or disabled' });
      return end(res, 200, r);
    }
    // ── 固定承接账户:「切到此账号」新请求优先路由到该账户;id=null 取消固定 ──
    if (req.method === 'POST' && path === '/account-usage/pin') {
      const body = await readBody(req).catch(() => null);
      const id = body?.id ?? null;
      if (id !== null && (!Number.isInteger(id) || id <= 0)) {
        return end(res, 400, { error: 'id must be a positive integer or null' });
      }
      const r = await pinAccount(id);
      if (r.notFound) return end(res, 404, { error: 'upstream key not found or disabled' });
      return end(res, 200, r);
    }

    // ── 设备指纹(只读:证明「模拟了什么、上报结果如何」) ──
    // 指纹状态是运行时内存数据:进程重启后重建,且只含启动后用过的上游 key
    //(与 12h 会话过期清理联动,见 session.mjs)。key 只回前 8 位,与日志口径一致。
    if (req.method === 'GET' && path === '/fingerprints') {
      const keys = [...keyStateStore.entries()].map(([apiKey, state]) => {
        const c = state.fingerprint?.components ?? {};
        return {
          keyPrefix: apiKey.slice(0, 8),
          createdAt: state.createdAt ?? null,
          thumbmark: state.fingerprint?.thumbmark ?? null,
          machineIdHash: c.machineIdHash ?? null,
          macCount: Array.isArray(c.macHashes) ? c.macHashes.length : 0,
          osUserHash: c.osUserHash ?? null,
          hostnameHash: c.hostnameHash ?? null,
          gitEmailHash: c.gitEmailHash ?? null,
          cpuModel: c.cpuModel ?? null,
          cpuCount: c.cpuCount ?? null,
          memGiB: c.memGiB ?? null,
          timezone: c.timezone ?? null,
          nextInitAt: state.nextInitAt || null,
          fingerprintReport: state.fingerprintReport ?? null,
          lifecycleReport: state.lifecycleReport ?? null,
        };
      });
      return end(res, 200, {
        profile: {
          platform: DEVICE_PROFILE.platform,
          arch: DEVICE_PROFILE.arch,
          osRelease: DEVICE_PROFILE.osRelease,
          projectDir: DEVICE_PROFILE.projectDir,
          projectSlug: slugifyProjectPath(DEVICE_PROFILE.projectDir),
          fingerprintSalt: !!CFG.fingerprintSalt,
          refreshEvery: '8h + 2h 抖动',
        },
        keys,
      });
    }

    // ── 模型一键刷新(遍历启用的上游密钥试探动态列表) ──
    if (req.method === 'POST' && path === '/models/refresh') {
      const { refreshModels } = await import('../protocol/models.mjs');
      return end(res, 200, await refreshModels());
    }

    // ── Command Code CLI 登录凭证(一键导入,Go 订阅用户的推荐路径) ──
    if (req.method === 'GET' && path === '/cc-cli') {
      const d = detectCliAuth(maskKey);
      // 检测结果不回传完整 key,只给掩码;导入时服务端自己读文件
      return end(res, 200, { installed: d.installed, keyMask: d.keyMask ?? null, path: d.path });
    }
    if (req.method === 'POST' && path === '/cc-cli/import') {
      const d = detectCliAuth(maskKey);
      if (!d.installed) return end(res, 404, { error: `未检测到 commandcode CLI 登录(检测路径 ${d.path};需在代理所在机器安装 CLI 并执行 cmd login,Docker 部署需挂载凭证目录,见 README)` });
      const existing = await findUpstreamKeyByApiKey(d.key);
      if (existing) return end(res, 200, { existing: true, id: existing.id, name: existing.name });
      // 先用通用默认名建 key,导入后立刻拉一次账户信息,把名称换成 commandcode 账户名
      // (whoami 失败保持默认名,后续用量刷新拿到账户名时会自动迁移)
      const created = await createUpstreamKey({ name: 'CommandCode 账户', apiKey: d.key });
      let name = created.name;
      try {
        const r = await refreshAccountUsage(created.id);
        if (r.rows?.[0]?.name) name = r.rows[0].name;
      } catch { /* 命名失败不影响导入 */ }
      return end(res, 201, { ...created, name });
    }

    // ── 上游 key ──
    if (req.method === 'GET' && path === '/upstream-keys') {
      return end(res, 200, { rows: await listUpstreamKeys() });
    }
    if (req.method === 'POST' && path === '/upstream-keys') {
      const body = await readBody(req).catch(() => null);
      if (!body?.name || !body?.apiKey || !/^user_[a-zA-Z0-9_-]+$/.test(String(body.apiKey))) {
        return end(res, 400, { error: 'name and apiKey (user_*) are required' });
      }
      const created = await createUpstreamKey({ name: String(body.name), apiKey: String(body.apiKey) });
      return end(res, 201, created);
    }
    // ── 批量导入:粘贴多行 user_* 密钥一次建档(免 CLI 退出重登)──
    // 每枚建档后即拉账户信息按 commandcode 账户名命名;重复的跳过并回告。
    if (req.method === 'POST' && path === '/upstream-keys/batch') {
      const body = await readBody(req).catch(() => null);
      const text = String(body?.text ?? '');
      const keys = extractUserKeys(text);
      if (keys.length === 0) return end(res, 400, { error: '未在文本中找到 user_* 密钥' });
      if (keys.length > 50) return end(res, 400, { error: '单次最多导入 50 枚密钥' });
      const nonEmpty = text.split('\n').map(l => l.trim()).filter(Boolean);
      const created = [], existing = [];
      for (let i = 0; i < keys.length; i += 3) {
        await Promise.all(keys.slice(i, i + 3).map(async k => {
          const dup = await findUpstreamKeyByApiKey(k);
          if (dup) { existing.push({ id: dup.id, name: dup.name }); return; }
          const c = await createUpstreamKey({ name: 'CommandCode 账户', apiKey: k });
          let name = c.name;
          try {
            const r = await refreshAccountUsage(c.id);
            if (r.rows?.[0]?.name) name = r.rows[0].name;
          } catch { /* 命名失败不影响导入,刷新时会再迁移 */ }
          created.push({ id: c.id, name });
        }));
      }
      created.sort((a, b) => a.id - b.id);
      return end(res, 200, {
        created, existing,
        // 未识别行 = 完全不含 user_* 密钥的非空行(混贴了密钥的行不算)
        unmatchedLines: nonEmpty.filter(l => extractUserKeys(l).length === 0).length,
      });
    }
    {
      const m = path.match(/^\/upstream-keys\/(\d+)$/);
      if (m) {
        const id = Number(m[1]);
        if (req.method === 'PUT') {
          const body = await readBody(req).catch(() => null);
          if (!['active', 'disabled'].includes(body?.status)) return end(res, 400, { error: 'status must be active|disabled' });
          await setUpstreamKeyStatus(id, body.status);
          return end(res, 200, { ok: true });
        }
        if (req.method === 'DELETE') {
          const r = await deleteUpstreamKey(id);
          return r.ok ? end(res, 200, { ok: true }) : end(res, 409, { error: r.reason, bound: r.bound });
        }
      }
      const t = path.match(/^\/upstream-keys\/(\d+)\/test$/);
      if (t && req.method === 'POST') {
        const upstream = await getUpstreamKeyById(Number(t[1]));
        if (!upstream) return end(res, 404, { error: 'upstream key not found or disabled' });
        // 探活必须走**校验鉴权**的端点:/provider/v1/models 对无效 key 也回 200 模型表,
        // 死 key 会探活「成功」而请求全 401(issue #14)。/v1/whoami 无效 key 回
        // 401 UNAUTHORIZED,还能顺带带出账户名。
        // 身份头与其余旁路请求同源(cliApiHeaders):原先这里手拼、漏了版本号,上游开始
        // 卡客户端版本后(issue #17),一个不带版本的探活请求没有理由被按新版对待。
        try {
          const r = await fetch(`${CFG.apiBase}${ROUTES.WHOAMI}?limits=1`, {
            headers: cliApiHeaders(upstream.api_key, { cmdZdr: !!CFG.zdr }),
            signal: AbortSignal.timeout(8000),
          });
          const body = r.ok ? await r.json().catch(() => null) : null;
          if (r.ok) clearWindowBlock(upstream.id, 'invalid');
          // 401 不一定是 key 的问题:撞上游版本门槛时明说,免得运维把一排好账号当死 key 删掉重导
          let upgradeRequired = null;
          if (!r.ok) {
            const gate = parseUpgradeRequired(r.status, await r.text().catch(() => ''));
            if (gate) {
              if (noteUpgradeRequired(gate)) {
                log('error', UPGRADE_REQUIRED_LOG, { via: 'probe', upstreamKeyId: upstream.id, minVersion: gate.minVersion, upstreamMessage: gate.message });
              }
              upgradeRequired = { minVersion: gate.minVersion, message: gate.message };
            }
          }
          return end(res, 200, {
            ok: r.ok, status: r.status,
            userName: body?.user?.userName ?? body?.user?.name ?? null,
            email: body?.user?.email ?? null,
            ...(upgradeRequired ? { upgradeRequired } : {}),
          });
        } catch (e) {
          return end(res, 200, { ok: false, error: e.message });
        }
      }
    }

    // ── 客户端 key ──
    if (req.method === 'GET' && path === '/client-keys') {
      return end(res, 200, { rows: await listClientKeys() });
    }
    if (req.method === 'POST' && path === '/client-keys') {
      const body = await readBody(req).catch(() => null);
      if (!body?.name || !body?.upstreamKeyId) return end(res, 400, { error: 'name and upstreamKeyId are required' });
      try {
        const created = await createClientKey({ name: String(body.name), upstreamKeyId: Number(body.upstreamKeyId) });
        return end(res, 201, created); // token 明文仅此一次返回
      } catch (e) {
        return end(res, 400, { error: e.message });
      }
    }
    {
      const m = path.match(/^\/client-keys\/(\d+)$/);
      if (m) {
        const id = Number(m[1]);
        if (req.method === 'PUT') {
          const body = await readBody(req).catch(() => null);
          if (!['active', 'disabled'].includes(body?.status)) return end(res, 400, { error: 'status must be active|disabled' });
          await setClientKeyStatus(id, body.status);
          return end(res, 200, { ok: true });
        }
        if (req.method === 'DELETE') {
          await deleteClientKey(id);
          return end(res, 200, { ok: true });
        }
      }
    }

    // ── 设置 ──
    if (req.method === 'GET' && path === '/settings') {
      // 返回「默认值 + 文件层」合并(不含 env 覆写):文件缺键时 UI 仍有兜底值。
      // 但被 env 固定的键改回**实际生效值**(CFG),否则容器里表单显示 127.0.0.1
      // 而实际监听 0.0.0.0,保存时每次都被判为「改动」。
      // apiKey(兜底上游密钥)与 adminTokenHash 均不回明文/哈希,只报有无 ——
      // 管理面响应可能进截图与日志,密钥本身没有理由再回显
      let file = {};
      try { file = JSON.parse(readFileSync(configPath(), 'utf-8')); } catch {}
      const { adminTokenHash, apiKey, ...rest } = { ...defaults(), ...file };
      const pinned = envPinnedKeys();
      for (const k of pinned) rest[k] = CFG[k];
      return end(res, 200, { ...rest, hasApiKey: !!apiKey, hasAdminToken: !!adminTokenHash, envPinned: pinned, dataDir });
    }
    if (req.method === 'PUT' && path === '/settings') {
      const body = await readBody(req).catch(() => null);
      if (!body || typeof body !== 'object') return end(res, 400, { error: 'invalid body' });
      const patch = { ...body };
      // 只读派生键与历史遗留键不允许写入(adminTokenHash 从未参与鉴权,H1 后已废弃)
      delete patch.adminTokenHash;
      delete patch.hasAdminToken;
      delete patch.hasApiKey;
      delete patch.adminToken;
      // 被 env 固定的键(容器部署的 HOST/PORT 等):改配置文件重启后也无效,
      // 与其「保存成功却被静默弹回」,不如不落盘并明确告知忽略原因
      const pinned = new Set(envPinnedKeys());
      const ignored = [...pinned].filter(k => k in patch && String(patch[k]) !== String(CFG[k]));
      for (const k of ignored) delete patch[k];
      try {
        // host/port 只在下次启动生效(不 rebind):与当前生效值比较,实际改动了才提示
        const restartRequired = ['host', 'port'].filter(k => k in patch && String(patch[k]) !== String(CFG[k]));
        const saved = saveConfig(patch);
        // 立即生效的运行时键同步进 CFG;随后重放 env 覆写 —— 文件层保存不得覆盖
        // 以 env 启动的部署参数(CC_API_BASE/PORT 等,否则保存一次设置行为就漂移)
        for (const k of Object.keys(saved)) CFG[k] = saved[k];
        applyEnvOverrides(CFG);
        return end(res, 200, { ok: true, restartRequired, ignored, saved: { ...saved, adminTokenHash: undefined, apiKey: undefined } });
      } catch (e) {
        return end(res, 500, { error: e.message });
      }
    }

    return end(res, 404, { error: 'not found' });
  }

  return handleAdmin;
}
