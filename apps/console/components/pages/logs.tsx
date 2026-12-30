"use client";
import { useCallback, useEffect, useState } from "react";
import { Download, Eye, FileJson, Lock, RefreshCw, ScrollText, ShieldCheck, X, Zap } from "lucide-react";
import { downloadFile, get, qs } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { L, t, tf } from "@/lib/i18n";
import { fmtDate, fmtMs, pick } from "@/lib/format";
import { EmptyState, ErrorState, LoadingState, Modal, Pagination, SearchInput, Select, StatusBadge, useDebounced, useToast } from "@/components/ui";
import type { LogItem, Page } from "@/lib/types";

/** encryptionVersion('v1'|'v2'|'field'|숫자)을 표시 문구로 바꿉니다. */
function encVersionLabel(lang: "ko" | "en", v: number | string | null | undefined): string {
  if (v === "field") return t(lang, "encFieldBadge");
  if (v === "v1" || v === 1) return tf(lang, "encryptedV", { n: 1 });
  if (v === "v2" || v === 2) return tf(lang, "encryptedV", { n: 2 });
  return "암호화";
}

export default function LogsPage() {
  const { lang } = useAuth(); const toast = useToast();
  const [tab, setTab] = useState<"requests" | "audit">("requests");
  const [items, setItems] = useState<LogItem[]>([]); const [total, setTotal] = useState(0);
  const [audit, setAudit] = useState<Record<string, unknown>[]>([]); const [auditTotal, setAuditTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [q, setQ] = useState(""); const dq = useDebounced(q);
  const [method, setMethod] = useState(""); const [statusGroup, setStatusGroup] = useState("");
  const [transport, setTransport] = useState(""); const [encrypted, setEncrypted] = useState("");
  const [loading, setLoading] = useState(true); const [error, setError] = useState("");
  const [detail, setDetail] = useState<LogItem | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [exporting, setExporting] = useState("");

  const load = useCallback(async () => {
    setLoading(true); setError("");
    try {
      if (tab === "requests") {
        const res = await get<Page<LogItem>>(`/api/logs${qs({ q: dq, page, pageSize: 25, sort: "createdAt", order: "desc", method: method || undefined, status: statusGroup || undefined, transferType: transport || undefined, encrypted: encrypted || undefined })}`);
        setItems(res.items || []); setTotal(res.total ?? (res.items || []).length);
      } else {
        const res = await get<Page<Record<string, unknown>>>(`/api/audit-logs${qs({ q: dq, page, pageSize: 25, sort: "createdAt", order: "desc" })}`);
        setAudit(res.items || []); setAuditTotal(res.total ?? (res.items || []).length);
      }
    } catch (e) { setError(e instanceof Error ? e.message : "불러오지 못했습니다."); }
    finally { setLoading(false); }
  }, [tab, dq, page, method, statusGroup, transport, encrypted]);
  useEffect(() => { void load(); }, [load]);
  useEffect(() => { setPage(1); }, [dq, method, statusGroup, transport, encrypted, tab]);

  const exportLogs = async (format: "csv" | "json") => {
    setExporting(format);
    try {
      const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-");
      const name = await downloadFile(
        `/api/logs/export${qs({ format, q: dq, method: method || undefined, status: statusGroup || undefined, transferType: transport || undefined, encrypted: encrypted || undefined })}`,
        `sunset-gateway-logs-${stamp}.${format}`,
      );
      toast(tf(lang, "exported", { name }));
    } catch (e) { toast(e instanceof Error ? e.message : "내보내기에 실패했습니다.", "error"); }
    finally { setExporting(""); }
  };

  const openDetail = async (l: LogItem) => {
    setDetail(l); setDetailLoading(true);
    try { const full = await get<LogItem>(`/api/logs/${l.id}`); setDetail({ ...l, ...full }); }
    catch { /* 목록 데이터로 표시 */ }
    finally { setDetailLoading(false); }
  };

  return (
    <div>
      <div className="page-head">
        <div><h1>{L(lang, "요청 로그", "Request Logs")}</h1><div className="desc">{L(lang, "게이트웨이를 통과한 모든 호출과 관리자 감사 기록입니다. 요청 추적 ID(x-sunset-request-id)로도 검색할 수 있습니다.", "Every call through the gateway plus admin audit records. Search by request ID (x-sunset-request-id) too.")}</div></div>
        <span className="spacer" />
        <button type="button" className="btn" onClick={load}><RefreshCw size={15} />{L(lang, "새로고침", "Refresh")}</button>
        {tab === "requests" && <>
          <button type="button" className="btn" disabled={!!exporting} onClick={() => exportLogs("csv")}><Download size={15} />{exporting === "csv" ? t(lang, "exporting") : t(lang, "exportCsv")}</button>
          <button type="button" className="btn" disabled={!!exporting} onClick={() => exportLogs("json")}><FileJson size={15} />{exporting === "json" ? t(lang, "exporting") : t(lang, "exportJson")}</button>
        </>}
      </div>
      <div className="chips" style={{ marginBottom: 14 }}>
        <button type="button" className={`chip ${tab === "requests" ? "active" : ""}`} onClick={() => setTab("requests")}><ScrollText size={15} />{L(lang, "요청 로그", "Request logs")}</button>
        <button type="button" className={`chip ${tab === "audit" ? "active" : ""}`} onClick={() => setTab("audit")}><ShieldCheck size={15} />{L(lang, "감사 로그", "Audit logs")}</button>
      </div>
      <div className="toolbar">
        <SearchInput value={q} onChange={setQ} placeholder={tab === "requests" ? L(lang, "경로, 라우트, 클라이언트, 요청 추적 ID 검색", "Search path, route, client, request ID") : L(lang, "행위자, 동작, 대상 검색", "Search actor, action, target")} />
        {tab === "requests" && <>
          <div style={{ width: 130 }}><Select value={method} onChange={setMethod} ariaLabel={L(lang, "메서드", "Method")} options={[{ value: "", label: L(lang, "모든 메서드", "All methods") }, ...["GET", "POST", "PUT", "PATCH", "DELETE"].map((m) => ({ value: m, label: m }))]} /></div>
          <div style={{ width: 140 }}><Select value={statusGroup} onChange={setStatusGroup} ariaLabel={L(lang, "상태", "Status")} options={[{ value: "", label: L(lang, "모든 상태", "All statuses") }, { value: "2xx", label: L(lang, "2xx 성공", "2xx success") }, { value: "4xx", label: L(lang, "4xx 클라이언트 오류", "4xx client error") }, { value: "5xx", label: L(lang, "5xx 서버 오류", "5xx server error") }]} /></div>
          <div style={{ width: 150 }}><Select value={transport} onChange={setTransport} ariaLabel={L(lang, "전송 방식", "Transport")} options={[{ value: "", label: L(lang, "모든 전송", "All transports") }, { value: "general", label: L(lang, "일반", "General") }, { value: "multipart", label: L(lang, "업로드", "Upload") }, { value: "download", label: L(lang, "다운로드", "Download") }]} /></div>
          <div style={{ width: 140 }}><Select value={encrypted} onChange={setEncrypted} ariaLabel={L(lang, "암호화", "Encryption")} options={[{ value: "", label: L(lang, "암호화 전체", "Encryption: all") }, { value: "true", label: L(lang, "암호화됨", "Encrypted") }, { value: "false", label: L(lang, "평문", "Plaintext") }]} /></div>
        </>}
      </div>
      <div className="card">
        {loading ? <LoadingState /> : error ? <ErrorState message={error} onRetry={load} /> :
          tab === "requests" ? (items.length === 0 ? <EmptyState message={L(lang, "조건에 맞는 로그가 없습니다.", "No logs match the filters.")} /> : (
            <>
              <div className="table-wrap"><table className="tbl tbl-logs">
                <thead><tr><th>{L(lang, "시각", "Time")}</th><th>{L(lang, "요청", "Request")}</th><th>{L(lang, "클라이언트", "Client")}</th><th>{L(lang, "상태", "Status")}</th><th>{L(lang, "소요", "Duration")}</th><th>{L(lang, "전송·암호화", "Transport · Encryption")}</th><th style={{ textAlign: "right" }}>{L(lang, "작업", "Actions")}</th></tr></thead>
                <tbody>{items.map((l) => (
                  <tr key={l.id}>
                    <td className="small muted" style={{ whiteSpace: "nowrap" }}>{fmtDate(l.createdAt || l.timestamp)}</td>
                    <td><span className="method">{l.method || "-"}</span> <span className="mono">{l.path || "-"}</span>
                      <div className="small muted mono">{l.routeSlug || l.route || ""}{l.requestId ? ` · ${l.requestId}` : ""}</div>
                      {l.error ? <div className="small" style={{ color: "var(--red)" }}>{String(l.error)}</div> : null}</td>
                    <td>{l.clientName || l.clientApp || "-"}<div className="small muted">{[l.clientOs, l.clientOsVersion].filter(Boolean).join(" ")}</div></td>
                    <td><StatusBadge status={l.statusCode ?? l.status} /></td>
                    <td>{fmtMs(l.durationMs)}</td>
                    <td><div style={{ display: "flex", gap: 5, flexWrap: "wrap" }}>
                      <span className="badge">{l.transferType || l.transport || "general"}</span>
                      {l.encrypted ? <span className="badge yellow"><Lock size={11} />{encVersionLabel(lang, l.encryptionVersion)}</span> : null}
                      {l.cacheHit === true && <span className="badge green"><Zap size={11} />{t(lang, "cacheHit")}</span>}
                      {l.cacheHit === false && <span className="badge">{t(lang, "cacheMiss")}</span>}
                    </div></td>
                    <td><div className="row-actions"><button type="button" className="btn btn-sm" onClick={() => openDetail(l)}><Eye size={14} />{L(lang, "상세", "Detail")}</button></div></td>
                  </tr>
                ))}</tbody></table></div>
              <Pagination page={page} pageSize={25} total={total} onPage={setPage} />
            </>
          )) : (audit.length === 0 ? <EmptyState message={L(lang, "감사 로그가 없습니다.", "No audit logs.")} /> : (
            <>
              <div className="table-wrap"><table className="tbl tbl-compact tbl-audit">
                <thead><tr><th>{L(lang, "시각", "Time")}</th><th>{L(lang, "행위자", "Actor")}</th><th>{L(lang, "동작", "Action")}</th><th>{L(lang, "대상", "Target")}</th><th>{L(lang, "상세", "Detail")}</th></tr></thead>
                <tbody>{audit.map((a, i) => (
                  <tr key={String(a.id ?? i)}>
                    <td className="small muted" style={{ whiteSpace: "nowrap" }}>{fmtDate(String(pick(a, ["createdAt", "timestamp"], "") || ""))}</td>
                    <td>{String(pick(a, ["actor", "username", "user", "actorName"], "-"))}</td>
                    <td><span className="badge accent">{String(pick(a, ["action", "event"], "-"))}</span></td>
                    <td className="mono">{String(pick(a, ["target", "resource", "targetId"], "-"))}</td>
                    <td className="small muted">{String(pick(a, ["detail", "message", "description"], "") || "")}</td>
                  </tr>
                ))}</tbody></table></div>
              <Pagination page={page} pageSize={25} total={auditTotal} onPage={setPage} />
            </>
          ))}
      </div>

      {detail && (
        <Modal wide title={L(lang, "요청 로그 상세", "Request log detail")} onClose={() => setDetail(null)} footer={<button type="button" className="btn" onClick={() => setDetail(null)}><X size={15} />{L(lang, "닫기", "Close")}</button>}>
          {detailLoading && <div className="muted small" style={{ marginBottom: 10 }}>{L(lang, "상세를 불러오는 중…", "Loading detail…")}</div>}
          <dl className="kv">
            <dt>{L(lang, "요청 추적 ID", "Request ID")}</dt><dd className="mono">{detail.requestId || String(pick(detail, ["request_id"], "-"))}</dd>
            <dt>{L(lang, "시각", "Time")}</dt><dd>{fmtDate(detail.createdAt || detail.timestamp)}</dd>
            <dt>{L(lang, "요청", "Request")}</dt><dd><span className="method">{detail.method || "-"}</span> <span className="mono">{detail.path || "-"}</span></dd>
            <dt>{L(lang, "라우트", "Route")}</dt><dd className="mono">{detail.routeSlug || detail.route || "-"}</dd>
            <dt>{L(lang, "클라이언트", "Client")}</dt><dd>{detail.clientName || "-"} {detail.clientApp ? `(${detail.clientApp} ${detail.clientAppVersion || ""})` : ""}</dd>
            <dt>{L(lang, "기기·OS", "Device · OS")}</dt><dd>{[detail.clientOs, detail.clientOsVersion, detail.clientDevice].filter(Boolean).join(" · ") || "-"}</dd>
            <dt>{L(lang, "상태 코드", "Status code")}</dt><dd><StatusBadge status={detail.statusCode ?? detail.status} /></dd>
            <dt>{L(lang, "소요 시간", "Duration")}</dt><dd>{fmtMs(detail.durationMs)}</dd>
            <dt>{L(lang, "전송 방식", "Transport")}</dt><dd>{detail.transferType || detail.transport || "general"}</dd>
            <dt>{L(lang, "본문 암호화", "Body encryption")}</dt><dd>{detail.encrypted ? L(lang, `예 (AES-256-GCM · ${encVersionLabel(lang, detail.encryptionVersion)})`, `Yes (AES-256-GCM · ${encVersionLabel(lang, detail.encryptionVersion)})`) : L(lang, "아니요", "No")}</dd>
            <dt>{L(lang, "응답 캐시", "Response cache")}</dt><dd>{detail.cacheHit === true ? t(lang, "cacheHit") : detail.cacheHit === false ? t(lang, "cacheMiss") : "-"}</dd>
            <dt>{L(lang, "오류", "Error")}</dt><dd>{detail.error ? String(detail.error) : "-"}</dd>
          </dl>
          <h3 style={{ margin: "18px 0 8px", fontSize: 13 }}>{L(lang, "원본 레코드", "Raw record")}</h3>
          <pre className="code">{JSON.stringify(detail, null, 2)}</pre>
        </Modal>
      )}
    </div>
  );
}
