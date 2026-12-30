/**
 * 본문 암호화 (브라우저 WebCrypto, AES-256-GCM).
 *
 * 기본 전송 보호는 TLS이며, 본문 암호화는 라우트별 선택 옵션입니다.
 * - v2 바이너리 프레이밍(경량): [0x02][nonce 12B][ciphertext+tag]
 *   AAD = `sunset-gateway/v2|{slug}|{appId}` — 오버헤드는 고정 29바이트뿐입니다.
 * - 필드 암호화: 민감한 필드만 { $enc: base64url(v2 프레임) }로 감싸고
 *   x-sunset-encrypted-fields 헤더에 경로를 나열합니다. 나머지 필드는 평문입니다.
 * - v1 봉투(하위 호환): JSON {iv, tag, data} base64 — base64 팽창(약 +33%)이 있습니다.
 * 키는 클라이언트에 발급된 32바이트 키의 base64입니다.
 */

export type PlaygroundEncryption = "off" | "v2" | "field";

const enc = new TextEncoder();
const dec = new TextDecoder();

export function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64.trim());
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function bytesToBase64(bytes: Uint8Array): string {
  let bin = "";
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    bin += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(bin);
}

/** base64 키가 32바이트인지 검사합니다. 문제가 있으면 사유를, 정상이면 null을 돌려줍니다. */
export function encryptionKeyProblem(keyB64: string): string | null {
  if (!keyB64.trim()) return "암호화 키를 입력해 주세요. 클라이언트 화면에서 발급받은 base64 키입니다.";
  let bytes: Uint8Array;
  try { bytes = base64ToBytes(keyB64); } catch { return "암호화 키가 올바른 base64가 아닙니다."; }
  if (bytes.length !== 32) return `암호화 키는 32바이트여야 합니다 (현재 ${bytes.length}바이트).`;
  return null;
}

async function importKey(keyB64: string): Promise<CryptoKey> {
  const problem = encryptionKeyProblem(keyB64);
  if (problem) throw new Error(problem);
  return crypto.subtle.importKey("raw", base64ToBytes(keyB64) as BufferSource, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
}

export function v2Aad(slug: string, appId: string): Uint8Array {
  return enc.encode(`sunset-gateway/v2|${slug}|${appId}`);
}

/** 암호화된 응답의 AAD는 요청과 분리됩니다(반사 공격 방지). */
export function v2ResponseAad(slug: string, appId: string): Uint8Array {
  return enc.encode(`sunset-gateway/v2-response|${slug}|${appId}`);
}

/** 평문 문자열 → v2 프레이밍 바이트 [0x02][nonce 12][ct+tag]. */
export async function encryptV2(plaintext: string, keyB64: string, slug: string, appId: string): Promise<Uint8Array> {
  const key = await importKey(keyB64);
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt(
    { name: "AES-GCM", iv: nonce as BufferSource, additionalData: v2Aad(slug, appId) as BufferSource },
    key, enc.encode(plaintext) as BufferSource,
  ));
  const framed = new Uint8Array(1 + nonce.length + ct.length);
  framed[0] = 0x02;
  framed.set(nonce, 1);
  framed.set(ct, 1 + nonce.length);
  return framed;
}

async function decryptFrame(framed: Uint8Array, keyB64: string, aad: Uint8Array): Promise<string> {
  if (framed.length < 1 + 12 + 16 || framed[0] !== 0x02) throw new Error("v2 프레이밍 형식이 아닙니다.");
  const key = await importKey(keyB64);
  const nonce = framed.subarray(1, 13);
  const ct = framed.subarray(13);
  const pt = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: nonce as BufferSource, additionalData: aad as BufferSource },
    key, ct as BufferSource,
  );
  return dec.decode(pt);
}

/** v2 프레이밍 바이트 → 평문 문자열. 형식이 아니거나 인증에 실패하면 던집니다. */
export async function decryptV2(framed: Uint8Array, keyB64: string, slug: string, appId: string): Promise<string> {
  return decryptFrame(framed, keyB64, v2Aad(slug, appId));
}

/** 암호화된 v2 응답 프레임 → 평문 문자열 (응답 전용 AAD). */
export async function decryptV2Response(framed: Uint8Array, keyB64: string, slug: string, appId: string): Promise<string> {
  return decryptFrame(framed, keyB64, v2ResponseAad(slug, appId));
}

export function bytesToBase64Url(bytes: Uint8Array): string {
  return bytesToBase64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function base64UrlToBytes(text: string): Uint8Array {
  const b64 = text.replace(/-/g, "+").replace(/_/g, "/");
  return base64ToBytes(b64 + "=".repeat((4 - (b64.length % 4)) % 4));
}

/**
 * 필드 암호화 값 하나를 만듭니다: { $enc: base64url(v2 프레임) }.
 * 평문은 값의 JSON 표현이며, 헤더 x-sunset-encrypted-fields에 필드 경로를 나열합니다.
 */
export async function encryptFieldValue(value: unknown, keyB64: string, slug: string, appId: string): Promise<{ $enc: string }> {
  const framed = await encryptV2(JSON.stringify(value), keyB64, slug, appId);
  return { $enc: bytesToBase64Url(framed) };
}

/** { $enc } 필드 값을 복호화해 원래 값으로 돌려줍니다. */
export async function decryptFieldValue(encValue: string, keyB64: string, slug: string, appId: string): Promise<unknown> {
  const text = await decryptFrame(base64UrlToBytes(encValue), keyB64, v2Aad(slug, appId));
  try { return JSON.parse(text) as unknown; } catch { return text; }
}

export interface FieldPayload { iv: string; tag: string; data: string; }

/** 평문 문자열 → v1 필드 암호화 JSON {iv, tag, data} (base64). */
export async function encryptField(plaintext: string, keyB64: string): Promise<FieldPayload> {
  const key = await importKey(keyB64);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const sealed = new Uint8Array(await crypto.subtle.encrypt(
    { name: "AES-GCM", iv: iv as BufferSource }, key, enc.encode(plaintext) as BufferSource,
  ));
  const data = sealed.subarray(0, sealed.length - 16);
  const tag = sealed.subarray(sealed.length - 16);
  return { iv: bytesToBase64(iv), tag: bytesToBase64(tag), data: bytesToBase64(data) };
}

/** v1 필드 암호화 JSON → 평문 문자열. */
export async function decryptField(payload: FieldPayload, keyB64: string): Promise<string> {
  const key = await importKey(keyB64);
  const data = base64ToBytes(payload.data);
  const tag = base64ToBytes(payload.tag);
  const sealed = new Uint8Array(data.length + tag.length);
  sealed.set(data); sealed.set(tag, data.length);
  const pt = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: base64ToBytes(payload.iv) as BufferSource }, key, sealed as BufferSource,
  );
  return dec.decode(pt);
}

export function isFieldPayload(v: unknown): v is FieldPayload {
  if (!v || typeof v !== "object") return false;
  const o = v as Record<string, unknown>;
  return typeof o.iv === "string" && typeof o.tag === "string" && typeof o.data === "string";
}
