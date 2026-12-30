"use client";
import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { Activity, AlertTriangle, ArrowRight, Gauge, KeyRound, RefreshCw, Route, ScrollText, Timer, Zap } from "lucide-react";
import { get } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { L } from "@/lib/i18n";
import { asArray, fmtDate, fmtMs, fmtNum, pick } from "@/lib/format";
import { EmptyState, ErrorState, LoadingState, StatusBadge } from "@/components/ui";
import { ACCENT, ChartView, GREEN, RED } from "@/components/charts";
import type { LogItem, Page, RouteItem } from "@/lib/types";

export function healthBadge(r: Record<string, unknown>, lang: "ko" | "en" = "ko") {
  const h = String(pick(r, ["lastHealthStatus", "healthStatus", "health", "status"], "")).toLowerCase();
  const cb = String(pick(r, ["circuitBreakerState", "circuitState", "circuitBreaker"], "")).toLowerCase();
  const hLabel = h.includes("up") || h.includes("healthy") || h === "ok" ? (lang === "ko" ? "정상" : "up")
    : h.includes("down") || h.includes("fail") ? (lang === "ko" ? "실패" : "down")
    : lang === "ko" ? "미확인" : "unknown";
  const cbLabel = cb === "closed" ? (lang === "ko" ? "닫힘" : "closed") : cb === "open" ? (lang === "ko" ? "열림" : "open") : cb === "half-open" || cb === "half_open" ? (lang === "ko" ? "반열림" : "half-open") : cb;
  const parts: React.ReactNode[] = [];
  if (h) parts.push(<span key="h" className={`badge ${h.includes("up") || h.includes("healthy") || h === "ok" ? "green" : h.includes("down") || h.includes("fail") ? "red" : "yellow"}`}>{lang === "ko" ? "헬스" : "Health"} {hLabel}</span>);
  if (cb) parts.push(<span key="c" className={`badge ${cb === "closed" ? "green" : cb === "open" ? "red" : "yellow"}`}>{lang === "ko" ? "서킷" : "Circuit"} {cbLabel}</span>);
  return parts.length ? <span style={{ display: "inline-flex", gap: 6, flexWrap: "wrap" }}>{parts}</span> : <span className="muted small">{lang === "ko" ? "미확인" : "Unknown"}</span>;
}

export default function DashboardPage() {
  const { lang, can } = useAuth();
  const [summary, setSummary] = useState<Record<string, unknown> | null>(null);
  const [series, setSeries] = useState<Record<string, unknown>[]>([]);
  const [logs, setLogs] = useState<LogItem[]>([]);
  const [routes, setRoutes] = useState<RouteItem[]>([]);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);

  const load = useCallback(async () => {
    setLoading(true); setError("");
    try {
      // 권한 없는 영역 API는 호출하지 않습니다(403 콘솔 오류·빈 상태 오표시 방지).
      const [s, ts, lg, rt] = await Promise.allSettled([
        get<Record<string, unknown>>("/api/dashboard/summary"),
        can("monitoring:view") ? get<unknown>("/api/monitoring/timeseries?hours=24") : Promise.reject(new Error("no-permission")),
        can("logs:view") ? get<Page<LogItem>>("/api/logs?page=1&pageSize=8&sort=createdAt&order=desc") : Promise.reject(new Error("no-permission")),
        can("routes:view") ? get<Page<RouteItem>>("/api/routes?page=1&pageSize=100") : Promise.reject(new Error("no-permission")),
      ]);
      if (s.status === "fulfilled") setSummary(s.value); else throw s.reason;
      if (ts.status === "fulfilled") setSeries(asArray(ts.value));
      if (lg.status === "fulfilled") setLogs(lg.value.items || []);
      if (rt.status === "fulfilled") setRoutes(rt.value.items || []);
    } catch (e) { setError(e instanceof Error ? e.message : "불러오지 못했습니다."); }
    finally { setLoading(false); }
  }, [can]);
  useEffect(() => { void load(); }, [load]);

  if (loading) return <LoadingState />;
  if (error) return <div className="card"><ErrorState message={error} onRetry={load} /></div>;
  const s = summary || {};
  const nested = (key: string, field: string) => {
    const v = s[key];
    return v && typeof v === "object" ? (v as Record<string, unknown>)[field] : undefined;
  };
  const stats = [
    { label: L(lang, "라우트", "Routes"), icon: <Route size={14} />, value: fmtNum(nested("routes", "total") ?? routes.length), sub: L(lang, `활성 ${fmtNum(nested("routes", "enabled") ?? routes.filter((r) => r.enabled).length)}개`, `${fmtNum(nested("routes", "enabled") ?? routes.filter((r) => r.enabled).length)} enabled`) },
    { label: L(lang, "클라이언트", "Clients"), icon: <KeyRound size={14} />, value: fmtNum(nested("clients", "total")), sub: L(lang, `활성 ${fmtNum(nested("clients", "enabled"))}개`, `${fmtNum(nested("clients", "enabled"))} enabled`) },
    { label: L(lang, "최근 24시간 요청", "Requests (24h)"), icon: <Zap size={14} />, value: fmtNum(pick(s, ["requests24h"])), sub: L(lang, `오류 ${fmtNum(pick(s, ["errors24h"]))}건 · 오류율 ${pick(s, ["errorRate24h"], "-")}%`, `${fmtNum(pick(s, ["errors24h"]))} errors · ${pick(s, ["errorRate24h"], "-")}% error rate`) },
    { label: L(lang, "평균 응답 시간", "Avg response time"), icon: <Timer size={14} />, value: fmtMs(pick(s, ["avgDurationMs24h"])), sub: L(lang, "최근 24시간 평균", "24h average") },
  ];
  const labels = series.map((p) => { const v = pick(p, ["timestamp", "time", "bucket", "hour", "createdAt"]); const d = v ? new Date(String(v)) : null; return d && !Number.isNaN(d.getTime()) ? `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, "0")}${lang === "ko" ? "시" : ":00"}` : String(v ?? ""); });
  return (
    <div>
      <div className="page-head">
        <div><h1>{L(lang, "대시보드", "Dashboard")}</h1><div className="desc">{L(lang, "게이트웨이 운영 현황을 한눈에 확인합니다.", "Gateway operations at a glance.")}</div></div>
        <span className="spacer" />
        <button type="button" className="btn" onClick={load}><RefreshCw size={15} />{L(lang, "새로고침", "Refresh")}</button>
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
        <div className="card-head"><Activity size={16} color="var(--accent)" /><h3>{L(lang, "최근 24시간 요청 추이", "Requests, last 24 hours")}</h3>
          {can("monitoring:view") && <Link href="/monitoring" className="btn btn-sm"><Gauge size={14} />{L(lang, "모니터링", "Monitoring")}<ArrowRight size={14} /></Link>}</div>
        {series.length === 0 ? <EmptyState message={L(lang, "아직 집계된 요청이 없습니다. 플레이그라운드에서 호출해 보세요.", "No requests yet. Try a call from the playground.")} /> : (
          <ChartView config={{ type: "line", data: { labels, datasets: [
            { label: L(lang, "요청", "Requests"), data: series.map((p) => Number(pick(p, ["requests", "count", "total"], 0))), borderColor: ACCENT, backgroundColor: "rgba(245,158,11,.14)", fill: true, tension: .3, pointRadius: 2 },
            { label: L(lang, "오류", "Errors"), data: series.map((p) => Number(pick(p, ["errors", "errorCount"], 0))), borderColor: RED, tension: .3, pointRadius: 2 },
            { label: L(lang, "성공", "Success"), data: series.map((p) => Number(pick(p, ["success", "successCount"], Math.max(0, Number(pick(p, ["requests", "count", "total"], 0)) - Number(pick(p, ["errors", "errorCount"], 0)))))), borderColor: GREEN, tension: .3, pointRadius: 2 },
          ] }, options: { scales: { y: { beginAtZero: true, ticks: { precision: 0 } } } } }} />
        )}
      </div>
      <div className="grid-2">
        <div className="card">
          <div className="card-head"><Route size={16} color="var(--accent)" /><h3>{L(lang, "라우트 상태", "Route status")}</h3>
            {can("routes:view") && <Link href="/routes" className="btn btn-sm"><Route size={14} />{L(lang, "라우트 관리", "Manage routes")}</Link>}</div>
          {routes.length === 0 ? <EmptyState message={L(lang, "등록된 라우트가 없습니다.", "No routes registered.")} /> : (
            <div className="table-wrap"><table className="tbl tbl-compact tbl-dash-routes"><thead><tr><th>{L(lang, "라우트", "Route")}</th><th>{L(lang, "상태", "Status")}</th><th>{L(lang, "헬스·서킷", "Health · Circuit")}</th></tr></thead>
              <tbody>{routes.slice(0, 8).map((r) => (
                <tr key={r.id}><td><div style={{ fontWeight: 600 }}>{r.name}</div><div className="mono muted">/gw/{r.slug}</div></td>
                  <td><span className={`badge ${r.enabled ? "green" : "red"}`}>{r.enabled ? L(lang, "활성", "Enabled") : L(lang, "비활성", "Disabled")}</span></td>
                  <td>{healthBadge(r as unknown as Record<string, unknown>, lang)}</td></tr>
              ))}</tbody></table></div>
          )}
        </div>
        <div className="card">
          <div className="card-head"><ScrollText size={16} color="var(--accent)" /><h3>{L(lang, "최근 요청 로그", "Recent request logs")}</h3>
            {can("logs:view") && <Link href="/logs" className="btn btn-sm"><ScrollText size={14} />{L(lang, "전체 로그", "All logs")}</Link>}</div>
          {logs.length === 0 ? <EmptyState message={L(lang, "아직 요청 로그가 없습니다.", "No request logs yet.")} /> : (
            <div className="table-wrap"><table className="tbl tbl-compact tbl-dash-logs"><thead><tr><th>{L(lang, "시각", "Time")}</th><th>{L(lang, "요청", "Request")}</th><th>{L(lang, "상태", "Status")}</th><th>{L(lang, "소요", "Duration")}</th></tr></thead>
              <tbody>{logs.map((l) => (
                <tr key={l.id}><td className="small muted" style={{ whiteSpace: "nowrap" }}>{fmtDate(l.createdAt || l.timestamp)}</td>
                  <td><span className="method">{l.method || "-"}</span> <span className="mono">{l.path || l.routeSlug || "-"}</span></td>
                  <td><StatusBadge status={l.statusCode ?? l.status} /></td><td>{fmtMs(l.durationMs)}</td></tr>
              ))}</tbody></table></div>
          )}
        </div>
      </div>
      <div className="alert info" style={{ marginTop: 16 }}><AlertTriangle size={16} /><span>{L(lang, "헬스 상태는 마지막 헬스 체크 결과입니다. 라우트 화면의 헬스 체크 버튼으로 즉시 다시 확인할 수 있습니다.", "Health shows the last health-check result. Re-check anytime from the Routes page.")}</span></div>
    </div>
  );
}
