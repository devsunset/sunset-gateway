"use client";
import { useRef, useState } from "react";
import { Download, FileUp, FlaskConical, KeyRound, List, Play, Plus, RefreshCw, Send, Trash2 } from "lucide-react";
import { fmtBytes } from "@/lib/format";
import { useToast } from "@/components/ui";

interface Result { label: string; method: string; url: string; status: number; durationMs: number; headers: Record<string, string>; body: string; at: string; }

export default function PlaygroundPage() {
  const toast = useToast();
  const [slug, setSlug] = useState("sample");
  const [apiKey, setApiKey] = useState("sg_demo_local_only_change_me");
  const [sessionToken, setSessionToken] = useState("");
  const [itemName, setItemName] = useState("테스트 항목");
  const [itemId, setItemId] = useState("");
  const [results, setResults] = useState<Result[]>([]);
  const [busy, setBusy] = useState("");
  const fileRef = useRef<HTMLInputElement>(null);

  const call = async (label: string, method: string, path: string, init: { body?: BodyInit; json?: unknown; download?: boolean } = {}) => {
    const url = `/gw/${slug.replace(/^\/|\/$/g, "")}${path}`;
    setBusy(label);
    const started = performance.now();
    try {
      const headers: Record<string, string> = {
        "x-client-app": "sunset-console-playground", "x-client-app-version": "1.0.0",
        "x-client-os": navigator.platform || "web", "x-client-device": "browser",
      };
      if (apiKey) headers["x-api-key"] = apiKey;
      if (sessionToken) headers["x-session-token"] = sessionToken;
      let body: BodyInit | undefined = init.body;
      if (init.json !== undefined) { headers["Content-Type"] = "application/json"; body = JSON.stringify(init.json); }
      const res = await fetch(url, { method, headers, body, cache: "no-store" });
      const durationMs = Math.round(performance.now() - started);
      const picked: Record<string, string> = {};
      for (const h of ["x-sunset-request-id", "x-sunset-route", "x-sunset-duration-ms", "retry-after", "content-type"]) {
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
        text = await res.text();
        try { text = JSON.stringify(JSON.parse(text), null, 2); } catch { /* 원문 유지 */ }
      }
      setResults((p) => [{ label, method, url, status: res.status, durationMs, headers: picked, body: text.slice(0, 6000), at: new Date().toLocaleTimeString("ko-KR", { hour12: false }) }, ...p].slice(0, 20));
      if (!res.ok) toast(`${label} 실패 — HTTP ${res.status}. 응답 본문을 확인해 주세요.`, "error");
      return { status: res.status, text };
    } catch (e) {
      const durationMs = Math.round(performance.now() - started);
      const message = e instanceof Error ? e.message : "네트워크 오류";
      setResults((p) => [{ label, method, url, status: 0, durationMs, headers: {}, body: `연결 실패: ${message}\n게이트웨이와 샘플 서비스가 실행 중인지 확인해 주세요.`, at: new Date().toLocaleTimeString("ko-KR", { hour12: false }) }, ...p].slice(0, 20));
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
      setResults((p) => [{ label: "세션 발급", method: "POST", url: "/gw/_session", status: res.status, durationMs: Math.round(performance.now() - started), headers: {}, body: (() => { try { return JSON.stringify(parsed, null, 2); } catch { return text; } })(), at: new Date().toLocaleTimeString("ko-KR", { hour12: false }) }, ...p].slice(0, 20));
    } catch { toast("게이트웨이에 연결할 수 없습니다.", "error"); }
    finally { setBusy(""); }
  };

  const upload = async (file: File) => {
    const form = new FormData(); form.append("file", file);
    await call("파일 업로드", "POST", "/files", { body: form });
  };

  const actions: { label: string; icon: React.ReactNode; run: () => void; primary?: boolean }[] = [
    { label: "세션 발급", icon: <KeyRound size={15} />, run: issueSession },
    { label: "에코 호출", icon: <Send size={15} />, run: () => call("에코", "GET", "/echo?from=playground") },
    { label: "항목 목록", icon: <List size={15} />, run: () => call("항목 목록", "GET", "/items") },
    { label: "항목 등록", icon: <Plus size={15} />, run: async () => { const r = await call("항목 등록", "POST", "/items", { json: { name: itemName, description: "플레이그라운드에서 등록" } }); try { const j = JSON.parse(r.text) as Record<string, unknown>; const id = String(j.id ?? (j.item as Record<string, unknown> | undefined)?.id ?? ""); if (id) setItemId(id); } catch { /* noop */ } } },
    { label: "항목 수정", icon: <RefreshCw size={15} />, run: () => itemId ? call("항목 수정", "PUT", `/items/${itemId}`, { json: { name: `${itemName} (수정됨)` } }) : toast("먼저 항목을 등록하거나 항목 ID를 입력해 주세요.", "error") },
    { label: "항목 삭제", icon: <Trash2 size={15} />, run: () => itemId ? call("항목 삭제", "DELETE", `/items/${itemId}`) : toast("먼저 항목을 등록하거나 항목 ID를 입력해 주세요.", "error") },
    { label: "파일 목록", icon: <List size={15} />, run: () => call("파일 목록", "GET", "/files") },
    { label: "파일 업로드", icon: <FileUp size={15} />, run: () => fileRef.current?.click() },
    { label: "파일 다운로드", icon: <Download size={15} />, run: () => itemId ? call("파일 다운로드", "GET", `/files/${itemId}/download`, { download: true }) : toast("파일 목록에서 확인한 파일 ID를 항목 ID 칸에 입력해 주세요.", "error") },
  ];

  return (
    <div>
      <div className="page-head">
        <div><h1>플레이그라운드</h1><div className="desc">데모 클라이언트 키로 게이트웨이를 실제로 호출해 한 바퀴 흐름을 확인합니다. 호출은 요청 로그와 모니터링에 그대로 기록됩니다.</div></div>
      </div>
      <div className="alert info"><FlaskConical size={16} /><span>데모 API 키는 클라이언트 화면에서 데모 클라이언트의 키를 발급받아 붙여 넣거나, 시드 문서에 명시된 고정 데모 키를 사용해 주세요. 키는 이 브라우저 밖으로 전송되지 않고 게이트웨이 호출 헤더에만 쓰입니다.</span></div>
      <div className="card card-pad" style={{ marginBottom: 16 }}>
        <div className="form-grid">
          <div className="field"><label>라우트 슬러그</label><input className="input mono" value={slug} onChange={(e) => setSlug(e.target.value)} placeholder="sample" /></div>
          <div className="field"><label>API 키 <span className="hint">x-api-key</span></label><input className="input mono" type="password" value={apiKey} onChange={(e) => setApiKey(e.target.value)} placeholder="데모 키를 붙여 넣으세요" autoComplete="off" /></div>
          <div className="field"><label>세션 토큰 <span className="hint">발급 시 자동 입력</span></label><input className="input mono" value={sessionToken} onChange={(e) => setSessionToken(e.target.value)} placeholder="세션 발급 버튼을 눌러 주세요" /></div>
          <div className="field"><label>항목 이름 / 항목·파일 ID</label>
            <div style={{ display: "flex", gap: 8 }}>
              <input className="input" value={itemName} onChange={(e) => setItemName(e.target.value)} placeholder="항목 이름" />
              <input className="input mono" value={itemId} onChange={(e) => setItemId(e.target.value)} placeholder="ID" />
            </div></div>
        </div>
        <input ref={fileRef} type="file" style={{ display: "none" }} onChange={(e) => { const f = e.target.files?.[0]; if (f) void upload(f); e.target.value = ""; }} />
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill,minmax(150px,1fr))", gap: 8 }}>
          {actions.map((a) => (
            <button key={a.label} type="button" className="btn" disabled={!!busy} onClick={a.run}>{busy === a.label ? <Play size={15} /> : a.icon}{busy === a.label ? "호출 중…" : a.label}</button>
          ))}
        </div>
      </div>
      <div className="card">
        <div className="card-head"><Send size={16} color="var(--accent)" /><h3>요청·응답 기록</h3>
          {results.length > 0 && <button type="button" className="btn btn-sm" onClick={() => setResults([])}><Trash2 size={14} />기록 지우기</button>}</div>
        {results.length === 0 ? <div className="state"><FlaskConical size={34} /><div className="state-title">아직 호출 기록이 없습니다</div><div>위 버튼으로 게이트웨이를 호출하면 요청과 응답이 여기에 표시됩니다.</div></div> : (
          <div style={{ padding: 16, display: "flex", flexDirection: "column", gap: 14 }}>
            {results.map((r, i) => (
              <div key={i} style={{ border: "1px solid var(--border-soft)", borderRadius: 8, overflow: "hidden" }}>
                <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap", padding: "10px 14px", background: "var(--surface2)", borderBottom: "1px solid var(--border-soft)" }}>
                  <strong>{r.label}</strong><span className="method">{r.method}</span><span className="mono small">{r.url}</span>
                  <span style={{ flex: 1 }} />
                  <span className={`badge ${r.status >= 200 && r.status < 300 ? "green" : r.status >= 400 ? "red" : "yellow"}`}>HTTP {r.status || "연결 실패"}</span>
                  <span className="badge">{r.durationMs}ms</span><span className="muted small">{r.at}</span>
                </div>
                {Object.keys(r.headers).length > 0 && <div className="small mono muted" style={{ padding: "8px 14px 0" }}>{Object.entries(r.headers).map(([k, v]) => `${k}: ${v}`).join("\n")}</div>}
                <pre className="code" style={{ border: "none", borderRadius: 0, background: "transparent" }}>{r.body || "(본문 없음)"}</pre>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
