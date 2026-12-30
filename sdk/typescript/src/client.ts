import {
  ENCRYPTED_CONTENT_TYPE,
  decryptBodyV2,
  encryptBodyV2,
  encryptFields as encryptFieldsWithKey,
  gzipDecompress,
  importEncryptionKey,
  type CompressOption,
  type EncryptionContext,
  type EncryptionKeyInput,
  type EncryptFieldsResult,
} from './crypto.js';
import { SunsetGatewayError } from './errors.js';

export interface SunsetGatewayClientOptions {
  /** 게이트웨이 주소. 예: https://gateway.example.com */
  baseUrl: string;
  /** 클라이언트 API 키. x-api-key 헤더로 전송됩니다. */
  apiKey: string;
  /** 클라이언트 앱 이름 (x-client-app) */
  app?: string;
  /**
   * AAD에 들어가는 클라이언트 앱 ID. 기본값은 `app` 옵션과 같습니다.
   * 콘솔에 등록한 클라이언트 앱 ID와 같아야 게이트웨이가 복호화할 수 있습니다.
   */
  appId?: string;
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
  /**
   * 암호화 요청 시 응답도 v2로 암호화해 달라고 요청할지 여부(기본 true).
   * `x-sunset-encrypt-response: v2` 헤더를 보내고, 응답이 v2면 같은 키로 복호화합니다.
   */
  encryptResponse?: boolean;
  /** 압축 정책. 기본 'auto'는 본문 1KB 이상일 때만 gzip 후 암호화합니다. */
  compress?: CompressOption;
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
  /** 본문을 v2 바이너리 프레임(AES-256-GCM)으로 암호화해 보낼지 여부 */
  encrypt?: boolean;
  /** 이 요청의 응답 암호화 요청 여부. 기본값은 클라이언트 옵션(기본 true)입니다. */
  encryptResponse?: boolean;
  /** 이 요청의 압축 정책. 기본값은 클라이언트 옵션(기본 'auto')입니다. */
  compress?: CompressOption;
  /**
   * 본문 전체가 아니라 이 필드들만 암호화합니다(예: ['password', 'profile.ssn']).
   * 해당 값만 `{"$enc": "<base64url v2 프레임>"}`으로 바뀌고
   * `x-sunset-encrypted-fields` 헤더가 함께 나갑니다. encrypt와 함께 쓸 수 없습니다.
   */
  encryptFields?: string[];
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

const SESSION_ERROR_CODES = new Set(['SESSION_INVALID', 'SESSION_REQUIRED']);

/**
 * SUNSET GATEWAY 클라이언트.
 *
 * 모든 호출은 게이트웨이의 `/gw/:slug/*` 경로로 나갑니다.
 * route는 관리자 콘솔에 등록한 라우트 슬러그, path는 업스트림 경로입니다.
 * 세션 토큰은 인스턴스에 보관해 재사용하고, 만료(SESSION_INVALID) 응답을 받으면
 * 한 번만 재발급해 같은 요청을 재시도합니다.
 * 암호화 키는 CryptoKey로 한 번만 가져와 인스턴스에 캐시합니다.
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
  private readonly encryptResponseByDefault: boolean;
  private readonly compressByDefault: CompressOption;
  private readonly clientAppId: string;
  private encryptionKeyInput?: EncryptionKeyInput;
  private cachedKey: Promise<CryptoKey> | null = null;
  private sessionToken: string | null;

  constructor(private readonly options: SunsetGatewayClientOptions) {
    if (!options.baseUrl) throw new Error('baseUrl은 필수입니다.');
    if (!options.apiKey) throw new Error('apiKey는 필수입니다.');
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.apiKey = options.apiKey;
    this.fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.timeoutMs = options.timeoutMs;
    this.encryptByDefault = options.encryptByDefault ?? false;
    this.encryptResponseByDefault = options.encryptResponse ?? true;
    this.compressByDefault = options.compress ?? 'auto';
    this.clientAppId = options.appId ?? options.app ?? '';
    this.encryptionKeyInput = options.encryptionKey;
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

  /**
   * 암호화 키를 교체합니다(키 로테이션). 캐시된 CryptoKey를 버리고
   * 다음 암호화 요청에서 새 키를 한 번만 다시 가져옵니다.
   * null/undefined를 주면 키를 제거합니다.
   */
  setEncryptionKey(key: EncryptionKeyInput | null | undefined): void {
    this.encryptionKeyInput = key ?? undefined;
    this.cachedKey = null;
  }

  /** 캐시된 CryptoKey를 반환합니다. 최초 1회만 importKey를 수행합니다. */
  private async encryptionKey(): Promise<CryptoKey> {
    if (!this.encryptionKeyInput) {
      throw new Error('본문 암호화를 쓰려면 클라이언트 옵션에 encryptionKey를 설정해야 합니다.');
    }
    if (!this.cachedKey) {
      const input = this.encryptionKeyInput;
      this.cachedKey = importEncryptionKey(input).catch((error: unknown) => {
        // 실패한 가져오기는 캐시에 남기지 않아 다음 요청에서 다시 시도합니다.
        if (this.cachedKey) this.cachedKey = null;
        throw error;
      });
    }
    return this.cachedKey;
  }

  private context(route: string): EncryptionContext {
    return { routeSlug: route.replace(/^\/+|\/+$/g, ''), clientAppId: this.clientAppId };
  }

  /**
   * 민감 필드만 암호화하는 경량 선택지입니다.
   * 반환된 body와 headers를 요청에 그대로 쓰거나, 요청 옵션 `encryptFields`를 쓰십시오.
   */
  async encryptFields<T>(route: string, body: T, fields: string[]): Promise<EncryptFieldsResult<T>> {
    return encryptFieldsWithKey(body, fields, await this.encryptionKey(), this.context(route));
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

  /**
   * 응답 본문을 해석합니다. `x-sunset-encrypted: v2`면 같은 키로 복호화하고
   * (응답 AAD 사용), `x-sunset-content-encoding: gzip`이면 해제까지 합니다.
   * 오류 응답이 암호화돼 있어도 복호화한 뒤 계약 오류로 변환합니다.
   */
  private async parseResponse<T>(response: Response, route?: string): Promise<T> {
    const bytes = new Uint8Array(await response.arrayBuffer());
    let text: string;
    if (response.headers.get('x-sunset-encrypted') === 'v2') {
      if (!this.encryptionKeyInput) {
        throw new SunsetGatewayError(
          response.status,
          'ENCRYPTION_KEY_REQUIRED',
          '암호화된 응답을 받았지만 encryptionKey가 설정되지 않았습니다.',
        );
      }
      try {
        const plain = await decryptBodyV2(bytes, await this.encryptionKey(), this.context(route ?? ''), {
          response: true,
          compressed: response.headers.get('x-sunset-content-encoding') === 'gzip',
        });
        text = new TextDecoder().decode(plain);
      } catch (error) {
        throw new SunsetGatewayError(
          response.status,
          'DECRYPTION_FAILED',
          '암호화된 응답을 복호화하지 못했습니다. 키와 appId, 라우트 슬러그를 확인하십시오.',
          error instanceof Error ? error.message : undefined,
        );
      }
    } else if (response.headers.get('x-sunset-content-encoding') === 'gzip' && bytes.length > 0) {
      text = new TextDecoder().decode(await gzipDecompress(bytes));
    } else {
      text = new TextDecoder().decode(bytes);
    }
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

  /**
   * 세션 만료/미보유(401 SESSION_INVALID·SESSION_REQUIRED)면 세션을 한 번
   * 재발급하고 같은 요청을 한 번만 재시도합니다. 그 외 오류는 그대로 반환합니다.
   */
  private async fetchWithSessionRetry(makeRequest: () => Promise<Response>): Promise<Response> {
    const response = await makeRequest();
    if (response.status !== 401) return response;
    let code: string | undefined;
    try {
      const peeked = (await response.clone().json()) as { error?: { code?: string } };
      code = peeked?.error?.code;
    } catch {
      return response;
    }
    if (!code || !SESSION_ERROR_CODES.has(code)) return response;
    await this.createSession();
    return makeRequest();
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
    const shouldEncrypt = options.encrypt ?? this.encryptByDefault;
    const fieldEncryption = options.encryptFields !== undefined && options.encryptFields.length > 0;
    if (shouldEncrypt && fieldEncryption) {
      throw new Error('encrypt(본문 전체)와 encryptFields(필드만)는 함께 쓸 수 없습니다. 하나만 선택하십시오.');
    }

    const extraHeaders: Record<string, string> = {};
    let body: string | Uint8Array | undefined;

    if (options.body !== undefined && method !== 'GET' && method !== 'HEAD') {
      if (shouldEncrypt) {
        const { frame, compressed } = await encryptBodyV2(
          options.body,
          await this.encryptionKey(),
          this.context(route),
          { compress: options.compress ?? this.compressByDefault },
        );
        body = frame;
        extraHeaders['x-sunset-encrypted'] = 'v2';
        extraHeaders['content-type'] = ENCRYPTED_CONTENT_TYPE;
        if (compressed) extraHeaders['x-sunset-content-encoding'] = 'gzip';
      } else if (fieldEncryption) {
        const result = await this.encryptFields(route, options.body, options.encryptFields ?? []);
        body = JSON.stringify(result.body);
        Object.assign(extraHeaders, result.headers);
      } else {
        body = typeof options.body === 'string' ? options.body : JSON.stringify(options.body);
      }
    } else if (fieldEncryption) {
      throw new Error('encryptFields는 본문이 있는 요청에서만 쓸 수 있습니다.');
    }

    if (shouldEncrypt) {
      // 본문이 없는 요청(GET 등)도 응답 암호화를 요청할 수 있습니다.
      if (!this.encryptionKeyInput) {
        throw new Error('본문 암호화를 쓰려면 클라이언트 옵션에 encryptionKey를 설정해야 합니다.');
      }
      if (options.encryptResponse ?? this.encryptResponseByDefault) {
        extraHeaders['x-sunset-encrypt-response'] = 'v2';
      }
    }

    const url = this.buildUrl(route, path, options.query);
    const response = await this.fetchWithSessionRetry(() => {
      const headers: Record<string, string> = { ...this.clientHeaders(), ...options.headers, ...extraHeaders };
      if (body !== undefined && !headers['content-type']) headers['content-type'] = 'application/json';
      return this.fetchImpl(url, {
        method,
        headers,
        body: body as BodyInit | undefined,
        signal: this.signalWithTimeout(options.signal),
      });
    });
    return this.parseResponse<T>(response, route);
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
    const buildForm = (): FormData => {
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
      return form;
    };
    const url = this.buildUrl(route, path);
    const response = await this.fetchWithSessionRetry(() =>
      this.fetchImpl(url, {
        method: 'POST',
        headers: { ...this.clientHeaders(), ...options.headers },
        body: buildForm(),
        signal: this.signalWithTimeout(options.signal),
      }),
    );
    return this.parseResponse<T>(response, route);
  }

  /** 파일 다운로드. Blob과 파일명(content-disposition)을 반환합니다. */
  async download(route: string, path: string, options: Omit<RequestOptions, 'method' | 'body'> = {}): Promise<DownloadResult> {
    const url = this.buildUrl(route, path, options.query);
    const response = await this.fetchWithSessionRetry(() =>
      this.fetchImpl(url, {
        method: 'GET',
        headers: { ...this.clientHeaders(), ...options.headers },
        signal: this.signalWithTimeout(options.signal),
      }),
    );
    if (!response.ok) {
      // 오류 본문을 계약 형식으로 해석해 던집니다.
      await this.parseResponse(response, route);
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
