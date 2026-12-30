import type { CollectionMap, CollectionName } from '../types.js';

/**
 * 문서 저장소 인터페이스. PostgreSQL(JSONB)과 메모리 구현이 같은 계약을 따릅니다.
 * 요청 로그는 PostgreSQL에서 전용 테이블(request_logs)에 저장됩니다.
 */
export interface Store {
  readonly kind: 'postgres' | 'memory';
  init(): Promise<void>;
  close(): Promise<void>;
  list<K extends CollectionName>(collection: K): Promise<CollectionMap[K][]>;
  get<K extends CollectionName>(collection: K, id: string): Promise<CollectionMap[K] | null>;
  put<K extends CollectionName>(collection: K, doc: CollectionMap[K]): Promise<void>;
  remove(collection: CollectionName, id: string): Promise<boolean>;
  pruneRequestLogs(beforeIso: string): Promise<number>;
}

export class MemoryStore implements Store {
  readonly kind = 'memory' as const;
  private readonly data = new Map<CollectionName, Map<string, unknown>>();

  async init(): Promise<void> { /* 메모리 저장소는 초기화 작업이 없습니다. */ }
  async close(): Promise<void> { /* 메모리 저장소는 종료 작업이 없습니다. */ }

  private bucket(collection: CollectionName): Map<string, unknown> {
    let bucket = this.data.get(collection);
    if (!bucket) {
      bucket = new Map();
      this.data.set(collection, bucket);
    }
    return bucket;
  }

  async list<K extends CollectionName>(collection: K): Promise<CollectionMap[K][]> {
    return [...this.bucket(collection).values()].map(
      (doc) => structuredClone(doc) as CollectionMap[K],
    );
  }

  async get<K extends CollectionName>(collection: K, id: string): Promise<CollectionMap[K] | null> {
    const doc = this.bucket(collection).get(id);
    return doc ? (structuredClone(doc) as CollectionMap[K]) : null;
  }

  async put<K extends CollectionName>(collection: K, doc: CollectionMap[K]): Promise<void> {
    this.bucket(collection).set((doc as { id: string }).id, structuredClone(doc));
  }

  async remove(collection: CollectionName, id: string): Promise<boolean> {
    return this.bucket(collection).delete(id);
  }

  async pruneRequestLogs(beforeIso: string): Promise<number> {
    const bucket = this.bucket('requestLogs');
    let removed = 0;
    for (const [id, doc] of bucket) {
      if ((doc as { createdAt: string }).createdAt < beforeIso) {
        bucket.delete(id);
        removed += 1;
      }
    }
    return removed;
  }
}
