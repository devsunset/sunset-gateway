import { encryptBody, type EncryptionKeyInput } from './crypto.js';
import { SunsetGatewayError } from './errors.js';

export interface SunsetGatewayClientOptions {
  /** 게이트웨이 주소. 예: https://gateway.example.com */
  baseUrl: string;
  /** 클라이언트 API 키. x-api-key 헤더로 전송됩니다. */
  apiKey: string;
  /** 클라이언트 앱 이름 (x-client-app) */
  app?: string;
  /** 클라이언트 앱 버전 (x-client-app-version) */
  appVersion?: string;
  /** 운영체제 (x-client-os) */
  os?: string;
  /** 운영체제 버전 (x-client-os-version) */
  osVersion?: string;
  /** 기기 이름 (x-client-device) */
  device?: string;
  /** 이미 발급받은 세션 토큰. createSession()으로 새로 받을 수도 있습니다. */
  sessionToken?: string;
  /** 본문 암호화 키 (base64 32바이트, Uint8Array, CryptoKey). encrypt 사용 시 필요합니다. */
  encryptionKey?: EncryptionKeyInput;
  /** 모든 요청 본문을 기본으로 암호화할지 여부. 요청별 encrypt 옵션으로 덮어쓸 수 있습니다. */
  encryptByDefault?: boolean;
  /** 사용할 fetch 구현. 기본값은 전역 fetch입니다. 테스트에서 목을 넣을 때 씁니다. */
  fetch?: typeof fetch;
  /** 요청 타임아웃(ms). 기본값은 제한 없음입니다. */
  timeoutMs?: number;
}

export interface RequestOptions {
  method?: string;
  /** JSON으로 직렬화할 본문. 문자열이면 그대로 보냅니다. */
  body?: unknown;
  query?: Record<string, string | number | boolean | undefined | null>;
  headers?: Record<string, string>;
  /** 본문을 AES-256-GCM으로 암호화해 보낼지 여부 */
  encrypt?: boolean;
  signal?: AbortSignal;
}

export interface SessionResult {
  sessionToken: string;
  expiresAt: string;
}

export interface UploadFileInput {
  data: Blob | Uint8Array | ArrayBuffer;
  filename: string;
  contentType?: string;
}

export interface UploadOptions {
  /** 멀티파트 파일 필드 이름. 기본값 'file' */
  fieldName?: string;
  /** 함께 보낼 텍스트 필드 */
  fields?: Record<string, string>;
  headers?: Record<string, string>;
  signal?: AbortSignal;
}

export interface DownloadResult {
  blob: Blob;
  filename: string | null;
  contentType: string | null;
  status: number;
  headers: Headers;
}

/**
 * SUNSET GATEWAY 클라이언트.
 *
 * 모든 호출은 게이트웨이의 `/gw/:slug/*` 경로로 나갑니다.
 * route는 관리자 콘솔에 등록한 라우트 슬러그, path는 업스트림 경로입니다.
 *
 * ```ts
 * const client = new SunsetGatewayClient({ baseUrl: 'http://localhost:8280', apiKey: '...' });
 * const items = await client.get('sample', '/items', { query: { q: 'SDK' } });
 * ```
 */
export class SunsetGatewayClient {
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs?: number;
  private readonly encryptByDefault: boolean;
  private readonly encryptionKey?: EncryptionKeyInput;
  private sessionToken: string | null;

  constructor(private readonly options: SunsetGatewayClientOptions) {
    if (!options.baseUrl) throw new Error('baseUrl은 필수입니다.');
    if (!options.apiKey) throw new Error('apiKey는 필수입니다.');
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.apiKey = options.apiKey;
    this.fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.timeoutMs = options.timeoutMs;
    this.encryptByDefault = options.encryptByDefault ?? false;
    this.encryptionKey = options.encryptionKey;
    this.sessionToken = options.sessionToken ?? null;
  }

  /** 현재 보관 중인 세션 토큰 (없으면 null) */
  get currentSessionToken(): string | null {
    return this.sessionToken;
  }

  /** 세션 토큰을 직접 설정하거나 지웁니다. */
  setSessionToken(token: string | null): void {
    this.sessionToken = token;
  }

  private clientHeaders(): Record<string, string> {
    const headers: Record<string, string> = { 'x-api-key': this.apiKey };
    if (this.sessionToken) headers['x-session-token'] = this.sessionToken;
    if (this.options.app) headers['x-client-app'] = this.options.app;
    if (this.options.appVersion) headers['x-client-app-version'] = this.options.appVersion;
    if (this.options.os) headers['x-client-os'] = this.options.os;
    if (this.options.osVersion) headers['x-client-os-version'] = this.options.osVersion;
    if (this.options.device) headers['x-client-device'] = this.options.device;
    return headers;
  }

  private buildUrl(route: string, path: string, query?: RequestOptions['query']): string {
    const cleanRoute = route.replace(/^\/+|\/+$/g, '');
    const cleanPath = path.startsWith('/') ? path : `/${path}`;
    const url = new URL(`${this.baseUrl}/gw/${cleanRoute}${cleanPath}`);
    if (query) {
      for (const [key, value] of Object.entries(query)) {
        if (value !== undefined && value !== null) url.searchParams.set(key, String(value));
      }
    }
    return url.toString();
  }

  private signalWithTimeout(signal?: AbortSignal): AbortSignal | undefined {
    if (!this.timeoutMs) return signal;
    const timeout = AbortSignal.timeout(this.timeoutMs);
    return signal ? AbortSignal.any([signal, timeout]) : timeout;
  }

  private async parseResponse<T>(response: Response): Promise<T> {
    const text = await response.text();
    let parsed: unknown = null;
    if (text.length > 0) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = text;
      }
    }
    if (!response.ok) {
      const errorBody = (parsed as { error?: { code?: string; message?: string } } | null)?.error;
      throw new SunsetGatewayError(
        response.status,
        errorBody?.code ?? 'HTTP_ERROR',
        errorBody?.message ?? `요청이 실패했습니다. (HTTP ${response.status})`,
        parsed,
      );
    }
    return parsed as T;
  }

  /** 게이트웨이에 세션을 발급받고 내부에 보관합니다. 이후 요청에 x-session-token이 붙습니다. */
  async createSession(): Promise<SessionResult> {
    const response = await this.fetchImpl(`${this.baseUrl}/gw/_session`, {
      method: 'POST',
      headers: { ...this.clientHeaders(), 'content-type': 'application/json' },
      body: '{}',
      signal: this.signalWithTimeout(),
    });
    const session = await this.parseResponse<SessionResult>(response);
    this.sessionToken = session.sessionToken;
    return session;
  }

  async request<T = unknown>(route: string, path: string, options: RequestOptions = {}): Promise<T> {
    const method = (options.method ?? 'GET').toUpperCase();
    const headers: Record<string, string> = { ...this.clientHeaders(), ...options.headers };
    let body: string | undefined;

    if (options.body !== undefined && method !== 'GET' && method !== 'HEAD') {
      const shouldEncrypt = options.encrypt ?? this.encryptByDefault;
      if (shouldEncrypt) {
        if (!this.encryptionKey) {
          throw new Error('본문 암호화를 쓰려면 클라이언트 옵션에 encryptionKey를 설정해야 합니다.');
        }
        const payload = await encryptBody(options.body, this.encryptionKey);
        body = JSON.stringify(payload);
        headers['x-sunset-encrypted'] = 'aes-256-gcm';
      } else {
        body = typeof options.body === 'string' ? options.body : JSON.stringify(options.body);
      }
      if (!headers['content-type']) headers['content-type'] = 'application/json';
    }

    const response = await this.fetchImpl(this.buildUrl(route, path, options.query), {
      method,
      headers,
      body,
      signal: this.signalWithTimeout(options.signal),
    });
    return this.parseResponse<T>(response);
  }

  get<T = unknown>(route: string, path: string, options: Omit<RequestOptions, 'method' | 'body'> = {}): Promise<T> {
    return this.request<T>(route, path, { ...options, method: 'GET' });
  }

  post<T = unknown>(route: string, path: string, body?: unknown, options: Omit<RequestOptions, 'method' | 'body'> = {}): Promise<T> {
    return this.request<T>(route, path, { ...options, method: 'POST', body });
  }

  put<T = unknown>(route: string, path: string, body?: unknown, options: Omit<RequestOptions, 'method' | 'body'> = {}): Promise<T> {
    return this.request<T>(route, path, { ...options, method: 'PUT', body });
  }

  delete<T = unknown>(route: string, path: string, options: Omit<RequestOptions, 'method' | 'body'> = {}): Promise<T> {
    return this.request<T>(route, path, { ...options, method: 'DELETE' });
  }

  /**
   * 멀티파트 파일 업로드. Blob/File 또는 {data, filename} 형태를 받습니다.
   * content-type 헤더는 fetch가 경계값과 함께 자동으로 붙입니다.
   */
  async upload<T = unknown>(
    route: string,
    path: string,
    file: Blob | UploadFileInput,
    options: UploadOptions = {},
  ): Promise<T> {
    const form = new FormData();
    if (options.fields) {
      for (const [key, value] of Object.entries(options.fields)) form.append(key, value);
    }
    if (file instanceof Blob) {
      const filename = (file as File).name ?? 'file';
      form.append(options.fieldName ?? 'file', file, filename);
    } else {
      const blob =
        file.data instanceof Blob
          ? file.data
          : new Blob([file.data as BlobPart], { type: file.contentType ?? 'application/octet-stream' });
      form.append(options.fieldName ?? 'file', blob, file.filename);
    }
    const response = await this.fetchImpl(this.buildUrl(route, path), {
      method: 'POST',
      headers: { ...this.clientHeaders(), ...options.headers },
      body: form,
      signal: this.signalWithTimeout(options.signal),
    });
    return this.parseResponse<T>(response);
  }

  /** 파일 다운로드. Blob과 파일명(content-disposition)을 반환합니다. */
  async download(route: string, path: string, options: Omit<RequestOptions, 'method' | 'body'> = {}): Promise<DownloadResult> {
    const response = await this.fetchImpl(this.buildUrl(route, path, options.query), {
      method: 'GET',
      headers: { ...this.clientHeaders(), ...options.headers },
      signal: this.signalWithTimeout(options.signal),
    });
    if (!response.ok) {
      // 오류 본문을 계약 형식으로 해석해 던집니다.
      await this.parseResponse(response);
      throw new SunsetGatewayError(response.status, 'HTTP_ERROR', `다운로드가 실패했습니다. (HTTP ${response.status})`);
    }
    const disposition = response.headers.get('content-disposition');
    let filename: string | null = null;
    if (disposition) {
      const utf8Match = /filename\*=UTF-8''([^;]+)/i.exec(disposition);
      const plainMatch = /filename="?([^";]+)"?/i.exec(disposition);
      if (utf8Match) filename = decodeURIComponent(utf8Match[1]);
      else if (plainMatch) filename = plainMatch[1];
    }
    return {
      blob: await response.blob(),
      filename,
      contentType: response.headers.get('content-type'),
      status: response.status,
      headers: response.headers,
    };
  }
}
