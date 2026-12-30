import { createDecipheriv, randomBytes } from 'node:crypto';

import { describe, expect, it, vi } from 'vitest';

import { SunsetGatewayClient, SunsetGatewayError, decryptBody, encryptBody } from '../src/index.js';

interface CapturedCall {
  url: string;
  init: RequestInit;
}

function mockFetch(handler: (call: CapturedCall) => Response) {
  const calls: CapturedCall[] = [];
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const call = { url: String(input), init };
    calls.push(call);
    return handler(call);
  });
  return { calls, fetchMock: fetchMock as unknown as typeof fetch };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function headersOf(call: CapturedCall): Record<string, string> {
  return call.init.headers as Record<string, string>;
}

describe('헤더와 URL 구성', () => {
  it('API 키와 클라이언트 메타 헤더를 붙이고 쿼리를 구성한다', async () => {
    const { calls, fetchMock } = mockFetch(() => jsonResponse({ items: [], total: 0 }));
    const client = new SunsetGatewayClient({
      baseUrl: 'http://localhost:8280/',
      apiKey: 'sg_test_key',
      app: 'my-app',
      appVersion: '1.2.3',
      os: 'Android',
      osVersion: '15',
      device: 'Pixel 9',
      fetch: fetchMock,
    });

    const result = await client.get<{ total: number }>('sample', '/items', { query: { q: 'SDK', page: 2 } });
    expect(result.total).toBe(0);
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('http://localhost:8280/gw/sample/items?q=SDK&page=2');
    const headers = headersOf(calls[0]);
    expect(headers['x-api-key']).toBe('sg_test_key');
    expect(headers['x-client-app']).toBe('my-app');
    expect(headers['x-client-app-version']).toBe('1.2.3');
    expect(headers['x-client-os']).toBe('Android');
    expect(headers['x-client-os-version']).toBe('15');
    expect(headers['x-client-device']).toBe('Pixel 9');
    expect(headers['x-session-token']).toBeUndefined();
  });

  it('post/put/delete가 메서드와 JSON 본문을 보낸다', async () => {
    const { calls, fetchMock } = mockFetch(() => jsonResponse({ ok: true }));
    const client = new SunsetGatewayClient({ baseUrl: 'http://gw.local', apiKey: 'k', fetch: fetchMock });

    await client.post('sample', 'items', { name: '새 아이템' });
    await client.put('sample', '/items/1', { price: 100 });
    await client.delete('sample', '/items/1');

    expect(calls.map((call) => call.init.method)).toEqual(['POST', 'PUT', 'DELETE']);
    expect(calls[0].url).toBe('http://gw.local/gw/sample/items');
    expect(JSON.parse(String(calls[0].init.body))).toEqual({ name: '새 아이템' });
    expect(headersOf(calls[0])['content-type']).toBe('application/json');
  });
});

describe('세션', () => {
  it('createSession이 토큰을 보관하고 이후 요청에 붙인다', async () => {
    const { calls, fetchMock } = mockFetch((call) =>
      call.url.endsWith('/gw/_session')
        ? jsonResponse({ sessionToken: 'session-abc', expiresAt: '2026-12-30T00:00:00.000Z' })
        : jsonResponse({ ok: true }),
    );
    const client = new SunsetGatewayClient({ baseUrl: 'http://gw.local', apiKey: 'k', fetch: fetchMock });

    const session = await client.createSession();
    expect(session.sessionToken).toBe('session-abc');
    expect(client.currentSessionToken).toBe('session-abc');
    expect(calls[0].url).toBe('http://gw.local/gw/_session');
    expect(headersOf(calls[0])['x-api-key']).toBe('k');

    await client.get('sample', '/echo');
    expect(headersOf(calls[1])['x-session-token']).toBe('session-abc');
  });
});

describe('본문 암호화 AES-256-GCM', () => {
  it('암호화 왕복: node crypto로 복호화하면 원문이 나온다', async () => {
    const key = randomBytes(32);
    const payload = await encryptBody({ username: 'demo', password: 'demo1234' }, key.toString('base64'));

    expect(Buffer.from(payload.iv, 'base64')).toHaveLength(12);
    expect(Buffer.from(payload.tag, 'base64')).toHaveLength(16);

    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(payload.iv, 'base64'));
    decipher.setAuthTag(Buffer.from(payload.tag, 'base64'));
    const plain = Buffer.concat([
      decipher.update(Buffer.from(payload.data, 'base64')),
      decipher.final(),
    ]).toString('utf8');
    expect(JSON.parse(plain)).toEqual({ username: 'demo', password: 'demo1234' });

    // SDK 자체 복호화도 같은 결과를 낸다.
    expect(JSON.parse(await decryptBody(payload, new Uint8Array(key)))).toEqual({
      username: 'demo',
      password: 'demo1234',
    });
  });

  it('encrypt 옵션 요청은 계약 형식 본문과 x-sunset-encrypted 헤더를 보낸다', async () => {
    const key = randomBytes(32);
    const { calls, fetchMock } = mockFetch(() => jsonResponse({ token: 't' }));
    const client = new SunsetGatewayClient({
      baseUrl: 'http://gw.local',
      apiKey: 'k',
      encryptionKey: key.toString('base64'),
      fetch: fetchMock,
    });

    await client.post('sample', '/auth/login', { username: 'demo', password: 'demo1234' }, { encrypt: true });

    const headers = headersOf(calls[0]);
    expect(headers['x-sunset-encrypted']).toBe('aes-256-gcm');
    const payload = JSON.parse(String(calls[0].init.body)) as { iv: string; tag: string; data: string };
    expect(Object.keys(payload).sort()).toEqual(['data', 'iv', 'tag']);
    expect(JSON.parse(await decryptBody(payload, new Uint8Array(key)))).toEqual({
      username: 'demo',
      password: 'demo1234',
    });
  });

  it('키 없이 암호화를 요청하면 오류를 던진다', async () => {
    const { fetchMock } = mockFetch(() => jsonResponse({}));
    const client = new SunsetGatewayClient({ baseUrl: 'http://gw.local', apiKey: 'k', fetch: fetchMock });
    await expect(client.post('sample', '/items', { name: 'x' }, { encrypt: true })).rejects.toThrow('encryptionKey');
  });

  it('32바이트가 아닌 키는 거부한다', async () => {
    await expect(encryptBody({ a: 1 }, Buffer.alloc(16).toString('base64'))).rejects.toThrow('32바이트');
  });
});

describe('업로드와 다운로드', () => {
  it('upload가 멀티파트 FormData에 파일을 담아 보낸다', async () => {
    const { calls, fetchMock } = mockFetch(() => jsonResponse({ file: { id: 'f1' } }, 201));
    const client = new SunsetGatewayClient({ baseUrl: 'http://gw.local', apiKey: 'k', fetch: fetchMock });

    const result = await client.upload<{ file: { id: string } }>(
      'sample',
      '/files',
      { data: new TextEncoder().encode('hello'), filename: 'hello.txt', contentType: 'text/plain' },
      { fields: { description: '데모' } },
    );
    expect(result.file.id).toBe('f1');
    const form = calls[0].init.body as FormData;
    expect(form).toBeInstanceOf(FormData);
    const sent = form.get('file') as File;
    expect(sent.name).toBe('hello.txt');
    expect(await sent.text()).toBe('hello');
    expect(form.get('description')).toBe('데모');
    expect(headersOf(calls[0])['x-api-key']).toBe('k');
    expect(headersOf(calls[0])['content-type']).toBeUndefined();
  });

  it('download가 Blob과 파일명을 반환한다', async () => {
    const { fetchMock } = mockFetch(
      () =>
        new Response('파일 내용', {
          status: 200,
          headers: {
            'content-type': 'text/plain',
            'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent('보고서.txt')}`,
          },
        }),
    );
    const client = new SunsetGatewayClient({ baseUrl: 'http://gw.local', apiKey: 'k', fetch: fetchMock });

    const result = await client.download('sample', '/files/f1/download');
    expect(result.filename).toBe('보고서.txt');
    expect(result.contentType).toBe('text/plain');
    expect(await result.blob.text()).toBe('파일 내용');
  });
});

describe('오류 처리', () => {
  it('계약 오류 응답을 SunsetGatewayError로 변환한다', async () => {
    const { fetchMock } = mockFetch(() =>
      jsonResponse({ error: { code: 'UNAUTHORIZED', message: 'API 키가 올바르지 않습니다.' } }, 401),
    );
    const client = new SunsetGatewayClient({ baseUrl: 'http://gw.local', apiKey: 'bad', fetch: fetchMock });

    const error = await client.get('sample', '/items').catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(SunsetGatewayError);
    const gatewayError = error as SunsetGatewayError;
    expect(gatewayError.status).toBe(401);
    expect(gatewayError.code).toBe('UNAUTHORIZED');
    expect(gatewayError.message).toBe('API 키가 올바르지 않습니다.');
  });

  it('JSON이 아닌 오류 응답도 상태 코드와 함께 던진다', async () => {
    const { fetchMock } = mockFetch(() => new Response('Bad Gateway', { status: 502 }));
    const client = new SunsetGatewayClient({ baseUrl: 'http://gw.local', apiKey: 'k', fetch: fetchMock });
    const error = (await client.get('sample', '/items').catch((caught: unknown) => caught)) as SunsetGatewayError;
    expect(error.status).toBe(502);
    expect(error.code).toBe('HTTP_ERROR');
  });
});
