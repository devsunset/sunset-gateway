"use client";
import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { LogIn, Moon, Sun, Sunset, TriangleAlert } from "lucide-react";
import { post } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { t } from "@/lib/i18n";
import { Logo } from "@/components/ui";
import type { Lang, Skin, User } from "@/lib/types";

export default function LoginPage() {
  const auth = useAuth();
  const router = useRouter();
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => { if (auth.ready && auth.user) router.replace("/"); }, [auth.ready, auth.user, router]);
  const submit = async () => {
    if (!username || !password) { setError("아이디와 비밀번호를 입력해 주세요."); return; }
    setBusy(true); setError("");
    try {
      const res = await post<{ token: string; user: User; permissions: string[]; mustChangePassword?: boolean }>("/api/auth/login", { username, password });
      auth.signIn(res.token, res.user, res.permissions || [], !!res.mustChangePassword);
      router.replace("/");
    } catch (e) { setError(e instanceof Error ? e.message : "로그인에 실패했습니다."); }
    finally { setBusy(false); }
  };
  const skins: { v: Skin; icon: React.ReactNode; label: string }[] = [
    { v: "dark", icon: <Moon size={14} />, label: t(auth.lang, "dark") },
    { v: "light", icon: <Sun size={14} />, label: t(auth.lang, "light") },
    { v: "sunset", icon: <Sunset size={14} />, label: t(auth.lang, "sunset") },
  ];
  return (
    <div className="login-wrap">
      <div className="card login-card">
        <div className="login-brand">
          <Logo size={56} />
          <div><div style={{ fontSize: 20, fontWeight: 700, letterSpacing: ".5px" }}>SUNSET GATEWAY</div>
          <div className="muted small">{auth.lang === "ko" ? "API 게이트웨이 관리 콘솔" : "API gateway admin console"}</div></div>
        </div>
        {error && <div className="alert error"><TriangleAlert size={16} /><span>{error}</span></div>}
        <div className="field"><label htmlFor="username">{auth.lang === "ko" ? "아이디" : "Username"}</label>
          <input id="username" className="input" value={username} autoComplete="username" autoFocus onChange={(e) => setUsername(e.target.value)} /></div>
        <div className="field"><label htmlFor="password">{auth.lang === "ko" ? "비밀번호" : "Password"}</label>
          <input id="password" type="password" className="input" value={password} autoComplete="current-password" onChange={(e) => setPassword(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter") void submit(); }} /></div>
        <button type="button" className="btn btn-primary" style={{ width: "100%", height: 40 }} disabled={busy} onClick={submit}>
          <LogIn size={16} />{busy ? t(auth.lang, "loading") : t(auth.lang, "login")}
        </button>
        <div style={{ display: "flex", gap: 10, marginTop: 20 }}>
          <div className="seg" style={{ flex: 1 }} role="group" aria-label={t(auth.lang, "skin")}>
            {skins.map((s) => <button key={s.v} type="button" className={auth.skin === s.v ? "active" : ""} onClick={() => auth.setSkin(s.v)}>{s.icon}{s.label}</button>)}
          </div>
          <div className="seg" role="group" aria-label={t(auth.lang, "language")}>
            {(["ko", "en"] as Lang[]).map((l) => <button key={l} type="button" className={auth.lang === l ? "active" : ""} onClick={() => auth.setLang(l)}>{l.toUpperCase()}</button>)}
          </div>
        </div>
      </div>
    </div>
  );
}
