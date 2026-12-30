/**
 * SUNSET GATEWAY 본문 암호화 (AES-256-GCM, WebCrypto).
 *
 * 기본 형식은 경량 바이너리 프레이밍 v2입니다.
 * - 헤더: `x-sunset-encrypted: v2`, `Content-Type: application/vnd.sunset.encrypted`
 * - 본문: `[0x02][nonce 12바이트][ciphertext + GCM 태그 16바이트]`
 * - AAD: 요청 `sunset-gateway/v2|{routeSlug}|{clientAppId}`,
 *        응답 `sunset-gateway/v2-response|{routeSlug}|{clientAppId}`
 *
 * base64 JSON 봉투(v1)는 본문이 1KB일 때 약 +39.9% 커지고 1MB에서는
 * 인코딩 비용이 암호화 자체의 약 6배라, v2는 봉투를 없애 평문 대비
 * 29바이트(버전 1 + nonce 12 + 태그 16)만 더합니다.
 * 키는 32바이트이며 base64 문자열, Uint8Array, CryptoKey 중 하나로 줄 수 있습니다.
 * CryptoKey로 넘기거나 {@link importEncryptionKey} 결과를 재사용하면
 * 요청마다 importKey를 반복하지 않습니다(클라이언트는 인스턴스에 캐시합니다).
 */

/** @deprecated v1 base64 JSON 봉투. 호환용으로만 유지합니다. 기본 경로는 v2입니다. */
export interface EncryptedPayload {
  iv: string;
  tag: string;
  data: string;
}

export type EncryptionKeyInput = string | Uint8Array | CryptoKey;

/** 압축 정책. `auto`(기본)는 평문 1KB 이상일 때만 gzip 후 암호화합니다. */
export type CompressOption = 'auto' | boolean;

/** v2 AAD에 들어가는 컨텍스트. 게이트웨이와 값이 같아야 복호화됩니다. */
export interface EncryptionContext {
  routeSlug: string;
  clientAppId: string;
}

export interface EncryptV2Result {
  /** `[0x02][nonce 12B][ciphertext+tag]` 바이너리 프레임 */
  frame: Uint8Array;
  /** 실제로 gzip 압축이 적용됐는지 여부. true면 `x-sunset-content-encoding: gzip` 헤더가 필요합니다. */
  compressed: boolean;
}

export const ENCRYPTED_CONTENT_TYPE = 'application/vnd.sunset.encrypted';
export const COMPRESSION_THRESHOLD_BYTES = 1024;

const V2_VERSION_BYTE = 0x02;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const KEY_BYTES = 32;
const HEADER_BYTES = 1 + NONCE_BYTES;

export function buildRequestAad(context: EncryptionContext): string {
  return `sunset-gateway/v2|${context.routeSlug}|${context.clientAppId}`;
}

export function buildResponseAad(context: EncryptionContext): string {
  return `sunset-gateway/v2-response|${context.routeSlug}|${context.clientAppId}`;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunkSize = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize));
  }
  return btoa(binary);
}

function base64ToBytes(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

/** 바이트를 패딩 없는 base64url로 인코딩합니다(필드 암호화 `$enc` 값). */
export function bytesToBase64Url(bytes: Uint8Array): string {
  return bytesToBase64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** base64url(패딩 유무 모두 허용)을 바이트로 디코딩합니다. */
export function base64UrlToBytes(value: string): Uint8Array {
  const base64 = value.replace(/-/g, '+').replace(/_/g, '/');
  const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4);
  return base64ToBytes(padded);
}

function isCryptoKey(key: EncryptionKeyInput): key is CryptoKey {
  return typeof key === 'object' && key !== null && 'type' in key && 'algorithm' in key;
}

/**
 * 암호화 키를 CryptoKey로 가져옵니다. 이미 CryptoKey면 그대로 반환합니다.
 * 결과를 보관해 재사용하면 요청마다 importKey(약 55µs)를 반복하지 않습니다.
 */
export async function importEncryptionKey(key: EncryptionKeyInput): Promise<CryptoKey> {
  if (isCryptoKey(key)) return key;
  const raw = typeof key === 'string' ? base64ToBytes(key) : key;
  if (raw.length !== KEY_BYTES) {
    throw new Error(`암호화 키는 32바이트여야 합니다. 현재 ${raw.length}바이트입니다.`);
  }
  return crypto.subtle.importKey('raw', raw as BufferSource, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}

async function pipeThrough(bytes: Uint8Array, transform: TransformStream<BufferSource, Uint8Array>): Promise<Uint8Array> {
  const stream = new Blob([bytes as BlobPart]).stream().pipeThrough(transform);
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** gzip 압축. CompressionStream이 없는 환경이면 null을 반환해 압축을 생략하게 합니다. */
export async function gzipCompress(bytes: Uint8Array): Promise<Uint8Array | null> {
  if (typeof CompressionStream === 'undefined') return null;
  try {
    return await pipeThrough(bytes, new CompressionStream('gzip'));
  } catch {
    return null;
  }
}

/** gzip 해제. DecompressionStream이 없으면 오류를 던집니다(조용히 깨진 본문을 넘기지 않기 위함). */
export async function gzipDecompress(bytes: Uint8Array): Promise<Uint8Array> {
  if (typeof DecompressionStream === 'undefined') {
    throw new Error('gzip 응답을 해제할 DecompressionStream이 이 환경에 없습니다.');
  }
  return pipeThrough(bytes, new DecompressionStream('gzip'));
}

function shouldCompress(option: CompressOption, plaintextBytes: number): boolean {
  if (option === true) return true;
  if (option === false) return false;
  return plaintextBytes >= COMPRESSION_THRESHOLD_BYTES;
}

function toPlaintextBytes(plaintext: unknown): Uint8Array {
  if (plaintext instanceof Uint8Array) return plaintext;
  const text = typeof plaintext === 'string' ? plaintext : JSON.stringify(plaintext);
  return new TextEncoder().encode(text);
}

/**
 * v2 바이너리 프레임으로 암호화합니다.
 * plaintext가 문자열/Uint8Array가 아니면 JSON으로 직렬화합니다.
 */
export async function encryptBodyV2(
  plaintext: unknown,
  key: EncryptionKeyInput,
  context: EncryptionContext,
  options: { compress?: CompressOption; response?: boolean } = {},
): Promise<EncryptV2Result> {
  const cryptoKey = await importEncryptionKey(key);
  let bytes = toPlaintextBytes(plaintext);
  let compressed = false;
  if (shouldCompress(options.compress ?? 'auto', bytes.length)) {
    const gzipped = await gzipCompress(bytes);
    // 압축해도 커지는 본문(난수 등)은 압축 없이 보내는 편이 가볍습니다.
    if (gzipped !== null && gzipped.length < bytes.length) {
      bytes = gzipped;
      compressed = true;
    }
  }
  const nonce = crypto.getRandomValues(new Uint8Array(NONCE_BYTES));
  const aad = options.response ? buildResponseAad(context) : buildRequestAad(context);
  const sealed = new Uint8Array(
    await crypto.subtle.encrypt(
      {
        name: 'AES-GCM',
        iv: nonce as BufferSource,
        additionalData: new TextEncoder().encode(aad) as BufferSource,
        tagLength: TAG_BYTES * 8,
      },
      cryptoKey,
      bytes as BufferSource,
    ),
  );
  const frame = new Uint8Array(HEADER_BYTES + sealed.length);
  frame[0] = V2_VERSION_BYTE;
  frame.set(nonce, 1);
  frame.set(sealed, HEADER_BYTES);
  return { frame, compressed };
}

/**
 * v2 바이너리 프레임을 복호화해 평문 바이트를 반환합니다.
 * AAD(routeSlug/clientAppId, 요청/응답 구분)가 다르면 GCM 인증이 실패해 거부됩니다.
 * compressed가 true면 복호화 후 gzip을 해제합니다.
 */
export async function decryptBodyV2(
  frame: Uint8Array,
  key: EncryptionKeyInput,
  context: EncryptionContext,
  options: { compressed?: boolean; response?: boolean } = {},
): Promise<Uint8Array> {
  if (frame.length < HEADER_BYTES + TAG_BYTES) {
    throw new Error('암호화 프레임이 너무 짧습니다.');
  }
  if (frame[0] !== V2_VERSION_BYTE) {
    throw new Error(`지원하지 않는 암호화 프레임 버전입니다: 0x${frame[0].toString(16)}`);
  }
  const cryptoKey = await importEncryptionKey(key);
  const nonce = frame.subarray(1, HEADER_BYTES);
  const sealed = frame.subarray(HEADER_BYTES);
  const aad = options.response ? buildResponseAad(context) : buildRequestAad(context);
  const plain = new Uint8Array(
    await crypto.subtle.decrypt(
      {
        name: 'AES-GCM',
        iv: nonce as BufferSource,
        additionalData: new TextEncoder().encode(aad) as BufferSource,
        tagLength: TAG_BYTES * 8,
      },
      cryptoKey,
      sealed as BufferSource,
    ),
  );
  return options.compressed ? gzipDecompress(plain) : plain;
}

/** v2 프레임을 복호화해 UTF-8 문자열로 반환합니다. */
export async function decryptBodyV2ToString(
  frame: Uint8Array,
  key: EncryptionKeyInput,
  context: EncryptionContext,
  options: { compressed?: boolean; response?: boolean } = {},
): Promise<string> {
  return new TextDecoder().decode(await decryptBodyV2(frame, key, context, options));
}

export interface EncryptFieldsResult<T> {
  /** 지정 필드만 `{"$enc": "<base64url v2 프레임>"}`으로 바뀐 본문 복사본 */
  body: T;
  /** 실제로 암호화된 필드 경로 목록 */
  encryptedFields: string[];
  /** 요청에 그대로 붙일 헤더 (`x-sunset-encrypted-fields`) */
  headers: Record<string, string>;
}

function cloneBody<T>(body: T): T {
  if (typeof structuredClone === 'function') return structuredClone(body);
  return JSON.parse(JSON.stringify(body)) as T;
}

/**
 * 본문 전체가 아니라 민감 필드만 암호화하는 경량 선택지입니다.
 * `['password', 'profile.ssn']`처럼 점 경로로 지정하면 해당 값만
 * `{"$enc": "<base64url v2 프레임>"}`으로 바뀌고 나머지는 평문 JSON으로 나갑니다.
 * 값은 JSON으로 직렬화해 암호화하므로 문자열/숫자/객체 타입이 복원됩니다.
 * 없는 경로는 건너뛰고, 실제로 암호화된 경로만 헤더에 실립니다.
 * 원본 본문은 바꾸지 않습니다.
 */
export async function encryptFields<T>(
  body: T,
  fields: string[],
  key: EncryptionKeyInput,
  context: EncryptionContext,
): Promise<EncryptFieldsResult<T>> {
  const cryptoKey = await importEncryptionKey(key);
  const copy = cloneBody(body);
  const encryptedFields: string[] = [];
  for (const field of fields) {
    const parts = field.split('.').filter((part) => part.length > 0);
    if (parts.length === 0) continue;
    let parent: unknown = copy;
    for (const part of parts.slice(0, -1)) {
      if (parent === null || typeof parent !== 'object') {
        parent = undefined;
        break;
      }
      parent = (parent as Record<string, unknown>)[part];
    }
    if (parent === null || typeof parent !== 'object') continue;
    const leaf = parts[parts.length - 1];
    if (!Object.prototype.hasOwnProperty.call(parent, leaf)) continue;
    const value = (parent as Record<string, unknown>)[leaf];
    const { frame } = await encryptBodyV2(JSON.stringify(value) ?? 'null', cryptoKey, context, { compress: false });
    (parent as Record<string, unknown>)[leaf] = { $enc: bytesToBase64Url(frame) };
    encryptedFields.push(field);
  }
  return {
    body: copy,
    encryptedFields,
    headers:
      encryptedFields.length > 0 ? { 'x-sunset-encrypted-fields': encryptedFields.join(',') } : {},
  };
}

/**
 * @deprecated v1 base64 JSON 봉투 `{iv, tag, data}` 암호화. 호환용으로만 유지합니다.
 * 새 코드는 {@link encryptBodyV2} 또는 클라이언트의 `encrypt` 옵션을 쓰십시오.
 */
export async function encryptBody(plaintext: unknown, key: EncryptionKeyInput): Promise<EncryptedPayload> {
  const cryptoKey = await importEncryptionKey(key);
  const iv = crypto.getRandomValues(new Uint8Array(NONCE_BYTES));
  const sealed = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv: iv as BufferSource },
      cryptoKey,
      toPlaintextBytes(plaintext) as BufferSource,
    ),
  );
  // WebCrypto는 암호문 뒤에 16바이트 인증 태그를 붙여 반환합니다.
  const data = sealed.subarray(0, sealed.length - TAG_BYTES);
  const tag = sealed.subarray(sealed.length - TAG_BYTES);
  return { iv: bytesToBase64(iv), tag: bytesToBase64(tag), data: bytesToBase64(data) };
}

/**
 * @deprecated v1 base64 JSON 봉투 복호화. 호환용으로만 유지합니다.
 */
export async function decryptBody(payload: EncryptedPayload, key: EncryptionKeyInput): Promise<string> {
  const cryptoKey = await importEncryptionKey(key);
  const iv = base64ToBytes(payload.iv);
  const data = base64ToBytes(payload.data);
  const tag = base64ToBytes(payload.tag);
  const sealed = new Uint8Array(data.length + tag.length);
  sealed.set(data, 0);
  sealed.set(tag, data.length);
  const plain = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: iv as BufferSource },
    cryptoKey,
    sealed as BufferSource,
  );
  return new TextDecoder().decode(plain);
}
