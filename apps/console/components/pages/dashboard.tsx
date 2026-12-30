"use client";
import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { Activity, AlertTriangle, ArrowRight, Gauge, KeyRound, RefreshCw, Route, ScrollText, Timer, Zap } from "lucide-react";
import { get } from "@/lib/api";
import { asArray, fmtDate, fmtMs, fmtNum, pick } from "@/lib/format";
import { EmptyState, ErrorState, LoadingState, StatusBadge } from "@/components/ui";
import { ACCENT, ChartView, GREEN, RED } from "@/components/charts";
import type { LogItem, Page, RouteItem } from "@/lib/types";

export function healthBadge(r: Record<string, unknown>) {
  const h = String(pick(r, ["lastHealthStatus", "healthStatus", "health", "status"], "")).toLowerCase();
  const cb = String(pick(r, ["circuitBreakerState", "circuitState", "circuitBreaker"], "")).toLowerCase();
  const parts: React.ReactNode[] = [];
  if (h) parts.push(<span key="h" className={`badge ${h.includes("up") || h.includes("healthy") || h === "ok" ? "green" : h.includes("down") || h.includes("fail") ? "red" : "yellow"}`}>헬스 {h}</span>);
  if (cb) parts.push(<span key="c" className={`badge ${cb === "closed" ? "green" : cb === "open" ? "red" : "yellow"}`}>서킷 {cb}</span>);
  return parts.length ? <span style={{ display: "inline-flex", gap: 6, flexWrap: "wrap" }}>{parts}</span> : <span className="muted small">미확인</span>;
}

export default function DashboardPage() {
  const [summary, setSummary] = useState<Record<string, unknown> | null>(null);
  const [series, setSeries] = useState<Record<string, unknown>[]>([]);
  const [logs, setLogs] = useState<LogItem[]>([]);
  const [routes, setRoutes] = useState<RouteItem[]>([]);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);

  const load = useCallback(async () => {
    setLoading(true); setError("");
    try {
      const [s, ts, lg, rt] = await Promise.allSettled([
        get<Record<string, unknown>>("/api/dashboard/summary"),
        get<unknown>("/api/monitoring/timeseries?hours=24"),
        get<Page<LogItem>>("/api/logs?page=1&pageSize=8&sort=createdAt&order=desc"),
        get<Page<RouteItem>>("/api/routes?page=1&pageSize=100"),
      ]);
      if (s.status === "fulfilled") setSummary(s.value); else throw s.reason;
      if (ts.status === "fulfilled") setSeries(asArray(ts.value));
      if (lg.status === "fulfilled") setLogs(lg.value.items || []);
      if (rt.status === "fulfilled") setRoutes(rt.value.items || []);
    } catch (e) { setError(e instanceof Error ? e.message : "불러오지 못했습니다."); }
    finally { setLoading(false); }
  }, []);
  useEffect(() => { void load(); }, [load]);

  if (loading) return <LoadingState />;
  if (error) return <div className="card"><ErrorState message={error} onRetry={load} /></div>;
  const s = summary || {};
  const nested = (key: string, field: string) => {
    const v = s[key];
    return v && typeof v === "object" ? (v as Record<string, unknown>)[field] : undefined;
  };
  const stats = [
    { label: "라우트", icon: <Route size={14} />, value: fmtNum(nested("routes", "total") ?? routes.length), sub: `활성 ${fmtNum(nested("routes", "enabled") ?? routes.filter((r) => r.enabled).length)}개` },
    { label: "클라이언트", icon: <KeyRound size={14} />, value: fmtNum(nested("clients", "total")), sub: `활성 ${fmtNum(nested("clients", "enabled"))}개` },
    { label: "최근 24시간 요청", icon: <Zap size={14} />, value: fmtNum(pick(s, ["requests24h"])), sub: `오류 ${fmtNum(pick(s, ["errors24h"]))}건 · 오류율 ${pick(s, ["errorRate24h"], "-")}%` },
    { label: "평균 응답 시간", icon: <Timer size={14} />, value: fmtMs(pick(s, ["avgDurationMs24h"])), sub: "최근 24시간 평균" },
  ];
  const labels = series.map((p) => { const v = pick(p, ["timestamp", "time", "bucket", "hour", "createdAt"]); const d = v ? new Date(String(v)) : null; return d && !Number.isNaN(d.getTime()) ? `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, "0")}시` : String(v ?? ""); });
  return (
    <div>
      <div className="page-head">
        <div><h1>대시보드</h1><div className="desc">게이트웨이 운영 현황을 한눈에 확인합니다.</div></div>
        <span className="spacer" />
        <button type="button" className="btn" onClick={load}><RefreshCw size={15} />새로고침</button>
      </div>
      <div className="stat-grid">
        {stats.map((x) => (
          <div key={x.label} className="card stat">
            <div className="stat-label">{x.icon}{x.label}</div>
            <div className="stat-value">{x.value}</div>
            <div className="stat-sub">{x.sub}</div>
          </div>
        ))}
      </div>
      <div className="card" style={{ marginBottom: 16 }}>
        <div className="card-head"><Activity size={16} color="var(--accent)" /><h3>최근 24시간 요청 추이</h3>
          <Link href="/monitoring" className="btn btn-sm"><Gauge size={14} />모니터링<ArrowRight size={14} /></Link></div>
        {series.length === 0 ? <EmptyState message="아직 집계된 요청이 없습니다. 플레이그라운드에서 호출해 보세요." /> : (
          <ChartView config={{ type: "line", data: { labels, datasets: [
            { label: "요청", data: series.map((p) => Number(pick(p, ["requests", "count", "total"], 0))), borderColor: ACCENT, backgroundColor: "rgba(245,158,11,.14)", fill: true, tension: .3, pointRadius: 2 },
            { label: "오류", data: series.map((p) => Number(pick(p, ["errors", "errorCount"], 0))), borderColor: RED, tension: .3, pointRadius: 2 },
            { label: "성공", data: series.map((p) => Number(pick(p, ["success", "successCount"], Math.max(0, Number(pick(p, ["requests", "count", "total"], 0)) - Number(pick(p, ["errors", "errorCount"], 0)))))), borderColor: GREEN, tension: .3, pointRadius: 2 },
          ] }, options: { scales: { y: { beginAtZero: true, ticks: { precision: 0 } } } } }} />
        )}
      </div>
      <div className="grid-2">
        <div className="card">
          <div className="card-head"><Route size={16} color="var(--accent)" /><h3>라우트 상태</h3>
            <Link href="/routes" className="btn btn-sm"><Route size={14} />라우트 관리</Link></div>
          {routes.length === 0 ? <EmptyState message="등록된 라우트가 없습니다." /> : (
            <div className="table-wrap"><table className="tbl"><thead><tr><th>라우트</th><th>상태</th><th>헬스·서킷</th></tr></thead>
              <tbody>{routes.slice(0, 8).map((r) => (
                <tr key={r.id}><td><div style={{ fontWeight: 600 }}>{r.name}</div><div className="mono muted">/gw/{r.slug}</div></td>
                  <td><span className={`badge ${r.enabled ? "green" : "red"}`}>{r.enabled ? "활성" : "비활성"}</span></td>
                  <td>{healthBadge(r as unknown as Record<string, unknown>)}</td></tr>
              ))}</tbody></table></div>
          )}
        </div>
        <div className="card">
          <div className="card-head"><ScrollText size={16} color="var(--accent)" /><h3>최근 요청 로그</h3>
            <Link href="/logs" className="btn btn-sm"><ScrollText size={14} />전체 로그</Link></div>
          {logs.length === 0 ? <EmptyState message="아직 요청 로그가 없습니다." /> : (
            <div className="table-wrap"><table className="tbl"><thead><tr><th>시각</th><th>요청</th><th>상태</th><th>소요</th></tr></thead>
              <tbody>{logs.map((l) => (
                <tr key={l.id}><td className="small muted" style={{ whiteSpace: "nowrap" }}>{fmtDate(l.createdAt || l.timestamp)}</td>
                  <td><span className="method">{l.method || "-"}</span> <span className="mono">{l.path || l.routeSlug || "-"}</span></td>
                  <td><StatusBadge status={l.statusCode ?? l.status} /></td><td>{fmtMs(l.durationMs)}</td></tr>
              ))}</tbody></table></div>
          )}
        </div>
      </div>
      <div className="alert info" style={{ marginTop: 16 }}><AlertTriangle size={16} /><span>헬스 상태는 마지막 헬스 체크 결과입니다. 라우트 화면의 헬스 체크 버튼으로 즉시 다시 확인할 수 있습니다.</span></div>
    </div>
  );
}
