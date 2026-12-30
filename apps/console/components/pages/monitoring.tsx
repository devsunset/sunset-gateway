"use client";
import { useCallback, useEffect, useState } from "react";
import { Activity, AlertTriangle, Gauge, RefreshCw, Timer, Zap } from "lucide-react";
import { get } from "@/lib/api";
import { asArray, fmtMs, fmtNum, pick } from "@/lib/format";
import { EmptyState, ErrorState, LoadingState } from "@/components/ui";
import { ACCENT, BLUE, ChartView, GRAY, GREEN, RED } from "@/components/charts";

const PERIODS = [{ hours: 1, label: "1시간" }, { hours: 6, label: "6시간" }, { hours: 24, label: "24시간" }, { hours: 168, label: "7일" }, { hours: 720, label: "30일" }];
const BREAKDOWNS: { key: string; aliases: string[]; title: string }[] = [
  { key: "os", aliases: ["byOs", "os", "operatingSystems"], title: "OS별" },
  { key: "appVersion", aliases: ["byAppVersion", "appVersion", "versions", "byVersion"], title: "앱 버전별" },
  { key: "transport", aliases: ["byTransferType", "byTransport", "transport"], title: "전송 방식별" },
  { key: "encrypted", aliases: ["byEncryption", "byEncrypted", "encrypted"], title: "암호화 여부별" },
  { key: "statusCode", aliases: ["byStatusCode", "statusCode", "statusCodes", "byStatus"], title: "상태 코드별" },
  { key: "route", aliases: ["byRoute", "route", "routes"], title: "라우트별" },
  { key: "osVersion", aliases: ["byOsVersion", "osVersion"], title: "OS 버전별" },
  { key: "protocol", aliases: ["byProtocol", "protocol"], title: "프로토콜별" },
  { key: "client", aliases: ["byClient", "client", "clients"], title: "클라이언트별" },
  { key: "method", aliases: ["byMethod", "method", "methods"], title: "메서드별" },
];

function BreakdownTable({ title, rows }: { title: string; rows: Record<string, unknown>[] }) {
  const total = rows.reduce((a, r) => a + Number(pick(r, ["count", "requests", "total", "value"], 0)), 0);
  return (
    <div className="card">
      <div className="card-head"><Gauge size={15} color="var(--accent)" /><h3>{title}</h3></div>
      {rows.length === 0 ? <EmptyState message="집계 데이터가 없습니다." /> : (
        <div className="table-wrap"><table className="tbl"><thead><tr><th>구분</th><th style={{ textAlign: "right" }}>요청</th><th style={{ textAlign: "right" }}>비중</th><th style={{ textAlign: "right" }}>평균 소요</th></tr></thead>
          <tbody>{[...rows].sort((a, b) => Number(pick(b, ["count", "requests", "total"], 0)) - Number(pick(a, ["count", "requests", "total"], 0))).slice(0, 10).map((r, i) => {
            const count = Number(pick(r, ["count", "requests", "total", "value"], 0));
            const label = String(pick(r, ["key", "name", "label", "value", "os", "statusCode", "route", "client", "method"], "-"));
            const pct = total > 0 ? (count / total) * 100 : 0;
            return (
              <tr key={i}><td>{label === "encrypted" || label === "true" ? "암호화됨" : label === "plain" || label === "false" ? "평문" : label}
                <div style={{ height: 4, borderRadius: 2, background: "var(--surface3)", marginTop: 5 }}><div style={{ height: 4, borderRadius: 2, background: "var(--accent)", width: `${Math.min(100, pct)}%` }} /></div></td>
                <td style={{ textAlign: "right" }}>{fmtNum(count)}</td>
                <td style={{ textAlign: "right" }}>{pct.toFixed(1)}%</td>
                <td style={{ textAlign: "right" }}>{fmtMs(pick(r, ["avgDurationMs", "averageDurationMs"]))}</td></tr>
            );
          })}</tbody></table></div>
      )}
    </div>
  );
}

export default function MonitoringPage() {
  const [hours, setHours] = useState(24);
  const [series, setSeries] = useState<Record<string, unknown>[]>([]);
  const [breakdowns, setBreakdowns] = useState<Record<string, unknown>>({});
  const [loading, setLoading] = useState(true); const [error, setError] = useState("");

  const load = useCallback(async () => {
    setLoading(true); setError("");
    try {
      const [ts, bd] = await Promise.all([
        get<unknown>(`/api/monitoring/timeseries?hours=${hours}`),
        get<Record<string, unknown>>(`/api/monitoring/breakdowns?hours=${hours}`),
      ]);
      setSeries(asArray(ts)); setBreakdowns(bd || {});
    } catch (e) { setError(e instanceof Error ? e.message : "불러오지 못했습니다."); }
    finally { setLoading(false); }
  }, [hours]);
  useEffect(() => { void load(); }, [load]);

  const totalReq = series.reduce((a, p) => a + Number(pick(p, ["requests", "count", "total"], 0)), 0);
  const totalErr = series.reduce((a, p) => a + Number(pick(p, ["errors", "errorCount"], 0)), 0);
  const avgMs = totalReq > 0 ? series.reduce((a, p) => a + Number(pick(p, ["avgDurationMs"], 0)) * Number(pick(p, ["count", "requests"], 0)), 0) / totalReq : NaN;
  const labels = series.map((p) => { const v = pick(p, ["timestamp", "time", "bucket", "hour", "createdAt"]); const d = v ? new Date(String(v)) : null; return d && !Number.isNaN(d.getTime()) ? (hours > 48 ? `${d.getMonth() + 1}/${d.getDate()}` : `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`) : String(v ?? ""); });

  return (
    <div>
      <div className="page-head">
        <div><h1>모니터링</h1><div className="desc">요청량, 오류, 응답 시간과 클라이언트 분해를 확인합니다.</div></div>
        <span className="spacer" />
        <button type="button" className="btn" onClick={load}><RefreshCw size={15} />새로고침</button>
      </div>
      <div className="chips" style={{ marginBottom: 16 }}>
        {PERIODS.map((p) => <button key={p.hours} type="button" className={`chip ${hours === p.hours ? "active" : ""}`} onClick={() => setHours(p.hours)}><Timer size={14} />{p.label}</button>)}
      </div>
      {loading ? <div className="card"><LoadingState /></div> : error ? <div className="card"><ErrorState message={error} onRetry={load} /></div> : (
        <>
          <div className="stat-grid">
            <div className="card stat"><div className="stat-label"><Zap size={14} />총 요청</div><div className="stat-value">{fmtNum(totalReq)}</div><div className="stat-sub">선택 기간 합계</div></div>
            <div className="card stat"><div className="stat-label"><AlertTriangle size={14} />오류</div><div className="stat-value">{fmtNum(totalErr)}</div><div className="stat-sub">오류율 {totalReq > 0 ? ((totalErr / totalReq) * 100).toFixed(2) : "0.00"}%</div></div>
            <div className="card stat"><div className="stat-label"><Timer size={14} />평균 응답 시간</div><div className="stat-value">{fmtMs(avgMs)}</div><div className="stat-sub">요청 수 가중 평균</div></div>
            <div className="card stat"><div className="stat-label"><Activity size={14} />분당 요청</div><div className="stat-value">{(totalReq / (hours * 60)).toFixed(2)}</div><div className="stat-sub">기간 평균 처리량</div></div>
          </div>
          <div className="grid-2" style={{ marginBottom: 16 }}>
            <div className="card"><div className="card-head"><Activity size={16} color="var(--accent)" /><h3>요청·오류 추이</h3></div>
              {series.length === 0 ? <EmptyState /> : <ChartView small config={{ type: "bar", data: { labels, datasets: [
                { label: "요청", data: series.map((p) => Number(pick(p, ["requests", "count", "total"], 0))), backgroundColor: ACCENT, borderRadius: 3 },
                { label: "오류", data: series.map((p) => Number(pick(p, ["errors", "errorCount"], 0))), backgroundColor: RED, borderRadius: 3 },
              ] }, options: { scales: { y: { beginAtZero: true, ticks: { precision: 0 } } } } }} />}</div>
            <div className="card"><div className="card-head"><Timer size={16} color="var(--accent)" /><h3>응답 시간 추이 (ms)</h3></div>
              {series.length === 0 ? <EmptyState /> : <ChartView small config={{ type: "line", data: { labels, datasets: [
                { label: "평균", data: series.map((p) => Number(pick(p, ["avgDurationMs", "averageDurationMs"], 0))), borderColor: BLUE, tension: .3, pointRadius: 2 },
                { label: "p95", data: series.map((p) => Number(pick(p, ["p95DurationMs", "p95Ms"], 0))), borderColor: GRAY, borderDash: [5, 4], tension: .3, pointRadius: 2 },
                { label: "성공률 기준선", data: series.map(() => 0), borderColor: GREEN, pointRadius: 0 },
              ] }, options: { scales: { y: { beginAtZero: true } } } }} />}</div>
          </div>
          <div className="grid-3">
            {BREAKDOWNS.map((b) => <BreakdownTable key={b.key} title={b.title} rows={asArray(pick(breakdowns, b.aliases))} />)}
          </div>
        </>
      )}
    </div>
  );
}
