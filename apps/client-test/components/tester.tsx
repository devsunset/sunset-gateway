"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Activity, AlertTriangle, Boxes, Cable, Check, Code2, Copy, Database, Download, FileUp,
  FlaskConical, Gauge, HeartPulse, KeyRound, ListPlus, Lock, LogIn, LogOut, MonitorSmartphone, Moon, Play,
  Plus, Radio, RefreshCw, Rocket, Search, Send, ShieldAlert, ShieldCheck, Square, Sun,
  Sunset, Timer, Trash2, Upload, UserRound, Wifi, Zap,
} from "lucide-react";
import { SunsetGatewayClient, SunsetGatewayError } from "@sunset/gateway-sdk";
import {
  createInstrumentedFetch, formatBytes, maskSecret, nextId, percentile,
  type CaptureContext, type Exchange,
} from "@/lib/instrument";
import { Inspector } from "@/components/inspector";
import { Field, SecretInput, Select, StatusIcon } from "@/components/ui";

// 로컬 데모 전용 기본값 (apps/gateway/src/config.ts DEMO_* 와 동일). 운영에서는 반드시 교체·삭제.
const DEMO_API_KEY = "sg_demo_local_only_change_me";
const DEMO_ENCRYPTION_KEY_B64 = "MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY="; // 0123456789abcdef0123456789abcdef
const ROUTE = "sample";

// 시나리오 순서는 HTML 클라이언트(clients/web)와 Android 앱(clients/android)과 통일합니다:
// 연결 → 로그인 → 세션 → 에코 → CRUD → 파일 → 암호화 → SSE/WS → 오류 → 로그아웃
type ScenarioId =
  | "overview" | "auth" | "session" | "echo" | "crud" | "files" | "crypto"
  | "sse" | "ws" | "errors" | "ratelimit" | "load" | "runall" | "sdk";

interface Item { id: string; name: string; description: string; category: string; price: number; stock: number; createdAt: string; updatedAt: string }
interface FileMeta { id: string; originalName: string; size: number; mimeType: string; uploadedAt: string }
interface StepState { name: string; state: "idle" | "running" | "pass" | "fail"; detail: string; ms: number | null; status: number | null }
interface CryptoRow { mode: string; ok: boolean; status: number | null; requestBytes: number; responseBytes: number; ms: number; note: string }
interface StreamLine { time: string; direction: "in" | "out" | "sys"; text: string }

const CATEGORIES = ["문서", "전자기기", "생활용품", "소프트웨어", "기타"];

function nowTime(): string {
  return new Date().toLocaleTimeString("ko-KR", { hour12: false });
}
function errorText(error: unknown): string {
  if (error instanceof SunsetGatewayError) return `HTTP ${error.status} · ${error.code} · ${error.message}`;
  if (error instanceof Error) return `${error.name}: ${error.message}`;
  return String(error);
}
function statusOf(error: unknown): number | null {
  return error instanceof SunsetGatewayError ? error.status : null;
}

export default function Tester() {
  const [theme, setTheme] = useState<"dark" | "light" | "sunset">("dark");
  const [scenario, setScenario] = useState<ScenarioId>("overview");
  const [gatewayUrl, setGatewayUrl] = useState(process.env.NEXT_PUBLIC_GATEWAY_URL || "http://localhost:8280");
  const [consoleUrl, setConsoleUrl] = useState(process.env.NEXT_PUBLIC_CONSOLE_URL || "http://localhost:3200");
  const [apiKey, setApiKey] = useState(DEMO_API_KEY);
  const [encKey, setEncKey] = useState(DEMO_ENCRYPTION_KEY_B64);
  const [appId, setAppId] = useState("demo-web");

  const [exchanges, setExchanges] = useState<Exchange[]>([]);
  const [selectedExchange, setSelectedExchange] = useState<number | null>(null);
  const [toast, setToast] = useState<{ text: string; error: boolean } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [scenarioState, setScenarioState] = useState<Partial<Record<ScenarioId, "pass" | "fail">>>({});

  const [connection, setConnection] = useState<"unknown" | "ok" | "bad">("unknown");
  const [health, setHealth] = useState<Record<string, unknown> | null>(null);
  const [ready, setReady] = useState<Record<string, unknown> | null>(null);

  const [sessionToken, setSessionToken] = useState<string | null>(null);
  const [sessionExpiresAt, setSessionExpiresAt] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(Date.now());

  const [username, setUsername] = useState("demo");
  const [password, setPassword] = useState("demo1234");
  const [authToken, setAuthToken] = useState<string | null>(null);
  const [authUser, setAuthUser] = useState<{ username: string; displayName: string } | null>(null);

  const [items, setItems] = useState<Item[]>([]);
  const [itemSearch, setItemSearch] = useState("");
  const [itemCategory, setItemCategory] = useState("");
  const [editingId, setEditingId] = useState<string | null>(null);
  const [itemForm, setItemForm] = useState({ name: "", description: "", category: "문서", price: "10000", stock: "10" });

  const [files, setFiles] = useState<FileMeta[]>([]);
  const [uploadProgress, setUploadProgress] = useState<{ name: string; loaded: number; total: number; percent: number } | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const [cryptoPayload, setCryptoPayload] = useState(
    JSON.stringify({ message: "게이트웨이 암호화 비교 테스트", secret: "주민등록번호 대신 쓰는 비밀값", password: "p@ssw0rd-demo", amount: 125000 }, null, 2),
  );
  const [cryptoRows, setCryptoRows] = useState<CryptoRow[]>([]);

  const [sseRunning, setSseRunning] = useState(false);
  const [sseLines, setSseLines] = useState<StreamLine[]>([]);
  const sseAbortRef = useRef<AbortController | null>(null);

  const [wsConnected, setWsConnected] = useState(false);
  const [wsLines, setWsLines] = useState<StreamLine[]>([]);
  const [wsInput, setWsInput] = useState("안녕하세요, 게이트웨이!");
  const wsRef = useRef<WebSocket | null>(null);

  const [rateResult, setRateResult] = useState<{ sent: number; ok: number; limited: number; retryAfter: string | null; ms: number } | null>(null);
  const [errorResults, setErrorResults] = useState<Array<{ name: string; expected: string; actual: string; pass: boolean }>>([]);
  const [loadCount, setLoadCount] = useState(100);
  const [loadConcurrency, setLoadConcurrency] = useState(10);
  const [loadResult, setLoadResult] = useState<{ total: number; ok: number; fail: number; p50: number; p95: number; max: number; rps: number; ms: number } | null>(null);

  const [steps, setSteps] = useState<StepState[]>([]);
  const [echoResult, setEchoResult] = useState<Record<string, unknown> | null>(null);

  // 비동기 콜백에서 최신 값을 읽기 위한 ref
  const settingsRef = useRef({ apiKey, encKey, appId, sessionToken, authToken, gatewayUrl });
  settingsRef.current = { apiKey, encKey, appId, sessionToken, authToken, gatewayUrl };
  const captureRef = useRef<CaptureContext>({ label: "요청" });
  const suppressRef = useRef(0);

  const pushExchange = useCallback((exchange: Exchange) => {
    if (suppressRef.current > 0) return;
    setExchanges((prev) => [exchange, ...prev].slice(0, 200));
    setSelectedExchange(exchange.id);
  }, []);

  const instrumentedFetch = useMemo(
    () => createInstrumentedFetch(pushExchange, () => captureRef.current),
    [pushExchange],
  );

  const showToast = useCallback((text: string, error = false) => {
    setToast({ text, error });
    setTimeout(() => setToast(null), 4200);
  }, []);

  /** SDK 클라이언트 생성. 실제 호출은 같은 오리진 프록시(rewrite)를 거칩니다. */
  const makeClient = useCallback((overrides: { apiKey?: string; encKey?: string; timeoutMs?: number; sessionToken?: string | null } = {}) => {
    const settings = settingsRef.current;
    return new SunsetGatewayClient({
      baseUrl: window.location.origin,
      apiKey: overrides.apiKey ?? settings.apiKey,
      app: settings.appId,
      appId: settings.appId,
      appVersion: "1.0.0",
      os: "Web",
      device: "client-test",
      encryptionKey: overrides.encKey ?? settings.encKey,
      sessionToken: overrides.sessionToken !== undefined ? overrides.sessionToken ?? undefined : settings.sessionToken ?? undefined,
      timeoutMs: overrides.timeoutMs,
      fetch: instrumentedFetch,
    });
  }, [instrumentedFetch]);

  const clientHeaders = useCallback((): Record<string, string> => {
    const settings = settingsRef.current;
    const headers: Record<string, string> = {
      "x-api-key": settings.apiKey,
      "x-client-app": settings.appId,
      "x-client-app-version": "1.0.0",
      "x-client-os": "Web",
      "x-client-device": "client-test",
    };
    if (settings.sessionToken) headers["x-session-token"] = settings.sessionToken;
    return headers;
  }, []);

  /** 라벨을 붙여 실제 호출을 실행하고 성공/실패를 토스트·시나리오 상태에 반영합니다. */
  const run = useCallback(async <T,>(
    busyKey: string,
    label: string,
    fn: () => Promise<T>,
    options: { scenario?: ScenarioId; plaintext?: string; silent?: boolean } = {},
  ): Promise<T> => {
    setBusy(busyKey);
    captureRef.current = { label, plaintext: options.plaintext };
    try {
      const result = await fn();
      if (options.scenario) setScenarioState((prev) => ({ ...prev, [options.scenario as ScenarioId]: "pass" }));
      if (!options.silent) showToast(`${label} 완료`);
      return result;
    } catch (error) {
      if (options.scenario) setScenarioState((prev) => ({ ...prev, [options.scenario as ScenarioId]: "fail" }));
      if (!options.silent) showToast(`${label} 실패 — ${errorText(error)}`, true);
      throw error;
    } finally {
      setBusy(null);
    }
  }, [showToast]);

  const addManualExchange = useCallback((partial: Partial<Exchange> & { label: string; method: string; url: string }) => {
    const exchange: Exchange = {
      id: nextId(), startedAt: Date.now(), durationMs: 0, status: null, error: null,
      requestHeaders: {}, requestBytes: 0, requestPreview: "", requestEncrypted: false,
      responseHeaders: {}, responseBytes: 0, responsePreview: "", responseEncrypted: false,
      requestId: null, traceparent: null, gatewayDurationMs: null, plaintext: null, kind: "http",
      ...partial,
    };
    setExchanges((prev) => [exchange, ...prev].slice(0, 200));
    setSelectedExchange(exchange.id);
    return exchange;
  }, []);

  // ---------- 핵심 동작 (UI와 원클릭 시나리오가 공유) ----------
  const checkConnection = useCallback(async () => {
    captureRef.current = { label: "연결 확인 GET /health" };
    const healthRes = await instrumentedFetch("/health");
    const healthBody = (await healthRes.json().catch(() => null)) as Record<string, unknown> | null;
    setHealth(healthBody);
    captureRef.current = { label: "준비 상태 GET /ready" };
    const readyRes = await instrumentedFetch("/ready");
    const readyBody = (await readyRes.json().catch(() => null)) as Record<string, unknown> | null;
    setReady(readyBody);
    const ok = healthRes.ok;
    setConnection(ok ? "ok" : "bad");
    return { healthStatus: healthRes.status, readyStatus: readyRes.status, readyBody };
  }, [instrumentedFetch]);

  const createSession = useCallback(async () => {
    const session = await makeClient({ sessionToken: null }).createSession();
    setSessionToken(session.sessionToken);
    setSessionExpiresAt(session.expiresAt);
    return session;
  }, [makeClient]);

  const login = useCallback(async (user = username, pass = password) => {
    const result = await makeClient().post<{ token: string; user: { username: string; displayName: string } }>(
      ROUTE, "/auth/login", { username: user, password: pass },
    );
    setAuthToken(result.token);
    setAuthUser(result.user);
    return result;
  }, [makeClient, username, password]);

  const fetchItems = useCallback(async (q = itemSearch, category = itemCategory) => {
    const result = await makeClient().get<{ items: Item[]; total: number }>(ROUTE, "/items", {
      query: { q: q || undefined, category: category || undefined, pageSize: 50, sort: "createdAt", order: "desc" },
    });
    setItems(result.items);
    return result;
  }, [makeClient, itemSearch, itemCategory]);

  const fetchFiles = useCallback(async () => {
    const result = await makeClient().get<{ items: FileMeta[]; total: number }>(ROUTE, "/files", { query: { pageSize: 50 } });
    setFiles(result.items);
    return result;
  }, [makeClient]);

  /** 진행률을 실제 측정하기 위해 업로드만 XMLHttpRequest로 보냅니다(헤더는 SDK와 동일). */
  const uploadWithProgress = useCallback((file: Blob, filename: string) => new Promise<{ file: FileMeta }>((resolve, reject) => {
    const startedAt = performance.now();
    const form = new FormData();
    form.append("file", file, filename);
    const xhr = new XMLHttpRequest();
    xhr.open("POST", `/gw/${ROUTE}/files`);
    for (const [key, value] of Object.entries(clientHeaders())) xhr.setRequestHeader(key, value);
    setUploadProgress({ name: filename, loaded: 0, total: file.size, percent: 0 });
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable) {
        setUploadProgress({ name: filename, loaded: event.loaded, total: event.total, percent: Math.round((event.loaded / event.total) * 100) });
      }
    };
    xhr.onload = () => {
      const durationMs = performance.now() - startedAt;
      let body: unknown = null;
      try { body = JSON.parse(xhr.responseText); } catch { body = xhr.responseText; }
      addManualExchange({
        label: `파일 업로드 ${filename}`, method: "POST", url: `${window.location.origin}/gw/${ROUTE}/files`,
        durationMs, status: xhr.status, kind: "upload",
        requestHeaders: { ...clientHeaders(), "x-api-key": maskSecret(settingsRef.current.apiKey), "content-type": "multipart/form-data" },
        requestBytes: file.size, requestPreview: `multipart/form-data\nfile: "${filename}" (${file.size}바이트)`,
        responseBytes: new TextEncoder().encode(xhr.responseText).length,
        responsePreview: JSON.stringify(body, null, 2),
        requestId: xhr.getResponseHeader("x-sunset-request-id") ?? xhr.getResponseHeader("x-request-id"),
        gatewayDurationMs: Number(xhr.getResponseHeader("x-sunset-duration-ms")) || null,
      });
      setUploadProgress((prev) => (prev ? { ...prev, percent: 100, loaded: prev.total } : prev));
      if (xhr.status >= 200 && xhr.status < 300) resolve(body as { file: FileMeta });
      else reject(new SunsetGatewayError(xhr.status, (body as { error?: { code?: string } })?.error?.code ?? "UPLOAD_FAILED", `업로드 실패 (HTTP ${xhr.status})`, body));
    };
    xhr.onerror = () => reject(new Error("업로드 중 네트워크 오류가 발생했습니다."));
    xhr.send(form);
  }), [addManualExchange, clientHeaders]);

  // 스킨 복원 + 최초 연결 확인 + 세션 카운트다운
  useEffect(() => {
    const saved = window.localStorage.getItem("sunset-client-test-theme");
    if (saved === "light" || saved === "sunset" || saved === "dark") {
      setTheme(saved);
      document.documentElement.dataset.theme = saved;
    }
    void checkConnection().catch(() => setConnection("bad"));
    const timer = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const applyTheme = (next: "dark" | "light" | "sunset") => {
    setTheme(next);
    document.documentElement.dataset.theme = next;
    window.localStorage.setItem("sunset-client-test-theme", next);
  };

  const sessionRemainingSec = sessionExpiresAt
    ? Math.max(0, Math.floor((new Date(sessionExpiresAt).getTime() - nowMs) / 1000))
    : null;

  // ---------- 암호화 비교 ----------
  const runCryptoCompare = async () => {
    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(cryptoPayload) as Record<string, unknown>;
    } catch {
      showToast("페이로드 JSON 형식이 올바르지 않습니다.", true);
      return;
    }
    const plaintext = JSON.stringify(payload, null, 2);
    const modes: Array<{ mode: string; label: string; options: { encrypt?: boolean; encryptFields?: string[] }; note: string }> = [
      { mode: "끄기 (평문)", label: "암호화 끄기 — POST /echo", options: {}, note: "기준값" },
      { mode: "v2 본문 전체", label: "v2 본문 암호화 — POST /echo", options: { encrypt: true }, note: "고정 29바이트 오버헤드, 응답도 v2" },
      { mode: "필드 암호화", label: "필드 암호화(secret·password) — POST /echo", options: { encryptFields: ["secret", "password"] }, note: "민감 필드만 $enc로 치환" },
    ];
    const rows: CryptoRow[] = [];
    setCryptoRows([]);
    for (const mode of modes) {
      const before = exchanges.length;
      void before;
      const startedAt = performance.now();
      captureRef.current = { label: mode.label, plaintext };
      try {
        await makeClient().post(ROUTE, "/echo", payload, mode.options);
        // 방금 기록된 교환에서 실제 바이트를 읽습니다.
        await new Promise((resolve) => setTimeout(resolve, 30));
        rows.push({ mode: mode.mode, ok: true, status: 200, requestBytes: -1, responseBytes: -1, ms: performance.now() - startedAt, note: mode.note });
      } catch (error) {
        rows.push({ mode: mode.mode, ok: false, status: statusOf(error), requestBytes: 0, responseBytes: 0, ms: performance.now() - startedAt, note: errorText(error) });
      }
      setCryptoRows([...rows]);
    }
    // 교환 기록(최신순)에서 이번 3건의 실제 바이트를 채웁니다.
    setExchanges((current) => {
      const recent = current.slice(0, 3).reverse();
      const filled = rows.map((row, index) => {
        const exchange = recent[index];
        return exchange && row.ok
          ? { ...row, status: exchange.status, requestBytes: exchange.requestBytes, responseBytes: exchange.responseBytes, ms: exchange.durationMs }
          : row;
      });
      setCryptoRows(filled);
      return current;
    });
    const allOk = rows.every((row) => row.ok);
    setScenarioState((prev) => ({ ...prev, crypto: allOk ? "pass" : "fail" }));
    showToast(allOk ? "암호화 비교 완료 — 전송 바이트와 소요 시간을 표에서 확인하십시오." : "암호화 비교 중 실패가 있습니다.", !allOk);
  };

  // ---------- SSE ----------
  const startSse = async () => {
    if (sseRunning) return;
    const controller = new AbortController();
    sseAbortRef.current = controller;
    setSseRunning(true);
    setSseLines([{ time: nowTime(), direction: "sys", text: `GET /gw/${ROUTE}/events 연결 중… (프록시 경유, 헤더 인증)` }]);
    captureRef.current = { label: "SSE 수신 GET /events", kind: "sse" };
    try {
      const response = await instrumentedFetch(`/gw/${ROUTE}/events`, {
        headers: { ...clientHeaders(), accept: "text/event-stream" },
        signal: controller.signal,
      });
      if (!response.ok || !response.body) throw new Error(`SSE 연결 실패 (HTTP ${response.status})`);
      setSseLines((prev) => [...prev, { time: nowTime(), direction: "sys", text: `연결됨 HTTP ${response.status} · 추적 ID ${response.headers.get("x-sunset-request-id") ?? "-"}` }]);
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const chunks = buffer.split("\n\n");
        buffer = chunks.pop() ?? "";
        for (const chunk of chunks) {
          const dataLine = chunk.split("\n").find((line) => line.startsWith("data:"));
          if (dataLine) {
            setSseLines((prev) => [...prev.slice(-99), { time: nowTime(), direction: "in", text: dataLine.slice(5).trim() }]);
          }
        }
      }
      setSseLines((prev) => [...prev, { time: nowTime(), direction: "sys", text: "스트림이 종료되었습니다." }]);
    } catch (error) {
      if ((error as Error).name === "AbortError") {
        setSseLines((prev) => [...prev, { time: nowTime(), direction: "sys", text: "사용자가 수신을 중지했습니다." }]);
      } else {
        setSseLines((prev) => [...prev, { time: nowTime(), direction: "sys", text: `오류: ${errorText(error)}` }]);
        setScenarioState((prev) => ({ ...prev, sse: "fail" }));
      }
    } finally {
      setSseRunning(false);
      sseAbortRef.current = null;
    }
  };
  const stopSse = () => sseAbortRef.current?.abort();

  // ---------- WebSocket (프록시 불가 → 게이트웨이 직접 연결) ----------
  const wsUrl = useMemo(() => {
    const base = gatewayUrl.replace(/\/$/, "").replace(/^http/, "ws");
    const params = new URLSearchParams({ api_key: apiKey });
    if (sessionToken) params.set("session_token", sessionToken);
    return `${base}/gw/${ROUTE}/ws/echo?${params.toString()}`;
  }, [gatewayUrl, apiKey, sessionToken]);

  const connectWs = () => {
    if (wsRef.current) return;
    const startedAt = performance.now();
    setWsLines((prev) => [...prev, { time: nowTime(), direction: "sys", text: `연결 중… ${wsUrl.replace(apiKey, maskSecret(apiKey))}` }]);
    const socket = new WebSocket(wsUrl);
    wsRef.current = socket;
    socket.onopen = () => {
      setWsConnected(true);
      setScenarioState((prev) => ({ ...prev, ws: "pass" }));
      setWsLines((prev) => [...prev, { time: nowTime(), direction: "sys", text: "연결됨 (HTTP 101 Switching Protocols)" }]);
      addManualExchange({
        label: "WebSocket 연결 /ws/echo (직접 연결)", method: "GET", url: wsUrl.replace(apiKey, maskSecret(apiKey)),
        durationMs: performance.now() - startedAt, status: 101, kind: "ws",
        requestPreview: "Upgrade: websocket (브라우저 WebSocket은 헤더를 못 붙여 ?api_key= 쿼리로 인증)",
        responsePreview: "101 Switching Protocols — 이후 메시지는 단말 화면에 표시됩니다.",
      });
    };
    socket.onmessage = (event) => {
      setWsLines((prev) => [...prev.slice(-99), { time: nowTime(), direction: "in", text: String(event.data) }]);
    };
    socket.onerror = () => {
      setWsLines((prev) => [...prev, { time: nowTime(), direction: "sys", text: "오류: 연결에 실패했습니다. 게이트웨이 주소와 API 키를 확인하십시오." }]);
      setScenarioState((prev) => ({ ...prev, ws: "fail" }));
    };
    socket.onclose = (event) => {
      setWsConnected(false);
      wsRef.current = null;
      setWsLines((prev) => [...prev, { time: nowTime(), direction: "sys", text: `연결 종료 (code ${event.code})` }]);
    };
  };
  const disconnectWs = () => wsRef.current?.close();
  const sendWs = () => {
    if (!wsRef.current || wsRef.current.readyState !== WebSocket.OPEN || !wsInput.trim()) return;
    wsRef.current.send(wsInput);
    setWsLines((prev) => [...prev.slice(-99), { time: nowTime(), direction: "out", text: wsInput }]);
  };

  // ---------- 429 체험 ----------
  const runRateLimit = async () => {
    setBusy("ratelimit");
    setRateResult(null);
    suppressRef.current += 1;
    const startedAt = performance.now();
    let sent = 0; let ok = 0; let limited = 0; let retryAfter: string | null = null; let stop = false;
    const worker = async () => {
      while (!stop && sent < 720) {
        sent += 1;
        try {
          const response = await fetch(`/gw/${ROUTE}/echo`, { headers: clientHeaders() });
          await response.arrayBuffer().catch(() => undefined);
          if (response.status === 429) {
            limited += 1;
            retryAfter = response.headers.get("retry-after");
            stop = true;
          } else if (response.ok) ok += 1;
        } catch { /* 네트워크 오류는 건너뜁니다 */ }
      }
    };
    try {
      await Promise.all(Array.from({ length: 25 }, () => worker()));
    } finally {
      suppressRef.current -= 1;
      setBusy(null);
    }
    const ms = performance.now() - startedAt;
    setRateResult({ sent, ok, limited, retryAfter, ms });
    setScenarioState((prev) => ({ ...prev, ratelimit: limited > 0 ? "pass" : "fail" }));
    addManualExchange({
      label: `429 체험 버스트 (${sent}건)`, method: "GET", url: `${window.location.origin}/gw/${ROUTE}/echo`,
      durationMs: ms, status: limited > 0 ? 429 : 200,
      requestPreview: `동시성 25로 최대 720건까지 실제 호출 (개별 기록은 타임라인 보호를 위해 요약 1건으로 합침)`,
      responsePreview: `성공 ${ok}건 · 429 ${limited}건${retryAfter ? ` · retry-after ${retryAfter}초` : ""}`,
    });
    showToast(limited > 0 ? `429를 실제로 받았습니다. retry-after ${retryAfter ?? "-"}초` : "720건 안에서는 429가 발생하지 않았습니다(제한이 더 높게 설정됨).", limited === 0);
  };

  // ---------- 오류 케이스 ----------
  const runErrorCases = async () => {
    setBusy("errors");
    const results: Array<{ name: string; expected: string; actual: string; pass: boolean }> = [];
    const attempt = async (name: string, expected: string, label: string, fn: () => Promise<unknown>, expectStatus: number | null) => {
      captureRef.current = { label };
      try {
        await fn();
        results.push({ name, expected, actual: "성공해 버렸습니다 (예상과 다름)", pass: false });
      } catch (error) {
        const status = statusOf(error);
        const pass = expectStatus === null ? true : status === expectStatus;
        results.push({ name, expected, actual: errorText(error), pass });
      }
      setErrorResults([...results]);
    };
    try {
      await attempt("잘못된 API 키", "401 API_KEY_INVALID", "오류 케이스: 잘못된 API 키",
        () => makeClient({ apiKey: "sg_wrong_key_for_error_case" }).get(ROUTE, "/items"), 401);
      await attempt("등록·허용 안 된 라우트", "404 ROUTE_NOT_FOUND", "오류 케이스: 없는 라우트",
        () => makeClient().get("not-allowed-route", "/items"), 404);
      await attempt("클라이언트 타임아웃 (1ms)", "AbortError/TimeoutError", "오류 케이스: 타임아웃 1ms",
        () => makeClient({ timeoutMs: 1 }).post(ROUTE, "/echo", { ping: true }), null);
      await attempt("잘못된 암호화 키로 v2 전송", "게이트웨이 복호화 거부 (4xx)", "오류 케이스: 잘못된 암호화 키",
        () => makeClient({ encKey: btoa("ffffffffffffffffffffffffffffffff") }).post(ROUTE, "/echo", { secret: "x" }, { encrypt: true }), null);
    } finally {
      setBusy(null);
    }
    const allPass = results.every((result) => result.pass);
    setScenarioState((prev) => ({ ...prev, errors: allPass ? "pass" : "fail" }));
    showToast(allPass ? "오류 케이스가 모두 예상대로 거부되었습니다." : "일부 오류 케이스가 예상과 다릅니다.", !allPass);
  };

  // ---------- 미니 부하 ----------
  const runLoad = async () => {
    setBusy("load");
    setLoadResult(null);
    suppressRef.current += 1;
    const times: number[] = [];
    let ok = 0; let fail = 0; let index = 0;
    const startedAt = performance.now();
    const worker = async () => {
      while (index < loadCount) {
        index += 1;
        const t0 = performance.now();
        try {
          const response = await fetch(`/gw/${ROUTE}/items?pageSize=5`, { headers: clientHeaders() });
          await response.arrayBuffer().catch(() => undefined);
          times.push(performance.now() - t0);
          if (response.ok) ok += 1; else fail += 1;
        } catch {
          times.push(performance.now() - t0);
          fail += 1;
        }
      }
    };
    try {
      await Promise.all(Array.from({ length: Math.min(loadConcurrency, loadCount) }, () => worker()));
    } finally {
      suppressRef.current -= 1;
      setBusy(null);
    }
    const ms = performance.now() - startedAt;
    const sorted = [...times].sort((a, b) => a - b);
    const result = {
      total: loadCount, ok, fail,
      p50: percentile(sorted, 50), p95: percentile(sorted, 95),
      max: sorted[sorted.length - 1] ?? 0,
      rps: loadCount / (ms / 1000), ms,
    };
    setLoadResult(result);
    setScenarioState((prev) => ({ ...prev, load: fail === 0 ? "pass" : "fail" }));
    addManualExchange({
      label: `미니 부하 ${loadCount}건 · 동시성 ${loadConcurrency}`, method: "GET",
      url: `${window.location.origin}/gw/${ROUTE}/items?pageSize=5`,
      durationMs: ms, status: fail === 0 ? 200 : 500,
      requestPreview: `실제 동시 호출 ${loadCount}건 (개별 기록은 요약 1건으로 합침)`,
      responsePreview: `성공 ${ok} · 실패 ${fail} · p50 ${result.p50.toFixed(1)}ms · p95 ${result.p95.toFixed(1)}ms · ${result.rps.toFixed(1)} req/s`,
    });
  };

  // ---------- 원클릭 전체 시나리오 ----------
  const runAll = async () => {
    setScenario("runall");
    const definitions: Array<{ name: string; label: string; run: (ctx: Record<string, unknown>) => Promise<{ status: number | null; detail: string }> }> = [
      { name: "연결 확인 (/health · /ready)", label: "전체 시나리오: 연결 확인", run: async () => {
        const result = await checkConnection();
        return { status: result.healthStatus, detail: `health ${result.healthStatus} · ready ${result.readyStatus}` };
      } },
      { name: "샘플 로그인 (demo)", label: "전체 시나리오: 로그인", run: async (ctx) => {
        const result = await login("demo", "demo1234");
        ctx.token = result.token;
        return { status: 200, detail: `${result.user.displayName} (${result.user.username})` };
      } },
      { name: "내 정보 조회 (/auth/me)", label: "전체 시나리오: 내 정보", run: async (ctx) => {
        const result = await makeClient().get<{ user: { username: string } }>(ROUTE, "/auth/me", {
          headers: { authorization: `Bearer ${String(ctx.token)}` },
        });
        return { status: 200, detail: result.user.username };
      } },
      { name: "게이트웨이 세션 발급", label: "전체 시나리오: 세션 발급", run: async () => {
        const session = await createSession();
        return { status: 200, detail: `만료 ${new Date(session.expiresAt).toLocaleTimeString("ko-KR", { hour12: false })}` };
      } },
      { name: "평문 에코", label: "전체 시나리오: 평문 에코", run: async () => {
        await makeClient().post(ROUTE, "/echo", { hello: "sunset", mode: "plain" });
        return { status: 200, detail: "평문 왕복" };
      } },
      { name: "아이템 등록 (CRUD C)", label: "전체 시나리오: 아이템 등록", run: async (ctx) => {
        const item = await makeClient().post<Item>(ROUTE, "/items", {
          name: `전체 시나리오 아이템 ${nowTime()}`, description: "원클릭 전체 시나리오가 만든 아이템입니다.",
          category: "문서", price: 1000, stock: 5,
        });
        ctx.itemId = item.id;
        return { status: 201, detail: item.name };
      } },
      { name: "아이템 목록 조회 (CRUD R)", label: "전체 시나리오: 아이템 목록", run: async () => {
        const result = await fetchItems("", "");
        return { status: 200, detail: `총 ${result.total}건` };
      } },
      { name: "아이템 수정 (CRUD U)", label: "전체 시나리오: 아이템 수정", run: async (ctx) => {
        const item = await makeClient().put<Item>(ROUTE, `/items/${String(ctx.itemId)}`, { price: 2000, stock: 7 });
        return { status: 200, detail: `가격 ${item.price.toLocaleString()}원 · 재고 ${item.stock}` };
      } },
      { name: "파일 업로드 (진행률)", label: "전체 시나리오: 파일 업로드", run: async (ctx) => {
        const blob = new Blob([`SUNSET GATEWAY 전체 시나리오 업로드 파일\n${new Date().toISOString()}\n`], { type: "text/plain" });
        const result = await uploadWithProgress(blob, "sunset-scenario.txt");
        ctx.fileId = result.file.id;
        return { status: 201, detail: `${result.file.originalName} · ${formatBytes(result.file.size)}` };
      } },
      { name: "파일 다운로드 (SDK)", label: "전체 시나리오: 파일 다운로드", run: async (ctx) => {
        const result = await makeClient().download(ROUTE, `/files/${String(ctx.fileId)}/download`);
        return { status: result.status, detail: `${result.filename ?? "파일"} · ${formatBytes(result.blob.size)} 수신` };
      } },
      { name: "v2 본문 암호화 에코", label: "전체 시나리오: v2 암호화", run: async () => {
        captureRef.current = { label: "전체 시나리오: v2 암호화", plaintext: JSON.stringify({ hello: "sunset", mode: "v2" }, null, 2) };
        await makeClient().post(ROUTE, "/echo", { hello: "sunset", mode: "v2" }, { encrypt: true });
        return { status: 200, detail: "요청·응답 모두 v2 암호화 후 SDK 복호화" };
      } },
      { name: "필드 암호화 에코", label: "전체 시나리오: 필드 암호화", run: async () => {
        await makeClient().post(ROUTE, "/echo", { user: "demo", secret: "필드만 암호화" }, { encryptFields: ["secret"] });
        return { status: 200, detail: "secret 필드만 $enc 치환" };
      } },
      { name: "SSE 이벤트 수신", label: "전체 시나리오: SSE", run: async () => {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 4000);
        try {
          const response = await instrumentedFetch(`/gw/${ROUTE}/events`, {
            headers: { ...clientHeaders(), accept: "text/event-stream" }, signal: controller.signal,
          });
          if (!response.ok || !response.body) throw new Error(`SSE 연결 실패 (HTTP ${response.status})`);
          const reader = response.body.getReader();
          const decoder = new TextDecoder();
          let buffer = ""; let received = 0;
          while (received < 2) {
            const { done, value } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            received += buffer.split("\n\n").filter((chunk) => chunk.includes("data:")).length;
            buffer = buffer.split("\n\n").pop() ?? "";
          }
          controller.abort();
          if (received < 1) throw new Error("SSE 이벤트를 받지 못했습니다.");
          return { status: 200, detail: `tick 이벤트 ${received}건 수신` };
        } finally { clearTimeout(timer); }
      } },
      { name: "WebSocket 에코 (직접 연결)", label: "전체 시나리오: WebSocket", run: async () => {
        const message = `전체 시나리오 ${nowTime()}`;
        const echoed = await new Promise<string>((resolve, reject) => {
          const socket = new WebSocket(wsUrl);
          const timer = setTimeout(() => { socket.close(); reject(new Error("WebSocket 응답 시간 초과")); }, 5000);
          socket.onopen = () => socket.send(message);
          socket.onmessage = (event) => { clearTimeout(timer); socket.close(); resolve(String(event.data)); };
          socket.onerror = () => { clearTimeout(timer); reject(new Error("WebSocket 연결 실패")); };
        });
        if (echoed !== message) throw new Error(`에코 불일치: ${echoed}`);
        addManualExchange({
          label: "전체 시나리오: WebSocket 에코 (직접 연결)", method: "GET",
          url: wsUrl.replace(apiKey, maskSecret(apiKey)), status: 101, kind: "ws",
          requestPreview: message, responsePreview: echoed,
        });
        return { status: 101, detail: `에코 일치: ${echoed}` };
      } },
      { name: "잘못된 API 키 거부 확인", label: "전체 시나리오: 잘못된 키", run: async () => {
        try {
          await makeClient({ apiKey: "sg_wrong_key_for_error_case" }).get(ROUTE, "/items");
          throw new Error("잘못된 키가 통과했습니다.");
        } catch (error) {
          if (error instanceof SunsetGatewayError && error.status === 401) {
            return { status: 401, detail: "예상대로 401 API_KEY_INVALID" };
          }
          throw error;
        }
      } },
      { name: "파일 삭제", label: "전체 시나리오: 파일 삭제", run: async (ctx) => {
        await makeClient().delete(ROUTE, `/files/${String(ctx.fileId)}`);
        await fetchFiles();
        return { status: 200, detail: "업로드한 파일 정리 완료" };
      } },
      { name: "아이템 삭제 (CRUD D)", label: "전체 시나리오: 아이템 삭제", run: async (ctx) => {
        await makeClient().delete(ROUTE, `/items/${String(ctx.itemId)}`);
        await fetchItems("", "");
        return { status: 200, detail: "만든 아이템 정리 완료" };
      } },
      { name: "로그아웃", label: "전체 시나리오: 로그아웃", run: async (ctx) => {
        await makeClient().post(ROUTE, "/auth/logout", {}, { headers: { authorization: `Bearer ${String(ctx.token)}` } });
        setAuthToken(null); setAuthUser(null);
        return { status: 200, detail: "샘플 토큰 폐기" };
      } },
    ];

    const initial: StepState[] = definitions.map((definition) => ({
      name: definition.name, state: "idle", detail: "대기 중", ms: null, status: null,
    }));
    setSteps(initial);
    setBusy("runall");
    const ctx: Record<string, unknown> = {};
    let passed = 0;
    for (let index = 0; index < definitions.length; index += 1) {
      const definition = definitions[index];
      setSteps((prev) => prev.map((step, i) => (i === index ? { ...step, state: "running", detail: "실행 중…" } : step)));
      captureRef.current = { label: definition.label };
      const startedAt = performance.now();
      try {
        const result = await definition.run(ctx);
        passed += 1;
        setSteps((prev) => prev.map((step, i) => (i === index
          ? { ...step, state: "pass", detail: result.detail, status: result.status, ms: performance.now() - startedAt }
          : step)));
      } catch (error) {
        setSteps((prev) => prev.map((step, i) => (i === index
          ? { ...step, state: "fail", detail: errorText(error), status: statusOf(error), ms: performance.now() - startedAt }
          : step)));
      }
    }
    setBusy(null);
    const allPass = passed === definitions.length;
    setScenarioState((prev) => ({ ...prev, runall: allPass ? "pass" : "fail" }));
    showToast(`전체 시나리오 ${passed}/${definitions.length}단계 통과`, !allPass);
  };

  // ---------- 렌더 ----------
  const scenarioGroups: Array<{ title: string; items: Array<{ id: ScenarioId; name: string; desc: string; icon: React.ReactNode }> }> = [
    { title: "연결·인증 (HTML·Android와 동일 순서)", items: [
      { id: "overview", name: "1. 연결·상태 확인", desc: "/health · /ready 실제 응답", icon: <HeartPulse size={17} /> },
      { id: "auth", name: "2. 로그인 / 로그아웃", desc: "샘플 서비스 토큰 발급·폐기", icon: <LogIn size={17} /> },
      { id: "session", name: "3. 게이트웨이 세션", desc: "발급 · 체크 · 만료 카운트다운", icon: <KeyRound size={17} /> },
      { id: "echo", name: "4. 에코", desc: "헤더·본문 왕복 확인", icon: <Send size={17} /> },
    ] },
    { title: "데이터", items: [
      { id: "crud", name: "5. 아이템 CRUD", desc: "등록·조회·수정·삭제·검색", icon: <Database size={17} /> },
      { id: "files", name: "6. 파일 업·다운로드", desc: "진행률 · 목록 · 삭제", icon: <FileUp size={17} /> },
    ] },
    { title: "전송·보안", items: [
      { id: "crypto", name: "7. 암호화 비교", desc: "끄기 / v2 / 필드 바이트·ms 비교", icon: <Lock size={17} /> },
      { id: "sse", name: "8. SSE 실시간 수신", desc: "tick 이벤트 스트리밍", icon: <Radio size={17} /> },
      { id: "ws", name: "9. WebSocket 에코", desc: "게이트웨이 upgrade 터널", icon: <Cable size={17} /> },
    ] },
    { title: "한계·오류", items: [
      { id: "errors", name: "10. 오류 케이스", desc: "잘못된 키·라우트·타임아웃", icon: <ShieldAlert size={17} /> },
      { id: "ratelimit", name: "429 속도 제한 체험", desc: "버스트로 실제 429 수신", icon: <Gauge size={17} /> },
      { id: "load", name: "동시 호출 미니 부하", desc: "성공/실패 · p50/p95", icon: <Zap size={17} /> },
    ] },
    { title: "전체·개발자", items: [
      { id: "runall", name: "원클릭 전체 시나리오", desc: "위 순서대로 18단계 실제 실행", icon: <Rocket size={17} /> },
      { id: "sdk", name: "SDK 코드 예제", desc: "복사해서 바로 쓰는 TypeScript", icon: <Code2 size={17} /> },
    ] },
  ];
  const currentScenario = scenarioGroups.flatMap((group) => group.items).find((item) => item.id === scenario);

  const sdkSnippets: Array<{ title: string; desc: string; code: string }> = [
    { title: "기본 호출", desc: "API 키와 클라이언트 정보 헤더가 자동으로 붙습니다.", code:
`import { SunsetGatewayClient } from "@sunset/gateway-sdk";

const client = new SunsetGatewayClient({
  baseUrl: "${gatewayUrl}",
  apiKey: process.env.SUNSET_API_KEY!, // 콘솔에서 발급
  app: "${appId}",
  appId: "${appId}",
  appVersion: "1.0.0",
  os: "Web",
  device: "my-device",
});

// GET /gw/sample/items?q=키보드
const items = await client.get("sample", "/items", { query: { q: "키보드" } });
console.log(items);` },
    { title: "세션 발급과 자동 재발급", desc: "세션 만료(401) 시 SDK가 한 번 재발급해 재시도합니다.", code:
`const session = await client.createSession();
console.log(session.sessionToken, session.expiresAt);
// 이후 요청에 x-session-token이 자동으로 붙습니다.` },
    { title: "v2 본문 암호화", desc: "AES-256-GCM 바이너리 프레임(평문 +29바이트), 응답도 암호화해 받습니다.", code:
`const secure = new SunsetGatewayClient({
  baseUrl: "${gatewayUrl}",
  apiKey: process.env.SUNSET_API_KEY!,
  appId: "${appId}",
  encryptionKey: process.env.SUNSET_ENCRYPTION_KEY!, // base64 32바이트
});

const result = await secure.post("sample", "/echo",
  { secret: "민감한 값" },
  { encrypt: true }, // 응답 v2 복호화까지 SDK가 처리
);` },
    { title: "필드 암호화", desc: "본문 전체가 아니라 민감 필드만 $enc로 치환합니다.", code:
`await secure.post("sample", "/echo",
  { user: "demo", secret: "이 필드만 암호화" },
  { encryptFields: ["secret"] },
);` },
    { title: "파일 업로드·다운로드", desc: "멀티파트 업로드와 Blob 다운로드를 지원합니다.", code:
`const uploaded = await client.upload("sample", "/files", fileInput.files[0]);
const { blob, filename } = await client.download(
  "sample", \`/files/\${uploaded.file.id}/download\`,
);` },
    { title: "오류 처리", desc: "게이트웨이 계약 오류는 SunsetGatewayError로 변환됩니다.", code:
`import { SunsetGatewayError } from "@sunset/gateway-sdk";

try {
  await client.get("sample", "/items");
} catch (error) {
  if (error instanceof SunsetGatewayError) {
    console.error(error.status, error.code, error.message);
    // 예: 401 API_KEY_INVALID / 429 RATE_LIMITED / 504 UPSTREAM_TIMEOUT
  }
}` },
  ];

  return (
    <>
      <header className="topbar">
        <div className="brand">
          <span className="brand-mark"><Sunset size={19} /></span>
          <span>
            <span className="brand-name" style={{ display: "block" }}>SUNSET GATEWAY</span>
            <span className="brand-sub">클라이언트 테스트 · 포트 3201</span>
          </span>
        </div>
        <span className={`conn-badge ${connection === "ok" ? "ok" : connection === "bad" ? "bad" : ""}`}>
          <span className="conn-dot" />
          {connection === "ok" ? "게이트웨이 연결됨" : connection === "bad" ? "게이트웨이 연결 실패" : "연결 확인 중"}
        </span>
        <div className="topbar-spacer" />
        <a className="btn btn-sm" href={consoleUrl} target="_blank" rel="noreferrer">
          <Activity size={15} /> 관리 콘솔 열기
        </a>
        <div className="seg" role="group" aria-label="스킨 선택">
          <button type="button" className={theme === "dark" ? "active" : ""} onClick={() => applyTheme("dark")}><Moon size={15} /> 다크</button>
          <button type="button" className={theme === "light" ? "active" : ""} onClick={() => applyTheme("light")}><Sun size={15} /> 라이트</button>
          <button type="button" className={theme === "sunset" ? "active" : ""} onClick={() => applyTheme("sunset")}><Sunset size={15} /> 선셋</button>
        </div>
      </header>

      <main className="layout">
        {/* 왼쪽: 연결 설정 + 시나리오 */}
        <div className="col col-sticky">
          <div className="card">
            <div className="card-head"><Wifi size={17} /><h3>연결 설정</h3></div>
            <div className="card-pad" style={{ paddingBottom: 4 }}>
              <Field label="게이트웨이 주소" hint="표시·SDK 예제·WebSocket용">
                <input className="input mono" value={gatewayUrl} onChange={(e) => setGatewayUrl(e.target.value)} aria-label="게이트웨이 주소" />
              </Field>
              <Field label="콘솔 주소" hint="로그 링크용">
                <input className="input mono" value={consoleUrl} onChange={(e) => setConsoleUrl(e.target.value)} aria-label="콘솔 주소" />
              </Field>
              <Field label="클라이언트 앱 ID">
                <input className="input mono" value={appId} onChange={(e) => setAppId(e.target.value)} aria-label="클라이언트 앱 ID" />
              </Field>
              <Field label="API 키" hint="마스킹 표시">
                <SecretInput value={apiKey} onChange={setApiKey} ariaLabel="API 키" />
              </Field>
              <Field label="암호화 키 (base64 32바이트)" hint="마스킹 표시">
                <SecretInput value={encKey} onChange={setEncKey} ariaLabel="암호화 키" />
              </Field>
              <div className="alert warn" style={{ marginBottom: 12 }}>
                <AlertTriangle size={16} />
                <span>기본 키와 데모 계정(demo)은 <strong>로컬 데모 전용</strong>입니다. 운영에서는 콘솔에서 발급한 키로 교체하고 데모 클라이언트를 삭제하십시오.</span>
              </div>
              <div className="alert info" style={{ marginBottom: 12 }}>
                <Cable size={16} />
                <span>HTTP·SSE 실제 호출은 CORS 회피를 위해 이 앱의 같은 오리진 프록시(<span className="mono">/gw/*</span> rewrite → 게이트웨이)를 거칩니다. WebSocket만 게이트웨이 직접 주소로 연결합니다.</span>
              </div>
            </div>
          </div>

          <div className="card">
            <div className="run-all">
              <h3><Rocket size={17} /> 원클릭 전체 시나리오</h3>
              <p>연결부터 로그인·CRUD·암호화·파일·SSE·WebSocket·오류·정리까지 18단계를 실제 호출로 순차 실행합니다.</p>
              <button type="button" className="btn btn-primary btn-block" disabled={busy !== null} onClick={() => void runAll()}>
                <Play size={16} /> {busy === "runall" ? "실행 중…" : "전체 시나리오 실행"}
              </button>
            </div>
            {scenarioGroups.map((group) => (
              <div key={group.title}>
                <div className="scenario-group">{group.title}</div>
                <div className="scenario-list">
                  {group.items.map((item) => (
                    <button
                      key={item.id}
                      type="button"
                      className={`scenario-btn${scenario === item.id ? " active" : ""}`}
                      onClick={() => setScenario(item.id)}
                    >
                      {item.icon}
                      <span className="sc-text">
                        {item.name}
                        <span className="sc-desc">{item.desc}</span>
                      </span>
                      {scenarioState[item.id] && (
                        <span className="sc-state"><StatusIcon state={scenarioState[item.id] as "pass" | "fail"} /></span>
                      )}
                    </button>
                  ))}
                </div>
              </div>
            ))}
          </div>
          <div className="card">
            <div className="card-head"><MonitorSmartphone size={17} /><h3>다른 클라이언트</h3></div>
            <div className="card-pad">
              <p className="small muted" style={{ margin: "0 0 10px" }}>
                원본 클라이언트 느낌을 현대화한 세 가지 클라이언트가 같은 시나리오 순서
                (연결→로그인→세션→에코→CRUD→파일→암호화→SSE/WS→오류→로그아웃)를 씁니다.
              </p>
              <dl className="kv" style={{ gridTemplateColumns: "92px minmax(0,1fr)" }}>
                <dt>웹 (이 앱)</dt><dd className="mono">apps/client-test · 포트 3201</dd>
                <dt>HTML 단일 파일</dt><dd className="mono">clients/web/index.html</dd>
                <dt>Android 앱</dt><dd className="mono">clients/android/</dd>
              </dl>
            </div>
          </div>
        </div>

        {/* 가운데: 단말 시뮬레이터 */}
        <div className="col">
          <div className="device">
            <div className="device-bar">
              <span className="device-dots"><span /><span /><span /></span>
              <span className="device-title"><FlaskConical size={16} /> 웹 클라이언트 단말 — {currentScenario?.name}</span>
              <span className="badge accent">SDK @sunset/gateway-sdk</span>
              <span className="badge">라우트 sample</span>
            </div>
            <div className="device-body">
              <div className="status-strip">
                <div className="status-cell">
                  <span className="sc-label"><HeartPulse size={13} /> 게이트웨이</span>
                  <div className={`sc-value ${connection === "ok" ? "ok-text" : connection === "bad" ? "bad-text" : ""}`}>
                    {connection === "ok" ? "연결됨" : connection === "bad" ? "연결 실패" : "확인 중"}
                  </div>
                  <div className="sc-sub mono">{gatewayUrl}</div>
                </div>
                <div className="status-cell">
                  <span className="sc-label"><KeyRound size={13} /> 세션</span>
                  <div className="sc-value">{sessionToken ? (sessionRemainingSec !== null && sessionRemainingSec > 0 ? `${Math.floor(sessionRemainingSec / 60)}분 ${sessionRemainingSec % 60}초 남음` : "만료됨") : "미발급"}</div>
                  <div className="sc-sub mono">{sessionToken ? maskSecret(sessionToken) : "세션 발급 전"}</div>
                </div>
                <div className="status-cell">
                  <span className="sc-label"><UserRound size={13} /> 샘플 로그인</span>
                  <div className="sc-value">{authUser ? authUser.displayName : "로그아웃 상태"}</div>
                  <div className="sc-sub">{authUser ? authUser.username : "demo 계정으로 로그인 가능"}</div>
                </div>
                <div className="status-cell">
                  <span className="sc-label"><Boxes size={13} /> 클라이언트</span>
                  <div className="sc-value mono">{appId}</div>
                  <div className="sc-sub">허용 라우트 sample</div>
                </div>
              </div>

              {scenario === "overview" && (
                <>
                  <h2>연결·상태 확인</h2>
                  <p className="device-desc">게이트웨이 <span className="mono">/health</span>와 <span className="mono">/ready</span>를 실제로 호출한 결과입니다. 준비 상태에는 DB·Redis 폴백 여부와 운영 경고가 그대로 표시됩니다.</p>
                  <div className="btn-row">
                    <button type="button" className="btn btn-primary" disabled={busy !== null}
                      onClick={() => void run("overview", "연결 확인", () => checkConnection(), { scenario: "overview" }).catch(() => undefined)}>
                      <RefreshCw size={16} /> 다시 확인
                    </button>
                    <button type="button" className="btn" disabled={busy !== null}
                      onClick={() => void run("echo", "에코 호출 POST /echo", () => makeClient().post(ROUTE, "/echo", { hello: "sunset", at: new Date().toISOString() })).catch(() => undefined)}>
                      <Send size={16} /> 에코 호출해 보기
                    </button>
                  </div>
                  <div>
                    <h3 style={{ fontSize: 14, marginBottom: 8 }}>GET /health 응답</h3>
                    <pre className="code">{health ? JSON.stringify(health, null, 2) : "아직 응답이 없습니다."}</pre>
                  </div>
                  <div>
                    <h3 style={{ fontSize: 14, marginBottom: 8 }}>GET /ready 응답</h3>
                    <pre className="code">{ready ? JSON.stringify(ready, null, 2) : "아직 응답이 없습니다."}</pre>
                  </div>
                  {Array.isArray(ready?.warnings) && (ready.warnings as string[]).length > 0 && (
                    <div className="alert warn">
                      <AlertTriangle size={16} />
                      <span>{(ready.warnings as string[]).join(" ")}</span>
                    </div>
                  )}
                </>
              )}

              {scenario === "runall" && (
                <>
                  <h2>원클릭 전체 시나리오</h2>
                  <p className="device-desc">각 단계는 실제 호출 결과(통과/실패, 상태 코드, 소요 ms)입니다. 단계별 요청 원문과 추적 ID는 오른쪽 인스펙터 타임라인에서 확인할 수 있습니다.</p>
                  <div className="btn-row">
                    <button type="button" className="btn btn-primary" disabled={busy !== null} onClick={() => void runAll()}>
                      <Play size={16} /> {busy === "runall" ? "실행 중…" : "전체 시나리오 실행"}
                    </button>
                    {steps.length > 0 && (
                      <span className="badge accent" style={{ alignSelf: "center" }}>
                        {steps.filter((step) => step.state === "pass").length}/{steps.length}단계 통과
                      </span>
                    )}
                  </div>
                  {steps.length === 0 ? (
                    <div className="alert info"><Rocket size={16} /><span>아직 실행하지 않았습니다. 버튼을 누르면 18단계가 순서대로 실제 실행됩니다.</span></div>
                  ) : (
                    <div className="step-list">
                      {steps.map((step, index) => (
                        <div className="step-row" key={`${step.name}-${index}`}>
                          <span className="step-icon"><StatusIcon state={step.state} /></span>
                          <span className="step-name">
                            {index + 1}. {step.name}
                            <span className="step-detail">{step.detail}</span>
                          </span>
                          {step.status !== null && <span className="badge">{step.status}</span>}
                          {step.ms !== null && <span className="badge">{step.ms.toFixed(0)}ms</span>}
                        </div>
                      ))}
                    </div>
                  )}
                </>
              )}

              {scenario === "auth" && (
                <>
                  <h2>로그인 / 로그아웃</h2>
                  <p className="device-desc">샘플 서비스 <span className="mono">POST /gw/sample/auth/login</span>으로 토큰을 발급받고, <span className="mono">/auth/me</span>·<span className="mono">/auth/logout</span>까지 실제 호출합니다. 기본 계정은 로컬 데모 전용입니다.</p>
                  <div className="form-grid">
                    <Field label="사용자 이름">
                      <input className="input" value={username} onChange={(e) => setUsername(e.target.value)} aria-label="사용자 이름" />
                    </Field>
                    <Field label="비밀번호" hint="마스킹 표시">
                      <SecretInput value={password} onChange={setPassword} ariaLabel="비밀번호" />
                    </Field>
                  </div>
                  <div className="btn-row">
                    <button type="button" className="btn btn-primary" disabled={busy !== null}
                      onClick={() => void run("login", "로그인", () => login(), { scenario: "auth" }).catch(() => undefined)}>
                      <LogIn size={16} /> 로그인
                    </button>
                    <button type="button" className="btn" disabled={busy !== null || !authToken}
                      onClick={() => void run("me", "내 정보 조회", async () => {
                        const result = await makeClient().get<{ user: { username: string; displayName: string } }>(ROUTE, "/auth/me", { headers: { authorization: `Bearer ${authToken}` } });
                        setAuthUser(result.user);
                        return result;
                      }).catch(() => undefined)}>
                      <UserRound size={16} /> 내 정보 (/auth/me)
                    </button>
                    <button type="button" className="btn btn-danger" disabled={busy !== null || !authToken}
                      onClick={() => void run("logout", "로그아웃", async () => {
                        await makeClient().post(ROUTE, "/auth/logout", {}, { headers: { authorization: `Bearer ${authToken}` } });
                        setAuthToken(null); setAuthUser(null);
                      }).catch(() => undefined)}>
                      <LogOut size={16} /> 로그아웃
                    </button>
                  </div>
                  {authUser ? (
                    <dl className="kv">
                      <dt>로그인 사용자</dt><dd>{authUser.displayName} ({authUser.username})</dd>
                      <dt>샘플 토큰</dt><dd className="mono">{authToken ? maskSecret(authToken) : "-"}</dd>
                    </dl>
                  ) : (
                    <div className="alert info"><UserRound size={16} /><span>로그아웃 상태입니다. 로그인하면 발급된 토큰(마스킹)과 사용자 정보가 여기에 표시됩니다.</span></div>
                  )}
                </>
              )}

              {scenario === "session" && (
                <>
                  <h2>게이트웨이 세션</h2>
                  <p className="device-desc"><span className="mono">POST /gw/_session</span>으로 세션을 발급받으면 이후 SDK 요청에 <span className="mono">x-session-token</span>이 자동으로 붙습니다. 만료 시각과 남은 시간을 실시간으로 표시합니다.</p>
                  <div className="btn-row">
                    <button type="button" className="btn btn-primary" disabled={busy !== null}
                      onClick={() => void run("session", "세션 발급", () => createSession(), { scenario: "session" }).catch(() => undefined)}>
                      <KeyRound size={16} /> 세션 발급
                    </button>
                    <button type="button" className="btn" disabled={busy !== null || !sessionToken}
                      onClick={() => void run("session-check", "세션으로 에코 호출", () => makeClient().post(ROUTE, "/echo", { sessionCheck: true, at: new Date().toISOString() })).catch(() => undefined)}>
                      <ShieldCheck size={16} /> 세션 체크 (에코 호출)
                    </button>
                    <button type="button" className="btn btn-danger" disabled={!sessionToken}
                      onClick={() => { setSessionToken(null); setSessionExpiresAt(null); showToast("로컬 세션 토큰을 버렸습니다. 다음 발급 전까지 세션 없이 호출합니다."); }}>
                      <Trash2 size={16} /> 토큰 버리기
                    </button>
                  </div>
                  {sessionToken ? (
                    <>
                      <dl className="kv">
                        <dt>세션 토큰</dt><dd className="mono">{maskSecret(sessionToken)}</dd>
                        <dt>만료 시각</dt><dd>{sessionExpiresAt ? new Date(sessionExpiresAt).toLocaleString("ko-KR") : "-"}</dd>
                        <dt>남은 시간</dt>
                        <dd className={sessionRemainingSec !== null && sessionRemainingSec <= 0 ? "bad-text" : "ok-text"} style={{ fontWeight: 700 }}>
                          {sessionRemainingSec !== null && sessionRemainingSec > 0
                            ? `${Math.floor(sessionRemainingSec / 60)}분 ${sessionRemainingSec % 60}초`
                            : "만료됨 — SDK가 다음 호출에서 자동 재발급을 시도합니다"}
                        </dd>
                      </dl>
                      {sessionExpiresAt && sessionRemainingSec !== null && (
                        <div>
                          <div className="progress"><div style={{ width: `${Math.min(100, Math.max(0, (sessionRemainingSec / 1800) * 100))}%` }} /></div>
                          <div className="progress-meta"><span>세션 수명 (기본 TTL 30분 기준 표시)</span><span>{sessionRemainingSec}초 남음</span></div>
                        </div>
                      )}
                    </>
                  ) : (
                    <div className="alert info"><KeyRound size={16} /><span>아직 세션이 없습니다. 발급 버튼을 누르면 실제 토큰과 만료 카운트다운이 표시됩니다.</span></div>
                  )}
                </>
              )}

              {scenario === "echo" && (
                <>
                  <h2>에코</h2>
                  <p className="device-desc">샘플 서비스 <span className="mono">POST /gw/sample/echo</span>가 받은 헤더·본문을 그대로 돌려줍니다. 게이트웨이가 붙인 헤더와 클라이언트 정보가 업스트림에 어떻게 도착하는지 확인하십시오.</p>
                  <div className="btn-row">
                    <button type="button" className="btn btn-primary" disabled={busy !== null}
                      onClick={() => void run("echo", "에코 호출 POST /echo", async () => {
                        const result = await makeClient().post<Record<string, unknown>>(ROUTE, "/echo", { hello: "sunset", at: new Date().toISOString() });
                        setEchoResult(result);
                        return result;
                      }, { scenario: "echo" }).catch(() => undefined)}>
                      <Send size={16} /> 에코 호출
                    </button>
                    <button type="button" className="btn" disabled={busy !== null}
                      onClick={() => void run("echo-enc", "v2 암호화 에코", async () => {
                        const result = await makeClient().post<Record<string, unknown>>(ROUTE, "/echo", { hello: "sunset", secret: "암호화되어 도착" }, { encrypt: true });
                        setEchoResult(result);
                        return result;
                      }).catch(() => undefined)}>
                      <Lock size={16} /> v2 암호화 에코
                    </button>
                  </div>
                  {echoResult ? (
                    <pre className="code">{JSON.stringify(echoResult, null, 2)}</pre>
                  ) : (
                    <div className="alert info"><Send size={16} /><span>에코 호출을 누르면 업스트림이 받은 헤더·본문 원문이 여기에 표시됩니다.</span></div>
                  )}
                </>
              )}

              {scenario === "crud" && (
                <>
                  <h2>아이템 CRUD</h2>
                  <p className="device-desc">샘플 서비스 <span className="mono">/gw/sample/items</span>를 SDK로 등록·조회·수정·삭제합니다. 검색어와 카테고리 필터도 실제 쿼리로 나갑니다.</p>
                  <div className="form-grid">
                    <Field label="이름">
                      <input className="input" value={itemForm.name} placeholder="예: 테스트 아이템" aria-label="아이템 이름"
                        onChange={(e) => setItemForm({ ...itemForm, name: e.target.value })} />
                    </Field>
                    <Field label="카테고리">
                      <Select ariaLabel="카테고리" value={itemForm.category}
                        options={CATEGORIES.map((category) => ({ value: category, label: category }))}
                        onChange={(value) => setItemForm({ ...itemForm, category: value })} />
                    </Field>
                    <Field label="가격 (원)">
                      <input className="input" type="number" min="0" value={itemForm.price} aria-label="가격"
                        onChange={(e) => setItemForm({ ...itemForm, price: e.target.value })} />
                    </Field>
                    <Field label="재고">
                      <input className="input" type="number" min="0" value={itemForm.stock} aria-label="재고"
                        onChange={(e) => setItemForm({ ...itemForm, stock: e.target.value })} />
                    </Field>
                    <div className="span2">
                      <Field label="설명">
                        <input className="input" value={itemForm.description} placeholder="아이템 설명" aria-label="설명"
                          onChange={(e) => setItemForm({ ...itemForm, description: e.target.value })} />
                      </Field>
                    </div>
                  </div>
                  <div className="btn-row">
                    {editingId ? (
                      <>
                        <button type="button" className="btn btn-primary" disabled={busy !== null || !itemForm.name.trim()}
                          onClick={() => void run("item-update", "아이템 수정", async () => {
                            await makeClient().put(ROUTE, `/items/${editingId}`, {
                              name: itemForm.name, description: itemForm.description, category: itemForm.category,
                              price: Number(itemForm.price) || 0, stock: Number(itemForm.stock) || 0,
                            });
                            setEditingId(null);
                            setItemForm({ name: "", description: "", category: "문서", price: "10000", stock: "10" });
                            await fetchItems();
                          }, { scenario: "crud" }).catch(() => undefined)}>
                          <Check size={16} /> 수정 저장
                        </button>
                        <button type="button" className="btn" onClick={() => { setEditingId(null); setItemForm({ name: "", description: "", category: "문서", price: "10000", stock: "10" }); }}>
                          <Trash2 size={16} /> 수정 취소
                        </button>
                      </>
                    ) : (
                      <button type="button" className="btn btn-primary" disabled={busy !== null || !itemForm.name.trim()}
                        onClick={() => void run("item-create", "아이템 등록", async () => {
                          await makeClient().post(ROUTE, "/items", {
                            name: itemForm.name, description: itemForm.description, category: itemForm.category,
                            price: Number(itemForm.price) || 0, stock: Number(itemForm.stock) || 0,
                          });
                          setItemForm({ name: "", description: "", category: "문서", price: "10000", stock: "10" });
                          await fetchItems();
                        }, { scenario: "crud" }).catch(() => undefined)}>
                        <Plus size={16} /> 아이템 등록
                      </button>
                    )}
                  </div>
                  <div className="form-grid">
                    <Field label="검색어">
                      <input className="input" value={itemSearch} placeholder="이름·설명·카테고리 검색" aria-label="검색어"
                        onChange={(e) => setItemSearch(e.target.value)} />
                    </Field>
                    <Field label="카테고리 필터">
                      <Select ariaLabel="카테고리 필터" value={itemCategory}
                        options={[{ value: "", label: "전체 카테고리" }, ...CATEGORIES.map((category) => ({ value: category, label: category }))]}
                        onChange={setItemCategory} />
                    </Field>
                  </div>
                  <div className="btn-row">
                    <button type="button" className="btn" disabled={busy !== null}
                      onClick={() => void run("items", "아이템 목록 조회", () => fetchItems(), { scenario: "crud" }).catch(() => undefined)}>
                      <Search size={16} /> 목록 조회
                    </button>
                    <span className="badge" style={{ alignSelf: "center" }}>현재 {items.length}건 표시</span>
                  </div>
                  {items.length === 0 ? (
                    <div className="alert info"><Database size={16} /><span>목록이 비어 있습니다. 목록 조회를 누르거나 아이템을 등록해 보십시오.</span></div>
                  ) : (
                    <div className="table-wrap">
                      <table className="tbl">
                        <thead><tr><th>이름</th><th>카테고리</th><th className="num">가격</th><th className="num">재고</th><th style={{ textAlign: "right" }}>동작</th></tr></thead>
                        <tbody>
                          {items.map((item) => (
                            <tr key={item.id}>
                              <td><strong>{item.name}</strong><div className="small muted">{item.description || "-"}</div></td>
                              <td><span className="badge">{item.category}</span></td>
                              <td className="num">{item.price.toLocaleString()}원</td>
                              <td className="num">{item.stock}</td>
                              <td>
                                <div className="row-actions">
                                  <button type="button" className="btn btn-sm" onClick={() => {
                                    setEditingId(item.id);
                                    setItemForm({ name: item.name, description: item.description, category: item.category, price: String(item.price), stock: String(item.stock) });
                                  }}><ListPlus size={14} /> 수정</button>
                                  <button type="button" className="btn btn-sm btn-danger" disabled={busy !== null}
                                    onClick={() => void run("item-delete", "아이템 삭제", async () => {
                                      await makeClient().delete(ROUTE, `/items/${item.id}`);
                                      await fetchItems();
                                    }).catch(() => undefined)}>
                                    <Trash2 size={14} /> 삭제
                                  </button>
                                </div>
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </>
              )}

              {scenario === "files" && (
                <>
                  <h2>파일 업·다운로드</h2>
                  <p className="device-desc">업로드는 진행률을 실제 측정하기 위해 XMLHttpRequest로 보내고(헤더는 SDK와 동일), 목록·다운로드·삭제는 SDK를 사용합니다.</p>
                  <input ref={fileInputRef} type="file" style={{ display: "none" }} aria-label="업로드할 파일 선택"
                    onChange={(event) => {
                      const file = event.target.files?.[0];
                      event.target.value = "";
                      if (!file) return;
                      void run("upload", `파일 업로드 ${file.name}`, async () => {
                        await uploadWithProgress(file, file.name);
                        await fetchFiles();
                      }, { scenario: "files" }).catch(() => undefined);
                    }} />
                  <div className="btn-row">
                    <button type="button" className="btn btn-primary" disabled={busy !== null} onClick={() => fileInputRef.current?.click()}>
                      <Upload size={16} /> 파일 선택해 업로드
                    </button>
                    <button type="button" className="btn" disabled={busy !== null}
                      onClick={() => void run("upload-sample", "샘플 파일 업로드", async () => {
                        const lines = Array.from({ length: 200 }, (_, i) => `SUNSET GATEWAY 샘플 파일 ${i + 1}번째 줄 — ${new Date().toISOString()}`).join("\n");
                        await uploadWithProgress(new Blob([lines], { type: "text/plain" }), "sunset-sample.txt");
                        await fetchFiles();
                      }, { scenario: "files" }).catch(() => undefined)}>
                      <FileUp size={16} /> 샘플 파일 만들어 업로드
                    </button>
                    <button type="button" className="btn" disabled={busy !== null}
                      onClick={() => void run("files", "파일 목록 조회", () => fetchFiles(), { scenario: "files" }).catch(() => undefined)}>
                      <RefreshCw size={16} /> 목록 조회
                    </button>
                  </div>
                  {uploadProgress && (
                    <div>
                      <div className="progress"><div style={{ width: `${uploadProgress.percent}%` }} /></div>
                      <div className="progress-meta">
                        <span>{uploadProgress.name}</span>
                        <span>{formatBytes(uploadProgress.loaded)} / {formatBytes(uploadProgress.total)} · {uploadProgress.percent}%</span>
                      </div>
                    </div>
                  )}
                  {files.length === 0 ? (
                    <div className="alert info"><FileUp size={16} /><span>파일 목록이 비어 있습니다. 목록 조회를 누르거나 파일을 업로드해 보십시오.</span></div>
                  ) : (
                    <div className="table-wrap">
                      <table className="tbl">
                        <thead><tr><th>파일명</th><th className="num">크기</th><th>형식</th><th>업로드 시각</th><th style={{ textAlign: "right" }}>동작</th></tr></thead>
                        <tbody>
                          {files.map((file) => (
                            <tr key={file.id}>
                              <td><strong>{file.originalName}</strong></td>
                              <td className="num">{formatBytes(file.size)}</td>
                              <td className="small muted">{file.mimeType}</td>
                              <td className="small muted">{new Date(file.uploadedAt).toLocaleString("ko-KR")}</td>
                              <td>
                                <div className="row-actions">
                                  <button type="button" className="btn btn-sm" disabled={busy !== null}
                                    onClick={() => void run("download", `파일 다운로드 ${file.originalName}`, async () => {
                                      const result = await makeClient().download(ROUTE, `/files/${file.id}/download`);
                                      const url = URL.createObjectURL(result.blob);
                                      const anchor = document.createElement("a");
                                      anchor.href = url;
                                      anchor.download = result.filename ?? file.originalName;
                                      anchor.click();
                                      URL.revokeObjectURL(url);
                                      return result;
                                    }).catch(() => undefined)}>
                                    <Download size={14} /> 다운로드
                                  </button>
                                  <button type="button" className="btn btn-sm btn-danger" disabled={busy !== null}
                                    onClick={() => void run("file-delete", "파일 삭제", async () => {
                                      await makeClient().delete(ROUTE, `/files/${file.id}`);
                                      await fetchFiles();
                                    }).catch(() => undefined)}>
                                    <Trash2 size={14} /> 삭제
                                  </button>
                                </div>
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </>
              )}

              {scenario === "crypto" && (
                <>
                  <h2>암호화 비교</h2>
                  <p className="device-desc">같은 페이로드를 끄기 / v2 본문 전체 / 필드 암호화 세 방식으로 실제 전송해 전송 바이트와 소요 ms를 비교합니다. 암호문 원문(hex·base64)과 평문 비교는 오른쪽 인스펙터에서 확인할 수 있습니다.</p>
                  <Field label="페이로드 JSON" hint="secret·password 필드가 필드 암호화 대상">
                    <textarea className="textarea mono" value={cryptoPayload} aria-label="암호화 페이로드"
                      onChange={(e) => setCryptoPayload(e.target.value)} />
                  </Field>
                  <div className="btn-row">
                    <button type="button" className="btn btn-primary" disabled={busy !== null}
                      onClick={() => { setBusy("crypto"); void runCryptoCompare().finally(() => setBusy(null)); }}>
                      <Lock size={16} /> 세 방식 비교 실행
                    </button>
                  </div>
                  {cryptoRows.length > 0 && (
                    <div className="table-wrap">
                      <table className="tbl">
                        <thead><tr><th>방식</th><th>결과</th><th className="num">요청 바이트</th><th className="num">응답 바이트</th><th className="num">평문 대비</th><th className="num">소요</th><th>비고</th></tr></thead>
                        <tbody>
                          {cryptoRows.map((row) => {
                            const plain = cryptoRows[0];
                            const diff = plain && row !== plain && row.ok && plain.ok ? row.requestBytes - plain.requestBytes : null;
                            return (
                              <tr key={row.mode}>
                                <td><strong>{row.mode}</strong></td>
                                <td>{row.ok ? <span className="badge green">HTTP {row.status}</span> : <span className="badge red">실패 {row.status ?? ""}</span>}</td>
                                <td className="num">{row.ok ? formatBytes(row.requestBytes) : "-"}</td>
                                <td className="num">{row.ok ? formatBytes(row.responseBytes) : "-"}</td>
                                <td className="num">{diff === null ? "기준" : `${diff >= 0 ? "+" : ""}${diff} B`}</td>
                                <td className="num">{row.ms.toFixed(1)}ms</td>
                                <td className="small muted">{row.note}</td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                  )}
                  <div className="alert info">
                    <ShieldCheck size={16} />
                    <span>v2는 버전 1바이트 + nonce 12바이트 + GCM 태그 16바이트 = 고정 29바이트만 더합니다. 본문이 1KB 이상이면 gzip 후 암호화해 오히려 줄어들 수 있습니다.</span>
                  </div>
                </>
              )}

              {scenario === "sse" && (
                <>
                  <h2>SSE 실시간 수신</h2>
                  <p className="device-desc"><span className="mono">GET /gw/sample/events</span>를 프록시 경유로 열어 1초 간격 tick 이벤트를 실시간 수신합니다. 헤더 인증이 필요해 EventSource 대신 fetch 스트림으로 읽습니다.</p>
                  <div className="btn-row">
                    <button type="button" className="btn btn-primary" disabled={sseRunning} onClick={() => void startSse()}>
                      <Play size={16} /> 수신 시작
                    </button>
                    <button type="button" className="btn btn-danger" disabled={!sseRunning} onClick={stopSse}>
                      <Square size={16} /> 수신 중지
                    </button>
                    <span className={`badge ${sseRunning ? "green" : ""}`} style={{ alignSelf: "center" }}>
                      {sseRunning ? "수신 중" : "중지됨"} · 이벤트 {sseLines.filter((line) => line.direction === "in").length}건
                    </span>
                  </div>
                  <div className="stream-log" aria-label="SSE 수신 로그">
                    {sseLines.length === 0
                      ? <span className="stream-empty">수신 시작을 누르면 tick 이벤트가 여기에 실시간으로 쌓입니다.</span>
                      : sseLines.map((line, index) => (
                        <div key={index}><span className="sl-time">[{line.time}]</span> <span className={line.direction === "in" ? "sl-in" : ""}>{line.direction === "in" ? "← " : ""}{line.text}</span></div>
                      ))}
                  </div>
                </>
              )}

              {scenario === "ws" && (
                <>
                  <h2>WebSocket 에코</h2>
                  <p className="device-desc">게이트웨이 upgrade 터널을 거쳐 샘플 서비스 <span className="mono">/ws/echo</span>에 연결합니다. Next rewrite는 WebSocket upgrade를 중계하지 못하므로 이 경로만 게이트웨이 직접 주소로 연결하며, 브라우저 WebSocket은 헤더를 붙일 수 없어 <span className="mono">?api_key=</span> 쿼리로 인증합니다.</p>
                  <dl className="kv">
                    <dt>연결 주소</dt><dd className="mono">{wsUrl.replace(apiKey, maskSecret(apiKey))}</dd>
                    <dt>상태</dt><dd className={wsConnected ? "ok-text" : ""} style={{ fontWeight: 700 }}>{wsConnected ? "연결됨" : "연결 안 됨"}</dd>
                  </dl>
                  <div className="btn-row">
                    <button type="button" className="btn btn-primary" disabled={wsConnected} onClick={connectWs}>
                      <Cable size={16} /> 연결
                    </button>
                    <button type="button" className="btn btn-danger" disabled={!wsConnected} onClick={disconnectWs}>
                      <Square size={16} /> 연결 종료
                    </button>
                  </div>
                  <div className="btn-row">
                    <input className="input" style={{ flex: "1 1 220px" }} value={wsInput} aria-label="WebSocket 메시지"
                      onChange={(e) => setWsInput(e.target.value)}
                      onKeyDown={(e) => { if (e.key === "Enter") sendWs(); }} />
                    <button type="button" className="btn btn-primary" style={{ flex: "0 0 auto" }} disabled={!wsConnected || !wsInput.trim()} onClick={sendWs}>
                      <Send size={16} /> 보내기
                    </button>
                  </div>
                  <div className="stream-log" aria-label="WebSocket 메시지 로그">
                    {wsLines.length === 0
                      ? <span className="stream-empty">연결 후 메시지를 보내면 에코 응답이 여기에 표시됩니다.</span>
                      : wsLines.map((line, index) => (
                        <div key={index}>
                          <span className="sl-time">[{line.time}]</span>{" "}
                          <span className={line.direction === "in" ? "sl-in" : line.direction === "out" ? "sl-out" : ""}>
                            {line.direction === "in" ? "← " : line.direction === "out" ? "→ " : ""}{line.text}
                          </span>
                        </div>
                      ))}
                  </div>
                </>
              )}

              {scenario === "ratelimit" && (
                <>
                  <h2>429 속도 제한 체험</h2>
                  <p className="device-desc">동시성 25로 <span className="mono">GET /gw/sample/echo</span>를 버스트 호출해 분당 제한(기본 600건)에 실제로 걸리는 순간을 확인합니다. 429를 받으면 즉시 멈추고 <span className="mono">retry-after</span>를 표시합니다.</p>
                  <div className="alert warn">
                    <AlertTriangle size={16} />
                    <span>실행하면 이번 분의 호출 한도를 소진할 수 있어, 최대 1분간 다른 시나리오도 429를 받을 수 있습니다.</span>
                  </div>
                  <div className="btn-row">
                    <button type="button" className="btn btn-primary" disabled={busy !== null} onClick={() => void runRateLimit()}>
                      <Gauge size={16} /> {busy === "ratelimit" ? "버스트 호출 중…" : "버스트 시작 (최대 720건)"}
                    </button>
                  </div>
                  {rateResult && (
                    <dl className="kv">
                      <dt>보낸 요청</dt><dd>{rateResult.sent}건 ({(rateResult.ms / 1000).toFixed(1)}초)</dd>
                      <dt>성공</dt><dd className="ok-text" style={{ fontWeight: 700 }}>{rateResult.ok}건</dd>
                      <dt>429 수신</dt>
                      <dd className={rateResult.limited > 0 ? "warn-text" : ""} style={{ fontWeight: 700 }}>
                        {rateResult.limited > 0 ? `${rateResult.limited}건 · retry-after ${rateResult.retryAfter ?? "-"}초` : "없음 (제한이 720건보다 높게 설정됨)"}
                      </dd>
                    </dl>
                  )}
                </>
              )}

              {scenario === "errors" && (
                <>
                  <h2>오류 케이스</h2>
                  <p className="device-desc">잘못된 API 키, 등록·허용 안 된 라우트, 클라이언트 타임아웃, 잘못된 암호화 키를 실제로 보내 게이트웨이가 예상대로 거부하는지 확인합니다.</p>
                  <div className="btn-row">
                    <button type="button" className="btn btn-primary" disabled={busy !== null} onClick={() => void runErrorCases()}>
                      <ShieldAlert size={16} /> {busy === "errors" ? "실행 중…" : "오류 케이스 실행"}
                    </button>
                  </div>
                  {errorResults.length > 0 && (
                    <div className="table-wrap">
                      <table className="tbl">
                        <thead><tr><th>케이스</th><th>예상</th><th>실제 결과</th><th>판정</th></tr></thead>
                        <tbody>
                          {errorResults.map((result) => (
                            <tr key={result.name}>
                              <td><strong>{result.name}</strong></td>
                              <td className="small muted">{result.expected}</td>
                              <td className="small mono">{result.actual}</td>
                              <td>{result.pass ? <span className="badge green">예상대로 거부</span> : <span className="badge red">예상과 다름</span>}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </>
              )}

              {scenario === "load" && (
                <>
                  <h2>동시 호출 미니 부하</h2>
                  <p className="device-desc"><span className="mono">GET /gw/sample/items</span>를 조절한 요청 수·동시성으로 실제 동시 호출해 성공/실패와 p50·p95 응답 시간을 측정합니다.</p>
                  <div className="form-grid">
                    <Field label={`요청 수: ${loadCount}건`}>
                      <input type="range" min="10" max="500" step="10" value={loadCount} aria-label="요청 수"
                        onChange={(e) => setLoadCount(Number(e.target.value))} />
                    </Field>
                    <Field label={`동시성: ${loadConcurrency}`}>
                      <input type="range" min="1" max="50" step="1" value={loadConcurrency} aria-label="동시성"
                        onChange={(e) => setLoadConcurrency(Number(e.target.value))} />
                    </Field>
                  </div>
                  <div className="btn-row">
                    <button type="button" className="btn btn-primary" disabled={busy !== null} onClick={() => void runLoad()}>
                      <Zap size={16} /> {busy === "load" ? "부하 실행 중…" : "부하 실행"}
                    </button>
                  </div>
                  {loadResult && (
                    <>
                      <div className="status-strip">
                        <div className="status-cell"><span className="sc-label"><Check size={13} /> 성공 / 실패</span><div className="sc-value">{loadResult.ok} / {loadResult.fail}</div><div className="sc-sub">총 {loadResult.total}건</div></div>
                        <div className="status-cell"><span className="sc-label"><Timer size={13} /> p50</span><div className="sc-value">{loadResult.p50.toFixed(1)}ms</div><div className="sc-sub">중앙값</div></div>
                        <div className="status-cell"><span className="sc-label"><Timer size={13} /> p95</span><div className="sc-value">{loadResult.p95.toFixed(1)}ms</div><div className="sc-sub">최대 {loadResult.max.toFixed(1)}ms</div></div>
                        <div className="status-cell"><span className="sc-label"><Gauge size={13} /> 처리량</span><div className="sc-value">{loadResult.rps.toFixed(1)} req/s</div><div className="sc-sub">전체 {(loadResult.ms / 1000).toFixed(2)}초</div></div>
                      </div>
                      {loadResult.fail > 0 && (
                        <div className="alert warn"><AlertTriangle size={16} /><span>실패가 있습니다. 분당 속도 제한(429)에 걸렸을 수 있으니 잠시 후 다시 시도하거나 요청 수를 줄여 보십시오.</span></div>
                      )}
                    </>
                  )}
                </>
              )}

              {scenario === "sdk" && (
                <>
                  <h2>SDK 코드 예제</h2>
                  <p className="device-desc">왼쪽 연결 설정의 게이트웨이 주소·앱 ID가 반영된 실제 TypeScript 코드입니다. 키는 환경 변수로 주입하는 형태라 그대로 복사해 쓸 수 있습니다.</p>
                  {sdkSnippets.map((snippet) => (
                    <div key={snippet.title}>
                      <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 8 }}>
                        <h3 style={{ fontSize: 14, flex: 1 }}>{snippet.title}</h3>
                        <button type="button" className="btn btn-sm"
                          onClick={() => { void navigator.clipboard.writeText(snippet.code).then(() => showToast(`${snippet.title} 예제를 복사했습니다.`)); }}>
                          <Copy size={14} /> 복사
                        </button>
                      </div>
                      <p className="small muted" style={{ margin: "0 0 8px" }}>{snippet.desc}</p>
                      <pre className="code">{snippet.code}</pre>
                    </div>
                  ))}
                </>
              )}
            </div>
          </div>
        </div>

        {/* 오른쪽: 인스펙터 */}
        <div className="col col-inspector col-sticky">
          <Inspector
            exchanges={exchanges}
            selectedId={selectedExchange}
            onSelect={setSelectedExchange}
            onClear={() => { setExchanges([]); setSelectedExchange(null); }}
            consoleUrl={consoleUrl}
          />
        </div>
      </main>

      {toast && (
        <div className="toast-wrap">
          <div className={`toast${toast.error ? " error" : ""}`}>
            {toast.error ? <AlertTriangle size={17} /> : <Check size={17} />}
            <span>{toast.text}</span>
          </div>
        </div>
      )}
    </>
  );
}
