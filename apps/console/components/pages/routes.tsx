"use client";
import { useCallback, useEffect, useState } from "react";
import { Activity, ArrowDown, ArrowUp, Check, HeartPulse, Pencil, Plus, Power, RefreshCw, Trash2, X } from "lucide-react";
import { del, get, post, put, qs } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { fmtDate, fmtMs, pick } from "@/lib/format";
import { ConfirmModal, EmptyState, ErrorState, LoadingState, Modal, Pagination, SearchInput, Select, Toggle, useDebounced, useToast } from "@/components/ui";
import { healthBadge } from "./dashboard";
import type { Page, RouteItem } from "@/lib/types";

const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"];
type Form = Omit<RouteItem, "id" | "createdAt" | "updatedAt" | "headers" | "tags"> & { headersText: string; tagsText: string };
const emptyForm = (): Form => ({ slug: "", name: "", description: "", upstreamUrl: "", upstreamPath: "", methods: ["GET", "POST", "PUT", "DELETE"], authRequired: true, sessionRequired: false, requireEncryption: false, rateLimitPerMinute: 0, timeoutMs: 30000, retryCount: 0, stripPrefix: true, enabled: true, healthPath: "/health", headersText: "{}", tagsText: "" });

export default function RoutesPage() {
  const { can } = useAuth();
  const toast = useToast();
  const manage = can("routes:manage");
  const [items, setItems] = useState<RouteItem[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [q, setQ] = useState(""); const dq = useDebounced(q);
  const [enabledFilter, setEnabledFilter] = useState("");
  const [sort, setSort] = useState("createdAt"); const [order, setOrder] = useState<"asc" | "desc">("desc");
  const [loading, setLoading] = useState(true); const [error, setError] = useState("");
  const [editing, setEditing] = useState<RouteItem | null | undefined>(undefined);
  const [form, setForm] = useState<Form>(emptyForm());
  const [busy, setBusy] = useState(false); const [formError, setFormError] = useState("");
  const [deleting, setDeleting] = useState<RouteItem | null>(null);
  const [health, setHealth] = useState<Record<string, string>>({});
  const [checking, setChecking] = useState<string>("");

  const load = useCallback(async () => {
    setLoading(true); setError("");
    try {
      const res = await get<Page<RouteItem>>(`/api/routes${qs({ q: dq, page, pageSize: 20, sort, order, enabled: enabledFilter || undefined })}`);
      setItems(res.items || []); setTotal(res.total ?? (res.items || []).length);
    } catch (e) { setError(e instanceof Error ? e.message : "불러오지 못했습니다."); }
    finally { setLoading(false); }
  }, [dq, page, sort, order, enabledFilter]);
  useEffect(() => { void load(); }, [load]);
  useEffect(() => { setPage(1); }, [dq, enabledFilter]);

  const openCreate = () => { setForm(emptyForm()); setFormError(""); setEditing(null); };
  const openEdit = (r: RouteItem) => {
    setForm({ ...r, description: r.description || "", upstreamPath: r.upstreamPath || "", healthPath: r.healthPath || "", headersText: JSON.stringify(r.headers || {}, null, 2), tagsText: (r.tags || []).join(", ") });
    setFormError(""); setEditing(r);
  };
  const save = async () => {
    let headers: Record<string, string>;
    try { headers = JSON.parse(form.headersText || "{}") as Record<string, string>; if (typeof headers !== "object" || Array.isArray(headers)) throw new Error(); }
    catch { setFormError("추가 헤더는 JSON 객체 형식이어야 합니다. 예: {\"x-tenant\": \"a\"}"); return; }
    if (!form.slug.trim() || !form.name.trim() || !form.upstreamUrl.trim()) { setFormError("슬러그, 이름, 업스트림 URL은 필수입니다."); return; }
    if (form.methods.length === 0) { setFormError("허용 메서드를 하나 이상 선택해 주세요."); return; }
    const { headersText, tagsText, ...rest } = form;
    void headersText;
    const payload = { ...rest, slug: form.slug.trim(), tags: tagsText.split(",").map((s) => s.trim()).filter(Boolean), headers };
    setBusy(true); setFormError("");
    try {
      if (editing) { await put(`/api/routes/${editing.id}`, payload); toast("라우트를 수정했습니다."); }
      else { await post("/api/routes", payload); toast("라우트를 등록했습니다."); }
      setEditing(undefined); await load();
    } catch (e) { setFormError(e instanceof Error ? e.message : "저장에 실패했습니다."); }
    finally { setBusy(false); }
  };
  const toggleRoute = async (r: RouteItem) => {
    try { await post(`/api/routes/${r.id}/toggle`, { enabled: !r.enabled }); toast(r.enabled ? "라우트를 비활성화했습니다." : "라우트를 활성화했습니다."); await load(); }
    catch (e) { toast(e instanceof Error ? e.message : "변경에 실패했습니다.", "error"); }
  };
  const healthCheck = async (r: RouteItem) => {
    setChecking(r.id);
    try {
      const res = await post<Record<string, unknown>>(`/api/routes/${r.id}/health-check`);
      const ok = pick(res, ["ok", "healthy", "success"]);
      const status = pick(res, ["statusCode", "status"]);
      const ms = pick(res, ["durationMs", "latencyMs", "responseTimeMs"]);
      const msg = pick(res, ["message", "error"]);
      const text = `${ok === true || (typeof status === "number" && status < 400) ? "정상" : "실패"}${status !== undefined ? ` · HTTP ${status}` : ""}${ms !== undefined ? ` · ${fmtMs(ms)}` : ""}${msg ? ` · ${msg}` : ""}`;
      setHealth((p) => ({ ...p, [r.id]: text }));
      toast(`헬스 체크: ${text}`, text.startsWith("정상") ? "success" : "error");
    } catch (e) { const m = e instanceof Error ? e.message : "헬스 체크에 실패했습니다."; setHealth((p) => ({ ...p, [r.id]: `실패 · ${m}` })); toast(m, "error"); }
    finally { setChecking(""); }
  };
  const sortBy = (key: string) => { if (sort === key) setOrder(order === "asc" ? "desc" : "asc"); else { setSort(key); setOrder("asc"); } };
  const sortIcon = (key: string) => sort === key ? (order === "asc" ? <ArrowUp size={12} /> : <ArrowDown size={12} />) : null;
  const num = (label: string, key: "rateLimitPerMinute" | "timeoutMs" | "retryCount", hint: string) => (
    <div className="field"><label>{label} <span className="hint">{hint}</span></label>
      <input type="number" className="input" value={form[key]} min={0} onChange={(e) => setForm({ ...form, [key]: Number(e.target.value) })} /></div>
  );

  return (
    <div>
      <div className="page-head">
        <div><h1>라우트</h1><div className="desc">/gw/&#123;슬러그&#125; 호출을 업스트림 서비스로 중계하는 규칙입니다.</div></div>
        <span className="spacer" />
        <button type="button" className="btn" onClick={load}><RefreshCw size={15} />새로고침</button>
        {manage && <button type="button" className="btn btn-primary" onClick={openCreate}><Plus size={15} />라우트 등록</button>}
      </div>
      <div className="toolbar">
        <SearchInput value={q} onChange={setQ} placeholder="이름, 슬러그, 업스트림 URL 검색" />
        <div style={{ width: 160 }}><Select value={enabledFilter} onChange={setEnabledFilter} ariaLabel="활성 여부" options={[{ value: "", label: "전체 상태" }, { value: "true", label: "활성" }, { value: "false", label: "비활성" }]} /></div>
      </div>
      <div className="card">
        {loading ? <LoadingState /> : error ? <ErrorState message={error} onRetry={load} /> : items.length === 0 ? <EmptyState message="조건에 맞는 라우트가 없습니다." /> : (
          <>
            <div className="table-wrap"><table className="tbl">
              <thead><tr>
                <th className="sortable" onClick={() => sortBy("name")}>라우트 {sortIcon("name")}</th>
                <th>업스트림</th><th>정책</th><th>헬스·서킷</th>
                <th className="sortable" onClick={() => sortBy("createdAt")}>등록일 {sortIcon("createdAt")}</th>
                <th style={{ textAlign: "right" }}>작업</th>
              </tr></thead>
              <tbody>{items.map((r) => (
                <tr key={r.id}>
                  <td><div style={{ fontWeight: 600 }}>{r.name} <span className={`badge ${r.enabled ? "green" : "red"}`}>{r.enabled ? "활성" : "비활성"}</span></div>
                    <div className="mono muted">/gw/{r.slug}</div>
                    <div style={{ display: "flex", gap: 4, marginTop: 5, flexWrap: "wrap" }}>{(r.methods || []).map((m) => <span key={m} className="method">{m}</span>)}{(r.tags || []).map((tg) => <span key={tg} className="badge accent">{tg}</span>)}</div></td>
                  <td className="mono">{r.upstreamUrl}{r.upstreamPath || ""}</td>
                  <td><div style={{ display: "flex", gap: 5, flexWrap: "wrap" }}>
                    {r.authRequired && <span className="badge blue">API 키</span>}
                    {r.sessionRequired && <span className="badge blue">세션</span>}
                    {r.requireEncryption && <span className="badge yellow">암호화 필수</span>}
                    {r.rateLimitPerMinute > 0 && <span className="badge">분당 {r.rateLimitPerMinute}회</span>}
                    {!r.authRequired && !r.sessionRequired && !r.requireEncryption && <span className="muted small">공개</span>}
                  </div></td>
                  <td>{healthBadge(r as unknown as Record<string, unknown>)}
                    {health[r.id] && <div className="small" style={{ marginTop: 5, color: health[r.id].startsWith("정상") ? "var(--green)" : "var(--red)" }}>{health[r.id]}</div>}</td>
                  <td className="small muted" style={{ whiteSpace: "nowrap" }}>{fmtDate(r.createdAt)}</td>
                  <td><div className="row-actions">
                    <button type="button" className="btn btn-sm" disabled={checking === r.id} onClick={() => healthCheck(r)}><HeartPulse size={14} />{checking === r.id ? "확인 중…" : "헬스 체크"}</button>
                    {manage && <>
                      <button type="button" className="btn btn-sm" onClick={() => toggleRoute(r)}><Power size={14} />{r.enabled ? "끄기" : "켜기"}</button>
                      <button type="button" className="btn btn-sm" onClick={() => openEdit(r)}><Pencil size={14} />수정</button>
                      <button type="button" className="btn btn-sm btn-danger" onClick={() => setDeleting(r)}><Trash2 size={14} />삭제</button>
                    </>}
                  </div></td>
                </tr>
              ))}</tbody></table></div>
            <Pagination page={page} pageSize={20} total={total} onPage={setPage} />
          </>
        )}
      </div>

      {editing !== undefined && (
        <Modal wide title={editing ? `라우트 수정 — ${editing.name}` : "라우트 등록"} onClose={() => setEditing(undefined)} footer={<>
          <button type="button" className="btn" onClick={() => setEditing(undefined)} disabled={busy}><X size={15} />취소</button>
          <button type="button" className="btn btn-primary" onClick={save} disabled={busy}><Check size={15} />{busy ? "저장 중…" : "저장"}</button>
        </>}>
          {formError && <div className="alert error">{formError}</div>}
          <div className="form-grid">
            <div className="field"><label>슬러그 <span className="hint">/gw/ 뒤 경로</span></label><input className="input mono" value={form.slug} placeholder="sample" onChange={(e) => setForm({ ...form, slug: e.target.value })} /></div>
            <div className="field"><label>이름</label><input className="input" value={form.name} placeholder="샘플 서비스" onChange={(e) => setForm({ ...form, name: e.target.value })} /></div>
            <div className="field span2"><label>설명</label><input className="input" value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} /></div>
            <div className="field"><label>업스트림 URL</label><input className="input mono" value={form.upstreamUrl} placeholder="http://localhost:8281" onChange={(e) => setForm({ ...form, upstreamUrl: e.target.value })} /></div>
            <div className="field"><label>업스트림 경로 <span className="hint">앞에 붙는 경로</span></label><input className="input mono" value={form.upstreamPath} placeholder="/api" onChange={(e) => setForm({ ...form, upstreamPath: e.target.value })} /></div>
            <div className="field"><label>헬스 체크 경로</label><input className="input mono" value={form.healthPath} placeholder="/health" onChange={(e) => setForm({ ...form, healthPath: e.target.value })} /></div>
            <div className="field"><label>태그 <span className="hint">쉼표 구분</span></label><input className="input" value={form.tagsText} placeholder="demo, public" onChange={(e) => setForm({ ...form, tagsText: e.target.value })} /></div>
            {num("속도 제한", "rateLimitPerMinute", "분당 횟수, 0=기본값")}
            {num("타임아웃", "timeoutMs", "밀리초")}
            {num("재시도 횟수", "retryCount", "실패 시")}
          </div>
          <div className="field"><label>허용 메서드</label>
            <div style={{ display: "flex", gap: 14, flexWrap: "wrap" }}>
              {METHODS.map((m) => (
                <label key={m} className="check"><input type="checkbox" checked={form.methods.includes(m)}
                  onChange={(e) => setForm({ ...form, methods: e.target.checked ? [...form.methods, m] : form.methods.filter((x) => x !== m) })} /><span className="method">{m}</span></label>
              ))}
            </div></div>
          <div className="grid-2">
            <div>
              <Toggle label="활성" desc="끄면 이 라우트 호출이 거부됩니다" checked={form.enabled} onChange={(v) => setForm({ ...form, enabled: v })} />
              <Toggle label="API 키 인증 필수" desc="x-api-key 헤더 검사" checked={form.authRequired} onChange={(v) => setForm({ ...form, authRequired: v })} />
              <Toggle label="세션 토큰 필수" desc="x-session-token 검사" checked={form.sessionRequired} onChange={(v) => setForm({ ...form, sessionRequired: v })} />
            </div>
            <div>
              <Toggle label="본문 암호화 필수" desc="평문 본문 거부 (AES-256-GCM)" checked={form.requireEncryption} onChange={(v) => setForm({ ...form, requireEncryption: v })} />
              <Toggle label="접두사 제거" desc="/gw/슬러그를 떼고 전달" checked={form.stripPrefix} onChange={(v) => setForm({ ...form, stripPrefix: v })} />
            </div>
          </div>
          <div className="field"><label>추가 헤더 <span className="hint">업스트림에 붙이는 JSON 객체</span></label>
            <textarea className="textarea mono" value={form.headersText} onChange={(e) => setForm({ ...form, headersText: e.target.value })} /></div>
          <div className="alert info"><Activity size={16} /><span>저장하면 즉시 게이트웨이에 반영됩니다. 호출 주소는 <span className="mono">/gw/{form.slug || "슬러그"}/…</span> 입니다.</span></div>
        </Modal>
      )}
      {deleting && (
        <ConfirmModal title="라우트 삭제" danger busy={busy}
          message={`'${deleting.name}' (/gw/${deleting.slug}) 라우트를 삭제하시겠습니까? 이 경로 호출은 더 이상 중계되지 않습니다.`}
          onClose={() => setDeleting(null)}
          onConfirm={async () => { setBusy(true); try { await del(`/api/routes/${deleting.id}`); toast("라우트를 삭제했습니다."); setDeleting(null); await load(); } catch (e) { toast(e instanceof Error ? e.message : "삭제에 실패했습니다.", "error"); } finally { setBusy(false); } }} />
      )}
    </div>
  );
}
