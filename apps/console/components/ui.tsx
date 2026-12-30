"use client";
import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { AlertTriangle, Check, ChevronDown, ChevronLeft, ChevronRight, Inbox, RefreshCw, Search, TriangleAlert, X, CircleCheck } from "lucide-react";
import { useAuth } from "@/lib/auth";
import { t } from "@/lib/i18n";

/* ---------- toast ---------- */
interface ToastItem { id: number; kind: "success" | "error"; message: string; }
const ToastCtx = createContext<(message: string, kind?: "success" | "error") => void>(() => undefined);
export const useToast = () => useContext(ToastCtx);
export function ToastProvider({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<ToastItem[]>([]);
  const push = useCallback((message: string, kind: "success" | "error" = "success") => {
    const id = Date.now() + Math.random();
    setItems((p) => [...p, { id, kind, message }]);
    setTimeout(() => setItems((p) => p.filter((x) => x.id !== id)), 4500);
  }, []);
  return (
    <ToastCtx.Provider value={push}>
      {children}
      <div className="toasts" aria-live="polite">
        {items.map((x) => (
          <div key={x.id} className={`toast ${x.kind === "error" ? "error" : ""}`}>
            {x.kind === "error" ? <TriangleAlert size={16} color="var(--red)" /> : <CircleCheck size={16} color="var(--green)" />}
            <span>{x.message}</span>
          </div>
        ))}
      </div>
    </ToastCtx.Provider>
  );
}

/* ---------- logo ---------- */
export function Logo({ size = 34 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 64 64" aria-hidden="true">
      <rect width="64" height="64" rx="14" fill="#0d1117" stroke="var(--border)" />
      <path d="M14 42a18 18 0 0 1 36 0z" fill="#f59e0b" />
      <rect x="10" y="44" width="44" height="4" rx="2" fill="#e6edf3" />
      <rect x="16" y="52" width="32" height="3" rx="1.5" fill="#8b949e" />
    </svg>
  );
}

/* ---------- modal ---------- */
export function Modal({ title, onClose, children, footer, wide, hideClose }: { title: string; onClose: () => void; children: ReactNode; footer?: ReactNode; wide?: boolean; hideClose?: boolean }) {
  useEffect(() => {
    const fn = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    document.addEventListener("keydown", fn);
    document.body.style.overflow = "hidden";
    return () => { document.removeEventListener("keydown", fn); document.body.style.overflow = ""; };
  }, [onClose]);
  return (
    <div className="modal-overlay" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className={`modal ${wide ? "wide" : ""}`} role="dialog" aria-modal="true" aria-label={title}>
        <div className="modal-head"><h2>{title}</h2>
          {!hideClose && <button type="button" className="btn btn-ghost btn-icon btn-sm" onClick={onClose} aria-label="닫기"><X size={16} /></button>}
        </div>
        <div className="modal-body">{children}</div>
        {footer && <div className="modal-foot">{footer}</div>}
      </div>
    </div>
  );
}

export function ConfirmModal({ title, message, confirmLabel, danger, busy, onConfirm, onClose }: { title: string; message: string; confirmLabel?: string; danger?: boolean; busy?: boolean; onConfirm: () => void; onClose: () => void }) {
  const { lang } = useAuth();
  return (
    <Modal title={title} onClose={onClose} footer={<>
      <button type="button" className="btn" onClick={onClose} disabled={busy}><X size={15} />{t(lang, "cancel")}</button>
      <button type="button" className={`btn ${danger ? "btn-danger" : "btn-primary"}`} onClick={onConfirm} disabled={busy}><Check size={15} />{confirmLabel || t(lang, "delete")}</button>
    </>}>
      <div style={{ display: "flex", gap: 12, alignItems: "flex-start" }}>
        <AlertTriangle size={22} color="var(--yellow)" style={{ flex: "0 0 auto", marginTop: 2 }} />
        <p style={{ margin: 0 }}>{message}</p>
      </div>
    </Modal>
  );
}

/* ---------- custom select ---------- */
export interface SelectOption { value: string; label: string; }
export function Select({ value, options, onChange, placeholder, ariaLabel }: { value: string; options: SelectOption[]; onChange: (v: string) => void; placeholder?: string; ariaLabel?: string }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const fn = (e: MouseEvent) => { if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false); };
    document.addEventListener("mousedown", fn);
    return () => document.removeEventListener("mousedown", fn);
  }, []);
  const current = options.find((o) => o.value === value);
  return (
    <div className="select" ref={ref}>
      <button type="button" className="select-btn" aria-label={ariaLabel} aria-haspopup="listbox" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        <span className={current ? "" : "ph"}>{current ? current.label : placeholder || "선택"}</span>
        <ChevronDown size={15} color="var(--muted)" />
      </button>
      {open && (
        <div className="select-menu" role="listbox">
          {options.map((o) => (
            <button key={o.value} type="button" role="option" aria-selected={o.value === value} className={`select-opt ${o.value === value ? "sel" : ""}`}
              onClick={() => { onChange(o.value); setOpen(false); }}>
              <span>{o.label}</span>{o.value === value && <Check size={15} />}
            </button>
          ))}
          {options.length === 0 && <div className="select-opt muted">선택지가 없습니다</div>}
        </div>
      )}
    </div>
  );
}

/* ---------- toggle ---------- */
export function Toggle({ checked, onChange, label, desc, disabled }: { checked: boolean; onChange: (v: boolean) => void; label: string; desc?: string; disabled?: boolean }) {
  return (
    <div className="switch-row" style={disabled ? { opacity: .55 } : undefined}>
      <div><div className="sw-label">{label}</div>{desc && <div className="sw-desc">{desc}</div>}</div>
      <button type="button" role="switch" aria-checked={checked} aria-label={label} disabled={disabled} className={`switch ${checked ? "on" : ""}`} onClick={() => onChange(!checked)} />
    </div>
  );
}

/* ---------- option cards (설명 붙은 단일 선택, 예: 암호화 3단) ---------- */
export interface OptionCard { value: string; label: string; desc: string; icon?: ReactNode; }
export function OptionCards({ value, options, onChange, ariaLabel }: { value: string; options: OptionCard[]; onChange: (v: string) => void; ariaLabel?: string }) {
  return (
    <div className="opt-cards" role="radiogroup" aria-label={ariaLabel}>
      {options.map((o) => (
        <button key={o.value} type="button" role="radio" aria-checked={value === o.value}
          className={`opt-card ${value === o.value ? "active" : ""}`} onClick={() => onChange(o.value)}>
          <span className="opt-head">{o.icon}<span className="opt-label">{o.label}</span>
            <span className="opt-radio" aria-hidden="true">{value === o.value && <span className="opt-dot" />}</span></span>
          <span className="opt-desc">{o.desc}</span>
        </button>
      ))}
    </div>
  );
}

/* ---------- states ---------- */
export function LoadingState() { const { lang } = useAuth(); return <div className="state"><div className="spinner" /><div>{t(lang, "loading")}</div></div>; }
export function EmptyState({ message }: { message?: string }) { const { lang } = useAuth(); return <div className="state"><Inbox size={34} /><div className="state-title">{message || t(lang, "empty")}</div></div>; }
export function ErrorState({ message, onRetry }: { message: string; onRetry?: () => void }) {
  const { lang } = useAuth();
  return (
    <div className="state">
      <TriangleAlert size={34} color="var(--red)" />
      <div className="state-title">{lang === "ko" ? "불러오지 못했습니다" : "Failed to load"}</div>
      <div>{message}</div>
      {onRetry && <button type="button" className="btn" onClick={onRetry}><RefreshCw size={15} />{t(lang, "refresh")}</button>}
    </div>
  );
}
export function DeniedState() {
  const { lang } = useAuth();
  return (
    <div className="card"><div className="state">
      <AlertTriangle size={36} color="var(--yellow)" />
      <div className="state-title">{t(lang, "denied")}</div>
      <div>{t(lang, "deniedDesc")}</div>
    </div></div>
  );
}

/* ---------- pagination / search ---------- */
export function Pagination({ page, pageSize, total, onPage }: { page: number; pageSize: number; total: number; onPage: (p: number) => void }) {
  const { lang } = useAuth();
  const pages = Math.max(1, Math.ceil(total / pageSize));
  return (
    <div className="pagination">
      <span>{lang === "ko" ? `전체 ${total.toLocaleString()}건 · ${page} / ${pages} 페이지` : `${total.toLocaleString()} items · page ${page} / ${pages}`}</span>
      <button type="button" className="btn btn-sm" disabled={page <= 1} onClick={() => onPage(page - 1)}><ChevronLeft size={14} />{lang === "ko" ? "이전" : "Prev"}</button>
      <button type="button" className="btn btn-sm" disabled={page >= pages} onClick={() => onPage(page + 1)}>{lang === "ko" ? "다음" : "Next"}<ChevronRight size={14} /></button>
    </div>
  );
}
export function SearchInput({ value, onChange, placeholder }: { value: string; onChange: (v: string) => void; placeholder: string }) {
  return (
    <div className="search-wrap grow">
      <Search size={16} />
      <input className="input" value={value} placeholder={placeholder} onChange={(e) => onChange(e.target.value)} aria-label={placeholder} />
    </div>
  );
}
export function StatusBadge({ status }: { status: number | undefined }) {
  if (status === undefined || status === null) return <span className="badge">-</span>;
  const cls = status >= 500 ? "red" : status >= 400 ? "yellow" : status >= 300 ? "blue" : "green";
  return <span className={`badge ${cls}`}>{status}</span>;
}
export function useDebounced<T>(value: T, ms = 350): T {
  const [v, setV] = useState(value);
  useEffect(() => { const id = setTimeout(() => setV(value), ms); return () => clearTimeout(id); }, [value, ms]);
  return v;
}
