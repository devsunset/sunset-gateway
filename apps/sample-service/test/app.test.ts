import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { buildApp } from '../src/app.js';

let app: FastifyInstance;
let uploadDir: string;

function multipartPayload(filename: string, content: string, contentType = 'text/plain') {
  const boundary = '----sunset-test-boundary';
  const body = Buffer.concat([
    Buffer.from(
      `--${boundary}\r\n` +
        `Content-Disposition: form-data; name="file"; filename="${filename}"\r\n` +
        `Content-Type: ${contentType}\r\n\r\n`,
    ),
    Buffer.from(content),
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  return { body, headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } };
}

beforeAll(async () => {
  uploadDir = await mkdtemp(join(tmpdir(), 'sunset-sample-uploads-'));
  app = await buildApp({ logger: false, uploadDir, maxUploadBytes: 1024 });
  await app.ready();
});

afterAll(async () => {
  await app.close();
  await rm(uploadDir, { recursive: true, force: true });
});

describe('헬스와 에코', () => {
  it('GET /health가 ok를 반환한다', async () => {
    const response = await app.inject({ method: 'GET', url: '/health' });
    expect(response.statusCode).toBe(200);
    expect(response.json().status).toBe('ok');
  });

  it('GET /echo가 헤더와 쿼리를 그대로 반환한다', async () => {
    const response = await app.inject({
      method: 'GET',
      url: '/echo?hello=world&page=2',
      headers: { 'x-client-app': 'test-app' },
    });
    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.query).toEqual({ hello: 'world', page: '2' });
    expect(body.headers['x-client-app']).toBe('test-app');
  });

  it('없는 경로는 계약 오류 형식으로 404를 반환한다', async () => {
    const response = await app.inject({ method: 'GET', url: '/no-such-path' });
    expect(response.statusCode).toBe(404);
    expect(response.json().error.code).toBe('NOT_FOUND');
  });
});

describe('데모 로그인', () => {
  it('demo 계정으로 로그인하면 토큰을 받고 /auth/me와 로그아웃이 동작한다', async () => {
    const login = await app.inject({
      method: 'POST',
      url: '/auth/login',
      payload: { username: 'demo', password: 'demo1234' },
    });
    expect(login.statusCode).toBe(200);
    const { token, user } = login.json();
    expect(token).toBeTruthy();
    expect(user.username).toBe('demo');

    const me = await app.inject({
      method: 'GET',
      url: '/auth/me',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(me.statusCode).toBe(200);
    expect(me.json().user.username).toBe('demo');

    const logout = await app.inject({
      method: 'POST',
      url: '/auth/logout',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(logout.statusCode).toBe(200);
    expect(logout.json().ok).toBe(true);

    const meAfterLogout = await app.inject({
      method: 'GET',
      url: '/auth/me',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(meAfterLogout.statusCode).toBe(401);
  });

  it('잘못된 비밀번호는 401과 오류 코드를 반환한다', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/auth/login',
      payload: { username: 'demo', password: 'wrong' },
    });
    expect(response.statusCode).toBe(401);
    expect(response.json().error.code).toBe('INVALID_CREDENTIALS');
  });

  it('필수 필드가 없으면 400 검증 오류를 반환한다', async () => {
    const response = await app.inject({ method: 'POST', url: '/auth/login', payload: { username: 'demo' } });
    expect(response.statusCode).toBe(400);
    expect(response.json().error.code).toBe('VALIDATION_ERROR');
  });
});

describe('아이템 CRUD', () => {
  it('시드 아이템이 검색과 페이징으로 조회된다', async () => {
    const list = await app.inject({ method: 'GET', url: '/items?page=1&pageSize=2' });
    expect(list.statusCode).toBe(200);
    const body = list.json();
    expect(body.total).toBeGreaterThanOrEqual(6);
    expect(body.items).toHaveLength(2);
    expect(body.page).toBe(1);
    expect(body.pageSize).toBe(2);

    const searched = await app.inject({ method: 'GET', url: '/items?q=SDK' });
    expect(searched.json().total).toBe(2);
    expect(searched.json().items.every((item: { name: string }) => item.name.includes('SDK'))).toBe(true);

    const filtered = await app.inject({ method: 'GET', url: `/items?category=${encodeURIComponent('문서')}` });
    expect(filtered.json().items.every((item: { category: string }) => item.category === '문서')).toBe(true);
  });

  it('생성, 단건 조회, 수정, 삭제가 한 바퀴 동작한다', async () => {
    const created = await app.inject({
      method: 'POST',
      url: '/items',
      payload: { name: '테스트 아이템', description: 'CRUD 검증용', category: '테스트', price: 1000, stock: 5 },
    });
    expect(created.statusCode).toBe(201);
    const item = created.json();
    expect(item.id).toBeTruthy();

    const fetched = await app.inject({ method: 'GET', url: `/items/${item.id}` });
    expect(fetched.statusCode).toBe(200);
    expect(fetched.json().name).toBe('테스트 아이템');

    const updated = await app.inject({
      method: 'PUT',
      url: `/items/${item.id}`,
      payload: { price: 2000, stock: 3 },
    });
    expect(updated.statusCode).toBe(200);
    expect(updated.json().price).toBe(2000);
    expect(updated.json().name).toBe('테스트 아이템');

    const deleted = await app.inject({ method: 'DELETE', url: `/items/${item.id}` });
    expect(deleted.statusCode).toBe(200);
    expect(deleted.json().ok).toBe(true);

    const gone = await app.inject({ method: 'GET', url: `/items/${item.id}` });
    expect(gone.statusCode).toBe(404);
    expect(gone.json().error.code).toBe('ITEM_NOT_FOUND');
  });

  it('이름 없는 아이템 생성은 400을 반환한다', async () => {
    const response = await app.inject({ method: 'POST', url: '/items', payload: { price: 100 } });
    expect(response.statusCode).toBe(400);
    expect(response.json().error.code).toBe('VALIDATION_ERROR');
  });
});

describe('파일 업로드와 다운로드', () => {
  it('멀티파트 업로드 후 목록, 다운로드, 삭제가 동작한다', async () => {
    const { body, headers } = multipartPayload('hello.txt', '안녕하세요, SUNSET GATEWAY!');
    const uploaded = await app.inject({ method: 'POST', url: '/files', payload: body, headers });
    expect(uploaded.statusCode).toBe(201);
    const file = uploaded.json().file;
    expect(file.originalName).toBe('hello.txt');
    expect(file.size).toBe(Buffer.byteLength('안녕하세요, SUNSET GATEWAY!'));
    expect(file.downloadUrl).toBe(`/files/${file.id}/download`);

    const list = await app.inject({ method: 'GET', url: '/files?q=hello' });
    expect(list.json().total).toBe(1);

    const downloaded = await app.inject({ method: 'GET', url: file.downloadUrl });
    expect(downloaded.statusCode).toBe(200);
    expect(downloaded.payload).toBe('안녕하세요, SUNSET GATEWAY!');
    expect(downloaded.headers['content-disposition']).toContain('hello.txt');

    const deleted = await app.inject({ method: 'DELETE', url: `/files/${file.id}` });
    expect(deleted.statusCode).toBe(200);

    const gone = await app.inject({ method: 'GET', url: file.downloadUrl });
    expect(gone.statusCode).toBe(404);
    expect(gone.json().error.code).toBe('FILE_NOT_FOUND');
  });

  it('용량 제한을 넘는 파일은 413을 반환한다', async () => {
    const { body, headers } = multipartPayload('big.txt', 'x'.repeat(2048));
    const response = await app.inject({ method: 'POST', url: '/files', payload: body, headers });
    expect(response.statusCode).toBe(413);
    expect(response.json().error.code).toBe('FILE_TOO_LARGE');
  });

  it('멀티파트가 아닌 업로드 요청은 400을 반환한다', async () => {
    const response = await app.inject({ method: 'POST', url: '/files', payload: { hello: 'world' } });
    expect(response.statusCode).toBe(400);
    expect(response.json().error.code).toBe('MULTIPART_REQUIRED');
  });
});
