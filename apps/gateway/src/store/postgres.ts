import { Pool } from 'pg';
import type { CollectionMap, CollectionName } from '../types.js';
import type { Store } from './store.js';

/**
 * PostgreSQL 저장소: 일반 문서는 documents(JSONB), 요청 로그는 전용 테이블에 저장합니다.
 * 시작 시 스키마를 자동 생성합니다(멱등).
 */
export class PostgresStore implements Store {
  readonly kind = 'postgres' as const;
  private readonly pool: Pool;

  constructor(databaseUrl: string) {
    this.pool = new Pool({ connectionString: databaseUrl, max: 10 });
  }

  async init(): Promise<void> {
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS documents (
        collection TEXT NOT NULL,
        id TEXT NOT NULL,
        doc JSONB NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        PRIMARY KEY (collection, id)
      );
      CREATE TABLE IF NOT EXISTS request_logs (
        id TEXT PRIMARY KEY,
        created_at TIMESTAMPTZ NOT NULL,
        route_slug TEXT NOT NULL,
        status_code INTEGER NOT NULL,
        doc JSONB NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_request_logs_created ON request_logs (created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_request_logs_route ON request_logs (route_slug, created_at DESC);
    `);
  }

  async close(): Promise<void> {
    await this.pool.end();
  }

  async list<K extends CollectionName>(collection: K): Promise<CollectionMap[K][]> {
    if (collection === 'requestLogs') {
      const { rows } = await this.pool.query(
        'SELECT doc FROM request_logs ORDER BY created_at DESC LIMIT 10000',
      );
      return rows.map((r) => r.doc as CollectionMap[K]);
    }
    const { rows } = await this.pool.query(
      'SELECT doc FROM documents WHERE collection = $1',
      [collection],
    );
    return rows.map((r) => r.doc as CollectionMap[K]);
  }

  async get<K extends CollectionName>(collection: K, id: string): Promise<CollectionMap[K] | null> {
    if (collection === 'requestLogs') {
      const { rows } = await this.pool.query('SELECT doc FROM request_logs WHERE id = $1', [id]);
      return rows[0] ? (rows[0].doc as CollectionMap[K]) : null;
    }
    const { rows } = await this.pool.query(
      'SELECT doc FROM documents WHERE collection = $1 AND id = $2',
      [collection, id],
    );
    return rows[0] ? (rows[0].doc as CollectionMap[K]) : null;
  }

  async put<K extends CollectionName>(collection: K, doc: CollectionMap[K]): Promise<void> {
    const record = doc as unknown as Record<string, unknown>;
    if (collection === 'requestLogs') {
      await this.pool.query(
        `INSERT INTO request_logs (id, created_at, route_slug, status_code, doc)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (id) DO UPDATE SET doc = EXCLUDED.doc`,
        [record.id, record.createdAt, record.routeSlug, record.statusCode, JSON.stringify(doc)],
      );
      return;
    }
    await this.pool.query(
      `INSERT INTO documents (collection, id, doc, updated_at)
       VALUES ($1, $2, $3, now())
       ON CONFLICT (collection, id) DO UPDATE SET doc = EXCLUDED.doc, updated_at = now()`,
      [collection, record.id, JSON.stringify(doc)],
    );
  }

  async remove(collection: CollectionName, id: string): Promise<boolean> {
    if (collection === 'requestLogs') {
      const result = await this.pool.query('DELETE FROM request_logs WHERE id = $1', [id]);
      return (result.rowCount ?? 0) > 0;
    }
    const result = await this.pool.query(
      'DELETE FROM documents WHERE collection = $1 AND id = $2',
      [collection, id],
    );
    return (result.rowCount ?? 0) > 0;
  }

  async pruneRequestLogs(beforeIso: string): Promise<number> {
    const result = await this.pool.query(
      'DELETE FROM request_logs WHERE created_at < $1',
      [beforeIso],
    );
    return result.rowCount ?? 0;
  }
}
