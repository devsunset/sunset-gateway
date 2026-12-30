// 경량 바이너리 암호화 프레이밍 v2와 클라이언트 키 캐시.
// v1(base64 JSON 봉투)은 본문이 +33% 커지고 인코딩 비용이 커서, v2는
// [0x02][nonce 12B][ciphertext+tag 16B] 바이너리 프레임으로 오버헤드를 29바이트로 줄입니다.
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import type { ClientDoc } from './types.js';
import { decryptAtRest } from './util.js';

export const V2_CONTENT_TYPE = 'application/vnd.sunset.encrypted';
export const V2_FRAME_VERSION = 0x02;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;

/** v2 AAD: 라우트와 클라이언트에 암호문을 묶어 다른 라우트/클라이언트로의 재사용을 막습니다. */
export function v2Aad(routeSlug: string, clientAppId: string): Buffer {
  return Buffer.from(`sunset-gateway/v2|${routeSlug}|${clientAppId}`, 'utf8');
}

export function v2ResponseAad(routeSlug: string, clientAppId: string): Buffer {
  return Buffer.from(`sunset-gateway/v2-response|${routeSlug}|${clientAppId}`, 'utf8');
}

export function encryptV2Frame(plaintext: Buffer, key: Buffer, aad: Buffer): Buffer {
  if (key.length !== 32) throw new Error('암호화 키 길이가 올바르지 않습니다.');
  const nonce = randomBytes(NONCE_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(aad);
  const data = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return Buffer.concat([
    Buffer.from([V2_FRAME_VERSION]),
    nonce,
    data,
    cipher.getAuthTag(),
  ]);
}

export function decryptV2Frame(frame: Buffer, key: Buffer, aad: Buffer): Buffer {
  if (key.length !== 32) throw new Error('암호화 키 길이가 올바르지 않습니다.');
  if (frame.length < 1 + NONCE_BYTES + TAG_BYTES || frame[0] !== V2_FRAME_VERSION) {
    throw new Error('v2 암호화 프레임 형식이 올바르지 않습니다.');
  }
  const nonce = frame.subarray(1, 1 + NONCE_BYTES);
  const tag = frame.subarray(frame.length - TAG_BYTES);
  const data = frame.subarray(1 + NONCE_BYTES, frame.length - TAG_BYTES);
  const decipher = createDecipheriv('aes-256-gcm', key, nonce);
  decipher.setAAD(aad);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(data), decipher.final()]);
}

/** 키 지문: sha256 hex 앞 16자. 평문 키 노출 없이 동일성만 확인합니다. */
export function keyFingerprint(key: Buffer): string {
  return createHash('sha256').update(key).digest('hex').slice(0, 16);
}

interface KeyCacheEntry {
  key: Buffer;
  expiresAt: number;
}

/**
 * 클라이언트 암호화 키 복호화 결과 캐시(clientId+version, TTL 10분, 최대 1000 LRU).
 * 요청마다 decryptAtRest를 반복하지 않기 위한 것으로, 키 교체 시 version이 바뀌고
 * 명시 무효화도 함께 수행해 옛 키가 남지 않습니다.
 */
export class KeyCache {
  private readonly entries = new Map<string, KeyCacheEntry>();
  hits = 0;
  misses = 0;

  constructor(
    private readonly ttlMs = 10 * 60 * 1000,
    private readonly maxEntries = 1000,
  ) {}

  private cacheKey(client: ClientDoc): string {
    return `${client.id}:${client.encryptionKeyVersion ?? (client.encryptionKeyEncrypted ? 1 : 0)}`;
  }

  /** 클라이언트 키 버퍼를 반환합니다. 키가 발급되지 않았으면 null입니다. */
  resolve(client: ClientDoc, jwtSecret: string): Buffer | null {
    if (!client.encryptionKeyEncrypted) return null;
    const cacheKey = this.cacheKey(client);
    const cached = this.entries.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      this.hits += 1;
      // LRU: 최근 사용 항목을 뒤로 이동합니다.
      this.entries.delete(cacheKey);
      this.entries.set(cacheKey, cached);
      return cached.key;
    }
    this.misses += 1;
    const keyB64 = decryptAtRest(client.encryptionKeyEncrypted, jwtSecret);
    const key = Buffer.from(keyB64, 'base64');
    if (key.length !== 32) throw new Error('암호화 키 길이가 올바르지 않습니다.');
    this.entries.set(cacheKey, { key, expiresAt: Date.now() + this.ttlMs });
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
    return key;
  }

  invalidateClient(clientId: string): void {
    for (const key of this.entries.keys()) {
      if (key.startsWith(`${clientId}:`)) this.entries.delete(key);
    }
  }

  get size(): number {
    return this.entries.size;
  }
}
