"use client";
import { useCallback, useEffect, useState } from "react";
import { Check, Copy, Fingerprint, KeyRound, Lock, Pencil, Plus, RefreshCw, RotateCw, ShieldCheck, Trash2, X } from "lucide-react";
import { del, get, post, put, qs } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { fmtDate } from "@/lib/format";
import { L, t } from "@/lib/i18n";
import { ConfirmModal, EmptyState, ErrorState, LoadingState, Modal, Pagination, SearchInput, Select, Toggle, useDebounced, useToast } from "@/components/ui";
import type { ClientItem, Page, RouteItem } from "@/lib/types";

interface Form { name: string; appId: string; description: string; enabled: boolean; allowedRouteSlugs: string[]; rateLimitPerMinute: number; }
const emptyForm = (): Form => ({ name: "", appId: "", description: "", enabled: true, allowedRouteSlugs: [], rateLimitPerMinute: 0 });

export default function ClientsPage() {
  const { can, lang } = useAuth(); const toast = useToast(); const manage = can("clients:manage");
  const [items, setItems] = useState<ClientItem[]>([]); const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1); const [q, setQ] = useState(""); const dq = useDebounced(q);
  const [enabledFilter, setEnabledFilter] = useState("");
  const [loading, setLoading] = useState(true); const [error, setError] = useState("");
  const [routes, setRoutes] = useState<RouteItem[]>([]);
  const [editing, setEditing] = useState<ClientItem | null | undefined>(undefined);
  const [form, setForm] = useState<Form>(emptyForm()); const [busy, setBusy] = useState(false); const [formError, setFormError] = useState("");
  const [deleting, setDeleting] = useState<ClientItem | null>(null);
  const [secret, setSecret] = useState<{ title: string; value: string; note: string; meta?: string[] } | null>(null);
  const [rotating, setRotating] = useState<ClientItem | null>(null);
  const [keyBusy, setKeyBusy] = useState(false);
  const [detail, setDetail] = useState<ClientItem | null>(null);
  const [deletingKey, setDeletingKey] = useState<{ client: ClientItem; keyId: string; prefix: string } | null>(null);

  const load = useCallback(async () => {
    setLoading(true); setError("");
    try {
      const res = await get<Page<ClientItem>>(`/api/clients${qs({ q: dq, page, pageSize: 20, enabled: enabledFilter || undefined })}`);
      setItems(res.items || []); setTotal(res.total ?? (res.items || []).length);
    } catch (e) { setError(e instanceof Error ? e.message : "불러오지 못했습니다."); }
    finally { setLoading(false); }
  }, [dq, page, enabledFilter]);
  useEffect(() => { void load(); }, [load]);
  useEffect(() => { setPage(1); }, [dq, enabledFilter]);
  useEffect(() => { get<Page<RouteItem>>("/api/routes?page=1&pageSize=100").then((r) => setRoutes(r.items || [])).catch(() => setRoutes([])); }, []);

  const save = async () => {
    if (!form.name.trim() || !form.appId.trim()) { setFormError("이름과 앱 ID는 필수입니다."); return; }
    setBusy(true); setFormError("");
    try {
      if (editing) { await put(`/api/clients/${editing.id}`, form); toast(L(lang, "클라이언트를 수정했습니다.", "Client updated.")); }
      else { await post("/api/clients", form); toast(L(lang, "클라이언트를 등록했습니다. API 키를 발급해 주세요.", "Client created. Issue an API key.")); }
      setEditing(undefined); await load();
    } catch (e) { setFormError(e instanceof Error ? e.message : "저장에 실패했습니다."); }
    finally { setBusy(false); }
  };
  const issueKey = async (c: ClientItem) => {
    try {
      const res = await post<Record<string, unknown>>(`/api/clients/${c.id}/api-keys`, {});
      const key = String(res.apiKey || res.key || res.plainKey || "");
      if (!key) { toast("발급 응답에 평문 키가 없습니다. 백엔드 응답을 확인해 주세요.", "error"); return; }
      setSecret({ title: `API 키 발급 — ${c.name}`, value: key, note: "이 키는 지금 한 번만 표시됩니다. 안전한 곳에 보관해 주세요. 호출 시 x-api-key 헤더에 넣습니다." });
      await load();
    } catch (e) { toast(e instanceof Error ? e.message : "발급에 실패했습니다.", "error"); }
  };
  const issueEncryption = async (c: ClientItem) => {
    setKeyBusy(true);
    try {
      const res = await post<Record<string, unknown>>(`/api/clients/${c.id}/encryption-key`, {});
      const key = String(res.encryptionKey || res.key || res.apiKey || "");
      const nested = (res.client && typeof res.client === "object" ? res.client : {}) as Record<string, unknown>;
      const fingerprint = String(res.encryptionKeyFingerprint || nested.encryptionKeyFingerprint || "");
      const version = res.encryptionKeyVersion ?? nested.encryptionKeyVersion;
      const issuedAt = String(res.encryptionKeyIssuedAt || nested.encryptionKeyIssuedAt || "");
      const meta = [
        fingerprint ? `${t(lang, "keyFingerprint")}: ${fingerprint}` : "",
        version !== undefined && version !== null ? `${t(lang, "keyVersion")}: v${version}` : "",
        issuedAt ? `${t(lang, "keyIssuedAt")}: ${fmtDate(issuedAt)}` : "",
      ].filter(Boolean);
      setRotating(null);
      if (key) setSecret({ title: `암호화 키 발급 — ${c.name}`, value: key, meta, note: "본문 암호화(AES-256-GCM)에 쓰는 키입니다. 평문은 지금 한 번만 표시되고 다시 볼 수 없습니다. 복사해 안전한 곳에 보관해 주세요." });
      else toast("암호화 키를 발급했습니다.");
      await load();
    } catch (e) { toast(e instanceof Error ? e.message : "발급에 실패했습니다.", "error"); }
    finally { setKeyBusy(false); }
  };
  const copy = async (v: string) => { try { await navigator.clipboard.writeText(v); toast(t(lang, "copied")); } catch { toast("복사에 실패했습니다. 직접 선택해 복사해 주세요.", "error"); } };

  return (
    <div>
      <div className="page-head">
        <div><h1>{L(lang, "클라이언트", "Clients")}</h1><div className="desc">{L(lang, "게이트웨이를 호출하는 앱과 API 키·암호화 키를 관리합니다.", "Apps that call the gateway, with their API and encryption keys.")}</div></div>
        <span className="spacer" />
        <button type="button" className="btn" onClick={load}><RefreshCw size={15} />{L(lang, "새로고침", "Refresh")}</button>
        {manage && <button type="button" className="btn btn-primary" onClick={() => { setForm(emptyForm()); setFormError(""); setEditing(null); }}><Plus size={15} />{L(lang, "클라이언트 등록", "New client")}</button>}
      </div>
      <div className="toolbar">
        <SearchInput value={q} onChange={setQ} placeholder={L(lang, "이름, 앱 ID 검색", "Search name, app ID")} />
        <div style={{ width: 160 }}><Select value={enabledFilter} onChange={setEnabledFilter} ariaLabel={L(lang, "활성 여부", "Enabled")} options={[{ value: "", label: L(lang, "전체 상태", "All states") }, { value: "true", label: L(lang, "활성", "Enabled") }, { value: "false", label: L(lang, "비활성", "Disabled") }]} /></div>
      </div>
      <div className="card">
        {loading ? <LoadingState /> : error ? <ErrorState message={error} onRetry={load} /> : items.length === 0 ? <EmptyState message={L(lang, "조건에 맞는 클라이언트가 없습니다.", "No clients match the filters.")} /> : (
          <>
            <div className="table-wrap"><table className="tbl tbl-clients">
              <thead><tr><th>{L(lang, "클라이언트", "Client")}</th><th>{L(lang, "허용 라우트", "Allowed routes")}</th><th>{L(lang, "API 키", "API keys")}</th><th>{L(lang, "암호화 키", "Encryption key")}</th><th>{L(lang, "등록일", "Created")}</th><th style={{ textAlign: "right" }}>{L(lang, "작업", "Actions")}</th></tr></thead>
              <tbody>{items.map((c) => (
                <tr key={c.id}>
                  <td><div style={{ fontWeight: 600 }}>{c.name} <span className={`badge ${c.enabled ? "green" : "red"}`}>{c.enabled ? L(lang, "활성", "Enabled") : L(lang, "비활성", "Disabled")}</span></div>
                    <div className="mono muted">{c.appId}</div>
                    {c.rateLimitPerMinute > 0 && <div className="small muted">{L(lang, `분당 ${c.rateLimitPerMinute}회 제한`, `Limit ${c.rateLimitPerMinute}/min`)}</div>}</td>
                  <td>{(c.allowedRouteSlugs || []).length === 0 ? <span className="muted small">{L(lang, "전체 허용", "All allowed")}</span> :
                    <div style={{ display: "flex", gap: 5, flexWrap: "wrap" }}>{c.allowedRouteSlugs.map((s) => <span key={s} className="badge accent mono">{s}</span>)}</div>}</td>
                  <td><span className="badge blue"><KeyRound size={12} />{(c.apiKeys || []).length}{L(lang, "개", "")}</span></td>
                  <td>{c.hasEncryptionKey ? (
                    <div>
                      <span className="badge green"><Lock size={12} />{t(lang, "keyIssued")}{c.encryptionKeyVersion != null ? ` · v${c.encryptionKeyVersion}` : ""}</span>
                      {c.encryptionKeyFingerprint && <div className="small mono muted" style={{ marginTop: 4 }} title={c.encryptionKeyFingerprint}><Fingerprint size={11} style={{ verticalAlign: -1 }} /> {c.encryptionKeyFingerprint.length > 20 ? `${c.encryptionKeyFingerprint.slice(0, 20)}…` : c.encryptionKeyFingerprint}</div>}
                      {c.encryptionKeyIssuedAt && <div className="small muted">{t(lang, "keyIssuedAt")} {fmtDate(c.encryptionKeyIssuedAt)}</div>}
                    </div>
                  ) : <span className="badge">{t(lang, "keyNone")}</span>}</td>
                  <td className="small muted" style={{ whiteSpace: "nowrap" }}>{fmtDate(c.createdAt)}</td>
                  <td><div className="row-actions">
                    <button type="button" className="btn btn-sm" onClick={() => setDetail(c)}><KeyRound size={14} />{L(lang, "키 관리", "Manage keys")}</button>
                    {manage && <>
                      <button type="button" className="btn btn-sm" onClick={() => issueKey(c)}><Plus size={14} />{L(lang, "API 키 발급", "Issue API key")}</button>
                      {c.hasEncryptionKey
                        ? <button type="button" className="btn btn-sm" disabled={keyBusy} onClick={() => setRotating(c)}><RotateCw size={14} />{t(lang, "keyRotate")}</button>
                        : <button type="button" className="btn btn-sm" disabled={keyBusy} onClick={() => issueEncryption(c)}><ShieldCheck size={14} />{t(lang, "keyIssue")}</button>}
                      <button type="button" className="btn btn-sm" onClick={() => { setForm({ name: c.name, appId: c.appId, description: c.description || "", enabled: c.enabled, allowedRouteSlugs: c.allowedRouteSlugs || [], rateLimitPerMinute: c.rateLimitPerMinute || 0 }); setFormError(""); setEditing(c); }}><Pencil size={14} />{L(lang, "수정", "Edit")}</button>
                      <button type="button" className="btn btn-sm btn-danger" onClick={() => setDeleting(c)}><Trash2 size={14} />{L(lang, "삭제", "Delete")}</button>
                    </>}
                  </div></td>
                </tr>
              ))}</tbody></table></div>
            <Pagination page={page} pageSize={20} total={total} onPage={setPage} />
          </>
        )}
      </div>

      {editing !== undefined && (
        <Modal title={editing ? L(lang, `클라이언트 수정 — ${editing.name}`, `Edit client — ${editing.name}`) : L(lang, "클라이언트 등록", "New client")} onClose={() => setEditing(undefined)} footer={<>
          <button type="button" className="btn" onClick={() => setEditing(undefined)} disabled={busy}><X size={15} />{L(lang, "취소", "Cancel")}</button>
          <button type="button" className="btn btn-primary" onClick={save} disabled={busy}><Check size={15} />{busy ? L(lang, "저장 중…", "Saving…") : L(lang, "저장", "Save")}</button>
        </>}>
          {formError && <div className="alert error">{formError}</div>}
          <div className="form-grid">
            <div className="field"><label>{L(lang, "이름", "Name")}</label><input className="input" value={form.name} placeholder={L(lang, "모바일 앱", "Mobile app")} onChange={(e) => setForm({ ...form, name: e.target.value })} /></div>
            <div className="field"><label>{L(lang, "앱 ID", "App ID")}</label><input className="input mono" value={form.appId} placeholder="com.example.app" onChange={(e) => setForm({ ...form, appId: e.target.value })} /></div>
            <div className="field span2"><label>{L(lang, "설명", "Description")}</label><input className="input" value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} /></div>
            <div className="field"><label>{L(lang, "속도 제한", "Rate limit")} <span className="hint">{L(lang, "분당 횟수, 0=기본값", "per minute, 0=default")}</span></label>
              <input type="number" className="input" min={0} value={form.rateLimitPerMinute} onChange={(e) => setForm({ ...form, rateLimitPerMinute: Number(e.target.value) })} /></div>
          </div>
          <Toggle label={L(lang, "활성", "Enabled")} desc={L(lang, "끄면 이 클라이언트의 모든 호출이 거부됩니다", "When off, all calls from this client are rejected")} checked={form.enabled} onChange={(v) => setForm({ ...form, enabled: v })} />
          <div className="field"><label>{L(lang, "허용 라우트", "Allowed routes")} <span className="hint">{L(lang, "아무것도 고르지 않으면 전체 허용", "none selected = all allowed")}</span></label>
            {routes.length === 0 ? <div className="muted small">{L(lang, "등록된 라우트가 없습니다.", "No routes registered.")}</div> : (
              <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                {routes.map((r) => {
                  const on = form.allowedRouteSlugs.includes(r.slug);
                  return <button key={r.id} type="button" className="badge" style={on ? { borderColor: "var(--accent)", color: "var(--accent)", fontWeight: 700 } : undefined}
                    onClick={() => setForm({ ...form, allowedRouteSlugs: on ? form.allowedRouteSlugs.filter((s) => s !== r.slug) : [...form.allowedRouteSlugs, r.slug] })}>
                    {on && <Check size={12} />}{r.name} <span className="mono">({r.slug})</span></button>;
                })}
              </div>)}
          </div>
        </Modal>
      )}

      {detail && (
        <Modal title={`API 키 — ${detail.name}`} onClose={() => setDetail(null)} footer={<>
          {manage && <button type="button" className="btn btn-primary" onClick={() => issueKey(detail)}><Plus size={15} />{L(lang, "새 키 발급", "Issue new key")}</button>}
          <button type="button" className="btn" onClick={() => setDetail(null)}><X size={15} />{L(lang, "닫기", "Close")}</button>
        </>}>
          {(detail.apiKeys || []).length === 0 ? <EmptyState message={L(lang, "발급된 API 키가 없습니다.", "No API keys issued.")} /> : (
            <div className="table-wrap"><table className="tbl tbl-keys"><thead><tr><th>{L(lang, "키 접두사", "Key prefix")}</th><th>{L(lang, "발급일", "Issued")}</th><th>{L(lang, "마지막 사용", "Last used")}</th><th style={{ textAlign: "right" }}>{L(lang, "작업", "Actions")}</th></tr></thead>
              <tbody>{detail.apiKeys.map((k) => (
                <tr key={k.id}><td className="mono">{k.prefix}…</td><td className="small">{fmtDate(k.createdAt)}</td>
                  <td className="small">{k.lastUsedAt ? fmtDate(k.lastUsedAt) : L(lang, "사용 기록 없음", "Never used")}</td>
                  <td><div className="row-actions">{manage && <button type="button" className="btn btn-sm btn-danger" onClick={() => setDeletingKey({ client: detail, keyId: k.id, prefix: k.prefix })}><Trash2 size={14} />{L(lang, "폐기", "Revoke")}</button>}</div></td></tr>
              ))}</tbody></table></div>
          )}
          <h3 style={{ margin: "16px 0 8px", fontSize: 13, display: "flex", alignItems: "center", gap: 7 }}><Lock size={14} color="var(--accent)" />{L(lang, "암호화 키", "Encryption key")}</h3>
          {detail.hasEncryptionKey ? (
            <dl className="kv">
              <dt>{t(lang, "keyFingerprint")}</dt><dd className="mono">{detail.encryptionKeyFingerprint || "-"}</dd>
              <dt>{t(lang, "keyVersion")}</dt><dd>{detail.encryptionKeyVersion != null ? `v${detail.encryptionKeyVersion}` : "-"}</dd>
              <dt>{t(lang, "keyIssuedAt")}</dt><dd>{detail.encryptionKeyIssuedAt ? fmtDate(detail.encryptionKeyIssuedAt) : "-"}</dd>
            </dl>
          ) : <p className="muted small" style={{ margin: 0 }}>{L(lang, "발급된 암호화 키가 없습니다. 본문 암호화가 필요한 라우트를 쓰려면 키를 발급해 주세요.", "No encryption key issued. Issue one to use routes that require body encryption.")}</p>}
          {manage && <div style={{ marginTop: 12 }}>
            {detail.hasEncryptionKey
              ? <button type="button" className="btn btn-sm" disabled={keyBusy} onClick={() => setRotating(detail)}><RotateCw size={14} />{t(lang, "keyRotate")}</button>
              : <button type="button" className="btn btn-sm" disabled={keyBusy} onClick={() => issueEncryption(detail)}><ShieldCheck size={14} />{t(lang, "keyIssue")}</button>}
          </div>}
          <p className="muted small">{L(lang, "평문 키는 발급 시 한 번만 표시되고 서버에는 해시만 저장됩니다.", "Plaintext keys are shown once at issue; only hashes are stored.")}</p>
        </Modal>
      )}

      {secret && (
        <Modal title={secret.title} onClose={() => setSecret(null)} footer={
          <button type="button" className="btn btn-primary" onClick={() => setSecret(null)}><Check size={15} />{L(lang, "보관했습니다", "I saved it")}</button>
        }>
          <div className="alert warn">{secret.note}</div>
          {secret.meta && secret.meta.length > 0 && <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginBottom: 12 }}>{secret.meta.map((m) => <span key={m} className="badge mono">{m}</span>)}</div>}
          <div className="secret-box"><span className="mono">{secret.value}</span>
            <button type="button" className="btn btn-sm" onClick={() => copy(secret.value)}><Copy size={14} />{t(lang, "copy")}</button></div>
        </Modal>
      )}
      {rotating && (
        <ConfirmModal title={t(lang, "keyRotateTitle")} danger busy={keyBusy} confirmLabel={t(lang, "keyRotate")}
          message={`${rotating.name} (${rotating.appId}) — ${t(lang, "keyRotateWarn")}`}
          onClose={() => setRotating(null)}
          onConfirm={() => issueEncryption(rotating)} />
      )}
      {deleting && (
        <ConfirmModal title={L(lang, "클라이언트 삭제", "Delete client")} danger busy={busy}
          message={`'${deleting.name}' 클라이언트와 발급된 모든 키를 삭제하시겠습니까? 이 앱의 호출은 즉시 거부됩니다.`}
          onClose={() => setDeleting(null)}
          onConfirm={async () => { setBusy(true); try { await del(`/api/clients/${deleting.id}`); toast(L(lang, "클라이언트를 삭제했습니다.", "Client deleted.")); setDeleting(null); await load(); } catch (e) { toast(e instanceof Error ? e.message : "삭제에 실패했습니다.", "error"); } finally { setBusy(false); } }} />
      )}
      {deletingKey && (
        <ConfirmModal title={L(lang, "API 키 폐기", "Revoke API key")} danger busy={busy}
          message={`접두사 ${deletingKey.prefix}… 키를 폐기하시겠습니까? 이 키를 쓰는 호출은 즉시 거부됩니다.`}
          onClose={() => setDeletingKey(null)}
          onConfirm={async () => { setBusy(true); try { await del(`/api/clients/${deletingKey.client.id}/api-keys/${deletingKey.keyId}`); toast(L(lang, "키를 폐기했습니다.", "Key revoked.")); setDeletingKey(null); setDetail(null); await load(); } catch (e) { toast(e instanceof Error ? e.message : "폐기에 실패했습니다.", "error"); } finally { setBusy(false); } }} />
      )}
    </div>
  );
}
