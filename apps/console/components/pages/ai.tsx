"use client";
import { useCallback, useEffect, useState } from "react";
import { Bot, Check, Play, RefreshCw, Sparkles, TriangleAlert, X } from "lucide-react";
import { get, post, qs } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { fmtDate, pick } from "@/lib/format";
import { L } from "@/lib/i18n";
import { ConfirmModal, EmptyState, ErrorState, LoadingState, Pagination, useToast } from "@/components/ui";
import type { Page, Suggestion } from "@/lib/types";

export default function AiPage() {
  const { can, lang } = useAuth(); const toast = useToast(); const manage = can("ai:manage");
  const [status, setStatus] = useState<Record<string, unknown> | null>(null);
  const [statusError, setStatusError] = useState("");
  const [items, setItems] = useState<Suggestion[]>([]); const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1); const [filter, setFilter] = useState("pending");
  const [loading, setLoading] = useState(true); const [error, setError] = useState("");
  const [analyzing, setAnalyzing] = useState(false);
  const [acting, setActing] = useState<{ item: Suggestion; action: "approve" | "reject" } | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    setLoading(true); setError("");
    try {
      const res = await get<Page<Suggestion>>(`/api/ai/suggestions${qs({ page, pageSize: 20, status: filter || undefined })}`);
      setItems(res.items || []); setTotal(res.total ?? (res.items || []).length);
    } catch (e) { setError(e instanceof Error ? e.message : "불러오지 못했습니다."); }
    finally { setLoading(false); }
  }, [page, filter]);
  useEffect(() => { void load(); }, [load]);
  useEffect(() => { setPage(1); }, [filter]);
  useEffect(() => {
    get<Record<string, unknown>>("/api/ai/status").then((s) => { setStatus(s); setStatusError(""); })
      .catch((e) => setStatusError(e instanceof Error ? e.message : "AI 상태를 불러오지 못했습니다."));
  }, []);

  const analyze = async () => {
    setAnalyzing(true);
    try {
      const res = await post<Record<string, unknown>>("/api/ai/analyze", {});
      const createdRaw = pick(res, ["created", "suggestionsCreated", "count"]);
      const created = Array.isArray(createdRaw) ? createdRaw.length : typeof createdRaw === "number" ? createdRaw : undefined;
      toast(created !== undefined ? L(lang, `분석 완료 — 새 제안 ${created}건이 생성됐습니다.`, `Analysis done — ${created} new suggestions.`) : L(lang, "분석을 완료했습니다.", "Analysis complete."));
      setFilter("pending"); setPage(1); await load();
    } catch (e) { toast(e instanceof Error ? e.message : "분석에 실패했습니다.", "error"); }
    finally { setAnalyzing(false); }
  };
  const act = async () => {
    if (!acting) return;
    setBusy(true);
    try {
      await post(`/api/ai/suggestions/${acting.item.id}/${acting.action}`, {});
      toast(acting.action === "approve" ? L(lang, "제안을 승인해 반영했습니다.", "Suggestion approved and applied.") : L(lang, "제안을 거부했습니다.", "Suggestion rejected."));
      setActing(null); await load();
    } catch (e) { toast(e instanceof Error ? e.message : "처리에 실패했습니다.", "error"); }
    finally { setBusy(false); }
  };

  const connected = status ? Boolean(pick(status, ["connected", "externalConnected", "configured"])) : false;
  const enabled = status ? pick(status, ["enabled"]) !== false : true;
  const severityBadge = (s?: string) => {
    const v = (s || "").toLowerCase();
    return <span className={`badge ${v === "high" || v === "critical" ? "red" : v === "medium" ? "yellow" : "blue"}`}>{s || "info"}</span>;
  };
  const statusBadge = (s: string) => <span className={`badge ${s === "approved" ? "green" : s === "rejected" ? "red" : "yellow"}`}>{s === "pending" ? L(lang, "검토 대기", "Pending") : s === "approved" ? L(lang, "승인됨", "Approved") : s === "rejected" ? L(lang, "거부됨", "Rejected") : s}</span>;

  return (
    <div>
      <div className="page-head">
        <div><h1>{L(lang, "AI 인사이트", "AI Insights")}</h1><div className="desc">{L(lang, "요청 로그를 분석해 라우트·제한값 개선 제안을 만듭니다. 제안은 승인 전에는 자동 반영되지 않습니다.", "Analyzes request logs into route and limit improvement suggestions. Nothing applies before approval.")}</div></div>
        <span className="spacer" />
        <button type="button" className="btn" onClick={load}><RefreshCw size={15} />{L(lang, "새로고침", "Refresh")}</button>
        {manage && <button type="button" className="btn btn-primary" disabled={analyzing} onClick={analyze}><Play size={15} />{analyzing ? L(lang, "분석 중…", "Analyzing…") : L(lang, "지금 분석 실행", "Run analysis now")}</button>}
      </div>

      {statusError ? <div className="alert error"><TriangleAlert size={16} /><span>{L(lang, "AI 상태 확인 실패", "AI status check failed")}: {statusError}</span></div> : status && (
        <div className={`alert ${connected && enabled ? "info" : "warn"}`}>
          <Bot size={16} />
          <span>
            {!enabled ? L(lang, "AI 인사이트가 설정에서 꺼져 있습니다. 설정 화면에서 ai.enabled를 켜 주세요.", "AI Insights is off in settings. Enable ai.enabled on the Settings page.")
              : connected ? L(lang, `외부 AI가 연결돼 있습니다${pick(status, ["model"]) ? ` (모델: ${String(pick(status, ["model"]))})` : ""}. 분석 결과는 제안으로만 생성되고 승인해야 반영됩니다.`, `External AI connected${pick(status, ["model"]) ? ` (model: ${String(pick(status, ["model"]))})` : ""}. Results are suggestions only and apply on approval.`)
              : L(lang, "외부 AI가 연결되지 않았습니다. 지금은 규칙 기반 분석(오류율·지연·미사용 라우트 등)만 동작합니다. AI_BASE_URL / AI_API_KEY / AI_MODEL 환경 변수를 설정하면 외부 AI 분석이 활성화됩니다.", "No external AI connected. Rule-based analysis only (error rate, latency, unused routes). Set AI_BASE_URL / AI_API_KEY / AI_MODEL to enable external AI.")}
          </span>
        </div>
      )}

      <div className="chips" style={{ marginBottom: 14 }}>
        {[{ v: "pending", label: L(lang, "검토 대기", "Pending") }, { v: "approved", label: L(lang, "승인됨", "Approved") }, { v: "rejected", label: L(lang, "거부됨", "Rejected") }, { v: "", label: L(lang, "전체", "All") }].map((f) => (
          <button key={f.v || "all"} type="button" className={`chip ${filter === f.v ? "active" : ""}`} onClick={() => setFilter(f.v)}><Sparkles size={14} />{f.label}</button>
        ))}
      </div>
      <div className="card">
        {loading ? <LoadingState /> : error ? <ErrorState message={error} onRetry={load} /> : items.length === 0 ? (
          <EmptyState message={filter === "pending" ? L(lang, "검토 대기 중인 제안이 없습니다. 분석을 실행해 보세요.", "No pending suggestions. Run an analysis.") : L(lang, "해당 상태의 제안이 없습니다.", "No suggestions in this state.")} />
        ) : (
          <>
            <div className="table-wrap"><table className="tbl tbl-ai">
              <thead><tr><th>{L(lang, "제안", "Suggestion")}</th><th>{L(lang, "심각도", "Severity")}</th><th>{L(lang, "상태", "Status")}</th><th>{L(lang, "생성일", "Created")}</th><th style={{ textAlign: "right" }}>{L(lang, "작업", "Actions")}</th></tr></thead>
              <tbody>{items.map((s) => (
                <tr key={s.id}>
                  <td style={{ maxWidth: 560 }}><div style={{ fontWeight: 600 }}>{s.title}</div>
                    {s.description && <div className="small muted" style={{ marginTop: 3 }}>{s.description}</div>}
                    {s.type && <span className="badge mono" style={{ marginTop: 6 }}>{s.type}</span>}
                    {s.payload !== undefined && s.payload !== null && <pre className="code" style={{ marginTop: 8, maxHeight: 140 }}>{JSON.stringify(s.payload, null, 2)}</pre>}</td>
                  <td>{severityBadge(s.severity)}</td>
                  <td>{statusBadge(s.status)}</td>
                  <td className="small muted" style={{ whiteSpace: "nowrap" }}>{fmtDate(s.createdAt)}</td>
                  <td><div className="row-actions">{manage && s.status === "pending" && <>
                    <button type="button" className="btn btn-sm btn-primary" onClick={() => setActing({ item: s, action: "approve" })}><Check size={14} />{L(lang, "승인·반영", "Approve & apply")}</button>
                    <button type="button" className="btn btn-sm btn-danger" onClick={() => setActing({ item: s, action: "reject" })}><X size={14} />{L(lang, "거부", "Reject")}</button>
                  </>}</div></td>
                </tr>
              ))}</tbody></table></div>
            <Pagination page={page} pageSize={20} total={total} onPage={setPage} />
          </>
        )}
      </div>
      {acting && (
        <ConfirmModal title={acting.action === "approve" ? L(lang, "제안 승인", "Approve suggestion") : L(lang, "제안 거부", "Reject suggestion")} danger={acting.action === "reject"} busy={busy}
          confirmLabel={acting.action === "approve" ? L(lang, "승인하고 반영", "Approve and apply") : L(lang, "거부", "Reject")}
          message={acting.action === "approve"
            ? `'${acting.item.title}' 제안을 승인해 게이트웨이 설정에 실제로 반영하시겠습니까?`
            : `'${acting.item.title}' 제안을 거부하시겠습니까? 반영되지 않습니다.`}
          onClose={() => setActing(null)} onConfirm={act} />
      )}
    </div>
  );
}
