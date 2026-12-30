// SDK에 주입하는 계측 fetch: 실제 전송 바이트·헤더·상태·소요 시간을 그대로 기록합니다.
// 가짜 결과를 만들지 않기 위해 모든 수치는 이 캡처(실제 fetch)에서만 나옵니다.

export interface Exchange {
  id: number;
  label: string;
  method: string;
  /** 브라우저가 실제로 호출한 URL (같은 오리진 프록시 경로 포함) */
  url: string;
  startedAt: number;
  durationMs: number;
  status: number | null;
  error: string | null;
  requestHeaders: Record<string, string>;
  requestBytes: number;
  /** 전송된 요청 본문 원문 미리보기 (암호화 시 hex) */
  requestPreview: string;
  requestEncrypted: boolean;
  responseHeaders: Record<string, string>;
  responseBytes: number;
  responsePreview: string;
  responseEncrypted: boolean;
  requestId: string | null;
  traceparent: string | null;
  gatewayDurationMs: number | null;
  /** 암호화 비교 등에서 아는 평문 (암호문과 나란히 보여주기 위함) */
  plaintext: string | null;
  kind: "http" | "sse" | "ws" | "upload";
}

let seq = 0;
export function nextId(): number {
  seq += 1;
  return seq;
}

const PREVIEW_LIMIT = 6000;

export function bytesToHex(bytes: Uint8Array, limit = 512): string {
  const slice = bytes.subarray(0, limit);
  const hex = [...slice].map((b) => b.toString(16).padStart(2, "0")).join(" ");
  return bytes.length > limit ? `${hex} … (총 ${bytes.length}바이트)` : hex;
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function previewBytes(bytes: Uint8Array, encrypted: boolean): string {
  if (bytes.length === 0) return "(본문 없음)";
  if (encrypted) {
    return `hex: ${bytesToHex(bytes)}\nbase64: ${bytesToBase64(bytes.subarray(0, 384))}${bytes.length > 384 ? "…" : ""}`;
  }
  const text = new TextDecoder().decode(bytes);
  // 바이너리(파일 등)는 깨진 문자 대신 hex로 보여줍니다.
  const printable = [...text.slice(0, 200)].filter((c) => c >= " " || c === "\n" || c === "\t").length;
  if (text.length > 0 && printable / Math.min(text.length, 200) < 0.85) {
    return `hex: ${bytesToHex(bytes)}`;
  }
  try {
    return JSON.stringify(JSON.parse(text), null, 2).slice(0, PREVIEW_LIMIT);
  } catch {
    return text.slice(0, PREVIEW_LIMIT);
  }
}

async function bodyToBytes(body: BodyInit | null | undefined): Promise<{ bytes: number; preview: string }> {
  if (body === undefined || body === null) return { bytes: 0, preview: "(본문 없음)" };
  if (typeof body === "string") {
    const bytes = new TextEncoder().encode(body);
    return { bytes: bytes.length, preview: previewBytes(bytes, false) };
  }
  if (body instanceof Uint8Array) {
    return { bytes: body.length, preview: previewBytes(body, true) };
  }
  if (body instanceof ArrayBuffer) {
    const bytes = new Uint8Array(body);
    return { bytes: bytes.length, preview: previewBytes(bytes, true) };
  }
  if (body instanceof FormData) {
    const parts: string[] = [];
    let total = 0;
    body.forEach((value, key) => {
      if (value instanceof File) {
        total += value.size;
        parts.push(`${key}: 파일 "${value.name}" (${value.size}바이트, ${value.type || "application/octet-stream"})`);
      } else {
        total += new TextEncoder().encode(String(value)).length;
        parts.push(`${key}: ${String(value)}`);
      }
    });
    return { bytes: total, preview: `multipart/form-data\n${parts.join("\n")}` };
  }
  if (body instanceof Blob) {
    return { bytes: body.size, preview: `Blob ${body.size}바이트 (${body.type || "application/octet-stream"})` };
  }
  return { bytes: 0, preview: "(알 수 없는 본문 형식)" };
}

function headersToRecord(headers: HeadersInit | undefined): Record<string, string> {
  const record: Record<string, string> = {};
  if (!headers) return record;
  new Headers(headers).forEach((value, key) => {
    record[key] = key === "x-api-key" || key === "x-session-token" || key === "authorization"
      ? maskSecret(value)
      : value;
  });
  return record;
}

export function maskSecret(value: string): string {
  if (value.length <= 8) return "••••••••";
  return `${value.slice(0, 4)}••••••••${value.slice(-4)}`;
}

export interface CaptureContext {
  label: string;
  plaintext?: string;
  kind?: Exchange["kind"];
}

/**
 * 계측 fetch를 만듭니다. SDK 옵션 `fetch`에 그대로 넣으면
 * SDK가 실제로 보낸 요청/받은 응답이 onExchange로 기록됩니다.
 * getContext는 호출 직전에 설정한 라벨/평문을 읽습니다.
 */
export function createInstrumentedFetch(
  onExchange: (exchange: Exchange) => void,
  getContext: () => CaptureContext,
): typeof fetch {
  return async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const context = getContext();
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
    const requestHeaders = headersToRecord(init?.headers);
    const requestEncrypted = requestHeaders["x-sunset-encrypted"] === "v2";
    const { bytes: requestBytes, preview: requestPreview } = await bodyToBytes(init?.body ?? null);
    const startedAt = performance.now();
    const base: Exchange = {
      id: nextId(),
      label: context.label,
      method,
      url,
      startedAt: Date.now(),
      durationMs: 0,
      status: null,
      error: null,
      requestHeaders,
      requestBytes,
      requestPreview: requestEncrypted && init?.body instanceof Uint8Array
        ? previewBytes(init.body, true)
        : requestPreview,
      requestEncrypted,
      responseHeaders: {},
      responseBytes: 0,
      responsePreview: "",
      responseEncrypted: false,
      requestId: null,
      traceparent: null,
      gatewayDurationMs: null,
      plaintext: context.plaintext ?? null,
      kind: context.kind ?? "http",
    };
    try {
      const response = await fetch(input, init);
      const durationMs = performance.now() - startedAt;
      const responseHeaders: Record<string, string> = {};
      response.headers.forEach((value, key) => {
        responseHeaders[key] = value;
      });
      const responseEncrypted = response.headers.get("x-sunset-encrypted") === "v2";
      // 원본 응답은 SDK가 소비하므로 복제본으로 바이트를 읽습니다.
      // SSE(text/event-stream)는 끝나지 않으므로 본문을 읽지 않고 헤더만 기록합니다.
      const isSse = (response.headers.get("content-type") ?? "").includes("text/event-stream");
      let responseBytes = 0;
      let responsePreview = isSse ? "(SSE 스트림 — 수신 이벤트는 단말 화면에 표시됩니다)" : "";
      if (!isSse) {
        const buffer = new Uint8Array(await response.clone().arrayBuffer());
        responseBytes = buffer.length;
        responsePreview = previewBytes(buffer, responseEncrypted);
      }
      const gatewayMs = Number(response.headers.get("x-sunset-duration-ms"));
      onExchange({
        ...base,
        durationMs,
        status: response.status,
        responseHeaders,
        responseBytes,
        responsePreview,
        responseEncrypted,
        requestId: response.headers.get("x-sunset-request-id") ?? response.headers.get("x-request-id"),
        traceparent: response.headers.get("traceparent"),
        gatewayDurationMs: Number.isFinite(gatewayMs) && response.headers.has("x-sunset-duration-ms") ? gatewayMs : null,
      });
      return response;
    } catch (error) {
      onExchange({
        ...base,
        durationMs: performance.now() - startedAt,
        error: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
        responsePreview: "(응답 없음 — 네트워크 오류 또는 타임아웃)",
      });
      throw error;
    }
  };
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const index = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, index)];
}
