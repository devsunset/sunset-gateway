"use client";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useEffect, useState, type ReactNode } from "react";
import { Activity, BarChart3, Bot, FlaskConical, Gauge, KeyRound, LayoutDashboard, LogOut, Menu, Moon, Route, ScrollText, Settings, ShieldCheck, Smartphone, Sun, Sunset, Users, X } from "lucide-react";
import { useAuth } from "@/lib/auth";
import { t } from "@/lib/i18n";
import { post } from "@/lib/api";
import { DeniedState, LoadingState, Logo, Modal, useToast } from "./ui";
import type { Lang, Skin } from "@/lib/types";

export const NAV: { href: string; key: string; perm?: string; icon: ReactNode; section?: string; external?: boolean }[] = [
  { href: "/", key: "dashboard", perm: "dashboard:view", icon: <LayoutDashboard size={17} /> },
  { href: "/routes", key: "routes", perm: "routes:view", icon: <Route size={17} />, section: "gateway" },
  { href: "/clients", key: "clients", perm: "clients:view", icon: <KeyRound size={17} /> },
  { href: "/logs", key: "logs", perm: "logs:view", icon: <ScrollText size={17} /> },
  { href: "/monitoring", key: "monitoring", perm: "monitoring:view", icon: <BarChart3 size={17} /> },
  { href: "/playground", key: "playground", icon: <FlaskConical size={17} /> },
  { href: process.env.NEXT_PUBLIC_CLIENT_TEST_URL || "http://localhost:3201", key: "clientTest", icon: <Smartphone size={17} />, external: true },
  { href: "/users", key: "users", perm: "users:view", icon: <Users size={17} />, section: "admin" },
  { href: "/roles", key: "roles", perm: "roles:view", icon: <ShieldCheck size={17} /> },
  { href: "/ai", key: "ai", perm: "ai:view", icon: <Bot size={17} /> },
  { href: "/settings", key: "settings", perm: "settings:view", icon: <Settings size={17} /> },
];

function ChangePasswordModal() {
  const { lang, clearMustChange } = useAuth();
  const toast = useToast();
  const [cur, setCur] = useState(""); const [next, setNext] = useState(""); const [confirm, setConfirm] = useState("");
  const [busy, setBusy] = useState(false); const [error, setError] = useState("");
  const submit = async () => {
    if (next.length < 8) { setError("새 비밀번호는 8자 이상이어야 합니다."); return; }
    if (next !== confirm) { setError("새 비밀번호 확인이 일치하지 않습니다."); return; }
    setBusy(true); setError("");
    try { await post("/api/auth/change-password", { currentPassword: cur, newPassword: next }); toast("비밀번호를 변경했습니다."); clearMustChange(); }
    catch (e) { setError(e instanceof Error ? e.message : "변경에 실패했습니다."); }
    finally { setBusy(false); }
  };
  return (
    <Modal title="비밀번호 변경 필요" onClose={() => undefined} footer={
      <button type="button" className="btn btn-primary" disabled={busy || !cur || !next} onClick={submit}><KeyRound size={15} />변경하고 시작하기</button>
    }>
      <p className="muted" style={{ marginTop: 0 }}>첫 로그인입니다. 보안을 위해 비밀번호를 변경해야 콘솔을 사용할 수 있습니다.</p>
      {error && <div className="alert error">{error}</div>}
      <div className="field"><label>현재 비밀번호</label><input type="password" className="input" value={cur} onChange={(e) => setCur(e.target.value)} autoComplete="current-password" /></div>
      <div className="field"><label>새 비밀번호 <span className="hint">(8자 이상)</span></label><input type="password" className="input" value={next} onChange={(e) => setNext(e.target.value)} autoComplete="new-password" /></div>
      <div className="field"><label>새 비밀번호 확인</label><input type="password" className="input" value={confirm} onChange={(e) => setConfirm(e.target.value)} autoComplete="new-password" onKeyDown={(e) => { if (e.key === "Enter") void submit(); }} /></div>
      <span className="hide-sm" data-lang={lang} />
    </Modal>
  );
}

export function Shell({ titleKey, perm, children }: { titleKey: string; perm?: string; children: ReactNode }) {
  const auth = useAuth();
  const pathname = usePathname();
  const router = useRouter();
  const [open, setOpen] = useState(true);
  useEffect(() => { if (window.innerWidth <= 860) setOpen(false); }, []);
  useEffect(() => { if (auth.ready && !auth.user) router.replace("/login"); }, [auth.ready, auth.user, router]);
  useEffect(() => { if (window.innerWidth <= 860) setOpen(false); }, [pathname]);
  if (!auth.ready || !auth.user) return <div className="login-wrap"><LoadingState /></div>;
  const { lang, skin } = auth;
  const skins: { v: Skin; icon: ReactNode; label: string }[] = [
    { v: "dark", icon: <Moon size={14} />, label: t(lang, "dark") },
    { v: "light", icon: <Sun size={14} />, label: t(lang, "light") },
    { v: "sunset", icon: <Sunset size={14} />, label: t(lang, "sunset") },
  ];
  return (
    <div className="shell">
      {open && <div className="scrim" onClick={() => setOpen(false)} />}
      <aside className={`sidebar ${open ? "open" : "closed"}`} style={{ marginLeft: undefined }}>
        <div className="brand"><Logo /><div><div className="brand-name">SUNSET</div><div className="brand-sub">GATEWAY</div></div>
          <span style={{ flex: 1 }} />
          <button type="button" className="btn btn-ghost btn-icon btn-sm hide-sm" onClick={() => setOpen(false)} aria-label="메뉴 닫기"><X size={16} /></button>
        </div>
        <nav className="nav">
          {NAV.filter((n) => auth.can(n.perm)).map((n) => (
            <span key={n.href} style={{ display: "contents" }}>
              {n.section === "gateway" && <div className="nav-section">{lang === "ko" ? "게이트웨이" : "Gateway"}</div>}
              {n.section === "admin" && <div className="nav-section">{lang === "ko" ? "관리" : "Admin"}</div>}
              {n.external
                ? <a href={n.href} target="_blank" rel="noreferrer">{n.icon}{t(lang, n.key)}</a>
                : <Link href={n.href} className={pathname === n.href ? "active" : ""}>{n.icon}{t(lang, n.key)}</Link>}
            </span>
          ))}
        </nav>
        <div className="side-foot">
          <div style={{ display: "flex", alignItems: "center", gap: 6 }}><Activity size={13} color="var(--green)" />{lang === "ko" ? "게이트웨이 콘솔" : "Gateway console"}</div>
          <div className="small" style={{ marginTop: 4 }}>{auth.user.displayName || auth.user.username} · {(auth.user.roles || []).join(", ") || "-"}</div>
        </div>
      </aside>
      <div className="main">
        <header className="topbar">
          <button type="button" className="btn btn-ghost btn-icon" onClick={() => setOpen((v) => !v)} aria-label="메뉴"><Menu size={18} /></button>
          <span className="topbar-title">{t(lang, titleKey)}</span>
          <span className="topbar-spacer" />
          <div className="seg hide-sm" role="group" aria-label={t(lang, "skin")}>
            {skins.map((s) => <button key={s.v} type="button" className={skin === s.v ? "active" : ""} onClick={() => auth.setSkin(s.v)}>{s.icon}{s.label}</button>)}
          </div>
          <div className="seg" role="group" aria-label={t(lang, "language")}>
            {(["ko", "en"] as Lang[]).map((l) => <button key={l} type="button" className={lang === l ? "active" : ""} onClick={() => auth.setLang(l)}>{l.toUpperCase()}</button>)}
          </div>
          <div className="user-chip hide-sm">
            <span className="avatar">{(auth.user.displayName || auth.user.username || "?").slice(0, 1).toUpperCase()}</span>
            <span style={{ fontSize: 13, fontWeight: 600 }}>{auth.user.displayName || auth.user.username}</span>
          </div>
          <button type="button" className="btn" onClick={auth.signOut}><LogOut size={15} /><span className="hide-sm">{t(lang, "logout")}</span></button>
        </header>
        <main className="content">
          {auth.can(perm) ? children : <DeniedState />}
        </main>
      </div>
      {auth.mustChangePassword && <ChangePasswordModal />}
      <span style={{ display: "none" }}><Gauge size={1} /></span>
    </div>
  );
}
