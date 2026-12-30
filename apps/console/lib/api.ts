export class ApiError extends Error { status: number; code: string; constructor(status: number, code: string, message: string) { super(message); this.status = status; this.code = code; } }
export function getToken(): string | null { try { return localStorage.getItem("sg-token"); } catch { return null; } }
export async function api<T = unknown>(path: string, init: RequestInit = {}): Promise<T> {
  const token = getToken();
  const headers: Record<string, string> = { ...(init.headers as Record<string, string> | undefined) };
  if (token) headers["Authorization"] = `Bearer ${token}`;
  if (init.body && typeof init.body === "string") headers["Content-Type"] = "application/json";
  let res: Response;
  try { res = await fetch(path, { ...init, headers, cache: "no-store" }); }
  catch { throw new ApiError(0, "network", "게이트웨이에 연결할 수 없습니다. 백엔드가 실행 중인지 확인해 주세요."); }
  const text = await res.text();
  let data: unknown = null;
  if (text) { try { data = JSON.parse(text); } catch { data = text; } }
  if (!res.ok) {
    const err = (data as { error?: { code?: string; message?: string } } | null)?.error;
    if (res.status === 401 && !path.includes("/auth/login")) { try { localStorage.removeItem("sg-token"); localStorage.removeItem("sg-auth"); } catch { /* noop */ } if (typeof window !== "undefined" && !window.location.pathname.startsWith("/login")) window.location.href = "/login"; }
    throw new ApiError(res.status, err?.code || "error", err?.message || `요청이 실패했습니다 (HTTP ${res.status})`);
  }
  return data as T;
}
export const get = <T,>(p: string) => api<T>(p);
export const post = <T,>(p: string, body?: unknown) => api<T>(p, { method: "POST", body: body === undefined ? undefined : JSON.stringify(body) });
export const put = <T,>(p: string, body: unknown) => api<T>(p, { method: "PUT", body: JSON.stringify(body) });
export const del = <T,>(p: string) => api<T>(p, { method: "DELETE" });
/**
 * 인증 헤더를 붙여 파일을 내려받습니다(로그 내보내기·백업 내보내기).
 * 서버가 Content-Disposition으로 파일명을 주면 그 이름을, 없으면 fallbackName을 씁니다.
 */
export async function downloadFile(path: string, fallbackName: string): Promise<string> {
  const token = getToken();
  let res: Response;
  try {
    res = await fetch(path, { headers: token ? { Authorization: `Bearer ${token}` } : {}, cache: "no-store" });
  } catch { throw new ApiError(0, "network", "게이트웨이에 연결할 수 없습니다. 백엔드가 실행 중인지 확인해 주세요."); }
  if (!res.ok) {
    const text = await res.text();
    let message = `내보내기가 실패했습니다 (HTTP ${res.status})`;
    try { const err = (JSON.parse(text) as { error?: { message?: string } }).error; if (err?.message) message = err.message; } catch { /* 본문이 JSON이 아니면 기본 문구 */ }
    if (res.status === 401 && typeof window !== "undefined" && !window.location.pathname.startsWith("/login")) {
      try { localStorage.removeItem("sg-token"); localStorage.removeItem("sg-auth"); } catch { /* noop */ }
      window.location.href = "/login";
    }
    throw new ApiError(res.status, "download", message);
  }
  const disposition = res.headers.get("content-disposition") || "";
  const match = /filename\*?=(?:UTF-8'')?"?([^";]+)"?/i.exec(disposition);
  const filename = match ? decodeURIComponent(match[1]) : fallbackName;
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url; a.download = filename;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  return filename;
}
export function qs(params: Record<string, string | number | boolean | undefined | null>): string {
  const u = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== "") u.set(k, String(v));
  const s = u.toString(); return s ? `?${s}` : "";
}
