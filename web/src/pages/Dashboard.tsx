// 总览仪表盘(Phase 3.2):统计卡 + 24h 请求/tokens 双轴图 + 最近请求 + 服务状态。
import { useEffect, useMemo, useState } from 'react';
import { Activity, AlertTriangle, Coins, KeyRound, Radio, Timer } from 'lucide-react';
import { fetchLogs, fetchOverview, tokenQuery, type Overview, type RequestRow } from '../api';
import {
  Badge, Card, CardBody, CardHeader, EChart, echartsBase, EmptyState, Loading, Pagination, vgrad,
  Skeleton, StatCard, Table, Td, Th, themeColor, useTheme, fmtInt, fmtK, fmtMs, fmtTime,
} from '../ui';

// 运行时长人性化(与 AppShell 口径一致)
function fmtUptime(sec: number): string {
  if (sec < 60) return `${sec}s`;
  if (sec < 86400) return `${Math.floor(sec / 3600)}h${Math.floor((sec % 3600) / 60)}m`;
  return `${Math.floor(sec / 86400)}d${Math.floor((sec % 86400) / 3600)}h`;
}

function StatusBadge({ code }: { code: number | null }) {
  if (code == null) return <Badge>—</Badge>;
  const kind = code >= 500 ? 'err' : code >= 400 ? 'warn' : 'ok';
  return <Badge kind={kind}>{code}</Badge>;
}

// 服务状态卡的单行
function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-3 border-b border-line/50 py-2.5 text-sm last:border-b-0">
      <span className="shrink-0 text-txt2">{label}</span>
      <span className="min-w-0 truncate text-right text-txt">{children}</span>
    </div>
  );
}

export function Dashboard() {
  const [ov, setOv] = useState<Overview | null>(null);
  const [rows, setRows] = useState<RequestRow[] | null>(null); // null = 加载中
  const [logsTotal, setLogsTotal] = useState(0);
  const [logsFailed, setLogsFailed] = useState(false);
  const [overviewFailed, setOverviewFailed] = useState(false);
  const [recentPage, setRecentPage] = useState(1);

  // 请求完成事件触发刷新;断线时 5s 轮询兜底,恢复连接/回到页面时补拉。
  // 合并短时间内的事件且串行查询,避免旧响应覆盖新数据或高流量下无限发请求。
  useEffect(() => {
    let alive = true;
    let running = false;
    let dirty = false;
    let pending: ReturnType<typeof setTimeout> | undefined;
    const refresh = async () => {
      if (!alive) return;
      if (running) { dirty = true; return; }
      running = true;
      const [overview, logs] = await Promise.allSettled([
        fetchOverview(), fetchLogs(`?limit=10&offset=${(recentPage - 1) * 10}`),
      ]);
      if (!alive) return;
      if (overview.status === 'fulfilled') { setOv(overview.value); setOverviewFailed(false); }
      else setOverviewFailed(true);
      if (logs.status === 'fulfilled') {
        setRows(logs.value.rows); setLogsTotal(logs.value.total); setLogsFailed(false);
        setRecentPage(p => Math.min(p, Math.max(1, Math.ceil(logs.value.total / 10))));
      } else setLogsFailed(true);
      running = false;
      if (dirty) { dirty = false; schedule(); }
    };
    const schedule = () => {
      if (!alive || pending !== undefined) return;
      pending = setTimeout(() => { pending = undefined; void refresh(); }, 250);
    };
    const stream = new EventSource('/admin/api/logs/stream' + tokenQuery());
    stream.onmessage = schedule;
    stream.onopen = schedule;
    const timer = setInterval(schedule, 5_000);
    const visible = () => { if (document.visibilityState === 'visible') schedule(); };
    document.addEventListener('visibilitychange', visible);
    window.addEventListener('focus', schedule);
    void refresh();
    return () => {
      alive = false; stream.close(); clearInterval(timer); clearTimeout(pending);
      document.removeEventListener('visibilitychange', visible);
      window.removeEventListener('focus', schedule);
    };
  }, [recentPage]);

  // 24h 双轴图:左轴请求数(柱,accent),右轴 tokens(线,txt2);配色随主题
  const [theme] = useTheme();
  const chartOption = useMemo(() => {
    if (!ov) return null;
    const C = {
      accent: themeColor('--color-accent'), brand2: themeColor('--color-brand2'),
      violet: themeColor('--color-violet'),
      txt2: themeColor('--color-txt2'), txt3: themeColor('--color-txt3'),
      line: themeColor('--color-line'), line2: themeColor('--color-line2'),
    };
    const base = echartsBase();
    const buckets = ov.last24h.buckets;
    return {
      ...base,
      grid: { ...base.grid, top: 56, right: 56 },
      tooltip: { ...base.tooltip, axisPointer: { type: 'cross', label: { backgroundColor: C.line2 } } },
      legend: { data: ['请求数', 'tokens'], top: 4, right: 8, itemWidth: 14, textStyle: { color: C.txt2, fontSize: 12 } },
      xAxis: {
        type: 'category',
        data: buckets.map(b => new Date(b.ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false })),
        axisLine: { lineStyle: { color: C.line2 } },
        axisTick: { show: false },
        axisLabel: { color: C.txt2, fontSize: 11 },
      },
      yAxis: [
        {
          type: 'value',
          axisLabel: { color: C.txt2, fontSize: 11 },
          splitLine: { lineStyle: { color: C.line } },
        },
        {
          type: 'value',
          axisLabel: { color: C.txt2, fontSize: 11 },
          splitLine: { show: false },
        },
      ],
      series: [
        {
          name: '请求数', type: 'bar', yAxisIndex: 0,
          data: buckets.map(b => b.requests),
          itemStyle: { color: vgrad(C.accent, C.accent + '22'), borderRadius: [4, 4, 0, 0] },
          barMaxWidth: 18,
        },
        {
          name: 'tokens', type: 'line', yAxisIndex: 1,
          data: buckets.map(b => b.tokens),
          smooth: true, showSymbol: false,
          lineStyle: { color: C.violet, width: 2.5 },
          areaStyle: { color: vgrad(C.violet + '18', C.violet + '02') },
          itemStyle: { color: C.violet },
        },
      ],
    };
  }, [ov, theme]);

  const today = ov?.today;
  const todayTokens = (today?.inputTokens ?? 0) + (today?.outputTokens ?? 0);
  const errRate = today && today.requests > 0 ? (today.errors / today.requests) * 100 : 0;

  return (
    <div className="space-y-5">
      {/* ── 统计卡网格 ── */}
      <div className="grid grid-cols-2 gap-4 md:grid-cols-3 2xl:grid-cols-6">
        {ov ? (
          <>
            <StatCard label="今日请求" value={fmtInt(today?.requests)} tone="brand" icon={<Activity size={19} />} />
            <StatCard label="今日 Tokens" value={fmtK(todayTokens)} tone="sky" icon={<Coins size={19} />} />
            <StatCard label="错误率" value={today && today.requests > 0 ? `${errRate.toFixed(1)}%` : '0%'}
              tone="rose" status={errRate > 5 ? 'err' : errRate > 0 ? 'warn' : 'ok'} icon={<AlertTriangle size={19} />} />
            <StatCard label="客户端密钥" value={fmtInt(ov.keys.client.active)} unit={`共 ${ov.keys.client.total} 个`}
              tone="violet" icon={<KeyRound size={19} />} />
            <StatCard label="在途请求" value={fmtInt(ov.inflight)} tone="amber" icon={<Radio size={19} />} />
            <StatCard label="运行时长" value={fmtUptime(ov.uptimeSec)} tone="ok" icon={<Timer size={19} />} />
          </>
        ) : (
          Array.from({ length: 6 }, (_, i) => (
            <Card key={i} className="flex items-center gap-3.5 px-4 py-3.5">
              <Skeleton className="h-10 w-10 rounded-lg" />
              <div className="min-w-0 flex-1">
                <Skeleton className="mb-2 h-3 w-16" />
                <Skeleton className="h-5 w-20" />
              </div>
            </Card>
          ))
        )}
      </div>

      {/* ── 24 小时请求与 Tokens ── */}
      <Card>
        <CardHeader title="24 小时请求与 Tokens" extra={<span className="text-xs text-txt3">过去 24 小时 · 请求完成后自动更新</span>} />
        <CardBody className="p-4">
          {overviewFailed ? (
            <EmptyState title="图表数据加载失败" hint="正在自动重试,请确认代理服务可达。" />
          ) : !ov ? (
            <Loading>加载过去 24 小时数据…</Loading>
          ) : !ov.last24h.buckets.some(b => b.requests > 0) ? (
            <EmptyState title="过去 24 小时暂无请求" hint="代理请求完成后,这里会自动展示请求量与 token 消耗。" />
          ) : (
            chartOption && <EChart option={chartOption} className="h-72" />
          )}
        </CardBody>
      </Card>

      {/* ── 最近请求 + 服务状态 ── */}
      <div className="grid gap-4 lg:grid-cols-2">
        <Card>
          <CardHeader title="最近请求" extra={<span className="tnum text-xs text-txt3">
            共 {fmtInt(logsTotal)} 条 · 自动更新
          </span>} />
          {logsFailed ? (
            <EmptyState title="请求列表加载失败" hint="正在自动重试,请确认代理服务可达。" />
          ) : !rows ? (
            <Loading />
          ) : rows.length === 0 ? (
            <EmptyState title="暂无请求" hint="代理请求完成后会自动出现在这里。" />
          ) : (
            <>
              <Table>
                <thead>
                  <tr>
                    <Th>时间</Th><Th>端点</Th><Th>模型</Th><Th>账号</Th><Th>状态</Th><Th>耗时</Th><Th className="text-right">tokens</Th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map(r => (
                    <tr key={r.id} className="transition-colors hover:bg-panel2/60">
                      <Td className="tnum whitespace-nowrap text-xs text-txt2">{fmtTime(r.ts)}</Td>
                      <Td className="font-mono text-xs">{r.endpoint || '—'}</Td>
                      <Td className="max-w-36 truncate text-xs">{r.model ?? '—'}</Td>
                      <Td className="max-w-32 truncate text-xs text-txt2">{r.upstream_name ?? (r.upstream_key_id != null ? `#${r.upstream_key_id}` : '—')}</Td>
                      <Td className="whitespace-nowrap"><StatusBadge code={r.status_code} /></Td>
                      <Td className="tnum text-xs">{fmtMs(r.duration_ms)}</Td>
                      <Td className="tnum text-right text-xs">{fmtK((r.input_tokens ?? 0) + (r.output_tokens ?? 0))}</Td>
                    </tr>
                  ))}
                </tbody>
              </Table>
              <Pagination page={recentPage} total={logsTotal} pageSize={10} onChange={setRecentPage} />
            </>
          )}
        </Card>

        <Card>
          <CardHeader title="服务状态" extra={<span className="tnum text-xs text-txt3">v{ov?.version ?? '…'}</span>} />
          <CardBody className="p-4">
            {!ov ? (
              <Loading />
            ) : (
              <div className="flex flex-col">
                <Row label="服务状态">
                  {ov.degraded ? <Badge kind="warn">降级</Badge> : <Badge kind="ok">运行中</Badge>}
                </Row>
                <Row label="API 地址"><span className="tnum text-xs">{ov.apiBase}</span></Row>
                <Row label="存储状态">
                  {ov.degraded ? <Badge kind="warn">降级(内存)</Badge> : <Badge kind="ok">正常</Badge>}
                </Row>
                <Row label="ZDR">
                  {ov.zdr ? <Badge kind="ok">开启</Badge> : <Badge>关闭</Badge>}
                </Row>
                {/* 对外自称的 CLI 版本:上游会按它卡最低版本(401 upgrade_required),撞门槛时所有账号一起 401 */}
                <Row label="CLI 版本">
                  {ov.upgradeGate?.hitAt != null
                    ? <Badge kind="err">v{ov.cliVersion} · 上游要求 {ov.upgradeGate.minVersion ?? '更高版本'},请升级本代理</Badge>
                    : <span className="tnum text-xs">v{ov.cliVersion ?? '—'}</span>}
                </Row>
                <Row label="模型数"><span className="tnum">{fmtInt(ov.modelCount)}</span></Row>
              </div>
            )}
          </CardBody>
        </Card>
      </div>
    </div>
  );
}
