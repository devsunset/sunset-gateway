import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { gunzipSync } from 'node:zlib';

import { describe, expect, it, vi } from 'vitest';

import {
  SunsetGatewayClient,
  SunsetGatewayError,
  base64UrlToBytes,
  decryptBody,
  decryptBodyV2ToString,
  encryptBody,
  encryptBodyV2,
  encryptFields,
} from '../src/index.js';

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

  it('encrypt 옵션 요청은 v2 바이너리 프레임과 헤더를 보낸다', async () => {
    const key = randomBytes(32);
    const { calls, fetchMock } = mockFetch(() => jsonResponse({ token: 't' }));
    const client = new SunsetGatewayClient({
      baseUrl: 'http://gw.local',
      apiKey: 'k',
      app: 'my-app',
      encryptionKey: key.toString('base64'),
      fetch: fetchMock,
    });

    await client.post('sample', '/auth/login', { username: 'demo', password: 'demo1234' }, { encrypt: true });

    const headers = headersOf(calls[0]);
    expect(headers['x-sunset-encrypted']).toBe('v2');
    expect(headers['content-type']).toBe('application/vnd.sunset.encrypted');
    expect(headers['x-sunset-encrypt-response']).toBe('v2');
    expect(headers['x-sunset-content-encoding']).toBeUndefined();
    const frame = calls[0].init.body as Uint8Array;
    expect(frame).toBeInstanceOf(Uint8Array);
    expect(frame[0]).toBe(0x02);
    // 평문 JSON + 29바이트(버전 1 + nonce 12 + 태그 16)만 더합니다.
    const plainJson = JSON.stringify({ username: 'demo', password: 'demo1234' });
    expect(frame.length).toBe(Buffer.byteLength(plainJson) + 29);
    // node crypto로 AAD까지 검증하며 복호화하면 원문이 나옵니다.
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(frame.subarray(1, 13)));
    decipher.setAAD(Buffer.from('sunset-gateway/v2|sample|my-app'));
    decipher.setAuthTag(Buffer.from(frame.subarray(frame.length - 16)));
    const plain = Buffer.concat([
      decipher.update(Buffer.from(frame.subarray(13, frame.length - 16))),
      decipher.final(),
    ]).toString('utf8');
    expect(JSON.parse(plain)).toEqual({ username: 'demo', password: 'demo1234' });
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

describe('v2 바이너리 프레이밍', () => {
  const context = { routeSlug: 'sample', clientAppId: 'my-app' };

  it('왕복: encryptBodyV2 → decryptBodyV2ToString', async () => {
    const key = randomBytes(32);
    const { frame, compressed } = await encryptBodyV2({ hello: '세계' }, new Uint8Array(key), context);
    expect(compressed).toBe(false);
    expect(frame[0]).toBe(0x02);
    expect(JSON.parse(await decryptBodyV2ToString(frame, new Uint8Array(key), context))).toEqual({ hello: '세계' });
  });

  it('AAD 불일치(라우트/앱/요청·응답 구분)는 거부한다', async () => {
    const key = new Uint8Array(randomBytes(32));
    const { frame } = await encryptBodyV2({ a: 1 }, key, context);
    await expect(decryptBodyV2ToString(frame, key, { routeSlug: 'other', clientAppId: 'my-app' })).rejects.toThrow();
    await expect(decryptBodyV2ToString(frame, key, { routeSlug: 'sample', clientAppId: 'other-app' })).rejects.toThrow();
    await expect(decryptBodyV2ToString(frame, key, context, { response: true })).rejects.toThrow();
    const tampered = new Uint8Array(frame);
    tampered[tampered.length - 1] ^= 0xff;
    await expect(decryptBodyV2ToString(tampered, key, context)).rejects.toThrow();
    await expect(decryptBodyV2ToString(new Uint8Array([0x01, 1, 2, 3]), key, context)).rejects.toThrow();
  });

  it('appId 옵션이 app보다 우선해 AAD에 들어간다', async () => {
    const key = randomBytes(32);
    const { calls, fetchMock } = mockFetch(() => jsonResponse({ ok: true }));
    const client = new SunsetGatewayClient({
      baseUrl: 'http://gw.local',
      apiKey: 'k',
      app: 'display-name',
      appId: 'client-app-1',
      encryptionKey: key.toString('base64'),
      fetch: fetchMock,
    });
    await client.post('sample', '/items', { name: 'x' }, { encrypt: true });
    const frame = calls[0].init.body as Uint8Array;
    const plain = await decryptBodyV2ToString(frame, new Uint8Array(key), {
      routeSlug: 'sample',
      clientAppId: 'client-app-1',
    });
    expect(JSON.parse(plain)).toEqual({ name: 'x' });
  });

  it('encryptResponse를 끄면 응답 암호화 요청 헤더를 보내지 않는다', async () => {
    const key = randomBytes(32);
    const { calls, fetchMock } = mockFetch(() => jsonResponse({ ok: true }));
    const client = new SunsetGatewayClient({
      baseUrl: 'http://gw.local',
      apiKey: 'k',
      app: 'my-app',
      encryptionKey: key.toString('base64'),
      encryptResponse: false,
      fetch: fetchMock,
    });
    await client.post('sample', '/items', { name: 'x' }, { encrypt: true });
    expect(headersOf(calls[0])['x-sunset-encrypt-response']).toBeUndefined();
    await client.post('sample', '/items', { name: 'x' }, { encrypt: true, encryptResponse: true });
    expect(headersOf(calls[1])['x-sunset-encrypt-response']).toBe('v2');
  });
});

describe('응답 복호화', () => {
  function encryptedResponse(key: Buffer, body: unknown, routeSlug = 'sample', clientAppId = 'my-app'): Response {
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, nonce);
    cipher.setAAD(Buffer.from(`sunset-gateway/v2-response|${routeSlug}|${clientAppId}`));
    const sealed = Buffer.concat([cipher.update(JSON.stringify(body), 'utf8'), cipher.final(), cipher.getAuthTag()]);
    const frame = Buffer.concat([Buffer.from([0x02]), nonce, sealed]);
    return new Response(new Uint8Array(frame), {
      status: 200,
      headers: { 'x-sunset-encrypted': 'v2', 'content-type': 'application/vnd.sunset.encrypted' },
    });
  }

  it('v2 응답을 같은 키로 복호화해 JSON으로 반환한다', async () => {
    const key = randomBytes(32);
    const { fetchMock } = mockFetch(() => encryptedResponse(key, { token: 'secret-token', user: { id: 7 } }));
    const client = new SunsetGatewayClient({
      baseUrl: 'http://gw.local',
      apiKey: 'k',
      app: 'my-app',
      encryptionKey: key.toString('base64'),
      fetch: fetchMock,
    });
    const result = await client.post<{ token: string }>(
      'sample',
      '/auth/login',
      { username: 'demo' },
      { encrypt: true },
    );
    expect(result.token).toBe('secret-token');
  });

  it('AAD가 다른 응답은 DECRYPTION_FAILED로 던진다', async () => {
    const key = randomBytes(32);
    const { fetchMock } = mockFetch(() => encryptedResponse(key, { ok: true }, 'other-route'));
    const client = new SunsetGatewayClient({
      baseUrl: 'http://gw.local',
      apiKey: 'k',
      app: 'my-app',
      encryptionKey: key.toString('base64'),
      fetch: fetchMock,
    });
    const error = (await client
      .post('sample', '/items', { name: 'x' }, { encrypt: true })
      .catch((caught: unknown) => caught)) as SunsetGatewayError;
    expect(error).toBeInstanceOf(SunsetGatewayError);
    expect(error.code).toBe('DECRYPTION_FAILED');
  });
});

describe('키 캐시와 교체', () => {
  it('importKey는 클라이언트당 한 번만 하고 setEncryptionKey로 교체한다', async () => {
    const keyA = randomBytes(32);
    const keyB = randomBytes(32);
    const { calls, fetchMock } = mockFetch(() => jsonResponse({ ok: true }));
    const client = new SunsetGatewayClient({
      baseUrl: 'http://gw.local',
      apiKey: 'k',
      app: 'my-app',
      encryptionKey: keyA.toString('base64'),
      fetch: fetchMock,
    });
    const importSpy = vi.spyOn(crypto.subtle, 'importKey');
    try {
      await client.post('sample', '/items', { n: 1 }, { encrypt: true });
      await client.post('sample', '/items', { n: 2 }, { encrypt: true });
      await client.post('sample', '/items', { n: 3 }, { encrypt: true });
      expect(importSpy).toHaveBeenCalledTimes(1);

      client.setEncryptionKey(keyB.toString('base64'));
      await client.post('sample', '/items', { n: 4 }, { encrypt: true });
      expect(importSpy).toHaveBeenCalledTimes(2);
      const frame = calls[3].init.body as Uint8Array;
      const plain = await decryptBodyV2ToString(frame, new Uint8Array(keyB), {
        routeSlug: 'sample',
        clientAppId: 'my-app',
      });
      expect(JSON.parse(plain)).toEqual({ n: 4 });
      await expect(
        decryptBodyV2ToString(frame, new Uint8Array(keyA), { routeSlug: 'sample', clientAppId: 'my-app' }),
      ).rejects.toThrow();
    } finally {
      importSpy.mockRestore();
    }
  });
});

describe('필드 암호화', () => {
  it('지정 필드만 $enc로 바꾸고 헤더를 보낸다. 원본은 그대로다', async () => {
    const key = randomBytes(32);
    const { calls, fetchMock } = mockFetch(() => jsonResponse({ ok: true }));
    const client = new SunsetGatewayClient({
      baseUrl: 'http://gw.local',
      apiKey: 'k',
      app: 'my-app',
      encryptionKey: key.toString('base64'),
      fetch: fetchMock,
    });
    const body = { username: 'demo', password: 'demo1234', profile: { ssn: '123-45', name: '홍길동' } };
    await client.post('sample', '/auth/login', body, { encryptFields: ['password', 'profile.ssn', 'missing'] });

    expect(headersOf(calls[0])['x-sunset-encrypted-fields']).toBe('password,profile.ssn');
    expect(headersOf(calls[0])['x-sunset-encrypted']).toBeUndefined();
    const sent = JSON.parse(String(calls[0].init.body)) as {
      username: string;
      password: { $enc: string };
      profile: { ssn: { $enc: string }; name: string };
    };
    expect(sent.username).toBe('demo');
    expect(sent.profile.name).toBe('홍길동');
    const context = { routeSlug: 'sample', clientAppId: 'my-app' };
    expect(
      JSON.parse(await decryptBodyV2ToString(base64UrlToBytes(sent.password.$enc), new Uint8Array(key), context)),
    ).toBe('demo1234');
    expect(
      JSON.parse(await decryptBodyV2ToString(base64UrlToBytes(sent.profile.ssn.$enc), new Uint8Array(key), context)),
    ).toBe('123-45');
    expect(body.password).toBe('demo1234');
  });

  it('독립 헬퍼 encryptFields도 같은 형식을 만든다', async () => {
    const key = new Uint8Array(randomBytes(32));
    const result = await encryptFields({ a: 1, b: { c: '비밀' } }, ['b.c'], key, {
      routeSlug: 'sample',
      clientAppId: 'my-app',
    });
    expect(result.encryptedFields).toEqual(['b.c']);
    expect(result.headers).toEqual({ 'x-sunset-encrypted-fields': 'b.c' });
    expect(result.body.a).toBe(1);
  });

  it('encrypt와 encryptFields를 함께 쓰면 오류를 던진다', async () => {
    const { fetchMock } = mockFetch(() => jsonResponse({}));
    const client = new SunsetGatewayClient({
      baseUrl: 'http://gw.local',
      apiKey: 'k',
      encryptionKey: randomBytes(32).toString('base64'),
      fetch: fetchMock,
    });
    await expect(
      client.post('sample', '/items', { password: 'x' }, { encrypt: true, encryptFields: ['password'] }),
    ).rejects.toThrow('함께 쓸 수 없습니다');
  });
});

describe('압축', () => {
  it('auto: 1KB 이상 본문은 gzip 후 암호화하고 헤더를 붙인다', async () => {
    const key = randomBytes(32);
    const { calls, fetchMock } = mockFetch(() => jsonResponse({ ok: true }));
    const client = new SunsetGatewayClient({
      baseUrl: 'http://gw.local',
      apiKey: 'k',
      app: 'my-app',
      encryptionKey: key.toString('base64'),
      fetch: fetchMock,
    });
    const bigBody = { text: '가나다라마바사 '.repeat(300) };
    await client.post('sample', '/items', bigBody, { encrypt: true });
    expect(headersOf(calls[0])['x-sunset-content-encoding']).toBe('gzip');
    const frame = calls[0].init.body as Uint8Array;
    expect(frame.length).toBeLessThan(Buffer.byteLength(JSON.stringify(bigBody)));
    const plain = await decryptBodyV2ToString(
      frame,
      new Uint8Array(key),
      { routeSlug: 'sample', clientAppId: 'my-app' },
      { compressed: true },
    );
    expect(JSON.parse(plain)).toEqual(bigBody);
    // gzip 해제 없이 복호화하면 gzip 바이트가 나옵니다(헤더가 필요한 이유).
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(frame.subarray(1, 13)));
    decipher.setAAD(Buffer.from('sunset-gateway/v2|sample|my-app'));
    decipher.setAuthTag(Buffer.from(frame.subarray(frame.length - 16)));
    const gzipped = Buffer.concat([
      decipher.update(Buffer.from(frame.subarray(13, frame.length - 16))),
      decipher.final(),
    ]);
    expect(JSON.parse(gunzipSync(gzipped).toString('utf8'))).toEqual(bigBody);
  });

  it('auto: 작은 본문은 압축하지 않고, compress:false면 큰 본문도 압축하지 않는다', async () => {
    const key = randomBytes(32);
    const { calls, fetchMock } = mockFetch(() => jsonResponse({ ok: true }));
    const client = new SunsetGatewayClient({
      baseUrl: 'http://gw.local',
      apiKey: 'k',
      app: 'my-app',
      encryptionKey: key.toString('base64'),
      fetch: fetchMock,
    });
    await client.post('sample', '/items', { name: 'x' }, { encrypt: true });
    expect(headersOf(calls[0])['x-sunset-content-encoding']).toBeUndefined();
    await client.post('sample', '/items', { text: 'a'.repeat(5000) }, { encrypt: true, compress: false });
    expect(headersOf(calls[1])['x-sunset-content-encoding']).toBeUndefined();
    await client.post('sample', '/items', { text: 'a'.repeat(200) }, { encrypt: true, compress: true });
    expect(headersOf(calls[2])['x-sunset-content-encoding']).toBe('gzip');
  });
});

describe('세션 만료 재발급 재시도', () => {
  it('SESSION_INVALID면 한 번 재발급해 재시도한다', async () => {
    let itemCalls = 0;
    const { calls, fetchMock } = mockFetch((call) => {
      if (call.url.endsWith('/gw/_session')) {
        return jsonResponse({ sessionToken: 'session-new', expiresAt: '2026-12-31T00:00:00.000Z' });
      }
      itemCalls += 1;
      if (itemCalls === 1) {
        return jsonResponse({ error: { code: 'SESSION_INVALID', message: '세션이 만료되었습니다.' } }, 401);
      }
      return jsonResponse({ ok: true });
    });
    const client = new SunsetGatewayClient({
      baseUrl: 'http://gw.local',
      apiKey: 'k',
      sessionToken: 'session-old',
      fetch: fetchMock,
    });
    const result = await client.get<{ ok: boolean }>('sample', '/items');
    expect(result.ok).toBe(true);
    expect(calls).toHaveLength(3);
    expect(headersOf(calls[0])['x-session-token']).toBe('session-old');
    expect(headersOf(calls[2])['x-session-token']).toBe('session-new');
    expect(client.currentSessionToken).toBe('session-new');
  });

  it('세션 오류가 계속되면 한 번만 재시도하고 오류를 던진다', async () => {
    const { calls, fetchMock } = mockFetch((call) =>
      call.url.endsWith('/gw/_session')
        ? jsonResponse({ sessionToken: 'session-new', expiresAt: '2026-12-31T00:00:00.000Z' })
        : jsonResponse({ error: { code: 'SESSION_INVALID', message: '세션이 만료되었습니다.' } }, 401),
    );
    const client = new SunsetGatewayClient({
      baseUrl: 'http://gw.local',
      apiKey: 'k',
      sessionToken: 'session-old',
      fetch: fetchMock,
    });
    const error = (await client.get('sample', '/items').catch((caught: unknown) => caught)) as SunsetGatewayError;
    expect(error.code).toBe('SESSION_INVALID');
    expect(calls).toHaveLength(3);
  });

  it('API 키 오류(401)에는 재발급 재시도를 하지 않는다', async () => {
    const { calls, fetchMock } = mockFetch(() =>
      jsonResponse({ error: { code: 'API_KEY_INVALID', message: 'API 키가 올바르지 않습니다.' } }, 401),
    );
    const client = new SunsetGatewayClient({ baseUrl: 'http://gw.local', apiKey: 'bad', fetch: fetchMock });
    const error = (await client.get('sample', '/items').catch((caught: unknown) => caught)) as SunsetGatewayError;
    expect(error.code).toBe('API_KEY_INVALID');
    expect(calls).toHaveLength(1);
  });
});
