"use client";
import { useCallback, useEffect, useState } from "react";
import { Check, Copy, KeyRound, Pencil, Plus, RefreshCw, Trash2, X } from "lucide-react";
import { del, get, post, put, qs } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { fmtDate } from "@/lib/format";
import { L } from "@/lib/i18n";
import { ConfirmModal, EmptyState, ErrorState, LoadingState, Modal, Pagination, SearchInput, Select, Toggle, useDebounced, useToast } from "@/components/ui";
import type { Page, RoleItem, User } from "@/lib/types";

interface Form { username: string; displayName: string; password: string; roles: string[]; enabled: boolean; }
const emptyForm = (): Form => ({ username: "", displayName: "", password: "", roles: [], enabled: true });

export default function UsersPage() {
  const { can, lang, user: me } = useAuth(); const toast = useToast(); const manage = can("users:manage");
  const [items, setItems] = useState<User[]>([]); const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1); const [q, setQ] = useState(""); const dq = useDebounced(q);
  const [roleFilter, setRoleFilter] = useState("");
  const [roles, setRoles] = useState<RoleItem[]>([]);
  const [loading, setLoading] = useState(true); const [error, setError] = useState("");
  const [editing, setEditing] = useState<User | null | undefined>(undefined);
  const [form, setForm] = useState<Form>(emptyForm()); const [busy, setBusy] = useState(false); const [formError, setFormError] = useState("");
  const [deleting, setDeleting] = useState<User | null>(null);
  const [resetting, setResetting] = useState<User | null>(null);
  const [newPassword, setNewPassword] = useState("");
  const [issued, setIssued] = useState<string>("");

  const load = useCallback(async () => {
    setLoading(true); setError("");
    try {
      const res = await get<Page<User>>(`/api/users${qs({ q: dq, page, pageSize: 20, role: roleFilter || undefined })}`);
      setItems(res.items || []); setTotal(res.total ?? (res.items || []).length);
    } catch (e) { setError(e instanceof Error ? e.message : "불러오지 못했습니다."); }
    finally { setLoading(false); }
  }, [dq, page, roleFilter]);
  useEffect(() => { void load(); }, [load]);
  useEffect(() => { setPage(1); }, [dq, roleFilter]);
  useEffect(() => { get<Page<RoleItem>>("/api/roles?page=1&pageSize=100").then((r) => setRoles(r.items || [])).catch(() => setRoles([])); }, []);

  const save = async () => {
    if (!form.username.trim()) { setFormError("아이디는 필수입니다."); return; }
    if (!editing && form.password.length < 8) { setFormError("초기 비밀번호는 8자 이상이어야 합니다."); return; }
    setBusy(true); setFormError("");
    try {
      if (editing) { await put(`/api/users/${editing.id}`, { displayName: form.displayName, roles: form.roles, enabled: form.enabled }); toast(L(lang, "사용자를 수정했습니다.", "User updated.")); }
      else { await post("/api/users", form); toast(L(lang, "사용자를 등록했습니다. 첫 로그인 시 비밀번호 변경이 강제됩니다.", "User created. Password change is forced at first sign-in.")); }
      setEditing(undefined); await load();
    } catch (e) { setFormError(e instanceof Error ? e.message : "저장에 실패했습니다."); }
    finally { setBusy(false); }
  };
  const resetPassword = async () => {
    if (!resetting) return;
    if (newPassword && newPassword.length < 8) { toast("새 비밀번호는 8자 이상이어야 합니다.", "error"); return; }
    setBusy(true);
    try {
      const res = await post<Record<string, unknown>>(`/api/users/${resetting.id}/reset-password`, newPassword ? { newPassword } : {});
      const temp = String(res.temporaryPassword || res.password || "");
      setIssued(temp || newPassword);
      toast("비밀번호를 초기화했습니다. 다음 로그인 시 변경이 강제됩니다.");
      setResetting(null); setNewPassword(""); await load();
    } catch (e) { toast(e instanceof Error ? e.message : "초기화에 실패했습니다.", "error"); }
    finally { setBusy(false); }
  };

  return (
    <div>
      <div className="page-head">
        <div><h1>{L(lang, "사용자", "Users")}</h1><div className="desc">{L(lang, "관리 콘솔 계정과 역할 지정을 관리합니다.", "Console accounts and role assignments.")}</div></div>
        <span className="spacer" />
        <button type="button" className="btn" onClick={load}><RefreshCw size={15} />{L(lang, "새로고침", "Refresh")}</button>
        {manage && <button type="button" className="btn btn-primary" onClick={() => { setForm(emptyForm()); setFormError(""); setEditing(null); }}><Plus size={15} />{L(lang, "사용자 등록", "New user")}</button>}
      </div>
      <div className="toolbar">
        <SearchInput value={q} onChange={setQ} placeholder={L(lang, "아이디, 이름 검색", "Search username, name")} />
        <div style={{ width: 190 }}><Select value={roleFilter} onChange={setRoleFilter} ariaLabel={L(lang, "역할", "Role")} options={[{ value: "", label: L(lang, "모든 역할", "All roles") }, ...roles.map((r) => ({ value: r.name, label: r.name }))]} /></div>
      </div>
      <div className="card">
        {loading ? <LoadingState /> : error ? <ErrorState message={error} onRetry={load} /> : items.length === 0 ? <EmptyState message={L(lang, "조건에 맞는 사용자가 없습니다.", "No users match the filters.")} /> : (
          <>
            <div className="table-wrap"><table className="tbl tbl-users">
              <thead><tr><th>{L(lang, "사용자", "User")}</th><th>{L(lang, "역할", "Roles")}</th><th>{L(lang, "상태", "Status")}</th><th>{L(lang, "등록일", "Created")}</th><th style={{ textAlign: "right" }}>{L(lang, "작업", "Actions")}</th></tr></thead>
              <tbody>{items.map((u) => (
                <tr key={u.id}>
                  <td><div style={{ fontWeight: 600 }}>{u.displayName || u.username}{me?.id === u.id && <span className="badge accent" style={{ marginLeft: 7 }}>{L(lang, "나", "You")}</span>}</div>
                    <div className="mono muted">{u.username}</div></td>
                  <td><div style={{ display: "flex", gap: 5, flexWrap: "wrap" }}>{(u.roles || []).length ? u.roles.map((r) => <span key={r} className="badge blue">{r}</span>) : <span className="muted small">{L(lang, "역할 없음", "No roles")}</span>}</div></td>
                  <td><span className={`badge ${u.enabled === false ? "red" : "green"}`}>{u.enabled === false ? L(lang, "비활성", "Disabled") : L(lang, "활성", "Enabled")}</span>
                    {u.mustChangePassword && <span className="badge yellow" style={{ marginLeft: 5 }}>{L(lang, "비밀번호 변경 필요", "Password change required")}</span>}</td>
                  <td className="small muted" style={{ whiteSpace: "nowrap" }}>{fmtDate(u.createdAt)}</td>
                  <td><div className="row-actions">{manage && <>
                    <button type="button" className="btn btn-sm" onClick={() => { setForm({ username: u.username, displayName: u.displayName || "", password: "", roles: u.roles || [], enabled: u.enabled !== false }); setFormError(""); setEditing(u); }}><Pencil size={14} />{L(lang, "수정", "Edit")}</button>
                    <button type="button" className="btn btn-sm" onClick={() => { setResetting(u); setNewPassword(""); }}><KeyRound size={14} />{L(lang, "비밀번호 초기화", "Reset password")}</button>
                    <button type="button" className="btn btn-sm btn-danger" disabled={me?.id === u.id} title={me?.id === u.id ? L(lang, "자기 계정은 삭제할 수 없습니다", "You cannot delete your own account") : undefined} onClick={() => setDeleting(u)}><Trash2 size={14} />{L(lang, "삭제", "Delete")}</button>
                  </>}</div></td>
                </tr>
              ))}</tbody></table></div>
            <Pagination page={page} pageSize={20} total={total} onPage={setPage} />
          </>
        )}
      </div>

      {editing !== undefined && (
        <Modal title={editing ? L(lang, `사용자 수정 — ${editing.username}`, `Edit user — ${editing.username}`) : L(lang, "사용자 등록", "New user")} onClose={() => setEditing(undefined)} footer={<>
          <button type="button" className="btn" onClick={() => setEditing(undefined)} disabled={busy}><X size={15} />{L(lang, "취소", "Cancel")}</button>
          <button type="button" className="btn btn-primary" onClick={save} disabled={busy}><Check size={15} />{busy ? L(lang, "저장 중…", "Saving…") : L(lang, "저장", "Save")}</button>
        </>}>
          {formError && <div className="alert error">{formError}</div>}
          <div className="form-grid">
            <div className="field"><label>{L(lang, "아이디", "Username")}</label><input className="input mono" value={form.username} disabled={!!editing} onChange={(e) => setForm({ ...form, username: e.target.value })} /></div>
            <div className="field"><label>{L(lang, "표시 이름", "Display name")}</label><input className="input" value={form.displayName} onChange={(e) => setForm({ ...form, displayName: e.target.value })} /></div>
            {!editing && <div className="field span2"><label>{L(lang, "초기 비밀번호", "Initial password")} <span className="hint">{L(lang, "8자 이상, 첫 로그인 시 변경 강제", "8+ chars, change forced at first sign-in")}</span></label>
              <input type="password" className="input" value={form.password} autoComplete="new-password" onChange={(e) => setForm({ ...form, password: e.target.value })} /></div>}
          </div>
          <Toggle label={L(lang, "활성", "Enabled")} desc={L(lang, "끄면 로그인할 수 없습니다", "When off, sign-in is blocked")} checked={form.enabled} onChange={(v) => setForm({ ...form, enabled: v })} />
          <div className="field"><label>{L(lang, "역할 지정", "Assign roles")}</label>
            {roles.length === 0 ? <div className="muted small">{L(lang, "등록된 역할이 없습니다. 역할·권한 화면에서 먼저 만들어 주세요.", "No roles yet. Create one on the Roles page first.")}</div> : (
              <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                {roles.map((r) => { const on = form.roles.includes(r.name); return (
                  <button key={r.id} type="button" className="badge" style={on ? { borderColor: "var(--accent)", color: "var(--accent)", fontWeight: 700 } : undefined}
                    onClick={() => setForm({ ...form, roles: on ? form.roles.filter((x) => x !== r.name) : [...form.roles, r.name] })}>
                    {on && <Check size={12} />}{r.name}</button> ); })}
              </div>)}
          </div>
        </Modal>
      )}
      {resetting && (
        <Modal title={L(lang, `비밀번호 초기화 — ${resetting.username}`, `Reset password — ${resetting.username}`)} onClose={() => setResetting(null)} footer={<>
          <button type="button" className="btn" onClick={() => setResetting(null)} disabled={busy}><X size={15} />{L(lang, "취소", "Cancel")}</button>
          <button type="button" className="btn btn-primary" onClick={resetPassword} disabled={busy}><KeyRound size={15} />{L(lang, "초기화", "Reset")}</button>
        </>}>
          <p className="muted" style={{ marginTop: 0 }}>{L(lang, "비워 두면 서버가 임시 비밀번호를 발급합니다(응답에 포함될 때만 표시). 초기화 후 다음 로그인에서 비밀번호 변경이 강제됩니다.", "Leave empty to let the server issue a temporary password (shown only if returned). A change is forced at next sign-in.")}</p>
          <div className="field"><label>{L(lang, "지정할 새 비밀번호", "New password")} <span className="hint">{L(lang, "선택, 8자 이상", "optional, 8+ chars")}</span></label>
            <input type="password" className="input" value={newPassword} autoComplete="new-password" onChange={(e) => setNewPassword(e.target.value)} /></div>
        </Modal>
      )}
      {issued && (
        <Modal title={L(lang, "임시 비밀번호", "Temporary password")} onClose={() => setIssued("")} footer={<button type="button" className="btn btn-primary" onClick={() => setIssued("")}><Check size={15} />{L(lang, "확인했습니다", "Got it")}</button>}>
          <div className="alert warn">{L(lang, "이 비밀번호는 지금 한 번만 표시됩니다. 사용자에게 안전하게 전달해 주세요.", "This password is shown only once. Deliver it to the user securely.")}</div>
          <div className="secret-box"><span className="mono">{issued}</span>
            <button type="button" className="btn btn-sm" onClick={async () => { try { await navigator.clipboard.writeText(issued); toast("복사했습니다."); } catch { toast("복사에 실패했습니다.", "error"); } }}><Copy size={14} />{L(lang, "복사", "Copy")}</button></div>
        </Modal>
      )}
      {deleting && (
        <ConfirmModal title={L(lang, "사용자 삭제", "Delete user")} danger busy={busy} message={`'${deleting.username}' 계정을 삭제하시겠습니까?`}
          onClose={() => setDeleting(null)}
          onConfirm={async () => { setBusy(true); try { await del(`/api/users/${deleting.id}`); toast(L(lang, "사용자를 삭제했습니다.", "User deleted.")); setDeleting(null); await load(); } catch (e) { toast(e instanceof Error ? e.message : "삭제에 실패했습니다.", "error"); } finally { setBusy(false); } }} />
      )}
    </div>
  );
}
