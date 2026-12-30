"use client";
import { useRef, useState } from "react";
import { Download, FileUp, FlaskConical, KeyRound, List, Lock, LockOpen, Play, Plus, RefreshCw, Send, ShieldCheck, Trash2 } from "lucide-react";
import { fmtBytes } from "@/lib/format";
import { useAuth } from "@/lib/auth";
import { L, t } from "@/lib/i18n";
import {
  decryptField, decryptFieldValue, decryptV2Response, encryptFieldValue, encryptV2,
  encryptionKeyProblem, isFieldPayload, type PlaygroundEncryption,
} from "@/lib/crypto";
import { OptionCards, useToast } from "@/components/ui";

interface Result {
  label: string; method: string; url: string; status: number; durationMs: number;
  headers: Record<string, string>; body: string; at: string;
  encNote?: string;
}

/** 로컬 데모 전용 고정값(시드). 운영 키는 클라이언트 화면에서 발급받아 붙여 넣으세요. */
const DEMO_APP_ID = "demo-web";
const DEMO_ENCRYPTION_KEY_B64 = "MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=";

export default function PlaygroundPage() {
  const toast = useToast();
  const { lang } = useAuth();
  const [slug, setSlug] = useState("sample");
  const [apiKey, setApiKey] = useState("sg_demo_local_only_change_me");
  const [sessionToken, setSessionToken] = useState("");
  const [itemName, setItemName] = useState("테스트 항목");
  const [itemId, setItemId] = useState("");
  const [encMode, setEncMode] = useState<PlaygroundEncryption>("off");
  const [appId, setAppId] = useState(DEMO_APP_ID);
  const [encKey, setEncKey] = useState(DEMO_ENCRYPTION_KEY_B64);
  const [results, setResults] = useState<Result[]>([]);
  const [busy, setBusy] = useState("");
  const fileRef = useRef<HTMLInputElement>(null);

  const cleanSlug = slug.replace(/^\/|\/$/g, "");

  /** 응답 본문을 읽고, 암호화돼 있으면 복호화해 표시용 텍스트와 메모를 돌려줍니다. */
  const readResponse = async (res: Response): Promise<{ text: string; note?: string }> => {
    const buf = new Uint8Array(await res.arrayBuffer());
    const header = (res.headers.get("x-sunset-encrypted") || "").toLowerCase();
    const contentType = (res.headers.get("content-type") || "").toLowerCase();
    const looksV2 = header === "v2" || header === "aes-256-gcm-v2" || header === "2"
      || (buf.length > 29 && buf[0] === 0x02 && contentType.includes("octet-stream"));
    if (looksV2 && encMode !== "off") {
      try {
        const plain = await decryptV2Response(buf, encKey, cleanSlug, appId.trim());
        return { text: pretty(plain), note: `${t(lang, "pgDecrypted")} · v2 바이너리 ${fmtBytes(buf.length)} → 평문 ${fmtBytes(new TextEncoder().encode(plain).length)}` };
      } catch {
        return { text: `(v2 암호문 ${fmtBytes(buf.length)} — 복호화 실패. 암호화 키와 앱 ID가 클라이언트 발급값과 같은지 확인해 주세요.)`, note: "응답 복호화 실패" };
      }
    }
    const text = new TextDecoder().decode(buf);
    if (encMode === "field") {
      try {
        const parsed: unknown = JSON.parse(text);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          const obj = parsed as Record<string, unknown>;
          const encFields = Object.entries(obj).filter(([, v]) =>
            v && typeof v === "object" && typeof (v as { $enc?: unknown }).$enc === "string");
          if (encFields.length > 0) {
            for (const [k, v] of encFields) {
              obj[k] = await decryptFieldValue((v as { $enc: string }).$enc, encKey, cleanSlug, appId.trim());
            }
            return { text: pretty(JSON.stringify(obj)), note: `${t(lang, "pgDecrypted")} · 필드 ${encFields.length}개` };
          }
        }
      } catch { /* 평문이면 아래에서 그대로 표시 */ }
    }
    if (header === "aes-256-gcm") {
      try {
        const parsed: unknown = JSON.parse(text);
        if (isFieldPayload(parsed)) {
          const plain = await decryptField(parsed, encKey);
          return { text: pretty(plain), note: `${t(lang, "pgDecrypted")} · v1 봉투 ${fmtBytes(buf.length)} → 평문 ${fmtBytes(new TextEncoder().encode(plain).length)}` };
        }
      } catch { /* 평문 JSON이면 아래에서 그대로 표시 */ }
    }
    return { text: pretty(text) };
  };

  const call = async (label: string, method: string, path: string, init: { body?: BodyInit; json?: unknown; download?: boolean } = {}) => {
    const url = `/gw/${cleanSlug}${path}`;
    // 암호화 모드 사전 검사: 키가 잘못됐으면 호출 자체를 막아 원인을 분명히 합니다.
    if (encMode !== "off" && init.json !== undefined) {
      const problem = encryptionKeyProblem(encKey);
      if (problem) { toast(problem, "error"); return { status: 0, text: "" }; }
      if (encMode === "v2" && !appId.trim()) { toast("v2 암호화에는 앱 ID가 필요합니다(AAD에 포함됩니다).", "error"); return { status: 0, text: "" }; }
    }
    setBusy(label);
    const started = performance.now();
    const notes: string[] = [];
    try {
      const headers: Record<string, string> = {
        "x-client-app": "sunset-console-playground", "x-client-app-version": "1.0.0",
        "x-client-os": navigator.platform || "web", "x-client-device": "browser",
      };
      if (apiKey) headers["x-api-key"] = apiKey;
      if (sessionToken) headers["x-session-token"] = sessionToken;
      let body: BodyInit | undefined = init.body;
      if (init.json !== undefined) {
        const plain = JSON.stringify(init.json);
        const plainBytes = new TextEncoder().encode(plain).length;
        if (encMode === "v2") {
          const framed = await encryptV2(plain, encKey, cleanSlug, appId.trim());
          headers["Content-Type"] = "application/vnd.sunset.encrypted";
          headers["x-sunset-encrypted"] = "v2";
          headers["x-sunset-encrypt-response"] = "v2";
          body = framed as BodyInit;
          notes.push(`${t(lang, "pgEncryptedReq")} · v2 바이너리 평문 ${fmtBytes(plainBytes)} → ${fmtBytes(framed.length)} (오버헤드 ${framed.length - plainBytes}B)`);
        } else if (encMode === "field") {
          // 민감한 문자열 필드만 { $enc }로 감싸고 경로는 헤더에 나열합니다.
          const obj = (init.json && typeof init.json === "object" && !Array.isArray(init.json))
            ? { ...(init.json as Record<string, unknown>) } : null;
          if (!obj) { toast("필드 암호화는 JSON 객체 본문에만 쓸 수 있습니다.", "error"); return { status: 0, text: "" }; }
          const fields = Object.entries(obj).filter(([, v]) => typeof v === "string").map(([k]) => k);
          for (const k of fields) obj[k] = await encryptFieldValue(obj[k], encKey, cleanSlug, appId.trim());
          const payload = JSON.stringify(obj);
          headers["Content-Type"] = "application/json";
          headers["x-sunset-encrypted-fields"] = fields.join(",");
          body = payload;
          const payloadBytes = new TextEncoder().encode(payload).length;
          notes.push(`${t(lang, "pgEncryptedReq")} · 필드 암호화(${fields.join(", ")}) 평문 ${fmtBytes(plainBytes)} → ${fmtBytes(payloadBytes)} (오버헤드 ${payloadBytes - plainBytes}B)`);
        } else {
          headers["Content-Type"] = "application/json";
          body = plain;
        }
      }
      const res = await fetch(url, { method, headers, body, cache: "no-store" });
      const durationMs = Math.round(performance.now() - started);
      const picked: Record<string, string> = {};
      for (const h of ["x-sunset-request-id", "x-sunset-route", "x-sunset-duration-ms", "x-sunset-encrypted", "x-sunset-cache", "retry-after", "content-type"]) {
        const v = res.headers.get(h); if (v) picked[h] = v;
      }
      let text: string;
      if (init.download && res.ok) {
        const blob = await res.blob();
        const a = document.createElement("a");
        a.href = URL.createObjectURL(blob);
        a.download = path.split("/").filter(Boolean).slice(-2, -1)[0] || "download";
        a.click(); URL.revokeObjectURL(a.href);
        text = `파일 다운로드 완료 (${fmtBytes(blob.size)})`;
      } else {
        const read = await readResponse(res);
        text = read.text;
        if (read.note) notes.push(read.note);
      }
      setResults((p) => [{ label, method, url, status: res.status, durationMs, headers: picked, body: text.slice(0, 6000), at: new Date().toLocaleTimeString("ko-KR", { hour12: false }), encNote: notes.join(" · ") || undefined }, ...p].slice(0, 20));
      if (!res.ok) toast(`${label} 실패 — HTTP ${res.status}. 응답 본문을 확인해 주세요.`, "error");
      return { status: res.status, text };
    } catch (e) {
      const durationMs = Math.round(performance.now() - started);
      const message = e instanceof Error ? e.message : "네트워크 오류";
      setResults((p) => [{ label, method, url, status: 0, durationMs, headers: {}, body: `연결 실패: ${message}\n게이트웨이와 샘플 서비스가 실행 중인지 확인해 주세요.`, at: new Date().toLocaleTimeString("ko-KR", { hour12: false }), encNote: notes.join(" · ") || undefined }, ...p].slice(0, 20));
      toast("게이트웨이에 연결할 수 없습니다.", "error");
      return { status: 0, text: "" };
    } finally { setBusy(""); }
  };

  const issueSession = async () => {
    setBusy("세션 발급");
    const started = performance.now();
    try {
      const res = await fetch("/gw/_session", { method: "POST", headers: { "x-api-key": apiKey, "x-client-app": "sunset-console-playground" }, cache: "no-store" });
      const text = await res.text();
      let parsed: Record<string, unknown> = {};
      try { parsed = JSON.parse(text) as Record<string, unknown>; } catch { /* noop */ }
      if (res.ok && parsed.sessionToken) { setSessionToken(String(parsed.sessionToken)); toast("세션 토큰을 발급해 이후 호출에 자동 첨부합니다."); }
      else toast(`세션 발급 실패 — HTTP ${res.status}`, "error");
      setResults((p) => [{ label: L(lang, "세션 발급", "Issue session"), method: "POST", url: "/gw/_session", status: res.status, durationMs: Math.round(performance.now() - started), headers: {}, body: pretty(text), at: new Date().toLocaleTimeString("ko-KR", { hour12: false }) }, ...p].slice(0, 20));
    } catch { toast("게이트웨이에 연결할 수 없습니다.", "error"); }
    finally { setBusy(""); }
  };

  const upload = async (file: File) => {
    const form = new FormData(); form.append("file", file);
    await call("파일 업로드", "POST", "/files", { body: form });
  };

  const actions: { label: string; icon: React.ReactNode; run: () => void; primary?: boolean }[] = [
    { label: L(lang, "세션 발급", "Issue session"), icon: <KeyRound size={15} />, run: issueSession },
    { label: L(lang, "에코 호출", "Echo call"), icon: <Send size={15} />, run: () => call("에코", "GET", "/echo?from=playground") },
    { label: L(lang, "항목 목록", "List items"), icon: <List size={15} />, run: () => call("항목 목록", "GET", "/items") },
    { label: L(lang, "항목 등록", "Create item"), icon: <Plus size={15} />, run: async () => { const r = await call("항목 등록", "POST", "/items", { json: { name: itemName, description: "플레이그라운드에서 등록" } }); try { const j = JSON.parse(r.text) as Record<string, unknown>; const id = String(j.id ?? (j.item as Record<string, unknown> | undefined)?.id ?? ""); if (id) setItemId(id); } catch { /* noop */ } } },
    { label: L(lang, "항목 수정", "Update item"), icon: <RefreshCw size={15} />, run: () => itemId ? call("항목 수정", "PUT", `/items/${itemId}`, { json: { name: `${itemName} (수정됨)` } }) : toast("먼저 항목을 등록하거나 항목 ID를 입력해 주세요.", "error") },
    { label: L(lang, "항목 삭제", "Delete item"), icon: <Trash2 size={15} />, run: () => itemId ? call("항목 삭제", "DELETE", `/items/${itemId}`) : toast("먼저 항목을 등록하거나 항목 ID를 입력해 주세요.", "error") },
    { label: L(lang, "파일 목록", "List files"), icon: <List size={15} />, run: () => call("파일 목록", "GET", "/files") },
    { label: L(lang, "파일 업로드", "Upload file"), icon: <FileUp size={15} />, run: () => fileRef.current?.click() },
    { label: L(lang, "파일 다운로드", "Download file"), icon: <Download size={15} />, run: () => itemId ? call("파일 다운로드", "GET", `/files/${itemId}/download`, { download: true }) : toast("파일 목록에서 확인한 파일 ID를 항목 ID 칸에 입력해 주세요.", "error") },
  ];

  const keyProblem = encMode !== "off" ? encryptionKeyProblem(encKey) : null;

  return (
    <div>
      <div className="page-head">
        <div><h1>{L(lang, "플레이그라운드", "Playground")}</h1><div className="desc">{L(lang, "데모 클라이언트 키로 게이트웨이를 실제로 호출해 한 바퀴 흐름을 확인합니다. 호출은 요청 로그와 모니터링에 그대로 기록됩니다.", "Call the gateway for real with the demo client key. Calls are recorded in request logs and monitoring.")}</div></div>
      </div>
      <div className="alert info"><FlaskConical size={16} /><span>{L(lang, "데모 API 키는 클라이언트 화면에서 데모 클라이언트의 키를 발급받아 붙여 넣거나, 시드 문서에 명시된 고정 데모 키를 사용해 주세요. 키는 이 브라우저 밖으로 전송되지 않고 게이트웨이 호출 헤더에만 쓰입니다.", "Issue a key for the demo client on the Clients page and paste it here, or use the fixed demo key from the seed docs. The key never leaves this browser except in gateway call headers.")}</span></div>
      <div className="card card-pad" style={{ marginBottom: 16 }}>
        <div className="form-grid">
          <div className="field"><label>{L(lang, "라우트 슬러그", "Route slug")}</label><input className="input mono" value={slug} onChange={(e) => setSlug(e.target.value)} placeholder="sample" /></div>
          <div className="field"><label>{L(lang, "API 키", "API key")} <span className="hint">x-api-key</span></label><input className="input mono" type="password" value={apiKey} onChange={(e) => setApiKey(e.target.value)} placeholder={L(lang, "데모 키를 붙여 넣으세요", "Paste the demo key")} autoComplete="off" /></div>
          <div className="field"><label>{L(lang, "세션 토큰", "Session token")} <span className="hint">{L(lang, "발급 시 자동 입력", "filled on issue")}</span></label><input className="input mono" value={sessionToken} onChange={(e) => setSessionToken(e.target.value)} placeholder={L(lang, "세션 발급 버튼을 눌러 주세요", "Press Issue session")} /></div>
          <div className="field"><label>{L(lang, "항목 이름 / 항목·파일 ID", "Item name / item·file ID")}</label>
            <div style={{ display: "flex", gap: 8 }}>
              <input className="input" value={itemName} onChange={(e) => setItemName(e.target.value)} placeholder={L(lang, "항목 이름", "Item name")} />
              <input className="input mono" value={itemId} onChange={(e) => setItemId(e.target.value)} placeholder="ID" />
            </div></div>
        </div>

        <div className="field">
          <label>{t(lang, "pgEncMode")} <span className="hint">{L(lang, "기본은 TLS만으로 충분합니다. 본문 암호화는 필요한 라우트에서만 켜세요.", "TLS alone is enough by default. Enable body encryption only where needed.")}</span></label>
          <OptionCards ariaLabel={t(lang, "pgEncMode")} value={encMode}
            onChange={(v) => setEncMode(v as PlaygroundEncryption)}
            options={[
              { value: "off", label: t(lang, "pgEncOff"), desc: L(lang, "평문 JSON으로 보냅니다. 전송 구간은 TLS가 보호합니다.", "Sends plaintext JSON. TLS protects the transport."), icon: <ShieldCheck size={15} /> },
              { value: "v2", label: t(lang, "pgEncV2"), desc: L(lang, "[0x02][nonce][암호문] 바이너리 프레이밍. 오버헤드는 고정 29바이트로 가장 가볍습니다.", "[0x02][nonce][ciphertext] binary framing. Fixed 29-byte overhead, the lightest option."), icon: <Lock size={15} /> },
              { value: "field", label: t(lang, "pgEncField"), desc: L(lang, "민감한 필드만 { $enc }로 감싸고 나머지는 평문 JSON으로 보냅니다.", "Wraps only sensitive fields in { $enc }; the rest stays plaintext JSON."), icon: <LockOpen size={15} /> },
            ]} />
        </div>
        {encMode !== "off" && (
          <div className="form-grid">
            <div className="field"><label>{t(lang, "pgAppId")} <span className="hint">v2 AAD에 포함 · 클라이언트 앱 ID와 같아야 합니다</span></label>
              <input className="input mono" value={appId} onChange={(e) => setAppId(e.target.value)} placeholder="demo-web" /></div>
            <div className="field"><label>{t(lang, "pgEncKey")} <span className="hint">base64 32바이트 · 발급 시 한 번만 표시됩니다</span></label>
              <input className="input mono" type="password" value={encKey} onChange={(e) => setEncKey(e.target.value)} placeholder="발급받은 암호화 키를 붙여 넣으세요" autoComplete="off" />
              {keyProblem
                ? <span className="hint" style={{ color: "var(--red)" }}>{keyProblem}</span>
                : <span className="hint">항목 등록·수정 같은 JSON 본문 호출이 암호화되고, 암호화된 응답은 자동으로 복호화해 표시합니다. 파일 업로드·다운로드는 암호화 대상이 아닙니다.</span>}
            </div>
          </div>
        )}

        <input ref={fileRef} type="file" style={{ display: "none" }} onChange={(e) => { const f = e.target.files?.[0]; if (f) void upload(f); e.target.value = ""; }} />
        <div className="pg-actions">
          {actions.map((a) => (
            <button key={a.label} type="button" className="btn" disabled={!!busy} onClick={a.run}>{busy === a.label ? <Play size={15} /> : a.icon}{busy === a.label ? L(lang, "호출 중…", "Calling…") : a.label}</button>
          ))}
        </div>
      </div>
      <div className="card">
        <div className="card-head"><Send size={16} color="var(--accent)" /><h3>{L(lang, "요청·응답 기록", "Request · response history")}</h3>
          {results.length > 0 && <button type="button" className="btn btn-sm" onClick={() => setResults([])}><Trash2 size={14} />{L(lang, "기록 지우기", "Clear history")}</button>}</div>
        {results.length === 0 ? <div className="state"><FlaskConical size={34} /><div className="state-title">{L(lang, "아직 호출 기록이 없습니다", "No calls yet")}</div><div>{L(lang, "위 버튼으로 게이트웨이를 호출하면 요청과 응답이 여기에 표시됩니다.", "Call the gateway with the buttons above and requests/responses appear here.")}</div></div> : (
          <div style={{ padding: 16, display: "flex", flexDirection: "column", gap: 14 }}>
            {results.map((r, i) => (
              <div key={i} style={{ border: "1px solid var(--border-soft)", borderRadius: 8, overflow: "hidden" }}>
                <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap", padding: "10px 14px", background: "var(--surface2)", borderBottom: "1px solid var(--border-soft)" }}>
                  <strong>{r.label}</strong><span className="method">{r.method}</span><span className="mono small">{r.url}</span>
                  <span style={{ flex: 1 }} />
                  <span className={`badge ${r.status >= 200 && r.status < 300 ? "green" : r.status >= 400 ? "red" : "yellow"}`}>HTTP {r.status || L(lang, "연결 실패", "connection failed")}</span>
                  <span className="badge">{r.durationMs}ms</span><span className="muted small">{r.at}</span>
                </div>
                {r.encNote && <div className="small" style={{ padding: "8px 14px 0", display: "flex", gap: 6, alignItems: "center", color: "var(--muted)" }}><Lock size={12} color="var(--accent)" />{r.encNote}</div>}
                {Object.keys(r.headers).length > 0 && <div className="small mono muted" style={{ padding: "8px 14px 0", whiteSpace: "pre-wrap" }}>{Object.entries(r.headers).map(([k, v]) => `${k}: ${v}`).join("\n")}</div>}
                <pre className="code" style={{ border: "none", borderRadius: 0, background: "transparent" }}>{r.body || L(lang, "(본문 없음)", "(empty body)")}</pre>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

function pretty(text: string): string {
  try { return JSON.stringify(JSON.parse(text), null, 2); } catch { return text; }
}
