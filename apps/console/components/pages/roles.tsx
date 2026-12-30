"use client";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Check, Pencil, Plus, RefreshCw, ShieldCheck, Trash2, X } from "lucide-react";
import { del, get, post, put, qs } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { asArray, fmtDate } from "@/lib/format";
import { ConfirmModal, EmptyState, ErrorState, LoadingState, Modal, Pagination, SearchInput, useDebounced, useToast } from "@/components/ui";
import type { Page, PermissionItem, RoleItem } from "@/lib/types";

export default function RolesPage() {
  const { can } = useAuth(); const toast = useToast(); const manage = can("roles:manage");
  const [items, setItems] = useState<RoleItem[]>([]); const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1); const [q, setQ] = useState(""); const dq = useDebounced(q);
  const [permissions, setPermissions] = useState<PermissionItem[]>([]);
  const [loading, setLoading] = useState(true); const [error, setError] = useState("");
  const [editing, setEditing] = useState<RoleItem | null | undefined>(undefined);
  const [name, setName] = useState(""); const [description, setDescription] = useState(""); const [selected, setSelected] = useState<string[]>([]);
  const [busy, setBusy] = useState(false); const [formError, setFormError] = useState("");
  const [deleting, setDeleting] = useState<RoleItem | null>(null);

  const load = useCallback(async () => {
    setLoading(true); setError("");
    try {
      const res = await get<Page<RoleItem>>(`/api/roles${qs({ q: dq, page, pageSize: 20 })}`);
      setItems(res.items || []); setTotal(res.total ?? (res.items || []).length);
    } catch (e) { setError(e instanceof Error ? e.message : "불러오지 못했습니다."); }
    finally { setLoading(false); }
  }, [dq, page]);
  useEffect(() => { void load(); }, [load]);
  useEffect(() => { setPage(1); }, [dq]);
  useEffect(() => {
    get<unknown>("/api/permissions").then((res) => {
      const rows = asArray(res);
      if (rows.length) setPermissions(rows.map((r) => ({ code: String(r.code || r.name || r.id || ""), description: String(r.description || ""), group: String(r.group || String(r.code || "").split(":")[0] || "기타") })).filter((p) => p.code));
      else if (Array.isArray(res)) setPermissions((res as unknown[]).map((c) => ({ code: String(c), group: String(c).split(":")[0] })));
    }).catch(() => setPermissions([]));
  }, []);

  const groups = useMemo(() => {
    const map = new Map<string, PermissionItem[]>();
    for (const p of permissions) { const g = p.group || p.code.split(":")[0] || "기타"; map.set(g, [...(map.get(g) || []), p]); }
    return [...map.entries()];
  }, [permissions]);

  const save = async () => {
    if (!name.trim()) { setFormError("역할 이름은 필수입니다."); return; }
    setBusy(true); setFormError("");
    try {
      if (editing) { await put(`/api/roles/${editing.id}`, { name: name.trim(), description, permissions: selected }); toast("역할을 수정했습니다. 변경된 권한은 다음 로그인·토큰 갱신부터 반영될 수 있습니다."); }
      else { await post("/api/roles", { name: name.trim(), description, permissions: selected }); toast("역할을 등록했습니다."); }
      setEditing(undefined); await load();
    } catch (e) { setFormError(e instanceof Error ? e.message : "저장에 실패했습니다."); }
    finally { setBusy(false); }
  };
  const openEdit = (r: RoleItem) => { setName(r.name); setDescription(r.description || ""); setSelected(r.permissions || []); setFormError(""); setEditing(r); };

  return (
    <div>
      <div className="page-head">
        <div><h1>역할·권한</h1><div className="desc">메뉴·화면·API가 같은 권한 코드를 씁니다. 권한이 없는 메뉴는 숨겨지고 직접 URL 접근도 거부됩니다.</div></div>
        <span className="spacer" />
        <button type="button" className="btn" onClick={load}><RefreshCw size={15} />새로고침</button>
        {manage && <button type="button" className="btn btn-primary" onClick={() => { setName(""); setDescription(""); setSelected([]); setFormError(""); setEditing(null); }}><Plus size={15} />역할 등록</button>}
      </div>
      <div className="toolbar"><SearchInput value={q} onChange={setQ} placeholder="역할 이름 검색" /></div>
      <div className="card">
        {loading ? <LoadingState /> : error ? <ErrorState message={error} onRetry={load} /> : items.length === 0 ? <EmptyState message="조건에 맞는 역할이 없습니다." /> : (
          <>
            <div className="table-wrap"><table className="tbl">
              <thead><tr><th>역할</th><th>권한</th><th>등록일</th><th style={{ textAlign: "right" }}>작업</th></tr></thead>
              <tbody>{items.map((r) => (
                <tr key={r.id}>
                  <td><div style={{ fontWeight: 600 }}>{r.name}{r.isSystem && <span className="badge accent" style={{ marginLeft: 7 }}>시스템</span>}</div>
                    <div className="small muted">{r.description || "-"}</div></td>
                  <td><div style={{ display: "flex", gap: 5, flexWrap: "wrap", maxWidth: 520 }}>
                    {(r.permissions || []).length ? r.permissions.map((p) => <span key={p} className="badge mono">{p}</span>) : <span className="muted small">권한 없음</span>}
                  </div></td>
                  <td className="small muted" style={{ whiteSpace: "nowrap" }}>{fmtDate(r.createdAt)}</td>
                  <td><div className="row-actions">{manage && <>
                    <button type="button" className="btn btn-sm" onClick={() => openEdit(r)}><Pencil size={14} />수정</button>
                    <button type="button" className="btn btn-sm btn-danger" disabled={!!r.isSystem} title={r.isSystem ? "시스템 역할은 삭제할 수 없습니다" : undefined} onClick={() => setDeleting(r)}><Trash2 size={14} />삭제</button>
                  </>}</div></td>
                </tr>
              ))}</tbody></table></div>
            <Pagination page={page} pageSize={20} total={total} onPage={setPage} />
          </>
        )}
      </div>

      {editing !== undefined && (
        <Modal wide title={editing ? `역할 수정 — ${editing.name}` : "역할 등록"} onClose={() => setEditing(undefined)} footer={<>
          <span className="muted small" style={{ marginRight: "auto" }}><ShieldCheck size={14} style={{ verticalAlign: -2 }} /> 선택한 권한 {selected.length}개</span>
          <button type="button" className="btn" onClick={() => setEditing(undefined)} disabled={busy}><X size={15} />취소</button>
          <button type="button" className="btn btn-primary" onClick={save} disabled={busy}><Check size={15} />{busy ? "저장 중…" : "저장"}</button>
        </>}>
          {formError && <div className="alert error">{formError}</div>}
          <div className="form-grid">
            <div className="field"><label>역할 이름</label><input className="input" value={name} placeholder="operator" onChange={(e) => setName(e.target.value)} /></div>
            <div className="field"><label>설명</label><input className="input" value={description} onChange={(e) => setDescription(e.target.value)} /></div>
          </div>
          <div className="field"><label>권한 매트릭스</label>
            {permissions.length === 0 ? <div className="alert warn">권한 목록(/api/permissions)을 불러오지 못했습니다. 백엔드 상태를 확인해 주세요.</div> :
              groups.map(([group, perms]) => (
                <div key={group}>
                  <div className="perm-group-title">{group}</div>
                  <div className="perm-grid">
                    {perms.map((p) => (
                      <label key={p.code} className="check">
                        <input type="checkbox" checked={selected.includes(p.code)}
                          onChange={(e) => setSelected(e.target.checked ? [...selected, p.code] : selected.filter((x) => x !== p.code))} />
                        <span><span className="mono">{p.code}</span>{p.description ? <span className="muted small"> — {p.description}</span> : null}</span>
                      </label>
                    ))}
                  </div>
                </div>
              ))}
          </div>
        </Modal>
      )}
      {deleting && (
        <ConfirmModal title="역할 삭제" danger busy={busy} message={`'${deleting.name}' 역할을 삭제하시겠습니까? 이 역할을 가진 사용자는 해당 권한을 잃습니다.`}
          onClose={() => setDeleting(null)}
          onConfirm={async () => { setBusy(true); try { await del(`/api/roles/${deleting.id}`); toast("역할을 삭제했습니다."); setDeleting(null); await load(); } catch (e) { toast(e instanceof Error ? e.message : "삭제에 실패했습니다.", "error"); } finally { setBusy(false); } }} />
      )}
    </div>
  );
}
