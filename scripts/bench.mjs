#!/usr/bin/env node
// SUNSET GATEWAY 벤치마크
//
// 1. 암호화 봉투 비교: v1 base64 JSON(호환·deprecated) vs v2 바이너리 프레이밍
//    v2 프레임: [0x02][nonce 12바이트][ciphertext + GCM tag 16바이트]
//    헤더: x-sunset-encrypted: v2, AAD로 라우트 슬러그·클라이언트 appId를 바인딩합니다.
// 2. AES-256-GCM vs ChaCha20-Poly1305
// 3. 키 캐시 유무: 요청마다 decryptAtRest + WebCrypto importKey vs 캐시된 키 재사용
// 4. compress-then-encrypt(gzip) 효과
// 5. 게이트웨이 실스택 처리량/지연 (평문 vs v1 vs v2, 동시성·본문 크기별)
//    --stack <게이트웨이 URL> 을 주거나 BENCH_GATEWAY_URL을 설정하면 실행합니다.
//    실스택 측정에는 BENCH_API_KEY와 (v1/v2용) BENCH_ENCRYPTION_KEY(base64 32바이트)가
//    필요합니다. 게이트웨이를 메모리 폴백으로 띄운 뒤 실행하십시오. 예:
//      GATEWAY_PORT=8280 ADMIN_PASSWORD=... npm run dev:gateway   (다른 터미널)
//      BENCH_API_KEY=... BENCH_ENCRYPTION_KEY=... \
//        node scripts/bench.mjs --stack http://localhost:8280 --slug sample
//    실스택을 주지 않으면 봉투 벤치마크만 측정하고 그 사실을 출력합니다.
//
// 사용법:
//   node scripts/bench.mjs [--quick] [--json] [--sizes 1024,16384,1048576]
//   node scripts/bench.mjs --stack http://localhost:8280 \
//       [--slug sample] [--path /echo] [--concurrency 1,10,50] \
//       [--requests 300] [--modes plain,v1,v2] [--stack-sizes 1024,16384]
//
// 부하 실측만 따로 돌리려면 scripts/load-test.mjs를 쓰십시오.

import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
  webcrypto,
} from "node:crypto";
import http from "node:http";
import https from "node:https";
import { gzipSync, gunzipSync } from "node:zlib";
import { pathToFileURL } from "node:url";

const subtle = webcrypto.subtle;

// ---------------------------------------------------------------------------
// 봉투 구현 (계약: docs/contracts.md, docs/api.md)
// ---------------------------------------------------------------------------

export const V2_VERSION = 0x02;
export const V2_HEADER = "v2";
export const V1_HEADER = "aes-256-gcm"; // 호환 유지, deprecated

/** 요청 AAD: 라우트와 클라이언트(appId)에 암호문을 바인딩합니다. */
export function requestAad(slug, appId = "demo-web") {
  return Buffer.from(`sunset-gateway/v2|${slug}|${appId}`, "utf8");
}

/** 응답 AAD: 요청과 분리해 응답 바꿔치기를 막습니다. */
export function responseAad(slug, appId = "demo-web") {
  return Buffer.from(`sunset-gateway/v2-response|${slug}|${appId}`, "utf8");
}

/** v1 봉투 인코딩: {iv, tag, data} base64 JSON (호환 유지, deprecated). */
export function encodeV1(key, plaintext) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const data = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return Buffer.from(
    JSON.stringify({
      iv: iv.toString("base64"),
      tag: cipher.getAuthTag().toString("base64"),
      data: data.toString("base64"),
    }),
    "utf8",
  );
}

export function decodeV1(key, envelope) {
  const parsed = JSON.parse(envelope.toString("utf8"));
  const decipher = createDecipheriv(
    "aes-256-gcm",
    key,
    Buffer.from(parsed.iv, "base64"),
  );
  decipher.setAuthTag(Buffer.from(parsed.tag, "base64"));
  return Buffer.concat([
    decipher.update(Buffer.from(parsed.data, "base64")),
    decipher.final(),
  ]);
}

/** v2 봉투 인코딩: [0x02][nonce 12][ciphertext+tag 16] 바이너리. */
export function encodeV2(key, plaintext, aad) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  if (aad) cipher.setAAD(aad);
  const data = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return Buffer.concat([
    Buffer.from([V2_VERSION]),
    nonce,
    data,
    cipher.getAuthTag(),
  ]);
}

export function decodeV2(key, frame, aad) {
  if (frame.length < 1 + 12 + 16 || frame[0] !== V2_VERSION) {
    throw new Error("v2 프레임이 아닙니다");
  }
  const nonce = frame.subarray(1, 13);
  const tag = frame.subarray(frame.length - 16);
  const data = frame.subarray(13, frame.length - 16);
  const decipher = createDecipheriv("aes-256-gcm", key, nonce);
  if (aad) decipher.setAAD(aad);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(data), decipher.final()]);
}

// ---------------------------------------------------------------------------
// 측정 유틸
// ---------------------------------------------------------------------------

function makePayload(size) {
  // 실제 JSON 본문과 비슷하게, 항목마다 값이 다른 JSON으로 정확히 size바이트를
  // 만듭니다. 같은 문자열 반복은 gzip 수치를 비현실적으로 좋게 만들므로 피합니다.
  // 결정적 의사난수(LCG)라 실행마다 같은 페이로드가 나옵니다.
  let seed = 0x5eed1234;
  const next = () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed;
  };
  const words = [
    "sunset", "gateway", "route", "client", "session", "upstream",
    "payload", "invoice", "member", "order", "delivery", "notice",
  ];
  const items = [];
  let id = 0;
  // {"items":[...],"pad":"..."} 골격 길이를 빼고 항목을 채운 뒤,
  // 남은 바이트만 pad로 정확히 맞춥니다(패드 반복이 본문을 지배하지 않게).
  const skeleton = (list) => `{"items":[${list.join(",")}],"pad":""}`.length;
  for (;;) {
    id += 1;
    const item = JSON.stringify({
      id,
      name: `${words[next() % words.length]}-${words[next() % words.length]}-${next() % 100000}`,
      description: `${words[next() % words.length]} ${words[next() % words.length]} ${words[next() % words.length]} ${next() % 1000}`,
      tags: [words[next() % words.length], words[next() % words.length]],
      price: next() % 100000,
      quantity: next() % 50,
      enabled: next() % 2 === 0,
      updatedAt: `2026-12-${String((next() % 28) + 1).padStart(2, "0")}T${String(next() % 24).padStart(2, "0")}:00:00.000Z`,
    });
    if (skeleton([...items, item]) > size) break;
    items.push(item);
  }
  const padLength = Math.max(0, size - skeleton(items));
  const payload = `{"items":[${items.join(",")}],"pad":"${"x".repeat(padLength)}"}`;
  return Buffer.from(payload, "utf8");
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2
    ? sorted[mid]
    : (sorted[mid - 1] + sorted[mid]) / 2;
}

/** fn을 iterations회 돌려 회당 중앙값(ms)을 반환합니다. 워밍업을 먼저 합니다. */
async function measure(fn, iterations) {
  const warmup = Math.min(10, Math.max(1, Math.floor(iterations / 10)));
  for (let i = 0; i < warmup; i += 1) await fn();
  const samples = [];
  // 큰 본문은 회당 표본을, 작은 본문은 묶음 표본을 써서 타이머 해상도를 확보합니다.
  const batch = iterations >= 200 ? 20 : 1;
  const rounds = Math.max(3, Math.floor(iterations / batch));
  for (let r = 0; r < rounds; r += 1) {
    const start = process.hrtime.bigint();
    for (let i = 0; i < batch; i += 1) await fn();
    const elapsedNs = Number(process.hrtime.bigint() - start);
    samples.push(elapsedNs / 1e6 / batch);
  }
  return median(samples);
}

function iterationsFor(size, quick) {
  if (size >= 1024 * 1024) return quick ? 20 : 60;
  if (size >= 256 * 1024) return quick ? 40 : 120;
  if (size >= 16 * 1024) return quick ? 200 : 600;
  return quick ? 500 : 2000;
}

function fmtMs(ms) {
  if (ms < 0.01) return `${(ms * 1000).toFixed(1)}µs`;
  if (ms < 1) return `${(ms * 1000).toFixed(0)}µs`;
  return `${ms.toFixed(2)}ms`;
}

function fmtSize(bytes) {
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(0)}MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(0)}KB`;
  return `${bytes}B`;
}

function pct(part, whole) {
  return `${(((part - whole) / whole) * 100).toFixed(1)}%`;
}

// ---------------------------------------------------------------------------
// 1~4. 봉투·알고리즘·키 캐시·압축 벤치마크
// ---------------------------------------------------------------------------

export async function runEnvelopeBench({ sizes, quick }) {
  const key = randomBytes(32);
  const aad = requestAad("sample", "demo-web");
  const results = { envelope: [], algorithms: [], keyCache: {}, gzip: [] };

  for (const size of sizes) {
    const payload = makePayload(size);
    const iterations = iterationsFor(size, quick);
    const v1 = encodeV1(key, payload);
    const v2 = encodeV2(key, payload, aad);
    // 왕복 검증: 측정 전에 두 형식 모두 원문으로 돌아오는지 확인합니다.
    if (!decodeV1(key, v1).equals(payload)) throw new Error("v1 왕복 실패");
    if (!decodeV2(key, v2, aad).equals(payload)) {
      throw new Error("v2 왕복 실패");
    }
    const row = {
      size,
      v1Bytes: v1.length,
      v2Bytes: v2.length,
      v1EncodeMs: await measure(() => encodeV1(key, payload), iterations),
      v1DecodeMs: await measure(() => decodeV1(key, v1), iterations),
      v2EncodeMs: await measure(() => encodeV2(key, payload, aad), iterations),
      v2DecodeMs: await measure(() => decodeV2(key, v2, aad), iterations),
    };
    results.envelope.push(row);
  }

  // AES-256-GCM vs ChaCha20-Poly1305 (암호화+복호화 합산이 아닌 각각 측정)
  for (const size of sizes.filter((s) => s >= 16 * 1024)) {
    const payload = makePayload(size);
    const iterations = iterationsFor(size, quick);
    const row = { size };
    for (const [name, algorithm, options] of [
      ["aes-256-gcm", "aes-256-gcm", {}],
      ["chacha20-poly1305", "chacha20-poly1305", { authTagLength: 16 }],
    ]) {
      const nonce = randomBytes(12);
      const encryptOnce = () => {
        const cipher = createCipheriv(algorithm, key, nonce, options);
        return Buffer.concat([cipher.update(payload), cipher.final()]);
      };
      const cipher = createCipheriv(algorithm, key, nonce, options);
      const ciphertext = Buffer.concat([
        cipher.update(payload),
        cipher.final(),
      ]);
      const tag = cipher.getAuthTag();
      const decryptOnce = () => {
        const decipher = createDecipheriv(algorithm, key, nonce, options);
        decipher.setAuthTag(tag);
        return Buffer.concat([
          decipher.update(ciphertext),
          decipher.final(),
        ]);
      };
      row[name] = {
        encryptMs: await measure(encryptOnce, iterations),
        decryptMs: await measure(decryptOnce, iterations),
      };
    }
    results.algorithms.push(row);
  }

  // 키 캐시: 저장된 클라이언트 키를 요청마다 복호화(decryptAtRest)하고
  // WebCrypto로 importKey하는 경로 vs 캐시된 키 재사용 경로.
  {
    const masterKey = randomBytes(32);
    const clientKey = randomBytes(32);
    const stored = encodeV2(masterKey, clientKey); // 저장 형식 대역
    const payload = makePayload(1024);
    const iterations = quick ? 1000 : 4000;
    const cachedCryptoKey = await subtle.importKey(
      "raw",
      clientKey,
      { name: "AES-GCM" },
      false,
      ["encrypt", "decrypt"],
    );
    const decryptAtRest = () => decodeV2(masterKey, stored);
    results.keyCache = {
      decryptAtRestMs: await measure(decryptAtRest, iterations),
      importKeyMs: await measure(
        () =>
          subtle.importKey("raw", clientKey, { name: "AES-GCM" }, false, [
            "encrypt",
            "decrypt",
          ]),
        iterations,
      ),
      noCacheMs: await measure(async () => {
        const raw = decryptAtRest();
        const imported = await subtle.importKey(
          "raw",
          raw,
          { name: "AES-GCM" },
          false,
          ["encrypt", "decrypt"],
        );
        await subtle.encrypt(
          { name: "AES-GCM", iv: randomBytes(12) },
          imported,
          payload,
        );
      }, iterations),
      cachedRawKeyMs: await measure(
        () => encodeV2(clientKey, payload, aad),
        iterations,
      ),
      cachedCryptoKeyMs: await measure(
        () =>
          subtle.encrypt(
            { name: "AES-GCM", iv: randomBytes(12) },
            cachedCryptoKey,
            payload,
          ),
        iterations,
      ),
      payloadBytes: payload.length,
    };
  }

  // compress-then-encrypt: gzip 후 v2 암호화 vs 그대로 v2 암호화
  for (const size of sizes.filter((s) => s >= 16 * 1024)) {
    const payload = makePayload(size);
    const iterations = iterationsFor(size, quick);
    const compressed = gzipSync(payload, { level: 1 });
    const plainFrame = encodeV2(key, payload, aad);
    const gzipFrame = encodeV2(key, compressed, aad);
    if (!gunzipSync(decodeV2(key, gzipFrame, aad)).equals(payload)) {
      throw new Error("gzip+v2 왕복 실패");
    }
    results.gzip.push({
      size,
      compressedBytes: compressed.length,
      plainFrameBytes: plainFrame.length,
      gzipFrameBytes: gzipFrame.length,
      gzipEncodeMs: await measure(
        () => encodeV2(key, gzipSync(payload, { level: 1 }), aad),
        iterations,
      ),
      plainEncodeMs: await measure(
        () => encodeV2(key, payload, aad),
        iterations,
      ),
      gzipDecodeMs: await measure(
        () => gunzipSync(decodeV2(key, gzipFrame, aad)),
        iterations,
      ),
    });
  }

  return results;
}

export function printEnvelopeResults(results) {
  console.log("## 봉투 비교 (v1 base64 JSON vs v2 바이너리)");
  console.log(
    "| 본문 | v1 크기 | v2 크기 | v1 인코딩 | v1 디코딩 | v2 인코딩 | v2 디코딩 |",
  );
  console.log("| --- | --- | --- | --- | --- | --- | --- |");
  for (const row of results.envelope) {
    console.log(
      `| ${fmtSize(row.size)} | ${row.v1Bytes.toLocaleString()}B (+${pct(row.v1Bytes, row.size)}) ` +
        `| ${row.v2Bytes.toLocaleString()}B (+${pct(row.v2Bytes, row.size)}) ` +
        `| ${fmtMs(row.v1EncodeMs)} | ${fmtMs(row.v1DecodeMs)} ` +
        `| ${fmtMs(row.v2EncodeMs)} | ${fmtMs(row.v2DecodeMs)} |`,
    );
  }
  console.log("");
  console.log("## AES-256-GCM vs ChaCha20-Poly1305");
  console.log("| 본문 | AES 암호화 | AES 복호화 | ChaCha 암호화 | ChaCha 복호화 |");
  console.log("| --- | --- | --- | --- | --- |");
  for (const row of results.algorithms) {
    console.log(
      `| ${fmtSize(row.size)} | ${fmtMs(row["aes-256-gcm"].encryptMs)} ` +
        `| ${fmtMs(row["aes-256-gcm"].decryptMs)} ` +
        `| ${fmtMs(row["chacha20-poly1305"].encryptMs)} ` +
        `| ${fmtMs(row["chacha20-poly1305"].decryptMs)} |`,
    );
  }
  console.log("");
  const kc = results.keyCache;
  console.log(`## 키 캐시 (본문 ${fmtSize(kc.payloadBytes)} 암호화 기준)`);
  console.log(`- decryptAtRest 단독: ${fmtMs(kc.decryptAtRestMs)}/회`);
  console.log(`- WebCrypto importKey 단독: ${fmtMs(kc.importKeyMs)}/회`);
  console.log(
    `- 캐시 없음(decryptAtRest+importKey+암호화): ${fmtMs(kc.noCacheMs)}/회`,
  );
  console.log(`- 캐시된 raw 키(v2 인코딩): ${fmtMs(kc.cachedRawKeyMs)}/회`);
  console.log(
    `- 캐시된 CryptoKey(WebCrypto 암호화): ${fmtMs(kc.cachedCryptoKeyMs)}/회`,
  );
  console.log("");
  console.log("## compress-then-encrypt (gzip level 1 후 v2)");
  console.log(
    "| 본문 | gzip 후 | 평문 v2 프레임 | gzip v2 프레임 | gzip 인코딩 | 평문 인코딩 | gzip 디코딩 |",
  );
  console.log("| --- | --- | --- | --- | --- | --- | --- |");
  for (const row of results.gzip) {
    console.log(
      `| ${fmtSize(row.size)} | ${row.compressedBytes.toLocaleString()}B ` +
        `| ${row.plainFrameBytes.toLocaleString()}B | ${row.gzipFrameBytes.toLocaleString()}B ` +
        `| ${fmtMs(row.gzipEncodeMs)} | ${fmtMs(row.plainEncodeMs)} ` +
        `| ${fmtMs(row.gzipDecodeMs)} |`,
    );
  }
}

// ---------------------------------------------------------------------------
// 5. 실스택 부하 측정 (load-test.mjs와 공유)
// ---------------------------------------------------------------------------

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const index = Math.min(
    sorted.length - 1,
    Math.ceil((p / 100) * sorted.length) - 1,
  );
  return sorted[Math.max(0, index)];
}

function httpRequest(agent, url, { method, headers, body }) {
  return new Promise((resolve, reject) => {
    const transport = url.protocol === "https:" ? https : http;
    const request = transport.request(
      url,
      { method, headers, agent },
      (response) => {
        const chunks = [];
        response.on("data", (chunk) => chunks.push(chunk));
        response.on("end", () =>
          resolve({
            status: response.statusCode,
            headers: response.headers,
            body: Buffer.concat(chunks),
          }),
        );
      },
    );
    request.setTimeout(30000, () => request.destroy(new Error("요청 시간 초과(30초)")));
    request.on("error", reject);
    if (body) {
      request.setHeader("content-length", body.length);
      request.write(body);
    }
    request.end();
  });
}

/**
 * 게이트웨이 실스택 부하 측정.
 * mode: plain | v1 | v2. v1/v2는 encryptionKey(base64 32바이트)가 필요합니다.
 * 반환: { mode, size, concurrency, requests, errors, seconds, rps, p50, p95, p99 }
 */
export async function runLoadTest({
  baseUrl,
  slug = "sample",
  appId = "demo-web",
  path = "/echo",
  apiKey = "",
  encryptionKey = null,
  mode = "plain",
  size = 1024,
  concurrency = 10,
  requests = 300,
}) {
  const url = new URL(`/gw/${slug}${path}`, baseUrl);
  const payload = makePayload(size);
  const aad = requestAad(slug, appId);
  const agent = new (url.protocol === "https:" ? https : http).Agent({
    keepAlive: true,
    maxSockets: concurrency,
  });

  const buildRequest = () => {
    const headers = { "x-client-app": "sunset-bench" };
    if (apiKey) headers["x-api-key"] = apiKey;
    if (mode === "v1") {
      headers["content-type"] = "application/json";
      headers["x-sunset-encrypted"] = V1_HEADER;
      return { headers, body: encodeV1(encryptionKey, payload) };
    }
    if (mode === "v2") {
      headers["content-type"] = "application/vnd.sunset.encrypted";
      headers["x-sunset-encrypted"] = V2_HEADER;
      headers["x-sunset-encrypt-response"] = V2_HEADER;
      return { headers, body: encodeV2(encryptionKey, payload, aad) };
    }
    headers["content-type"] = "application/json";
    return { headers, body: payload };
  };

  // 워밍업 5회 (연결 수립·JIT 영향 제외)
  for (let i = 0; i < 5; i += 1) {
    const { headers, body } = buildRequest();
    await httpRequest(agent, url, { method: "POST", headers, body }).catch(
      () => {},
    );
  }

  const latencies = [];
  let errors = 0;
  let next = 0;
  const started = process.hrtime.bigint();
  const worker = async () => {
    while (next < requests) {
      next += 1;
      const { headers, body } = buildRequest();
      const start = process.hrtime.bigint();
      try {
        const response = await httpRequest(agent, url, {
          method: "POST",
          headers,
          body,
        });
        if (response.status >= 400) {
          errors += 1;
        } else if (
          mode === "v2" &&
          response.headers["x-sunset-encrypted"] === V2_HEADER
        ) {
          // 암호화 응답 복호화까지 포함해 측정합니다.
          decodeV2(
            encryptionKey,
            response.body,
            responseAad(slug, appId),
          );
        }
      } catch {
        errors += 1;
      }
      latencies.push(Number(process.hrtime.bigint() - start) / 1e6);
    }
  };
  await Promise.all(
    Array.from({ length: concurrency }, () => worker()),
  );
  const seconds = Number(process.hrtime.bigint() - started) / 1e9;
  agent.destroy();
  latencies.sort((a, b) => a - b);
  return {
    mode,
    size,
    concurrency,
    requests,
    errors,
    seconds,
    rps: requests / seconds,
    p50: percentile(latencies, 50),
    p95: percentile(latencies, 95),
    p99: percentile(latencies, 99),
  };
}

export function printLoadResults(rows) {
  console.log(
    "| 방식 | 본문 | 동시성 | 요청 | 오류 | 처리량(req/s) | p50 | p95 | p99 |",
  );
  console.log("| --- | --- | --- | --- | --- | --- | --- | --- | --- |");
  for (const row of rows) {
    console.log(
      `| ${row.mode} | ${fmtSize(row.size)} | ${row.concurrency} | ${row.requests} ` +
        `| ${row.errors} | ${row.rps.toFixed(1)} | ${fmtMs(row.p50)} ` +
        `| ${fmtMs(row.p95)} | ${fmtMs(row.p99)} |`,
    );
  }
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

const FLAG_OPTIONS = new Set(["quick", "json", "help"]);
const VALUE_OPTIONS = new Set([
  "sizes", "stack", "slug", "path", "modes", "concurrency", "requests",
  "stack-sizes", "url", "api-key", "encryption-key", "app-id",
]);

export function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith("--")) {
      throw new Error(`알 수 없는 인자입니다: ${token} (--help 참고)`);
    }
    const eq = token.indexOf("=");
    const name = eq >= 0 ? token.slice(2, eq) : token.slice(2);
    if (FLAG_OPTIONS.has(name)) {
      if (eq >= 0) throw new Error(`--${name} 옵션은 값을 받지 않습니다.`);
      args[name] = true;
    } else if (VALUE_OPTIONS.has(name)) {
      const value = eq >= 0 ? token.slice(eq + 1) : argv[i + 1];
      if (value === undefined || (eq < 0 && value.startsWith("--"))) {
        throw new Error(`--${name} 옵션에 값이 필요합니다.`);
      }
      if (eq < 0) i += 1;
      args[name] = value;
    } else {
      throw new Error(`알 수 없는 옵션입니다: --${name} (--help 참고)`);
    }
  }
  return args;
}

export function positiveInts(value, fallback, option) {
  const list = parseList(value, null)?.map(Number) ?? fallback;
  if (list.length === 0 || list.some((n) => !Number.isInteger(n) || n < 1)) {
    throw new Error(`--${option} 값은 1 이상의 정수 목록이어야 합니다: ${value}`);
  }
  return list;
}

export function validateModes(modes) {
  for (const mode of modes) {
    if (!["plain", "v1", "v2"].includes(mode)) {
      throw new Error(`알 수 없는 모드입니다: ${mode} (plain, v1, v2 중 하나)`);
    }
  }
  return modes;
}

function parseList(value, fallback) {
  if (!value) return fallback;
  return value
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(
      "사용법: node scripts/bench.mjs [--quick] [--json] [--sizes 1024,16384,262144,1048576]\n" +
        "        node scripts/bench.mjs --stack http://localhost:8280 [--slug sample] [--path /echo]\n" +
        "          [--modes plain,v1,v2] [--concurrency 1,10,50] [--requests 300] [--stack-sizes 1024,16384]\n" +
        "환경 변수: BENCH_GATEWAY_URL, BENCH_API_KEY, BENCH_ENCRYPTION_KEY(base64 32바이트)",
    );
    return;
  }
  const quick = Boolean(args.quick);
  const sizes = positiveInts(args.sizes, [1024, 16 * 1024, 256 * 1024, 1024 * 1024], "sizes");
  console.log(
    `# SUNSET GATEWAY 벤치마크 (Node ${process.version}, ${process.platform}/${process.arch})`,
  );
  console.log("");
  const envelope = await runEnvelopeBench({ sizes, quick });
  printEnvelopeResults(envelope);

  const stackUrl = args.stack || process.env.BENCH_GATEWAY_URL || "";
  const loadRows = [];
  if (stackUrl) {
    const apiKey = process.env.BENCH_API_KEY || args["api-key"] || "";
    const rawKey =
      process.env.BENCH_ENCRYPTION_KEY || args["encryption-key"] || "";
    const encryptionKey = rawKey ? Buffer.from(rawKey, "base64") : null;
    const modes = validateModes(parseList(args.modes, ["plain", "v1", "v2"]));
    const concurrencies = positiveInts(args.concurrency, [1, 10, 50], "concurrency");
    const stackSizes = positiveInts(args["stack-sizes"], [1024, 16384], "stack-sizes");
    const requests = positiveInts(args.requests, [300], "requests")[0];
    console.log("");
    console.log(`## 실스택 부하 (${stackUrl})`);
    for (const mode of modes) {
      if (mode !== "plain" && (!encryptionKey || encryptionKey.length !== 32)) {
        console.log(
          `- ${mode}: BENCH_ENCRYPTION_KEY(base64 32바이트)가 없어 건너뜁니다.`,
        );
        continue;
      }
      for (const size of stackSizes) {
        for (const concurrency of concurrencies) {
          loadRows.push(
            await runLoadTest({
              baseUrl: stackUrl,
              slug: args.slug || "sample",
              appId: args["app-id"] || process.env.BENCH_APP_ID || "demo-web",
              path: args.path || "/echo",
              apiKey,
              encryptionKey,
              mode,
              size,
              concurrency,
              requests,
            }),
          );
        }
      }
    }
    printLoadResults(loadRows);
  } else {
    console.log("");
    console.log(
      "실스택 부하 측정은 건너뛰었습니다. 게이트웨이를 띄운 뒤 " +
        "--stack <URL>과 BENCH_API_KEY/BENCH_ENCRYPTION_KEY를 지정해 실행하십시오. " +
        "통합 후 실측값은 docs/performance.md에 기록합니다.",
    );
  }

  if (args.json) {
    console.log("");
    console.log(JSON.stringify({ envelope, load: loadRows }, null, 2));
  }
}

const invokedDirectly =
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
