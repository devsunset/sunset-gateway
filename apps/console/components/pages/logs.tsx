"use client";
import { useCallback, useEffect, useState } from "react";
import { Download, Eye, FileJson, Lock, RefreshCw, ScrollText, ShieldCheck, X, Zap } from "lucide-react";
import { downloadFile, get, qs } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { t, tf } from "@/lib/i18n";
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
        <div><h1>요청 로그</h1><div className="desc">게이트웨이를 통과한 모든 호출과 관리자 감사 기록입니다. 요청 추적 ID(x-sunset-request-id)로도 검색할 수 있습니다.</div></div>
        <span className="spacer" />
        <button type="button" className="btn" onClick={load}><RefreshCw size={15} />새로고침</button>
        {tab === "requests" && <>
          <button type="button" className="btn" disabled={!!exporting} onClick={() => exportLogs("csv")}><Download size={15} />{exporting === "csv" ? t(lang, "exporting") : t(lang, "exportCsv")}</button>
          <button type="button" className="btn" disabled={!!exporting} onClick={() => exportLogs("json")}><FileJson size={15} />{exporting === "json" ? t(lang, "exporting") : t(lang, "exportJson")}</button>
        </>}
      </div>
      <div className="chips" style={{ marginBottom: 14 }}>
        <button type="button" className={`chip ${tab === "requests" ? "active" : ""}`} onClick={() => setTab("requests")}><ScrollText size={15} />요청 로그</button>
        <button type="button" className={`chip ${tab === "audit" ? "active" : ""}`} onClick={() => setTab("audit")}><ShieldCheck size={15} />감사 로그</button>
      </div>
      <div className="toolbar">
        <SearchInput value={q} onChange={setQ} placeholder={tab === "requests" ? "경로, 라우트, 클라이언트, 요청 추적 ID 검색" : "행위자, 동작, 대상 검색"} />
        {tab === "requests" && <>
          <div style={{ width: 130 }}><Select value={method} onChange={setMethod} ariaLabel="메서드" options={[{ value: "", label: "모든 메서드" }, ...["GET", "POST", "PUT", "PATCH", "DELETE"].map((m) => ({ value: m, label: m }))]} /></div>
          <div style={{ width: 140 }}><Select value={statusGroup} onChange={setStatusGroup} ariaLabel="상태" options={[{ value: "", label: "모든 상태" }, { value: "2xx", label: "2xx 성공" }, { value: "4xx", label: "4xx 클라이언트 오류" }, { value: "5xx", label: "5xx 서버 오류" }]} /></div>
          <div style={{ width: 150 }}><Select value={transport} onChange={setTransport} ariaLabel="전송 방식" options={[{ value: "", label: "모든 전송" }, { value: "general", label: "일반" }, { value: "multipart", label: "업로드" }, { value: "download", label: "다운로드" }]} /></div>
          <div style={{ width: 140 }}><Select value={encrypted} onChange={setEncrypted} ariaLabel="암호화" options={[{ value: "", label: "암호화 전체" }, { value: "true", label: "암호화됨" }, { value: "false", label: "평문" }]} /></div>
        </>}
      </div>
      <div className="card">
        {loading ? <LoadingState /> : error ? <ErrorState message={error} onRetry={load} /> :
          tab === "requests" ? (items.length === 0 ? <EmptyState message="조건에 맞는 로그가 없습니다." /> : (
            <>
              <div className="table-wrap"><table className="tbl">
                <thead><tr><th>시각</th><th>요청</th><th>클라이언트</th><th>상태</th><th>소요</th><th>전송·암호화</th><th style={{ textAlign: "right" }}>작업</th></tr></thead>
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
                    <td><div className="row-actions"><button type="button" className="btn btn-sm" onClick={() => openDetail(l)}><Eye size={14} />상세</button></div></td>
                  </tr>
                ))}</tbody></table></div>
              <Pagination page={page} pageSize={25} total={total} onPage={setPage} />
            </>
          )) : (audit.length === 0 ? <EmptyState message="감사 로그가 없습니다." /> : (
            <>
              <div className="table-wrap"><table className="tbl">
                <thead><tr><th>시각</th><th>행위자</th><th>동작</th><th>대상</th><th>상세</th></tr></thead>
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
        <Modal wide title="요청 로그 상세" onClose={() => setDetail(null)} footer={<button type="button" className="btn" onClick={() => setDetail(null)}><X size={15} />닫기</button>}>
          {detailLoading && <div className="muted small" style={{ marginBottom: 10 }}>상세를 불러오는 중…</div>}
          <dl className="kv">
            <dt>요청 추적 ID</dt><dd className="mono">{detail.requestId || String(pick(detail, ["request_id"], "-"))}</dd>
            <dt>시각</dt><dd>{fmtDate(detail.createdAt || detail.timestamp)}</dd>
            <dt>요청</dt><dd><span className="method">{detail.method || "-"}</span> <span className="mono">{detail.path || "-"}</span></dd>
            <dt>라우트</dt><dd className="mono">{detail.routeSlug || detail.route || "-"}</dd>
            <dt>클라이언트</dt><dd>{detail.clientName || "-"} {detail.clientApp ? `(${detail.clientApp} ${detail.clientAppVersion || ""})` : ""}</dd>
            <dt>기기·OS</dt><dd>{[detail.clientOs, detail.clientOsVersion, detail.clientDevice].filter(Boolean).join(" · ") || "-"}</dd>
            <dt>상태 코드</dt><dd><StatusBadge status={detail.statusCode ?? detail.status} /></dd>
            <dt>소요 시간</dt><dd>{fmtMs(detail.durationMs)}</dd>
            <dt>전송 방식</dt><dd>{detail.transferType || detail.transport || "general"}</dd>
            <dt>본문 암호화</dt><dd>{detail.encrypted ? `예 (AES-256-GCM · ${encVersionLabel(lang, detail.encryptionVersion)})` : "아니요"}</dd>
            <dt>응답 캐시</dt><dd>{detail.cacheHit === true ? t(lang, "cacheHit") : detail.cacheHit === false ? t(lang, "cacheMiss") : "-"}</dd>
            <dt>오류</dt><dd>{detail.error ? String(detail.error) : "-"}</dd>
          </dl>
          <h3 style={{ margin: "18px 0 8px", fontSize: 13 }}>원본 레코드</h3>
          <pre className="code">{JSON.stringify(detail, null, 2)}</pre>
        </Modal>
      )}
    </div>
  );
}
