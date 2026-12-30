/**
 * SUNSET GATEWAY 본문 암호화 (AES-256-GCM, WebCrypto).
 *
 * 계약 형식: JSON 본문 `{iv, tag, data}` (모두 base64) +
 * `x-sunset-encrypted: aes-256-gcm` 헤더.
 * iv는 12바이트, tag는 16바이트(GCM 인증 태그), data는 암호문입니다.
 * 키는 32바이트이며 base64 문자열, Uint8Array, CryptoKey 중 하나로 줄 수 있습니다.
 */

export interface EncryptedPayload {
  iv: string;
  tag: string;
  data: string;
}

export type EncryptionKeyInput = string | Uint8Array | CryptoKey;

const IV_BYTES = 12;
const TAG_BYTES = 16;
const KEY_BYTES = 32;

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

async function importKey(key: EncryptionKeyInput): Promise<CryptoKey> {
  if (typeof key === 'object' && key !== null && 'type' in key && 'algorithm' in key) {
    return key as CryptoKey;
  }
  const raw = typeof key === 'string' ? base64ToBytes(key) : key;
  if (raw.length !== KEY_BYTES) {
    throw new Error(`암호화 키는 32바이트여야 합니다. 현재 ${raw.length}바이트입니다.`);
  }
  return crypto.subtle.importKey('raw', raw as BufferSource, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}

/**
 * 평문(JSON으로 직렬화할 값 또는 문자열)을 계약 형식으로 암호화합니다.
 */
export async function encryptBody(plaintext: unknown, key: EncryptionKeyInput): Promise<EncryptedPayload> {
  const cryptoKey = await importKey(key);
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const text = typeof plaintext === 'string' ? plaintext : JSON.stringify(plaintext);
  const sealed = new Uint8Array(
    await crypto.subtle.encrypt({ name: 'AES-GCM', iv: iv as BufferSource }, cryptoKey, new TextEncoder().encode(text)),
  );
  // WebCrypto는 암호문 뒤에 16바이트 인증 태그를 붙여 반환합니다.
  const data = sealed.subarray(0, sealed.length - TAG_BYTES);
  const tag = sealed.subarray(sealed.length - TAG_BYTES);
  return { iv: bytesToBase64(iv), tag: bytesToBase64(tag), data: bytesToBase64(data) };
}

/**
 * 계약 형식 암호문을 복호화해 문자열로 반환합니다.
 * 게이트웨이 쪽 복호화 검증이나 테스트에 쓸 수 있습니다.
 */
export async function decryptBody(payload: EncryptedPayload, key: EncryptionKeyInput): Promise<string> {
  const cryptoKey = await importKey(key);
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
