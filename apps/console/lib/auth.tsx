"use client";
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { get } from "./api";
import type { Lang, Skin, User } from "./types";

interface AuthState { user: User | null; permissions: string[]; mustChangePassword: boolean; }
interface Ctx extends AuthState {
  ready: boolean; skin: Skin; lang: Lang;
  setSkin: (s: Skin) => void; setLang: (l: Lang) => void;
  signIn: (token: string, user: User, permissions: string[], mustChangePassword: boolean) => void;
  signOut: () => void; clearMustChange: () => void; can: (perm?: string) => boolean;
}
const AuthCtx = createContext<Ctx | null>(null);
export function useAuth(): Ctx { const c = useContext(AuthCtx); if (!c) throw new Error("useAuth outside provider"); return c; }

export function AuthProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<AuthState>({ user: null, permissions: [], mustChangePassword: false });
  const [ready, setReady] = useState(false);
  const [skin, setSkinState] = useState<Skin>("dark");
  const [lang, setLangState] = useState<Lang>("ko");

  useEffect(() => {
    const s = (localStorage.getItem("sg-skin") as Skin) || "dark";
    const l = (localStorage.getItem("sg-lang") as Lang) || "ko";
    setSkinState(s); setLangState(l);
    document.documentElement.dataset.theme = s; document.documentElement.lang = l;
    try { const raw = localStorage.getItem("sg-auth"); if (raw) setState(JSON.parse(raw) as AuthState); } catch { /* noop */ }
    setReady(true);
    if (localStorage.getItem("sg-token")) {
      get<{ user: User; permissions: string[]; mustChangePassword?: boolean }>("/api/auth/me")
        .then((me) => { const next = { user: me.user, permissions: me.permissions || [], mustChangePassword: !!me.mustChangePassword }; setState(next); localStorage.setItem("sg-auth", JSON.stringify(next)); })
        .catch(() => { /* api layer handles 401 */ });
    }
  }, []);

  const setSkin = useCallback((s: Skin) => { setSkinState(s); localStorage.setItem("sg-skin", s); document.documentElement.dataset.theme = s; }, []);
  const setLang = useCallback((l: Lang) => { setLangState(l); localStorage.setItem("sg-lang", l); document.documentElement.lang = l; }, []);
  const signIn = useCallback((token: string, user: User, permissions: string[], mustChangePassword: boolean) => {
    localStorage.setItem("sg-token", token);
    const next = { user, permissions, mustChangePassword }; setState(next); localStorage.setItem("sg-auth", JSON.stringify(next));
  }, []);
  const signOut = useCallback(() => { localStorage.removeItem("sg-token"); localStorage.removeItem("sg-auth"); setState({ user: null, permissions: [], mustChangePassword: false }); window.location.href = "/login"; }, []);
  const clearMustChange = useCallback(() => {
    setState((prev) => ({ ...prev, mustChangePassword: false }));
    try { const raw = localStorage.getItem("sg-auth"); if (raw) { const parsed = JSON.parse(raw) as AuthState; parsed.mustChangePassword = false; localStorage.setItem("sg-auth", JSON.stringify(parsed)); } } catch { /* noop */ }
  }, []);
  const can = useCallback((perm?: string) => !perm || state.permissions.includes(perm) || state.permissions.includes("*"), [state.permissions]);

  const value = useMemo<Ctx>(() => ({ ...state, ready, skin, lang, setSkin, setLang, signIn, signOut, clearMustChange, can }), [state, ready, skin, lang, setSkin, setLang, signIn, signOut, clearMustChange, can]);
  return <AuthCtx.Provider value={value}>{children}</AuthCtx.Provider>;
}
