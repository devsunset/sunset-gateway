import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, readdir, stat, unlink } from 'node:fs/promises';
import { basename, extname, join, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { Socket } from 'node:net';

import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import cors from '@fastify/cors';
import multipart from '@fastify/multipart';
import { z } from 'zod';

/**
 * SUNSET GATEWAY 샘플 업스트림 서비스.
 *
 * 게이트웨이를 거치는 전체 흐름(로그인, CRUD, 멀티파트 업로드/다운로드, 에코)을
 * 설치 직후 바로 확인할 수 있게 하는 데모 서비스입니다.
 * 데이터는 메모리(아이템·토큰·파일 메타데이터)와 업로드 디렉터리(파일 본문)에만
 * 두므로 재시작하면 아이템과 토큰은 초기화됩니다. 업로드된 파일은 디렉터리에
 * 남아 있으면 기동 시 다시 목록에 등록됩니다.
 */

export interface SampleServiceOptions {
  /** 요청 로깅 여부. 기본 true. 테스트에서는 false를 권장합니다. */
  logger?: boolean;
  /** 업로드 저장 경로. 기본값은 UPLOAD_DIR 환경 변수 또는 ./data/uploads */
  uploadDir?: string;
  /** 파일 1개당 최대 바이트. 기본값은 UPLOAD_MAX_BYTES 환경 변수 또는 10MiB */
  maxUploadBytes?: number;
}

export interface Item {
  id: string;
  name: string;
  description: string;
  category: string;
  price: number;
  stock: number;
  createdAt: string;
  updatedAt: string;
}

export interface FileMeta {
  id: string;
  originalName: string;
  filename: string;
  size: number;
  mimeType: string;
  uploadedAt: string;
  downloadUrl: string;
}

const DEMO_USER = { id: 'demo-user', username: 'demo', password: 'demo1234', displayName: '데모 사용자' };

const DEFAULT_MAX_UPLOAD_BYTES = 10 * 1024 * 1024;

const MIME_BY_EXTENSION: Record<string, string> = {
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.json': 'application/json',
  '.csv': 'text/csv',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.pdf': 'application/pdf',
  '.zip': 'application/zip',
};

function seedItems(): Item[] {
  const now = new Date().toISOString();
  const seeds: Array<Omit<Item, 'id' | 'createdAt' | 'updatedAt'>> = [
    { name: '선셋 게이트웨이 입문 가이드', description: '라우트 등록부터 API 키 발급까지 한 바퀴 흐름을 안내하는 문서입니다.', category: '문서', price: 0, stock: 999 },
    { name: '무선 기계식 키보드', description: '게이트웨이 플레이그라운드에서 CRUD 데모로 쓰는 샘플 상품입니다.', category: '전자기기', price: 129000, stock: 42 },
    { name: '스테인리스 텀블러 500ml', description: '검색(q)과 카테고리 필터 동작을 확인하기 좋은 샘플 상품입니다.', category: '생활용품', price: 24000, stock: 120 },
    { name: 'TypeScript SDK 사용권', description: 'sdk/typescript 클라이언트로 호출하는 예제에 등장하는 샘플 아이템입니다.', category: '소프트웨어', price: 49000, stock: 300 },
    { name: 'Kotlin SDK 사용권', description: 'Android 클라이언트 예제에 등장하는 샘플 아이템입니다.', category: '소프트웨어', price: 49000, stock: 300 },
    { name: '게이트웨이 운영 체크리스트', description: '배포 전 속도 제한, 세션, 암호화 설정을 점검하는 목록입니다.', category: '문서', price: 9000, stock: 77 },
  ];
  return seeds.map((seed) => ({ ...seed, id: randomUUID(), createdAt: now, updatedAt: now }));
}

const loginBodySchema = z.object({
  username: z.string().min(1, 'username은 필수입니다.'),
  password: z.string().min(1, 'password는 필수입니다.'),
});

const itemBodySchema = z.object({
  name: z.string().trim().min(1, 'name은 필수입니다.').max(200),
  description: z.string().max(2000).default(''),
  category: z.string().trim().min(1).max(100).default('general'),
  price: z.number().min(0, 'price는 0 이상이어야 합니다.').default(0),
  stock: z.number().int().min(0, 'stock은 0 이상의 정수여야 합니다.').default(0),
});

const itemUpdateSchema = itemBodySchema.partial().refine(
  (value) => Object.keys(value).length > 0,
  { message: '수정할 필드가 하나 이상 필요합니다.' },
);

const listQuerySchema = z.object({
  q: z.string().trim().default(''),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
});

const itemListQuerySchema = listQuerySchema.extend({
  category: z.string().trim().default(''),
  sort: z.enum(['name', 'price', 'stock', 'createdAt', 'updatedAt']).default('createdAt'),
  order: z.enum(['asc', 'desc']).default('asc'),
});

function sendError(reply: FastifyReply, status: number, code: string, message: string): FastifyReply {
  return reply.code(status).send({ error: { code, message } });
}

function validationError(reply: FastifyReply, error: z.ZodError): FastifyReply {
  const first = error.issues[0];
  const path = first?.path.join('.');
  const message = first ? `${path ? `${path}: ` : ''}${first.message}` : '요청 값이 올바르지 않습니다.';
  return sendError(reply, 400, 'VALIDATION_ERROR', message);
}

function paginate<T>(all: T[], page: number, pageSize: number): { items: T[]; total: number; page: number; pageSize: number } {
  const total = all.length;
  const start = (page - 1) * pageSize;
  return { items: all.slice(start, start + pageSize), total, page, pageSize };
}

/** 업로드 파일명을 디스크에 안전하게 쓸 수 있는 형태로 바꿉니다. */
function sanitizeFilename(name: string): string {
  const base = basename(name).replace(/[^\w.\-가-힣]+/g, '_').replace(/^\.+/, '');
  return base.length > 0 ? base.slice(0, 120) : 'file';
}

function bearerToken(request: FastifyRequest): string | null {
  const header = request.headers.authorization;
  if (!header) return null;
  const [scheme, token] = header.split(' ', 2);
  return scheme?.toLowerCase() === 'bearer' && token ? token : null;
}

export async function buildApp(options: SampleServiceOptions = {}): Promise<FastifyInstance> {
  const uploadDir = resolve(options.uploadDir ?? process.env.UPLOAD_DIR ?? './data/uploads');
  const maxUploadBytes =
    options.maxUploadBytes ??
    (process.env.UPLOAD_MAX_BYTES ? Number(process.env.UPLOAD_MAX_BYTES) : DEFAULT_MAX_UPLOAD_BYTES);

  const app = Fastify({
    logger:
      options.logger === false
        ? false
        : { redact: ['req.headers.authorization', 'req.headers["x-api-key"]'] },
    bodyLimit: Math.max(maxUploadBytes, 1024 * 1024),
  });

  await app.register(cors, { origin: true });
  await app.register(multipart, {
    limits: { fileSize: maxUploadBytes, files: 10 },
  });

  const items = new Map<string, Item>(seedItems().map((item) => [item.id, item]));
  const tokens = new Map<string, { username: string; createdAt: string }>();
  const files = new Map<string, FileMeta>();

  // 이전 실행에서 업로드 디렉터리에 남은 파일을 다시 목록에 등록합니다.
  await mkdir(uploadDir, { recursive: true });
  for (const entry of await readdir(uploadDir)) {
    const separator = entry.indexOf('__');
    if (separator <= 0) continue;
    const id = entry.slice(0, separator);
    const originalName = entry.slice(separator + 2);
    try {
      const info = await stat(join(uploadDir, entry));
      if (!info.isFile()) continue;
      files.set(id, {
        id,
        originalName,
        filename: entry,
        size: info.size,
        mimeType: MIME_BY_EXTENSION[extname(originalName).toLowerCase()] ?? 'application/octet-stream',
        uploadedAt: info.mtime.toISOString(),
        downloadUrl: `/files/${id}/download`,
      });
    } catch {
      // 읽을 수 없는 항목은 건너뜁니다.
    }
  }

  app.setNotFoundHandler((request, reply) => {
    return sendError(reply, 404, 'NOT_FOUND', `${request.method} ${request.url} 경로를 찾을 수 없습니다.`);
  });

  app.setErrorHandler((error, request, reply) => {
    const err = error as Error & { code?: string; statusCode?: number };
    if (err.code === 'FST_REQ_FILE_TOO_LARGE' || err.statusCode === 413) {
      return sendError(reply, 413, 'FILE_TOO_LARGE', `파일 크기는 최대 ${maxUploadBytes}바이트까지 허용됩니다.`);
    }
    if (err.statusCode === 400) {
      return sendError(reply, 400, 'BAD_REQUEST', err.message);
    }
    request.log.error(err);
    return sendError(reply, 500, 'INTERNAL_ERROR', '서버 내부 오류가 발생했습니다.');
  });

  app.get('/', async () => ({
    service: 'sunset-sample-service',
    description: 'SUNSET GATEWAY 샘플 업스트림 서비스입니다. 데이터는 메모리 기반 데모이며 재시작 시 초기화됩니다.',
    endpoints: [
      'GET /health',
      'POST /auth/login',
      'POST /auth/logout',
      'GET /auth/me',
      'GET /echo',
      'GET /items',
      'POST /items',
      'GET /items/:id',
      'PUT /items/:id',
      'DELETE /items/:id',
      'POST /files',
      'GET /files',
      'GET /files/:id',
      'GET /files/:id/download',
      'DELETE /files/:id',
      'GET /events (SSE)',
      'WS /ws/echo',
    ],
  }));

  app.get('/health', async () => ({
    status: 'ok',
    service: 'sunset-sample-service',
    timestamp: new Date().toISOString(),
    uptimeSeconds: Math.round(process.uptime()),
  }));

  app.post('/auth/login', async (request, reply) => {
    const parsed = loginBodySchema.safeParse(request.body);
    if (!parsed.success) return validationError(reply, parsed.error);
    const { username, password } = parsed.data;
    if (username !== DEMO_USER.username || password !== DEMO_USER.password) {
      return sendError(reply, 401, 'INVALID_CREDENTIALS', '사용자 이름 또는 비밀번호가 올바르지 않습니다.');
    }
    const token = randomBytes(32).toString('hex');
    tokens.set(token, { username, createdAt: new Date().toISOString() });
    return {
      token,
      tokenType: 'Bearer',
      user: { id: DEMO_USER.id, username: DEMO_USER.username, displayName: DEMO_USER.displayName },
    };
  });

  app.post('/auth/logout', async (request) => {
    const token = bearerToken(request);
    if (token) tokens.delete(token);
    return { ok: true };
  });

  app.get('/auth/me', async (request, reply) => {
    const token = bearerToken(request);
    const session = token ? tokens.get(token) : undefined;
    if (!session) {
      return sendError(reply, 401, 'UNAUTHORIZED', '유효한 로그인 토큰이 필요합니다.');
    }
    return { user: { id: DEMO_USER.id, username: DEMO_USER.username, displayName: DEMO_USER.displayName } };
  });

  const echoHandler = async (request: FastifyRequest) => ({
    method: request.method,
    url: request.url,
    headers: request.headers,
    query: request.query as Record<string, unknown>,
    body: (request.body as unknown) ?? null,
    timestamp: new Date().toISOString(),
  });
  app.get('/echo', echoHandler);
  app.post('/echo', echoHandler);

  // SSE 데모: 게이트웨이 스트리밍 중계 확인용. 1초 간격 tick 이벤트를 보냅니다.
  app.get('/events', async (request, reply) => {
    reply.hijack();
    reply.raw.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    let seq = 0;
    const send = () => {
      seq += 1;
      reply.raw.write(`event: tick\ndata: ${JSON.stringify({ seq, timestamp: new Date().toISOString() })}\n\n`);
    };
    send();
    const timer = setInterval(send, 1000);
    request.raw.on('close', () => clearInterval(timer));
  });

  // WebSocket 에코 데모: 게이트웨이 upgrade 터널 확인용 최소 구현(텍스트/바이너리 에코, ping→pong).
  app.server.on('upgrade', (request, socket: Socket) => {
    const url = new URL(request.url ?? '/', 'http://localhost');
    if (url.pathname !== '/ws/echo') {
      socket.destroy();
      return;
    }
    const key = request.headers['sec-websocket-key'];
    if (!key) {
      socket.destroy();
      return;
    }
    const accept = createHash('sha1')
      .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest('base64');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
        'Upgrade: websocket\r\nConnection: Upgrade\r\n' +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    let buffer = Buffer.alloc(0);
    socket.on('data', (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      for (;;) {
        if (buffer.length < 2) return;
        const opcode = buffer[0] & 0x0f;
        const masked = (buffer[1] & 0x80) !== 0;
        let length = buffer[1] & 0x7f;
        let offset = 2;
        if (length === 126) {
          if (buffer.length < offset + 2) return;
          length = buffer.readUInt16BE(offset);
          offset += 2;
        } else if (length === 127) {
          if (buffer.length < offset + 8) return;
          length = Number(buffer.readBigUInt64BE(offset));
          offset += 8;
        }
        const maskLength = masked ? 4 : 0;
        if (buffer.length < offset + maskLength + length) return;
        const mask = masked ? buffer.subarray(offset, offset + 4) : null;
        const payload = Buffer.from(buffer.subarray(offset + maskLength, offset + maskLength + length));
        if (mask) {
          for (let i = 0; i < payload.length; i += 1) payload[i] ^= mask[i % 4];
        }
        buffer = buffer.subarray(offset + maskLength + length);
        if (opcode === 0x8) {
          socket.end(Buffer.from([0x88, 0x00]));
          return;
        }
        const replyOpcode = opcode === 0x9 ? 0x8a : 0x80 | opcode;
        const header =
          payload.length < 126
            ? Buffer.from([replyOpcode, payload.length])
            : payload.length < 65536
              ? Buffer.concat([Buffer.from([replyOpcode, 126]), Buffer.from([(payload.length >> 8) & 0xff, payload.length & 0xff])])
              : Buffer.concat([Buffer.from([replyOpcode, 127]), (() => { const b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(payload.length)); return b; })()]);
        socket.write(Buffer.concat([header, payload]));
      }
    });
    socket.on('error', () => socket.destroy());
  });

  app.get('/items', async (request, reply) => {
    const parsed = itemListQuerySchema.safeParse(request.query);
    if (!parsed.success) return validationError(reply, parsed.error);
    const { q, page, pageSize, category, sort, order } = parsed.data;
    const keyword = q.toLowerCase();
    const filtered = [...items.values()].filter((item) => {
      const matchesKeyword =
        keyword.length === 0 ||
        item.name.toLowerCase().includes(keyword) ||
        item.description.toLowerCase().includes(keyword) ||
        item.category.toLowerCase().includes(keyword);
      const matchesCategory = category.length === 0 || item.category === category;
      return matchesKeyword && matchesCategory;
    });
    const direction = order === 'desc' ? -1 : 1;
    filtered.sort((a, b) => {
      const left = a[sort];
      const right = b[sort];
      if (typeof left === 'number' && typeof right === 'number') return (left - right) * direction;
      return String(left).localeCompare(String(right), 'ko') * direction;
    });
    return paginate(filtered, page, pageSize);
  });

  app.post('/items', async (request, reply) => {
    const parsed = itemBodySchema.safeParse(request.body);
    if (!parsed.success) return validationError(reply, parsed.error);
    const now = new Date().toISOString();
    const item: Item = { ...parsed.data, id: randomUUID(), createdAt: now, updatedAt: now };
    items.set(item.id, item);
    return reply.code(201).send(item);
  });

  app.get('/items/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const item = items.get(id);
    if (!item) return sendError(reply, 404, 'ITEM_NOT_FOUND', '아이템을 찾을 수 없습니다.');
    return item;
  });

  app.put('/items/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const existing = items.get(id);
    if (!existing) return sendError(reply, 404, 'ITEM_NOT_FOUND', '아이템을 찾을 수 없습니다.');
    const parsed = itemUpdateSchema.safeParse(request.body);
    if (!parsed.success) return validationError(reply, parsed.error);
    const updated: Item = { ...existing, ...parsed.data, id: existing.id, createdAt: existing.createdAt, updatedAt: new Date().toISOString() };
    items.set(id, updated);
    return updated;
  });

  app.delete('/items/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    if (!items.delete(id)) return sendError(reply, 404, 'ITEM_NOT_FOUND', '아이템을 찾을 수 없습니다.');
    return { ok: true, id };
  });

  app.post('/files', async (request, reply) => {
    if (!request.isMultipart()) {
      return sendError(reply, 400, 'MULTIPART_REQUIRED', 'multipart/form-data 형식으로 파일을 올려 주세요.');
    }
    const uploaded: FileMeta[] = [];
    try {
      for await (const part of request.parts()) {
        if (part.type !== 'file') continue;
        const id = randomUUID();
        const originalName = sanitizeFilename(part.filename || 'file');
        const filename = `${id}__${originalName}`;
        const targetPath = join(uploadDir, filename);
        await pipeline(part.file, createWriteStream(targetPath));
        if (part.file.truncated) {
          await unlink(targetPath).catch(() => undefined);
          for (const done of uploaded) {
            files.delete(done.id);
            await unlink(join(uploadDir, done.filename)).catch(() => undefined);
          }
          return sendError(reply, 413, 'FILE_TOO_LARGE', `파일 크기는 최대 ${maxUploadBytes}바이트까지 허용됩니다.`);
        }
        const info = await stat(targetPath);
        const meta: FileMeta = {
          id,
          originalName,
          filename,
          size: info.size,
          mimeType: part.mimetype || 'application/octet-stream',
          uploadedAt: new Date().toISOString(),
          downloadUrl: `/files/${id}/download`,
        };
        files.set(id, meta);
        uploaded.push(meta);
      }
    } catch (error) {
      const err = error as Error & { code?: string; statusCode?: number };
      if (err.code === 'FST_REQ_FILE_TOO_LARGE' || err.statusCode === 413) {
        return sendError(reply, 413, 'FILE_TOO_LARGE', `파일 크기는 최대 ${maxUploadBytes}바이트까지 허용됩니다.`);
      }
      throw error;
    }
    if (uploaded.length === 0) {
      return sendError(reply, 400, 'FILE_REQUIRED', '업로드할 파일이 없습니다. 파일 필드를 포함해 주세요.');
    }
    return reply.code(201).send({ file: uploaded[0], files: uploaded });
  });

  app.get('/files', async (request, reply) => {
    const parsed = listQuerySchema.safeParse(request.query);
    if (!parsed.success) return validationError(reply, parsed.error);
    const { q, page, pageSize } = parsed.data;
    const keyword = q.toLowerCase();
    const filtered = [...files.values()]
      .filter((file) => keyword.length === 0 || file.originalName.toLowerCase().includes(keyword))
      .sort((a, b) => b.uploadedAt.localeCompare(a.uploadedAt));
    return paginate(filtered, page, pageSize);
  });

  app.get('/files/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const meta = files.get(id);
    if (!meta) return sendError(reply, 404, 'FILE_NOT_FOUND', '파일을 찾을 수 없습니다.');
    return meta;
  });

  app.get('/files/:id/download', async (request, reply) => {
    const { id } = request.params as { id: string };
    const meta = files.get(id);
    if (!meta) return sendError(reply, 404, 'FILE_NOT_FOUND', '파일을 찾을 수 없습니다.');
    const filePath = join(uploadDir, meta.filename);
    try {
      await stat(filePath);
    } catch {
      files.delete(id);
      return sendError(reply, 404, 'FILE_NOT_FOUND', '파일 본문을 찾을 수 없습니다.');
    }
    const encodedName = encodeURIComponent(meta.originalName);
    return reply
      .header('content-type', meta.mimeType)
      .header('content-length', meta.size)
      .header('content-disposition', `attachment; filename*=UTF-8''${encodedName}`)
      .send(createReadStream(filePath));
  });

  app.delete('/files/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const meta = files.get(id);
    if (!meta) return sendError(reply, 404, 'FILE_NOT_FOUND', '파일을 찾을 수 없습니다.');
    files.delete(id);
    await unlink(join(uploadDir, meta.filename)).catch(() => undefined);
    return { ok: true, id };
  });

  return app;
}
