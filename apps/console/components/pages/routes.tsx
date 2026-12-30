"use client";
import { useCallback, useEffect, useState } from "react";
import { Activity, ArrowDown, ArrowUp, Check, Gauge, HeartPulse, Lock, LockOpen, Pencil, Plus, Power, RefreshCw, Server, ShieldCheck, Trash2, X, Zap } from "lucide-react";
import { del, get, post, put, qs } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { fmtDate, fmtMs, pick } from "@/lib/format";
import { L, t, tf } from "@/lib/i18n";
import { ConfirmModal, EmptyState, ErrorState, LoadingState, Modal, OptionCards, Pagination, SearchInput, Select, Toggle, useDebounced, useToast } from "@/components/ui";
import { healthBadge } from "./dashboard";
import type { EncryptionMode, Page, RouteItem, Upstream } from "@/lib/types";

const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"];
type Form = Omit<RouteItem, "id" | "createdAt" | "updatedAt" | "headers" | "tags" | "upstreams" | "encryptionMode" | "cacheTtlSeconds" | "compressResponse"> & {
  headersText: string; tagsText: string;
  encryptionMode: EncryptionMode; upstreams: Upstream[]; cacheTtlSeconds: number; compressResponse: boolean;
};
const emptyForm = (): Form => ({
  slug: "", name: "", description: "", upstreamUrl: "", upstreamPath: "",
  methods: ["GET", "POST", "PUT", "DELETE"], authRequired: true, sessionRequired: false,
  requireEncryption: false, encryptionMode: "off",
  upstreams: [{ url: "", weight: 1, enabled: true }],
  cacheTtlSeconds: 0, compressResponse: true,
  rateLimitPerMinute: 0, timeoutMs: 30000, retryCount: 0, stripPrefix: true, enabled: true,
  healthPath: "/health", headersText: "{}", tagsText: "",
});

/** 서버 응답에서 암호화 모드를 확정합니다(구버전 requireEncryption 폴백 포함). */
export function routeEncryptionMode(r: RouteItem): EncryptionMode {
  if (r.encryptionMode === "optional" || r.encryptionMode === "required" || r.encryptionMode === "off") return r.encryptionMode;
  return r.requireEncryption ? "required" : "off";
}

export default function RoutesPage() {
  const { can, lang } = useAuth();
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
    const upstreams: Upstream[] = (r.upstreams && r.upstreams.length > 0)
      ? r.upstreams.map((u) => ({ url: u.url || "", weight: u.weight ?? 1, enabled: u.enabled !== false }))
      : [{ url: r.upstreamUrl || "", weight: 1, enabled: true }];
    setForm({
      ...r, description: r.description || "", upstreamPath: r.upstreamPath || "", healthPath: r.healthPath || "",
      encryptionMode: routeEncryptionMode(r), upstreams,
      cacheTtlSeconds: r.cacheTtlSeconds ?? 0, compressResponse: Boolean(r.compressResponse),
      headersText: JSON.stringify(r.headers || {}, null, 2), tagsText: (r.tags || []).join(", "),
    });
    setFormError(""); setEditing(r);
  };
  const setUpstream = (i: number, patch: Partial<Upstream>) =>
    setForm((f) => ({ ...f, upstreams: f.upstreams.map((u, j) => (j === i ? { ...u, ...patch } : u)) }));

  const save = async () => {
    let headers: Record<string, string>;
    try { headers = JSON.parse(form.headersText || "{}") as Record<string, string>; if (typeof headers !== "object" || Array.isArray(headers)) throw new Error(); }
    catch { setFormError("추가 헤더는 JSON 객체 형식이어야 합니다. 예: {\"x-tenant\": \"a\"}"); return; }
    const upstreams = form.upstreams
      .map((u) => ({ url: u.url.trim(), weight: Math.max(1, Math.floor(Number(u.weight) || 1)), enabled: u.enabled }))
      .filter((u) => u.url);
    if (!form.slug.trim() || !form.name.trim()) { setFormError("슬러그와 이름은 필수입니다."); return; }
    if (upstreams.length === 0) { setFormError("업스트림 URL을 하나 이상 입력해 주세요."); return; }
    if (!upstreams.some((u) => u.enabled)) { setFormError("활성 업스트림이 하나 이상 있어야 합니다."); return; }
    for (const u of upstreams) {
      try { const parsed = new URL(u.url); if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new Error(); }
      catch { setFormError(`업스트림 URL 형식이 올바르지 않습니다: ${u.url}`); return; }
    }
    if (form.methods.length === 0) { setFormError("허용 메서드를 하나 이상 선택해 주세요."); return; }
    if (form.cacheTtlSeconds < 0 || form.cacheTtlSeconds > 86400) { setFormError("캐시 TTL은 0~86400초(최대 1일) 사이여야 합니다."); return; }
    const { headersText, tagsText, ...rest } = form;
    void headersText;
    const payload = {
      ...rest,
      slug: form.slug.trim(),
      // 구버전 호환: 대표 업스트림과 requireEncryption을 함께 보냅니다.
      upstreamUrl: (upstreams.find((u) => u.enabled) ?? upstreams[0]).url,
      upstreams,
      requireEncryption: form.encryptionMode === "required",
      cacheTtlSeconds: Math.max(0, Math.floor(Number(form.cacheTtlSeconds) || 0)),
      tags: tagsText.split(",").map((s) => s.trim()).filter(Boolean),
      headers,
    };
    setBusy(true); setFormError("");
    try {
      if (editing) { await put(`/api/routes/${editing.id}`, payload); toast(L(lang, "라우트를 수정했습니다.", "Route updated.")); }
      else { await post("/api/routes", payload); toast(L(lang, "라우트를 등록했습니다.", "Route created.")); }
      setEditing(undefined); await load();
    } catch (e) { setFormError(e instanceof Error ? e.message : "저장에 실패했습니다."); }
    finally { setBusy(false); }
  };
  const toggleRoute = async (r: RouteItem) => {
    try { await post(`/api/routes/${r.id}/toggle`, { enabled: !r.enabled }); toast(r.enabled ? L(lang, "라우트를 비활성화했습니다.", "Route disabled.") : L(lang, "라우트를 활성화했습니다.", "Route enabled.")); await load(); }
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
      setHealth((p) => ({ ...p, [r.id]: text })); void load();
      toast(`헬스 체크: ${text}`, text.startsWith("정상") ? "success" : "error");
    } catch (e) { const m = e instanceof Error ? e.message : "헬스 체크에 실패했습니다."; setHealth((p) => ({ ...p, [r.id]: `실패 · ${m}` })); toast(m, "error"); }
    finally { setChecking(""); }
  };
  const sortBy = (key: string) => { if (sort === key) setOrder(order === "asc" ? "desc" : "asc"); else { setSort(key); setOrder("asc"); } };
  const sortIcon = (key: string) => sort === key ? (order === "asc" ? <ArrowUp size={12} /> : <ArrowDown size={12} />) : null;
  const num = (label: string, key: "rateLimitPerMinute" | "timeoutMs" | "retryCount" | "cacheTtlSeconds", hint: string) => (
    <div className="field"><label>{label} <span className="hint">{hint}</span></label>
      <input type="number" className="input" value={form[key]} min={0} onChange={(e) => setForm({ ...form, [key]: Number(e.target.value) })} /></div>
  );

  return (
    <div>
      <div className="page-head">
        <div><h1>{L(lang, "라우트", "Routes")}</h1><div className="desc">{L(lang, "/gw/{슬러그} 호출을 업스트림 서비스로 중계하는 규칙입니다. 전송 보호는 기본 TLS이며, 본문 암호화는 라우트별로 선택합니다.", "Rules that proxy /gw/{slug} calls to upstream services. TLS protects transport by default; body encryption is per-route.")}</div></div>
        <span className="spacer" />
        <button type="button" className="btn" onClick={load}><RefreshCw size={15} />{L(lang, "새로고침", "Refresh")}</button>
        {manage && <button type="button" className="btn btn-primary" onClick={openCreate}><Plus size={15} />{L(lang, "라우트 등록", "New route")}</button>}
      </div>
      <div className="toolbar">
        <SearchInput value={q} onChange={setQ} placeholder={L(lang, "이름, 슬러그, 업스트림 URL 검색", "Search name, slug, upstream URL")} />
        <div style={{ width: 160 }}><Select value={enabledFilter} onChange={setEnabledFilter} ariaLabel={L(lang, "활성 여부", "Enabled")} options={[{ value: "", label: L(lang, "전체 상태", "All states") }, { value: "true", label: L(lang, "활성", "Enabled") }, { value: "false", label: L(lang, "비활성", "Disabled") }]} /></div>
      </div>
      <div className="card">
        {loading ? <LoadingState /> : error ? <ErrorState message={error} onRetry={load} /> : items.length === 0 ? <EmptyState message={L(lang, "조건에 맞는 라우트가 없습니다.", "No routes match the filters.")} /> : (
          <>
            <div className="table-wrap"><table className="tbl tbl-routes">
              <thead><tr>
                <th className="sortable" onClick={() => sortBy("name")}>{L(lang, "라우트", "Route")} {sortIcon("name")}</th>
                <th>{t(lang, "upstreams")}</th><th>{L(lang, "정책", "Policy")}</th><th>{L(lang, "헬스·서킷", "Health · Circuit")}</th>
                <th className="sortable" onClick={() => sortBy("createdAt")}>{L(lang, "등록일", "Created")} {sortIcon("createdAt")}</th>
                <th style={{ textAlign: "right" }}>{L(lang, "작업", "Actions")}</th>
              </tr></thead>
              <tbody>{items.map((r) => {
                const mode = routeEncryptionMode(r);
                const ups = (r.upstreams && r.upstreams.length > 0) ? r.upstreams : [{ url: r.upstreamUrl, weight: 1, enabled: true }];
                const activeUps = ups.filter((u) => u.enabled !== false);
                return (
                <tr key={r.id}>
                  <td><div style={{ fontWeight: 600 }}>{r.name} <span className={`badge ${r.enabled ? "green" : "red"}`}>{r.enabled ? L(lang, "활성", "Enabled") : L(lang, "비활성", "Disabled")}</span></div>
                    <div className="mono muted">/gw/{r.slug}</div>
                    <div style={{ display: "flex", gap: 4, marginTop: 5, flexWrap: "wrap" }}>{(r.methods || []).map((m) => <span key={m} className="method">{m}</span>)}{(r.tags || []).map((tg) => <span key={tg} className="badge accent">{tg}</span>)}</div></td>
                  <td>
                    <div className="mono">{(activeUps[0] ?? ups[0])?.url}{r.upstreamPath || ""}</div>
                    {ups.length > 1 && <div className="small muted" style={{ marginTop: 3 }}>
                      <span className="badge blue"><Server size={11} />{activeUps.length}/{ups.length} {L(lang, "활성 · 가중치 분산", "active · weighted")}</span>
                    </div>}
                  </td>
                  <td><div style={{ display: "flex", gap: 5, flexWrap: "wrap" }}>
                    {r.authRequired && <span className="badge blue">{L(lang, "API 키", "API key")}</span>}
                    {r.sessionRequired && <span className="badge blue">{L(lang, "세션", "Session")}</span>}
                    {mode === "required" && <span className="badge yellow"><Lock size={11} />{t(lang, "encBadgeRequired")}</span>}
                    {mode === "optional" && <span className="badge blue"><LockOpen size={11} />{t(lang, "encBadgeOptional")}</span>}
                    {(r.cacheTtlSeconds ?? 0) > 0 && <span className="badge green"><Zap size={11} />{tf(lang, "cacheBadge", { n: r.cacheTtlSeconds ?? 0 })}</span>}
                    {r.compressResponse && <span className="badge"><Gauge size={11} />{t(lang, "compressBadge")}</span>}
                    {r.rateLimitPerMinute > 0 && <span className="badge">{L(lang, `분당 ${r.rateLimitPerMinute}회`, `${r.rateLimitPerMinute}/min`)}</span>}
                    {!r.authRequired && !r.sessionRequired && mode === "off" && <span className="muted small">{L(lang, "공개 · TLS", "Public · TLS")}</span>}
                  </div></td>
                  <td>{healthBadge(r as unknown as Record<string, unknown>, lang)}
                    {health[r.id] && <div className="small" style={{ marginTop: 5, color: health[r.id].startsWith("정상") ? "var(--green)" : "var(--red)" }}>{health[r.id]}</div>}</td>
                  <td className="small muted" style={{ whiteSpace: "nowrap" }}>{fmtDate(r.createdAt)}</td>
                  <td><div className="row-actions">
                    <button type="button" className="btn btn-sm" disabled={checking === r.id} onClick={() => healthCheck(r)}><HeartPulse size={14} />{checking === r.id ? L(lang, "확인 중…", "Checking…") : L(lang, "헬스 체크", "Health check")}</button>
                    {manage && <>
                      <button type="button" className="btn btn-sm" onClick={() => toggleRoute(r)}><Power size={14} />{r.enabled ? L(lang, "끄기", "Disable") : L(lang, "켜기", "Enable")}</button>
                      <button type="button" className="btn btn-sm" onClick={() => openEdit(r)}><Pencil size={14} />{L(lang, "수정", "Edit")}</button>
                      <button type="button" className="btn btn-sm btn-danger" onClick={() => setDeleting(r)}><Trash2 size={14} />{L(lang, "삭제", "Delete")}</button>
                    </>}
                  </div></td>
                </tr>
                );
              })}</tbody></table></div>
            <Pagination page={page} pageSize={20} total={total} onPage={setPage} />
          </>
        )}
      </div>

      {editing !== undefined && (
        <Modal wide title={editing ? L(lang, `라우트 수정 — ${editing.name}`, `Edit route — ${editing.name}`) : L(lang, "라우트 등록", "New route")} onClose={() => setEditing(undefined)} footer={<>
          <button type="button" className="btn" onClick={() => setEditing(undefined)} disabled={busy}><X size={15} />{L(lang, "취소", "Cancel")}</button>
          <button type="button" className="btn btn-primary" onClick={save} disabled={busy}><Check size={15} />{busy ? L(lang, "저장 중…", "Saving…") : L(lang, "저장", "Save")}</button>
        </>}>
          {formError && <div className="alert error">{formError}</div>}
          <div className="form-grid">
            <div className="field"><label>{L(lang, "슬러그", "Slug")} <span className="hint">{L(lang, "/gw/ 뒤 경로", "path after /gw/")}</span></label><input className="input mono" value={form.slug} placeholder="sample" onChange={(e) => setForm({ ...form, slug: e.target.value })} /></div>
            <div className="field"><label>{L(lang, "이름", "Name")}</label><input className="input" value={form.name} placeholder={L(lang, "샘플 서비스", "Sample service")} onChange={(e) => setForm({ ...form, name: e.target.value })} /></div>
            <div className="field span2"><label>{L(lang, "설명", "Description")}</label><input className="input" value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} /></div>
            <div className="field"><label>{L(lang, "업스트림 경로", "Upstream path")} <span className="hint">{L(lang, "모든 업스트림 앞에 붙는 경로", "prepended to every upstream")}</span></label><input className="input mono" value={form.upstreamPath} placeholder="/api" onChange={(e) => setForm({ ...form, upstreamPath: e.target.value })} /></div>
            <div className="field"><label>{L(lang, "헬스 체크 경로", "Health-check path")}</label><input className="input mono" value={form.healthPath} placeholder="/health" onChange={(e) => setForm({ ...form, healthPath: e.target.value })} /></div>
            <div className="field"><label>{L(lang, "태그", "Tags")} <span className="hint">{L(lang, "쉼표 구분", "comma-separated")}</span></label><input className="input" value={form.tagsText} placeholder="demo, public" onChange={(e) => setForm({ ...form, tagsText: e.target.value })} /></div>
            {num(t(lang, "cacheTtl"), "cacheTtlSeconds", t(lang, "cacheTtlHint"))}
            {num(L(lang, "속도 제한", "Rate limit"), "rateLimitPerMinute", L(lang, "분당 횟수, 0=기본값", "per minute, 0=default"))}
            {num(L(lang, "타임아웃", "Timeout"), "timeoutMs", L(lang, "밀리초", "milliseconds"))}
            {num(L(lang, "재시도 횟수", "Retries"), "retryCount", L(lang, "실패 시", "on failure"))}
          </div>

          <div className="field">
            <label>{t(lang, "upstreams")} <span className="hint">{t(lang, "upstreamsHint")}</span></label>
            {form.upstreams.map((u, i) => (
              <div key={i} className="upstream-row">
                <input className="input mono upstream-url" value={u.url} placeholder="http://localhost:8281"
                  aria-label={`${t(lang, "upstreams")} ${i + 1} URL`} onChange={(e) => setUpstream(i, { url: e.target.value })} />
                <div className="weight-wrap">
                  <span className="hint">{t(lang, "weight")}</span>
                  <input type="number" className="input" style={{ width: 64 }} min={1} max={1000} value={u.weight}
                    aria-label={`${t(lang, "upstreams")} ${i + 1} ${t(lang, "weight")}`}
                    onChange={(e) => setUpstream(i, { weight: Number(e.target.value) })} />
                </div>
                <button type="button" className={`btn btn-sm ${u.enabled ? "" : "btn-ghost"}`}
                  aria-pressed={u.enabled} onClick={() => setUpstream(i, { enabled: !u.enabled })}>
                  <Power size={13} />{u.enabled ? t(lang, "enabled") : t(lang, "disabled")}
                </button>
                <button type="button" className="btn btn-sm btn-danger btn-icon" aria-label={`${t(lang, "upstreams")} ${i + 1} ${t(lang, "delete")}`}
                  disabled={form.upstreams.length <= 1}
                  onClick={() => setForm((f) => ({ ...f, upstreams: f.upstreams.filter((_, j) => j !== i) }))}>
                  <Trash2 size={14} />
                </button>
              </div>
            ))}
            <div>
              <button type="button" className="btn btn-sm" disabled={form.upstreams.length >= 20}
                title={form.upstreams.length >= 20 ? "업스트림은 최대 20개까지 등록할 수 있습니다" : undefined}
                onClick={() => setForm((f) => ({ ...f, upstreams: [...f.upstreams, { url: "", weight: 1, enabled: true }] }))}>
                <Plus size={14} />{t(lang, "upstreamAdd")}
              </button>
            </div>
          </div>

          <div className="field">
            <label>{t(lang, "encMode")} <span className="hint">AES-256-GCM · v2 바이너리 프레이밍</span></label>
            <OptionCards ariaLabel={t(lang, "encMode")} value={form.encryptionMode}
              onChange={(v) => setForm({ ...form, encryptionMode: v as EncryptionMode })}
              options={[
                { value: "off", label: t(lang, "encOff"), desc: t(lang, "encOffDesc"), icon: <ShieldCheck size={15} /> },
                { value: "optional", label: t(lang, "encOptional"), desc: t(lang, "encOptionalDesc"), icon: <LockOpen size={15} /> },
                { value: "required", label: t(lang, "encRequired"), desc: t(lang, "encRequiredDesc"), icon: <Lock size={15} /> },
              ]} />
          </div>

          <div className="field"><label>{L(lang, "허용 메서드", "Allowed methods")}</label>
            <div style={{ display: "flex", gap: 14, flexWrap: "wrap" }}>
              {METHODS.map((m) => (
                <label key={m} className="check"><input type="checkbox" checked={form.methods.includes(m)}
                  onChange={(e) => setForm({ ...form, methods: e.target.checked ? [...form.methods, m] : form.methods.filter((x) => x !== m) })} /><span className="method">{m}</span></label>
              ))}
            </div></div>
          <div className="grid-2">
            <div>
              <Toggle label={L(lang, "활성", "Enabled")} desc={L(lang, "끄면 이 라우트 호출이 거부됩니다", "When off, calls to this route are rejected")} checked={form.enabled} onChange={(v) => setForm({ ...form, enabled: v })} />
              <Toggle label={L(lang, "API 키 인증 필수", "Require API key")} desc={L(lang, "x-api-key 헤더 검사", "Checks the x-api-key header")} checked={form.authRequired} onChange={(v) => setForm({ ...form, authRequired: v })} />
              <Toggle label={L(lang, "세션 토큰 필수", "Require session token")} desc={L(lang, "x-session-token 검사", "Checks x-session-token")} checked={form.sessionRequired} onChange={(v) => setForm({ ...form, sessionRequired: v })} />
            </div>
            <div>
              <Toggle label={t(lang, "compress")} desc={t(lang, "compressDesc")} checked={form.compressResponse} onChange={(v) => setForm({ ...form, compressResponse: v })} />
              <Toggle label={L(lang, "접두사 제거", "Strip prefix")} desc={L(lang, "/gw/슬러그를 떼고 전달", "Forward without /gw/{slug}")} checked={form.stripPrefix} onChange={(v) => setForm({ ...form, stripPrefix: v })} />
            </div>
          </div>
          <div className="field"><label>{L(lang, "추가 헤더", "Extra headers")} <span className="hint">{L(lang, "업스트림에 붙이는 JSON 객체", "JSON object added upstream")}</span></label>
            <textarea className="textarea mono" value={form.headersText} onChange={(e) => setForm({ ...form, headersText: e.target.value })} /></div>
          <div className="alert info"><Activity size={16} /><span>{L(lang, "저장하면 즉시 게이트웨이에 반영됩니다. 호출 주소는", "Saving applies immediately. Call address:")} <span className="mono">/gw/{form.slug || L(lang, "슬러그", "slug")}/…</span>{L(lang, " 입니다.", "")}</span></div>
        </Modal>
      )}
      {deleting && (
        <ConfirmModal title={L(lang, "라우트 삭제", "Delete route")} danger busy={busy}
          message={L(lang, `'${deleting.name}' (/gw/${deleting.slug}) 라우트를 삭제하시겠습니까? 이 경로 호출은 더 이상 중계되지 않습니다.`, `Delete route '${deleting.name}' (/gw/${deleting.slug})? Calls to this path will no longer be proxied.`)}
          onClose={() => setDeleting(null)}
          onConfirm={async () => { setBusy(true); try { await del(`/api/routes/${deleting.id}`); toast(L(lang, "라우트를 삭제했습니다.", "Route deleted.")); setDeleting(null); await load(); } catch (e) { toast(e instanceof Error ? e.message : "삭제에 실패했습니다.", "error"); } finally { setBusy(false); } }} />
      )}
    </div>
  );
}
