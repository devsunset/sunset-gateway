#!/usr/bin/env node
// SUNSET GATEWAY 클라이언트 테스트 CLI
//
// 터미널에서 게이트웨이 전체 흐름(헬스, 세션, 로그인, CRUD, 파일,
// 암호화 비교, SSE, 오류 케이스, 미니 부하)을 TypeScript SDK로 실제
// 호출해 단계별 통과/실패, 상태 코드, 소요 시간, 추적 ID를 출력합니다.
// 실패한 단계가 하나라도 있으면 종료 코드 1, 사용법 오류는 2입니다.
//
// 사용법:
//   node scripts/client-test.mjs                     # 전체 시나리오 (로컬 데모 기본값)
//   node scripts/client-test.mjs --scenario crud,files
//   node scripts/client-test.mjs --load 200 --concurrency 20
//   node scripts/client-test.mjs --json > result.json
//   node scripts/client-test.mjs --base-url https://gateway.example.com \
//     --api-key <API 키> --encryption-key <base64 32바이트> --app-id my-app
//
// 자세한 설명은 docs/client-test.md를 참고하십시오.

import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SDK_DIST = join(ROOT, 'sdk', 'typescript', 'dist', 'index.js');
const SDK_SRC = join(ROOT, 'sdk', 'typescript', 'src', 'index.ts');
const TSX_LOADER = join(ROOT, 'node_modules', 'tsx', 'dist', 'loader.mjs');

// 로컬 데모 전용 기본값입니다. apps/gateway/config.go의 demo* 상수와 같습니다.
// 운영에서는 SEED_DEMO=false로 재시작한 뒤 데모 클라이언트를 삭제하고
// 콘솔에서 발급한 키를 쓰십시오(시드가 켜져 있으면 재시작 때 다시 생깁니다).
const DEMO_API_KEY = 'sg_demo_local_only_change_me';
const DEMO_ENCRYPTION_KEY = Buffer.from('0123456789abcdef0123456789abcdef', 'utf8').toString('base64');

const SCENARIOS = [
  ['health', '연결/헬스: 게이트웨이 /health, /ready와 샘플 에코'],
  ['session', '세션 발급: POST /gw/_session과 토큰 자동 첨부 확인'],
  ['auth', '샘플 로그인/내 정보/로그아웃 한 바퀴'],
  ['crud', '아이템 생성/조회/검색/수정/삭제 한 바퀴'],
  ['files', '파일 업로드/다운로드(내용 일치 확인)/삭제'],
  ['encryption', '암호화 끄기/v2/gzip/필드 암호화 전송 바이트와 시간 비교'],
  ['sse', 'SSE 이벤트 수신 (GET /events tick 2건)'],
  ['errors', '오류 케이스: 잘못된 키 401, 없는 라우트 404 등'],
  ['load', '미니 부하: 동시 호출 p50/p95와 처리량'],
];
const SCENARIO_IDS = SCENARIOS.map(([id]) => id);

const USAGE = `SUNSET GATEWAY 클라이언트 테스트 CLI

사용법: node scripts/client-test.mjs [옵션]

옵션:
  --base-url <URL>        게이트웨이 주소 (기본 http://localhost:8280, env SUNSET_GATEWAY_URL)
  --api-key <키>          클라이언트 API 키 (env SUNSET_API_KEY)
                          로컬 주소면 데모 키가 기본값입니다. 원격 주소는 직접 지정해야 합니다.
  --encryption-key <키>   암호화 키 base64 32바이트 (env SUNSET_ENCRYPTION_KEY)
                          로컬 주소면 데모 키가 기본값입니다. 없으면 암호화 시나리오를 건너뜁니다.
  --app-id <ID>           클라이언트 앱 ID (기본 demo-web, env SUNSET_APP_ID)
  --route <slug>          라우트 슬러그 (기본 sample)
  --scenario <목록>       실행할 시나리오 쉼표 목록 (기본 전체). 예: --scenario crud,files
  --load <N>              부하 시나리오 요청 수 (기본 50, 0이면 건너뜀)
  --concurrency <C>       부하 시나리오 동시성 (기본 10)
  --username <이름>       샘플 로그인 아이디 (기본 demo)
  --password <비밀번호>   샘플 로그인 비밀번호 (기본 demo1234)
  --timeout <ms>          요청 타임아웃 (기본 10000)
  --sdk <auto|dist|source>
                          SDK 로딩 방식 (기본 auto: 빌드 산출물 dist 우선,
                          없으면 tsx로 소스를 직접 사용)
  --json                  진행 표시는 stderr로, 최종 결과 JSON만 stdout으로 출력
  --verbose               단계마다 추적 ID 전체와 상세 정보를 출력
  --no-color              색상 없이 출력 (NO_COLOR 환경 변수도 존중)
  --list-scenarios        시나리오 목록만 출력하고 종료
  --help                  이 도움말 출력

종료 코드: 0 전체 통과, 1 실패한 단계 있음, 2 사용법/설정 오류
자세한 설명: docs/client-test.md`;

class UsageError extends Error {}

function parseArgs(argv) {
  const valueOptions = new Set([
    'base-url', 'api-key', 'encryption-key', 'app-id', 'route', 'scenario',
    'load', 'concurrency', 'username', 'password', 'timeout', 'sdk',
  ]);
  const flagOptions = new Set(['json', 'verbose', 'no-color', 'list-scenarios', 'help']);
  const args = { scenario: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const raw = argv[i];
    if (!raw.startsWith('--')) throw new UsageError(`알 수 없는 인자입니다: ${raw}`);
    const eq = raw.indexOf('=');
    const name = eq >= 0 ? raw.slice(2, eq) : raw.slice(2);
    if (flagOptions.has(name)) {
      if (eq >= 0) throw new UsageError(`--${name} 옵션은 값을 받지 않습니다.`);
      args[name] = true;
    } else if (valueOptions.has(name)) {
      const value = eq >= 0 ? raw.slice(eq + 1) : argv[i + 1];
      if (value === undefined || (eq < 0 && value.startsWith('--'))) {
        throw new UsageError(`--${name} 옵션에 값이 필요합니다.`);
      }
      if (eq < 0) i += 1;
      if (name === 'scenario') args.scenario.push(value);
      else args[name] = value;
    } else {
      throw new UsageError(`알 수 없는 옵션입니다: --${name}`);
    }
  }
  return args;
}

function positiveInt(value, option, { allowZero = false } = {}) {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < (allowZero ? 0 : 1)) {
    throw new UsageError(`--${option} 값은 ${allowZero ? '0 이상의' : '1 이상의'} 정수여야 합니다: ${value}`);
  }
  return parsed;
}

function isLoopback(url) {
  const host = new URL(url).hostname.toLowerCase();
  return host === 'localhost' || host === '::1' || host.startsWith('127.');
}

function resolveConfig(args) {
  const baseUrl = (args['base-url'] || process.env.SUNSET_GATEWAY_URL || 'http://localhost:8280').replace(/\/+$/, '');
  let parsedUrl;
  try {
    parsedUrl = new URL(baseUrl);
  } catch {
    throw new UsageError(`--base-url 형식이 올바르지 않습니다: ${baseUrl}`);
  }
  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    throw new UsageError(`--base-url은 http 또는 https 주소여야 합니다: ${baseUrl}`);
  }
  if (parsedUrl.pathname !== '/' && parsedUrl.pathname !== '') {
    throw new UsageError(`--base-url은 경로 없는 오리진 주소여야 합니다(예: https://gateway.example.com): ${baseUrl}`);
  }
  const loopback = isLoopback(baseUrl);

  let apiKey = args['api-key'] || process.env.SUNSET_API_KEY || null;
  let apiKeyIsDemo = false;
  if (!apiKey && loopback) {
    apiKey = DEMO_API_KEY;
    apiKeyIsDemo = true;
  }
  if (!apiKey) {
    throw new UsageError(
      '원격 게이트웨이에는 --api-key(또는 SUNSET_API_KEY)가 필요합니다. ' +
        '데모 키는 로컬 주소에서만 기본값으로 씁니다.',
    );
  }

  let encryptionKey = args['encryption-key'] || process.env.SUNSET_ENCRYPTION_KEY || null;
  let encryptionKeyIsDemo = false;
  if (!encryptionKey && loopback) {
    encryptionKey = DEMO_ENCRYPTION_KEY;
    encryptionKeyIsDemo = true;
  }
  if (encryptionKey && Buffer.from(encryptionKey, 'base64').length !== 32) {
    throw new UsageError('--encryption-key는 base64로 인코딩된 32바이트 키여야 합니다.');
  }

  const requested = args.scenario.flatMap((value) => value.split(',')).map((v) => v.trim()).filter(Boolean);
  for (const id of requested) {
    if (!SCENARIO_IDS.includes(id)) {
      throw new UsageError(`알 수 없는 시나리오입니다: ${id} (가능: ${SCENARIO_IDS.join(', ')})`);
    }
  }
  const scenarios = requested.length > 0
    ? SCENARIO_IDS.filter((id) => requested.includes(id))
    : [...SCENARIO_IDS];

  const sdkMode = args.sdk || 'auto';
  if (!['auto', 'dist', 'source'].includes(sdkMode)) {
    throw new UsageError(`--sdk 값은 auto, dist, source 중 하나여야 합니다: ${sdkMode}`);
  }

  return {
    baseUrl,
    loopback,
    apiKey,
    apiKeyIsDemo,
    encryptionKey,
    encryptionKeyIsDemo,
    appId: args['app-id'] || process.env.SUNSET_APP_ID || 'demo-web',
    route: (args.route || 'sample').replace(/^\/+|\/+$/g, ''),
    scenarios,
    load: args.load === undefined ? 50 : positiveInt(args.load, 'load', { allowZero: true }),
    concurrency: args.concurrency === undefined ? 10 : positiveInt(args.concurrency, 'concurrency'),
    username: args.username || 'demo',
    password: args.password || 'demo1234',
    timeoutMs: args.timeout === undefined ? 10000 : positiveInt(args.timeout, 'timeout'),
    sdkMode,
    json: Boolean(args.json),
    verbose: Boolean(args.verbose),
  };
}

/**
 * TypeScript SDK를 불러옵니다.
 * Node는 SDK 소스(.ts)의 내부 `.js` 확장자 import를 그대로 해석하지 못하므로,
 * 빌드 산출물(dist)이 있으면 그것을 쓰고, 없으면 tsx 로더로 이 프로세스를
 * 다시 실행해 소스를 직접 사용합니다. 둘 다 없으면 빌드 방법을 안내합니다.
 */
async function loadSdk(mode) {
  const viaTsx = process.env.SUNSET_CLIENT_TEST_TSX === '1';
  if (mode !== 'source' && existsSync(SDK_DIST)) {
    return { sdk: await import(pathToFileURL(SDK_DIST).href), via: 'dist (sdk/typescript/dist)' };
  }
  if (mode === 'dist') {
    throw new UsageError(
      'SDK 빌드 산출물이 없습니다. 먼저 빌드하십시오: npm run build -w @sunset/gateway-sdk',
    );
  }
  if (viaTsx) {
    return { sdk: await import(pathToFileURL(SDK_SRC).href), via: 'source (sdk/typescript/src, tsx 경유)' };
  }
  if (!existsSync(TSX_LOADER)) {
    throw new UsageError(
      'SDK 빌드 산출물(dist)도, 소스 실행용 tsx도 없습니다. ' +
        'npm install 후 다시 실행하거나 npm run build -w @sunset/gateway-sdk 로 빌드하십시오.',
    );
  }
  const child = spawnSync(
    process.execPath,
    ['--import', pathToFileURL(TSX_LOADER).href, fileURLToPath(import.meta.url), ...process.argv.slice(2)],
    {
      stdio: 'inherit',
      env: { ...process.env, SUNSET_CLIENT_TEST_TSX: '1' },
    },
  );
  process.exit(child.status ?? 1);
}

// ---------- 출력 ----------

const useColor = !process.argv.includes('--no-color') && !process.env.NO_COLOR && process.stderr.isTTY;
const paint = (code, text) => (useColor ? `\x1b[${code}m${text}\x1b[0m` : text);
const green = (text) => paint('32', text);
const red = (text) => paint('31', text);
const yellow = (text) => paint('33', text);
const dim = (text) => paint('2', text);

let jsonMode = false;
function print(line = '') {
  // --json 모드에서는 stdout을 JSON 전용으로 비우고 진행 표시를 stderr로 보냅니다.
  if (jsonMode) process.stderr.write(`${line}\n`);
  else process.stdout.write(`${line}\n`);
}

function formatMs(ms) {
  return ms === null || ms === undefined ? '-' : `${ms.toFixed(1)}ms`;
}

/** 한글 등 전각 문자를 2칸으로 세어 열을 맞춥니다. */
function padDisplay(text, width) {
  let displayWidth = 0;
  for (const char of text) {
    displayWidth += /[ᄀ-ᅟ⺀-꓏가-힣豈-﫿︰-﹏＀-｠￠-￦]/.test(char) ? 2 : 1;
  }
  return text + ' '.repeat(Math.max(0, width - displayWidth));
}

function shortId(requestId) {
  if (!requestId) return '-';
  return requestId.length > 24 ? `${requestId.slice(0, 24)}…` : requestId;
}

// ---------- 실행 컨텍스트 ----------

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

class Runner {
  constructor(config, sdk) {
    this.config = config;
    this.sdk = sdk;
    this.runId = randomBytes(3).toString('hex');
    this.seq = 0;
    this.steps = [];
    this.calls = [];
    this.recordCalls = true;
    this.encryptionRows = [];
    this.loadResult = null;
    this.sessionReady = false;
    this.client = new sdk.SunsetGatewayClient({
      baseUrl: config.baseUrl,
      apiKey: config.apiKey,
      app: config.appId,
      appId: config.appId,
      appVersion: 'client-test-cli',
      os: process.platform,
      device: 'terminal',
      encryptionKey: config.encryptionKey ?? undefined,
      timeoutMs: config.timeoutMs,
      fetch: this.instrumentedFetch.bind(this),
    });
  }

  nextRequestId() {
    this.seq += 1;
    return `sunset-cli-${this.runId}-${String(this.seq).padStart(3, '0')}`;
  }

  /**
   * SDK가 쓰는 fetch를 감싸 요청/응답 바이트, 상태 코드, 추적 ID를 기록합니다.
   * 추적 ID는 x-request-id로 직접 지정하므로 콘솔 로그에서
   * "sunset-cli-<실행ID>" 부분 문자열로 이 실행의 호출만 모아 볼 수 있습니다.
   */
  async instrumentedFetch(url, init = {}) {
    const headers = new Headers(init.headers ?? {});
    if (!headers.has('x-request-id')) headers.set('x-request-id', this.nextRequestId());
    const requestId = headers.get('x-request-id');
    let requestBytes = null;
    if (typeof init.body === 'string') requestBytes = Buffer.byteLength(init.body);
    else if (init.body instanceof Uint8Array) requestBytes = init.body.byteLength;
    else if (init.body instanceof ArrayBuffer) requestBytes = init.body.byteLength;
    const started = performance.now();
    const response = await fetch(url, { ...init, headers });
    let responseBytes = null;
    if (this.recordCalls) {
      try {
        responseBytes = (await response.clone().arrayBuffer()).byteLength;
      } catch {
        responseBytes = null;
      }
    }
    if (this.recordCalls) {
      this.calls.push({
        method: (init.method ?? 'GET').toUpperCase(),
        url: String(url),
        status: response.status,
        requestId: response.headers.get('x-sunset-request-id') ?? response.headers.get('x-request-id') ?? requestId,
        requestBytes,
        responseBytes,
        ms: performance.now() - started,
        encryptedResponse: response.headers.get('x-sunset-encrypted'),
        // 세션 재사용 검증용. 메모리에만 두고 출력·JSON에 넣지 않습니다.
        sentSessionToken: headers.get('x-session-token'),
      });
    }
    return response;
  }

  /** SDK를 거치지 않는 호출(헬스, SSE, 무키 오류)용 원시 fetch. */
  async rawFetch(path, { headers = {}, ...init } = {}) {
    const requestId = this.nextRequestId();
    const started = performance.now();
    const response = await fetch(`${this.config.baseUrl}${path}`, {
      ...init,
      headers: { 'x-request-id': requestId, ...headers },
      signal: init.signal ?? AbortSignal.timeout(this.config.timeoutMs),
    });
    const call = {
      method: (init.method ?? 'GET').toUpperCase(),
      url: `${this.config.baseUrl}${path}`,
      status: response.status,
      requestId: response.headers.get('x-sunset-request-id') ?? response.headers.get('x-request-id') ?? requestId,
      requestBytes: typeof init.body === 'string' ? Buffer.byteLength(init.body) : null,
      responseBytes: null,
      ms: performance.now() - started,
    };
    if (this.recordCalls) this.calls.push(call);
    return { response, call };
  }

  lastCall() {
    return this.calls[this.calls.length - 1] ?? null;
  }

  async step(scenario, name, fn) {
    const callsBefore = this.calls.length;
    const started = performance.now();
    let result;
    try {
      const outcome = (await fn()) ?? {};
      const call = this.calls.length > callsBefore ? this.lastCall() : null;
      result = {
        scenario,
        name,
        status: 'pass',
        httpStatus: outcome.httpStatus ?? call?.status ?? null,
        ms: Math.round((performance.now() - started) * 10) / 10,
        requestId: outcome.requestId ?? call?.requestId ?? null,
        detail: outcome.detail ?? null,
        error: null,
      };
    } catch (error) {
      const call = this.calls.length > callsBefore ? this.lastCall() : null;
      const gatewayError = error instanceof this.sdk.SunsetGatewayError ? error : null;
      result = {
        scenario,
        name,
        status: 'fail',
        httpStatus: gatewayError?.status ?? call?.status ?? null,
        ms: Math.round((performance.now() - started) * 10) / 10,
        requestId: call?.requestId ?? null,
        detail: null,
        error: gatewayError
          ? `[${gatewayError.code}] ${gatewayError.message}`
          : error instanceof Error ? error.message : String(error),
      };
    }
    this.steps.push(result);
    this.printStep(result);
    return result;
  }

  skip(scenario, name, reason) {
    const result = {
      scenario, name, status: 'skip', httpStatus: null, ms: null,
      requestId: null, detail: reason, error: null,
    };
    this.steps.push(result);
    this.printStep(result);
    return result;
  }

  printStep(result) {
    const mark = result.status === 'pass' ? green('✓ 통과')
      : result.status === 'fail' ? red('✗ 실패') : yellow('- 건너뜀');
    const label = padDisplay(`${result.scenario}/${result.name}`, 38);
    const http = result.httpStatus === null ? '   -' : String(result.httpStatus).padStart(4);
    const ms = formatMs(result.ms).padStart(9);
    const req = this.config.verbose ? (result.requestId ?? '-') : shortId(result.requestId);
    print(`  ${mark}  ${label} HTTP ${http}  ${ms}  req=${req}`);
    if (result.detail && (this.config.verbose || result.status === 'skip' || result.scenario === 'load')) {
      print(dim(`         ${result.detail}`));
    }
    if (result.error) print(red(`         ${result.error}`));
    if (result.status === 'fail' && result.requestId && !this.config.verbose) {
      print(dim(`         추적 ID 전체: ${result.requestId}`));
    }
  }

  /** 오류가 기대 상태 코드로 오는지 확인합니다. 정상 응답이면 실패입니다. */
  async expectError(fn, expectedStatus, label) {
    try {
      await fn();
    } catch (error) {
      if (error instanceof this.sdk.SunsetGatewayError) {
        assert(
          error.status === expectedStatus,
          `${label}: HTTP ${expectedStatus}를 기대했지만 ${error.status} [${error.code}] ${error.message}`,
        );
        return error;
      }
      throw error;
    }
    throw new Error(`${label}: HTTP ${expectedStatus} 오류를 기대했지만 성공 응답이 왔습니다.`);
  }

  async ensureSession(scenarioForStep) {
    if (this.sessionReady) return;
    const result = await this.step(scenarioForStep, '세션 발급', async () => {
      const session = await this.client.createSession();
      assert(session.sessionToken, '세션 토큰이 비어 있습니다.');
      const expiresAt = new Date(session.expiresAt);
      assert(!Number.isNaN(expiresAt.getTime()) && expiresAt > new Date(),
        `세션 만료 시각이 올바르지 않습니다: ${session.expiresAt}`);
      return { detail: `만료 ${session.expiresAt}` };
    });
    this.sessionReady = result.status === 'pass';
    if (!this.sessionReady) {
      throw new Error('세션 발급에 실패해 이후 시나리오를 진행할 수 없습니다.');
    }
  }
}

// ---------- 시나리오 ----------

async function scenarioHealth(runner) {
  const { config } = runner;
  await runner.step('health', '게이트웨이 헬스', async () => {
    const { response } = await runner.rawFetch('/health');
    const body = await response.json().catch(() => null);
    assert(response.status === 200, `HTTP ${response.status} 응답입니다. 게이트웨이가 떠 있는지 확인하십시오.`);
    assert(body?.status === 'ok', `헬스 상태가 ok가 아닙니다: ${JSON.stringify(body)}`);
    return { detail: `${config.baseUrl}/health` };
  });
  await runner.step('health', '게이트웨이 준비 상태', async () => {
    const { response } = await runner.rawFetch('/ready');
    const body = await response.json().catch(() => null);
    assert(response.status === 200,
      `준비 상태가 아닙니다(HTTP ${response.status}). 경고: ${(body?.warnings ?? []).join(' / ') || '없음'}`);
    const warnings = body?.warnings ?? [];
    return {
      detail: warnings.length > 0 ? `degraded 경고 ${warnings.length}건: ${warnings[0]}` : '의존성 정상',
    };
  });
  await runner.ensureSession('health');
  await runner.step('health', '샘플 에코 (API 키+세션)', async () => {
    const echo = await runner.client.get(config.route, '/echo', { query: { from: 'client-test' } });
    assert(echo?.query?.from === 'client-test', '에코 쿼리가 돌아오지 않았습니다.');
    assert(echo?.headers?.['x-client-app'] === config.appId, '클라이언트 메타 헤더가 전달되지 않았습니다.');
    // API 키와 세션 토큰은 게이트웨이 인증용이라 업스트림에 전달되지 않는 것이 정상입니다.
    assert(!echo?.headers?.['x-api-key'] && !echo?.headers?.['x-session-token'],
      'API 키/세션 토큰이 업스트림에 노출됐습니다.');
    return { detail: `라우트 ${config.route}, 메타 헤더 전달·인증 헤더 비노출 확인` };
  });
}

async function scenarioSession(runner) {
  await runner.ensureSession('session');
  await runner.step('session', '세션 재사용 확인', async () => {
    assert(runner.client.currentSessionToken, 'SDK가 세션 토큰을 보관하고 있지 않습니다.');
    await runner.client.get(runner.config.route, '/echo');
    assert(runner.lastCall()?.sentSessionToken === runner.client.currentSessionToken,
      '보관 중인 세션 토큰과 실제 전송된 토큰이 다릅니다.');
    return { detail: '이후 요청에 x-session-token 자동 첨부' };
  });
}

async function scenarioAuth(runner) {
  const { config, client } = runner;
  await runner.ensureSession('auth');
  let token = null;
  await runner.step('auth', '샘플 로그인', async () => {
    const result = await client.post(config.route, '/auth/login', {
      username: config.username,
      password: config.password,
    });
    assert(result?.token, '로그인 토큰이 없습니다.');
    assert(result?.user?.username === config.username, '로그인 사용자 정보가 다릅니다.');
    token = result.token;
    return { detail: `${result.user.displayName ?? config.username} 로그인` };
  });
  await runner.step('auth', '내 정보 조회', async () => {
    assert(token, '앞 단계 로그인이 실패해 토큰이 없습니다.');
    const me = await client.get(config.route, '/auth/me', {
      headers: { authorization: `Bearer ${token}` },
    });
    assert(me?.user?.username === config.username, '내 정보 사용자 이름이 다릅니다.');
    return { detail: me.user.displayName ?? me.user.username };
  });
  await runner.step('auth', '로그아웃', async () => {
    assert(token, '앞 단계 로그인이 실패해 토큰이 없습니다.');
    const result = await client.post(config.route, '/auth/logout', undefined, {
      headers: { authorization: `Bearer ${token}` },
    });
    assert(result?.ok === true, '로그아웃 응답이 ok가 아닙니다.');
    return {};
  });
  await runner.step('auth', '로그아웃 후 내 정보 거부', async () => {
    assert(token, '앞 단계 로그인이 실패해 토큰이 없습니다.');
    const error = await runner.expectError(
      () => client.get(config.route, '/auth/me', { headers: { authorization: `Bearer ${token}` } }),
      401,
      '로그아웃 후 내 정보',
    );
    return { detail: `기대대로 401 [${error.code}]` };
  });
}

async function scenarioCrud(runner) {
  const { config, client } = runner;
  await runner.ensureSession('crud');
  const name = `CLI 테스트 아이템 ${runner.runId}`;
  let itemId = null;
  await runner.step('crud', '아이템 생성', async () => {
    const item = await client.post(config.route, '/items', {
      name,
      description: 'scripts/client-test.mjs가 만든 임시 아이템입니다. 삭제 단계에서 지워집니다.',
      category: 'client-test',
      price: 1000,
      stock: 3,
    });
    assert(item?.id, '생성된 아이템 ID가 없습니다.');
    assert(item.name === name, '생성된 아이템 이름이 다릅니다.');
    itemId = item.id;
    return { detail: `id=${itemId}` };
  });
  await runner.step('crud', '아이템 단건 조회', async () => {
    assert(itemId, '앞 단계 생성이 실패해 ID가 없습니다.');
    const item = await client.get(config.route, `/items/${itemId}`);
    assert(item?.price === 1000 && item?.stock === 3, '조회한 아이템 값이 다릅니다.');
    return {};
  });
  await runner.step('crud', '아이템 검색', async () => {
    const list = await client.get(config.route, '/items', { query: { q: runner.runId } });
    assert(Array.isArray(list?.items) && list.items.some((item) => item.id === itemId),
      '검색 결과에 방금 만든 아이템이 없습니다.');
    return { detail: `검색 결과 ${list.total}건` };
  });
  await runner.step('crud', '아이템 수정', async () => {
    assert(itemId, '앞 단계 생성이 실패해 ID가 없습니다.');
    const item = await client.put(config.route, `/items/${itemId}`, { price: 2000, stock: 5 });
    assert(item?.price === 2000 && item?.stock === 5, '수정된 값이 반영되지 않았습니다.');
    return { detail: 'price 1000→2000, stock 3→5' };
  });
  await runner.step('crud', '아이템 삭제', async () => {
    assert(itemId, '앞 단계 생성이 실패해 ID가 없습니다.');
    const result = await client.delete(config.route, `/items/${itemId}`);
    assert(result?.ok === true, '삭제 응답이 ok가 아닙니다.');
    return {};
  });
  await runner.step('crud', '삭제 후 조회 404', async () => {
    assert(itemId, '앞 단계 생성이 실패해 ID가 없습니다.');
    const error = await runner.expectError(
      () => client.get(config.route, `/items/${itemId}`), 404, '삭제된 아이템 조회',
    );
    return { detail: `기대대로 404 [${error.code}]` };
  });
}

async function scenarioFiles(runner) {
  const { config, client } = runner;
  await runner.ensureSession('files');
  const filename = `client-test-${runner.runId}.txt`;
  const content = new TextEncoder().encode(
    `SUNSET GATEWAY 클라이언트 테스트 파일\n실행 ID: ${runner.runId}\n` +
      `생성 시각: ${new Date().toISOString()}\n`.repeat(20),
  );
  const expectedHash = createHash('sha256').update(content).digest('hex');
  let fileId = null;
  await runner.step('files', '파일 업로드', async () => {
    const result = await client.upload(config.route, '/files', {
      data: content,
      filename,
      contentType: 'text/plain',
    });
    assert(result?.file?.id, '업로드 결과에 파일 ID가 없습니다.');
    assert(result.file.size === content.byteLength,
      `업로드 크기가 다릅니다: 보낸 ${content.byteLength}바이트, 서버 ${result.file.size}바이트`);
    fileId = result.file.id;
    return { detail: `${filename} ${content.byteLength}바이트` };
  });
  await runner.step('files', '파일 다운로드·내용 일치', async () => {
    assert(fileId, '앞 단계 업로드가 실패해 파일 ID가 없습니다.');
    const download = await client.download(config.route, `/files/${fileId}/download`);
    const bytes = new Uint8Array(await download.blob.arrayBuffer());
    const actualHash = createHash('sha256').update(bytes).digest('hex');
    assert(bytes.byteLength === content.byteLength, '다운로드 크기가 업로드와 다릅니다.');
    assert(actualHash === expectedHash, '다운로드 내용 해시가 업로드와 다릅니다.');
    return { detail: `sha256 ${actualHash.slice(0, 12)}… 일치, 파일명 ${download.filename ?? '-'}` };
  });
  await runner.step('files', '파일 삭제·목록 확인', async () => {
    assert(fileId, '앞 단계 업로드가 실패해 파일 ID가 없습니다.');
    const result = await client.delete(config.route, `/files/${fileId}`);
    assert(result?.ok === true, '삭제 응답이 ok가 아닙니다.');
    const list = await client.get(config.route, '/files', { query: { q: filename } });
    assert(list?.total === 0, '삭제했는데 목록에 파일이 남아 있습니다.');
    return {};
  });
}

async function scenarioEncryption(runner) {
  const { config, client } = runner;
  if (!config.encryptionKey) {
    runner.skip('encryption', '암호화 비교', '--encryption-key가 없어 건너뜁니다. 콘솔에서 발급한 키를 지정하십시오.');
    return;
  }
  await runner.ensureSession('encryption');
  // 1KB를 넘겨 gzip 자동 압축(AUTO)이 걸리는 크기로 비교합니다.
  const payload = {
    username: config.username,
    password: config.password,
    memo: '선셋 게이트웨이 암호화 비교용 본문입니다. '.repeat(40),
  };
  const plainBytes = Buffer.byteLength(JSON.stringify(payload));
  const modes = [
    ['암호화 끄기 (평문)', 'plain', {}],
    ['v2 전체 암호화 (gzip 자동)', 'v2-gzip', { encrypt: true }],
    ['v2 전체 암호화 (압축 끔)', 'v2', { encrypt: true, compress: false }],
    ['필드 암호화 (password만)', 'field', { encryptFields: ['password'] }],
  ];
  // 첫 호출의 연결 수립 비용이 비교를 왜곡하지 않게 한 번 데웁니다.
  await client.post(config.route, '/echo', payload).catch(() => undefined);
  for (const [label, mode, options] of modes) {
    await runner.step('encryption', label, async () => {
      const runs = [];
      for (let i = 0; i < 3; i += 1) {
        const before = runner.calls.length;
        const echo = await client.post(config.route, '/echo', payload, options);
        assert(echo?.body?.password === payload.password,
          '게이트웨이가 복호화한 본문이 업스트림에 그대로 닿지 않았습니다.');
        assert(echo?.body?.memo === payload.memo, '복호화된 memo가 원본과 다릅니다.');
        const call = runner.calls[runner.calls.length - 1];
        assert(runner.calls.length > before && call, '호출 기록을 찾지 못했습니다.');
        runs.push(call);
      }
      const sortedMs = runs.map((call) => call.ms).sort((a, b) => a - b);
      const row = {
        mode,
        label,
        plainBytes,
        requestBytes: runs[0].requestBytes,
        responseBytes: runs[0].responseBytes,
        encryptedResponse: runs[0].encryptedResponse ?? null,
        msMedian: Math.round(sortedMs[1] * 10) / 10,
        httpStatus: runs[0].status,
        requestId: runs[0].requestId,
      };
      runner.encryptionRows.push(row);
      return {
        httpStatus: row.httpStatus,
        requestId: row.requestId,
        detail: `요청 ${row.requestBytes}바이트 (평문 ${plainBytes}바이트), ` +
          `응답 ${row.responseBytes}바이트${row.encryptedResponse ? ` (${row.encryptedResponse} 암호화)` : ''}, ` +
          `중앙값 ${formatMs(row.msMedian)} (3회)`,
      };
    });
  }
  if (runner.encryptionRows.length > 0) {
    print('');
    print('  암호화 비교 (같은 본문, /echo 기준)');
    print(`  ${padDisplay('방식', 32)} ${'요청 바이트'.padStart(12)} ${'평문 대비'.padStart(10)} ${'응답 바이트'.padStart(12)} ${'중앙값'.padStart(9)}`);
    for (const row of runner.encryptionRows) {
      const ratio = row.requestBytes === null ? '-'
        : `${row.requestBytes - row.plainBytes >= 0 ? '+' : ''}${row.requestBytes - row.plainBytes}B`;
      print(
        `  ${padDisplay(row.label, 32)} ${String(row.requestBytes ?? '-').padStart(12)} ` +
          `${ratio.padStart(10)} ${String(row.responseBytes ?? '-').padStart(12)} ${formatMs(row.msMedian).padStart(9)}`,
      );
    }
    print(dim('  v2 프레임 오버헤드는 고정 29바이트입니다. 응답 바이트는 에코 응답(헤더 포함) 기준이라 방식마다 다릅니다.'));
  }
}

async function scenarioSse(runner) {
  const { config } = runner;
  await runner.ensureSession('sse');
  await runner.step('sse', 'SSE tick 수신', async () => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.max(config.timeoutMs, 5000));
    try {
      const { response, call } = await runner.rawFetch(`/gw/${config.route}/events`, {
        headers: {
          'x-api-key': config.apiKey,
          'x-session-token': runner.client.currentSessionToken ?? '',
          accept: 'text/event-stream',
        },
        signal: controller.signal,
      });
      assert(response.status === 200, `SSE 연결이 HTTP ${response.status}로 거부됐습니다.`);
      assert((response.headers.get('content-type') ?? '').includes('text/event-stream'),
        `SSE content-type이 아닙니다: ${response.headers.get('content-type')}`);
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      const seqs = [];
      while (seqs.length < 2) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let boundary = buffer.indexOf('\n\n');
        while (boundary >= 0) {
          const block = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          const dataLine = block.split('\n').find((line) => line.startsWith('data:'));
          if (dataLine) {
            const data = JSON.parse(dataLine.slice(5).trim());
            if (typeof data.seq === 'number') seqs.push(data.seq);
          }
          boundary = buffer.indexOf('\n\n');
        }
      }
      await reader.cancel().catch(() => undefined);
      assert(seqs.length >= 2, `tick 이벤트를 ${seqs.length}건만 받았습니다.`);
      assert(seqs[1] > seqs[0], `tick 순서가 증가하지 않습니다: ${seqs.join(', ')}`);
      return {
        httpStatus: call.status,
        requestId: call.requestId,
        detail: `tick seq ${seqs[0]} → ${seqs[1]} 수신 후 연결 종료`,
      };
    } finally {
      clearTimeout(timer);
      controller.abort();
    }
  });
}

async function scenarioErrors(runner) {
  const { config, sdk } = runner;
  await runner.ensureSession('errors');
  await runner.step('errors', '잘못된 API 키 401', async () => {
    const badClient = new sdk.SunsetGatewayClient({
      baseUrl: config.baseUrl,
      apiKey: 'sg_wrong_key_for_client_test',
      app: config.appId,
      appId: config.appId,
      timeoutMs: config.timeoutMs,
      fetch: runner.instrumentedFetch.bind(runner),
    });
    const error = await runner.expectError(
      () => badClient.get(config.route, '/items'), 401, '잘못된 API 키',
    );
    return { detail: `기대대로 401 [${error.code}] ${error.message}` };
  });
  await runner.step('errors', 'API 키 없음 401', async () => {
    const { response } = await runner.rawFetch(`/gw/${config.route}/items`);
    const body = await response.json().catch(() => null);
    assert(response.status === 401, `HTTP 401을 기대했지만 ${response.status}입니다.`);
    return { detail: `기대대로 401 [${body?.error?.code ?? '-'}]` };
  });
  await runner.step('errors', '없는 라우트 404', async () => {
    const error = await runner.expectError(
      () => runner.client.get('no-such-route-client-test', '/items'), 404, '없는 라우트',
    );
    return { detail: `기대대로 404 [${error.code}] ${error.message}` };
  });
  await runner.step('errors', '잘못된 로그인 비밀번호 401', async () => {
    const error = await runner.expectError(
      () => runner.client.post(config.route, '/auth/login', {
        username: config.username,
        password: 'wrong-password-for-client-test',
      }),
      401,
      '잘못된 로그인 비밀번호',
    );
    return { detail: `기대대로 401 [${error.code}]` };
  });
}

function percentile(sorted, ratio) {
  if (sorted.length === 0) return null;
  const index = Math.min(sorted.length - 1, Math.ceil(ratio * sorted.length) - 1);
  return Math.round(sorted[Math.max(0, index)] * 10) / 10;
}

async function scenarioLoad(runner) {
  const { config, client } = runner;
  if (config.load === 0) {
    runner.skip('load', '미니 부하', '--load 0이라 건너뜁니다.');
    return;
  }
  await runner.ensureSession('load');
  await runner.step('load', `미니 부하 ${config.load}건/동시 ${config.concurrency}`, async () => {
    const durations = [];
    let errors = 0;
    let firstError = null;
    let next = 0;
    runner.recordCalls = false;
    const started = performance.now();
    try {
      const workers = Array.from({ length: Math.min(config.concurrency, config.load) }, async () => {
        for (;;) {
          const index = next;
          next += 1;
          if (index >= config.load) return;
          const callStarted = performance.now();
          try {
            const list = await client.get(config.route, '/items', { query: { pageSize: 5 } });
            assert(Array.isArray(list?.items), '목록 응답 형식이 다릅니다.');
            durations.push(performance.now() - callStarted);
          } catch (error) {
            errors += 1;
            if (!firstError) firstError = error;
          }
        }
      });
      await Promise.all(workers);
    } finally {
      runner.recordCalls = true;
    }
    const elapsedMs = performance.now() - started;
    const sorted = durations.sort((a, b) => a - b);
    runner.loadResult = {
      requests: config.load,
      concurrency: config.concurrency,
      succeeded: durations.length,
      errors,
      elapsedMs: Math.round(elapsedMs),
      requestsPerSecond: Math.round((config.load / elapsedMs) * 1000 * 10) / 10,
      p50Ms: percentile(sorted, 0.5),
      p95Ms: percentile(sorted, 0.95),
      p99Ms: percentile(sorted, 0.99),
    };
    assert(errors === 0,
      `${errors}건 실패했습니다. 첫 오류: ${firstError instanceof Error ? firstError.message : firstError} ` +
        '(속도 제한 429면 --load를 줄이거나 콘솔에서 제한을 확인하십시오)');
    const r = runner.loadResult;
    return {
      httpStatus: 200,
      detail: `${r.requests}건 성공, ${r.requestsPerSecond}건/초, p50 ${formatMs(r.p50Ms)}, p95 ${formatMs(r.p95Ms)}, p99 ${formatMs(r.p99Ms)}`,
    };
  });
}

const SCENARIO_RUNNERS = {
  health: scenarioHealth,
  session: scenarioSession,
  auth: scenarioAuth,
  crud: scenarioCrud,
  files: scenarioFiles,
  encryption: scenarioEncryption,
  sse: scenarioSse,
  errors: scenarioErrors,
  load: scenarioLoad,
};

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(USAGE);
    return;
  }
  if (args['list-scenarios']) {
    for (const [id, description] of SCENARIOS) console.log(`${id.padEnd(12)} ${description}`);
    return;
  }
  const config = resolveConfig(args);
  jsonMode = config.json;
  const { sdk, via } = await loadSdk(config.sdkMode);
  const runner = new Runner(config, sdk);
  const startedAt = new Date();
  const started = performance.now();

  print(`SUNSET GATEWAY 클라이언트 테스트 (실행 ID ${runner.runId})`);
  print(`  게이트웨이 ${config.baseUrl} · 라우트 ${config.route} · 앱 ${config.appId} · SDK ${via}`);
  const demoDefaults = [
    config.apiKeyIsDemo ? 'API 키' : null,
    config.encryptionKeyIsDemo ? '암호화 키' : null,
  ].filter(Boolean);
  if (demoDefaults.length > 0) {
    print(yellow(`  로컬 데모 ${demoDefaults.join('·')}를 기본값으로 씁니다. 운영에서는 콘솔에서 발급한 키를 지정하십시오.`));
  }
  print(`  시나리오 ${config.scenarios.join(', ')}`);
  print('');

  for (const id of config.scenarios) {
    print(`[${id}]`);
    try {
      await SCENARIO_RUNNERS[id](runner);
    } catch (error) {
      // 세션 발급 실패처럼 시나리오를 시작할 수 없는 경우입니다.
      runner.skip(id, '시나리오 중단', error instanceof Error ? error.message : String(error));
      // 이후 시나리오도 같은 이유로 실패하므로 남은 시나리오를 건너뜁니다.
      const remaining = config.scenarios.slice(config.scenarios.indexOf(id) + 1);
      for (const rest of remaining) {
        print(`[${rest}]`);
        runner.skip(rest, '시나리오 중단', '앞 시나리오 중단으로 실행하지 않았습니다.');
      }
      break;
    }
  }

  const summary = {
    total: runner.steps.length,
    passed: runner.steps.filter((s) => s.status === 'pass').length,
    failed: runner.steps.filter((s) => s.status === 'fail').length,
    skipped: runner.steps.filter((s) => s.status === 'skip').length,
  };
  // 암호화 키가 없어 건너뛴 단계는 검증되지 않은 것이므로 성공으로 치지 않습니다.
  // (--load 0으로 명시적으로 끈 부하 단계만 예외입니다.)
  const unexpectedSkips = runner.steps.filter(
    (s) => s.status === 'skip' && !(s.scenario === 'load' && config.load === 0),
  ).length;
  const durationMs = Math.round(performance.now() - started);
  print('');
  print(
    `결과: ${summary.passed}/${summary.total} 통과` +
      (summary.failed > 0 ? red(` · ${summary.failed} 실패`) : '') +
      (summary.skipped > 0 ? yellow(` · ${summary.skipped} 건너뜀`) : '') +
      ` · 전체 ${formatMs(durationMs)}`,
  );
  print(dim(`콘솔 요청 로그에서 이 실행만 보려면 검색어에 sunset-cli-${runner.runId} 를 넣으십시오.`));

  if (config.json) {
    const report = {
      ok: summary.failed === 0 && unexpectedSkips === 0,
      runId: runner.runId,
      baseUrl: config.baseUrl,
      route: config.route,
      appId: config.appId,
      sdkVia: via,
      startedAt: startedAt.toISOString(),
      durationMs,
      summary,
      steps: runner.steps,
      encryption: runner.encryptionRows,
      load: runner.loadResult,
    };
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  }
  if (summary.failed > 0 || unexpectedSkips > 0) process.exitCode = 1;
}

main().catch((error) => {
  if (error instanceof UsageError) {
    console.error(`오류: ${error.message}`);
    console.error('사용법은 node scripts/client-test.mjs --help 를 참고하십시오.');
    process.exitCode = 2;
  } else {
    console.error(error);
    process.exitCode = 1;
  }
});
