// 上游「客户端版本门槛」(本仓库 issue #17:用不了了,版本受限):401 upgrade_required 的处理。
// 现场:上游自 CLI 1.96.0 起对 Go 套餐卡最低客户端版本,本代理还报 1.53.1 → 每个请求 401。
// 这件事上有两层错,本用例锁第二层(第一层是 wire 形状,见 wire-contract.test.mjs):
//   rotation.mjs 把**任何** 401 当 key 失效(issue #14 的轮转):门槛 401 会让代理把每一把
//   好账号挨个试一遍、全部误标 invalid 一小时,再把 401 原样透给下游 —— 报文里的
//   "run `cmd update`" 是给真机用户的建议,代理用户照做没用。
// 锁住:门槛 401 不轮转 / 不标记 / 只打一次上游、报文点明该升级的是本代理、
// 管理面(总览 / 探活 / 账号用量)把原因说清楚、上游恢复后留痕自动清除;
// 非门槛的 401 仍按 issue #14 轮转(那套行为由 rotation-401.test.mjs 守着,这里不重复)。
// 另附 1.100.3 流解析的两处对齐:拒答族完成原因、cache-write-tokens / abort 事件。
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startMockUpstream, startProxy, setup } from './helpers.mjs';

process.env.CCP_DATA_DIR = mkdtempSync(join(tmpdir(), 'ccp-cli-gate-'));
process.on('exit', () => { try { rmSync(process.env.CCP_DATA_DIR, { recursive: true, force: true }); } catch {} });
const { SCHEMA } = await import('../src/store/db.mjs');
const { parseUpgradeRequired, noteUpgradeRequired, clearUpgradeRequired, upgradeGate, parseSemver, compareSemver } =
  await import('../src/protocol/version-gate.mjs');
const { ROUTES, PROVIDER_MODELS } = await import('../src/protocol/routes.mjs');

const sha256 = (s) => createHash('sha256').update(s).digest('hex');
const KEY_A = 'user_cligate_a_000001';
const KEY_B = 'user_cligate_b_000002';

// issue #17 的现场报文形态:状态 401,code=upgrade_required,message 里带 "(1.96.0 or later)"。
// CLI 1.100.3 的 parseUpgradeRequiredError 读的正是 code + minVersion 两个字段。
const GATE_MESSAGE = 'This version of Command Code is no longer supported. Upgrade to the latest version '
  + '(1.96.0 or later) to keep using the $1 Go plan: run `cmd update` or `npm i -g command-code@latest`.';
const UPGRADE_REQUIRED = JSON.stringify({
  success: false,
  error: { code: 'upgrade_required', status: 401, message: GATE_MESSAGE, minVersion: '1.96.0' },
});

// 上游是否还在卡版本(模拟「本代理升级前 / 后」)
let gated = true;

const mock = await startMockUpstream({
  onRequest: (req, res) => {
    if (!gated) return;                                   // 门槛已过:generate 走默认 SSE,其余由下面正常应答
    if (req.url === ROUTES.GENERATE || req.url.startsWith('/v1/')) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(UPGRADE_REQUIRED);
      return false;
    }
  },
});

// ── 纯单元:version-gate.mjs / routes.mjs(无定时器、无网络) ─────────
test('parseUpgradeRequired:认 code,也认只有 message 的早期报文;minVersion 取字段或正文', () => {
  const byCode = parseUpgradeRequired(401, UPGRADE_REQUIRED);
  assert.equal(byCode.minVersion, '1.96.0');
  assert.equal(byCode.message, GATE_MESSAGE);

  // 只有 message(没有 code / minVersion 字段):门槛刚上线时的形态,版本号从正文里抠
  const textOnly = JSON.stringify({ error: { message: GATE_MESSAGE } });
  assert.deepEqual(parseUpgradeRequired(401, textOnly), { minVersion: '1.96.0', message: GATE_MESSAGE });
  // 非 JSON 报文(网关直接回文本)同样按措辞认
  assert.equal(parseUpgradeRequired(401, `401 ${GATE_MESSAGE}`)?.minVersion, '1.96.0');

  // key 失效的 401(issue #14 的真身)不是门槛:必须返回 null,否则真的死 key 也不轮转了
  const unauthorized = JSON.stringify({ success: false, error: { code: 'UNAUTHORIZED', status: 401, message: "Invalid 'Authorization' header or token." } });
  assert.equal(parseUpgradeRequired(401, unauthorized), null);
  // 同一句措辞但不是 401(如 500 时 accidentally 复用文案):没有 code 就不认
  assert.equal(parseUpgradeRequired(500, textOnly), null);
  // 带不一定 401:code 明确即可
  assert.equal(parseUpgradeRequired(426, UPGRADE_REQUIRED)?.minVersion, '1.96.0');
  assert.equal(parseUpgradeRequired(401, ''), null);
});

test('parseSemver / compareSemver:按数值逐段比较,预发布标签忽略,非法按 0', () => {
  assert.deepEqual(parseSemver('1.100.3'), [1, 100, 3]);
  assert.deepEqual(parseSemver('v1.96.0-beta.1'), [1, 96, 0]);
  assert.equal(parseSemver('nope'), null);
  assert.equal(compareSemver('1.100.3', '1.96.0'), 1, '1.100 > 1.96:不能按字符串比("100" < "96")');
  assert.equal(compareSemver('1.53.1', '1.96.0'), -1);
  assert.equal(compareSemver('1.96.0', '1.96.0'), 0);
  assert.equal(compareSemver('garbage', '0.0.1'), -1);
});

test('noteUpgradeRequired / clearUpgradeRequired:首次与门槛变化才算「新事件」,留痕可清', () => {
  assert.equal(upgradeGate.hitAt, null);
  assert.equal(noteUpgradeRequired({ minVersion: '1.96.0', message: 'm' }), true, '首次命中');
  assert.equal(noteUpgradeRequired({ minVersion: '1.96.0', message: 'm' }), false, '同一门槛重复命中不刷屏');
  assert.equal(noteUpgradeRequired({ minVersion: '1.99.0', message: 'm2' }), true, '门槛抬高算新事件');
  assert.ok(upgradeGate.hitAt > 0 && upgradeGate.minVersion === '1.99.0');
  assert.equal(clearUpgradeRequired(), true);
  assert.equal(upgradeGate.hitAt, null, '清除后总览不再报「请升级」');
  assert.equal(clearUpgradeRequired(), false, '无事可清');
});

test('routes:业务端点全部在 /v1 前缀下;Provider 模型表不带该前缀', () => {
  assert.equal(ROUTES.GENERATE, '/v1/generate');
  assert.equal(ROUTES.WHOAMI, '/v1/whoami');
  assert.equal(ROUTES.FINGERPRINT_RECORD, '/v1/fingerprint/record');
  assert.equal(ROUTES.LIFECYCLE_EVENTS, '/v1/lifecycle-events');
  assert.equal(ROUTES.BILLING_CREDITS, '/v1/billing/credits');
  assert.equal(ROUTES.BILLING_SUBSCRIPTIONS, '/v1/billing/subscriptions');
  assert.equal(ROUTES.USAGE_SUMMARY, '/v1/usage/summary');
  assert.equal(PROVIDER_MODELS, '/provider/v1/models');
  assert.ok(Object.isFrozen(ROUTES));
});

// ── 端到端:两把上游 key,客户端 key 绑定 A ───────────────────────
const workdir = mkdtempSync(join(tmpdir(), 'ccp-cli-gate-proxy-'));
writeFileSync(join(workdir, 'config.json'), '{}');
const db = new DatabaseSync(join(workdir, 'ccp.db'));
db.exec(SCHEMA);
const token = 'sk-ccp-' + randomBytes(16).toString('hex');
db.prepare('INSERT INTO upstream_keys (name, api_key, status, created_at) VALUES (?,?,?,?)').run('账户A', KEY_A, 'active', Date.now());
db.prepare('INSERT INTO upstream_keys (name, api_key, status, created_at) VALUES (?,?,?,?)').run('账户B', KEY_B, 'active', Date.now());
db.prepare('INSERT INTO client_keys (name, key_hash, key_prefix, upstream_key_id, status, created_at) VALUES (?,?,?,?,?,?)')
  .run('zcode', sha256(token), token.slice(0, 16) + '…', 1, 'active', Date.now());
db.close();

const proxy = await startProxy({ upstreamPort: mock.port, cwd: workdir });
after(async () => {
  await proxy.kill();
  await mock.close();
  try { rmSync(workdir, { recursive: true, force: true }); } catch {}
});

const chat = (auth = token) => proxy.post('/v1/chat/completions',
  { model: 'm', messages: [{ role: 'user', content: 'hi' }] },
  { Authorization: `Bearer ${auth}` });
const genAuths = () => mock.seen.filter(s => s.url === ROUTES.GENERATE).map(s => s.headers['authorization']);
const statusOf = (name) => {
  // 与 rotation-401 同款:代理进程并发写库时 open/prepare 可能撞锁,重试
  for (let i = 0; ; i++) {
    let d;
    try {
      d = new DatabaseSync(join(workdir, 'ccp.db'));
      const r = d.prepare('SELECT status FROM upstream_keys WHERE name = ?').get(name);
      d.close();
      return r.status;
    } catch (e) {
      try { d?.close(); } catch {}
      if (String(e.message).includes('locked') && i < 50) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20); continue; }
      throw e;
    }
  }
};
const rows = async () => (await (await proxy.get('/admin/api/account-usage')).json()).rows;
const overview = async () => (await (await proxy.get('/admin/api/overview')).json());

test('门槛 401:当笔不轮转到 B、不标 invalid,下游拿到点明「该升级本代理」的 401', async () => {
  const r = await chat();
  assert.equal(r.status, 401, '沿用上游状态码:terminal 错误,下游 SDK 不会当瞬态错误盲目重试');
  assert.deepEqual(genAuths(), [`Bearer ${KEY_A}`], '只打了一次上游:门槛与 key 无关,换 B 也是同一个 401');

  const body = await r.json();
  assert.equal(body.error.type, 'authentication_error');
  assert.equal(body.error.code, 'upgrade_required', '上游错误码透出,下游可据此与 key 失效区分');
  assert.match(body.error.message, /no longer supported\. Upgrade to the latest version/, '上游原文保留');
  assert.match(body.error.message, /upgrade this proxy \(commandcodego-manager\)/, '上游的 "run cmd update" 对代理用户是误导,必须点明该升级的是本代理');

  const [a, b] = await rows();
  assert.equal(a.windowState.blocked, false, 'A 没被误标 invalid');
  assert.equal(b.windowState.blocked, false, 'B 根本没被打到');
  assert.equal(statusOf('账户A'), 'active');
  assert.equal(statusOf('账户B'), 'active');
});

test('门槛 401 重复到达:告警全程只打一条,下一笔照常打绑定账号(没有被当成失效跳过)', async () => {
  const r = await chat();
  assert.equal(r.status, 401);
  assert.deepEqual(genAuths(), [`Bearer ${KEY_A}`, `Bearer ${KEY_A}`], '第二笔仍先打 A:invalid 标记没有落下');
  // 「只告警一次」必须跨话路成立:代理启动时的账号用量刷新先撞到门槛并打了告警,
  // 之后 generate 再撞不得重复打(也不能反过来:刷新先记下、请求路径上的告警被去重掉,
  // 结果一条都不打 —— 后者是真出过的实现漏洞)
  const hits = proxy.logs().split('Upstream rejected the emulated CLI version').length - 1;
  assert.equal(hits, 1, '用量刷新 / 探活 / generate 三条话路合计只告警一次');
  assert.match(proxy.logs(), /"minVersion":"1\.96\.0"/);
});

test('请求日志:错误列带上游报文与门槛说明(排障时一眼可辨不是 key 失效)', async () => {
  const logs = await (await proxy.get('/admin/api/logs?limit=20')).json();
  const row = logs.rows.find(l => l.status_code === 401);
  assert.ok(row, '401 已入请求日志');
  assert.match(row.error_type, /^http_401 · This version of Command Code is no longer supported/);
});

test('探活:如实报 401,并说明是版本门槛(别当死 key 删了重导)', async () => {
  const r = await proxy.post('/admin/api/upstream-keys/1/test', {});
  const body = await r.json();
  assert.equal(r.status, 200);
  assert.equal(body.ok, false);
  assert.equal(body.status, 401);
  assert.equal(body.upgradeRequired.minVersion, '1.96.0');
  assert.equal(body.upgradeRequired.message, GATE_MESSAGE);
});

test('账号用量:错误里点明 upgrade_required,而不是一行干巴巴的 HTTP 401', async () => {
  const r = await (await proxy.post('/admin/api/account-usage/refresh', { id: 1 })).json();
  assert.equal(r.refreshed, 0);
  assert.equal(r.failed, 1);
  assert.match(r.rows[0].error, /whoami: HTTP 401 \(upgrade_required: upstream requires CLI 1\.96\.0; update this proxy\)/);
});

test('总览:upgradeGate 留痕 + 对外自称的 cliVersion(不低于门槛)', async () => {
  const ov = await overview();
  assert.ok(Number.isFinite(ov.upgradeGate.hitAt), '门槛命中已留痕');
  assert.equal(ov.upgradeGate.minVersion, '1.96.0');
  assert.equal(ov.upgradeGate.message, GATE_MESSAGE);
  assert.ok(parseSemver(ov.cliVersion) && compareSemver(ov.cliVersion, ov.upgradeGate.minVersion) >= 0,
    `cliVersion=${ov.cliVersion} 不应低于门槛 ${ov.upgradeGate.minVersion}:本用例跑的是已对齐的新版`);
});

test('上游恢复放行:请求成功,门槛留痕自动清除(面板不再报「请升级」)', async () => {
  gated = false;
  const r = await chat();
  assert.equal(r.status, 200);
  const ov = await overview();
  assert.equal(ov.upgradeGate.hitAt, null, '上游回滚门槛 / 此前命中是误判时,留痕不能一直挂着');
});

// ── 1.100.3 流解析对齐 ─────────────────────────────────────────
test('拒答族完成原因:content_filter 归一为 refusal(否则 Anthropic 侧会被报成 end_turn)', async () => {
  const ndjson = (reason) => [
    '{"type":"text-start"}',
    '{"type":"text-delta","text":"I cannot help with that"}',
    '{"type":"text-end"}',
    `{"type":"finish","finishReason":"${reason}","totalUsage":{"inputTokens":9,"outputTokens":4}}`,
  ];
  const s = await setup({ ndjson: ndjson('content_filter') });
  try {
    const chatR = await s.proxy.post('/v1/chat/completions',
      { model: 'm', messages: [{ role: 'user', content: 'hi' }] }, { Authorization: 'Bearer user_test' });
    assert.equal((await chatR.json()).choices[0].finish_reason, 'refusal');
    const msgR = await s.proxy.post('/v1/messages',
      { model: 'm', max_tokens: 100, messages: [{ role: 'user', content: 'hi' }] }, { 'x-api-key': 'user_test' });
    assert.equal((await msgR.json()).stop_reason, 'refusal', '旧实现掉进 default 折成 end_turn:把拒答谎报成正常完成');
  } finally { await s.close(); }
  // refusal 只在 rawFinishReason 里、finishReason 另有其值时同样以 refusal 为准(CLI consumedStopReason)
  const cases = [
    ['stop', 'refusal'],       // 只在 raw 里
    ['refusal', 'stop'],       // 只在 finishReason 里、raw 另有其值:两个字段任一命中即为 refusal
    ['content-filter', 'end_turn'],
  ];
  for (const [fin, raw] of cases) {
    const s2 = await setup({ ndjson: [
      '{"type":"text-start"}', '{"type":"text-delta","text":"x"}', '{"type":"text-end"}',
      `{"type":"finish","finishReason":"${fin}","rawFinishReason":"${raw}","totalUsage":{"inputTokens":9,"outputTokens":1}}`,
    ] });
    try {
      const r = await s2.proxy.post('/v1/chat/completions',
        { model: 'm', messages: [{ role: 'user', content: 'hi' }] }, { Authorization: 'Bearer user_test' });
      assert.equal((await r.json()).choices[0].finish_reason, 'refusal', `finishReason=${fin} rawFinishReason=${raw}`);
    } finally { await s2.close(); }
  }
});

test('cache-write-tokens 事件静默处理;abort 事件留痕并按「未完成」上报(三协议 × 流式/非流式不刷 Unknown)', async () => {
  // cache-write-tokens:CLI 1.100.3 事件集里的缓存写入记账事件,不携带正文
  const s = await setup({ ndjson: [
    '{"type":"text-start"}',
    '{"type":"cache-write-tokens","cacheWriteTokens":1234}',
    '{"type":"text-delta","text":"hello"}',
    '{"type":"text-end"}',
    '{"type":"finish","finishReason":"stop","totalUsage":{"inputTokens":9,"outputTokens":3,"cachedInputTokens":0}}',
  ] });
  try {
    for (const [path, body, headers] of [
      ['/v1/chat/completions', { model: 'm', messages: [{ role: 'user', content: 'hi' }] }, { Authorization: 'Bearer user_test' }],
      ['/v1/chat/completions', { model: 'm', messages: [{ role: 'user', content: 'hi' }], stream: true }, { Authorization: 'Bearer user_test' }],
      ['/v1/messages', { model: 'm', max_tokens: 100, messages: [{ role: 'user', content: 'hi' }] }, { 'x-api-key': 'user_test' }],
      ['/v1/messages', { model: 'm', max_tokens: 100, stream: true, messages: [{ role: 'user', content: 'hi' }] }, { 'x-api-key': 'user_test' }],
      ['/v1/responses', { model: 'm', input: 'hi' }, { Authorization: 'Bearer user_test' }],
      ['/v1/responses', { model: 'm', input: 'hi', stream: true }, { Authorization: 'Bearer user_test' }],
    ]) {
      const r = await s.proxy.post(path, body, headers);
      assert.equal(r.status, 200, `${path} 应正常应答`);
      await r.text();
    }
    assert.ok(!s.proxy.logs().includes('Unknown CC event type'),
      'cache-write-tokens 不应被打成 Unknown CC event type:\n' + s.proxy.logs().split('\n').filter(l => l.includes('Unknown CC event')).join('\n'));
  } finally { await s.close(); }

  // abort:上游中止了这一轮,没有 finish —— CLI 1.100.3 按 AbortError 收场;代理不伪造完成,报可重试错误
  const s2 = await setup({ ndjson: [
    '{"type":"text-start"}', '{"type":"text-delta","text":"partial"}', '{"type":"abort"}',
  ] });
  try {
    const r = await s2.proxy.post('/v1/chat/completions',
      { model: 'm', messages: [{ role: 'user', content: 'hi' }] }, { Authorization: 'Bearer user_test' });
    assert.equal(r.status, 502, '没有完成信号不得谎报成功');
    const r2 = await s2.proxy.post('/v1/messages',
      { model: 'm', max_tokens: 100, messages: [{ role: 'user', content: 'hi' }] }, { 'x-api-key': 'user_test' });
    assert.equal(r2.status, 502);
    assert.match(s2.proxy.logs(), /Upstream aborted the stream/, 'abort 要留痕,运维看得出是上游主动中止');
    assert.ok(!s2.proxy.logs().includes('Unknown CC event type'));
  } finally { await s2.close(); }
});
