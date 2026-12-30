#!/usr/bin/env node
// SUNSET GATEWAY 부하 실측 도구 (요청/초, p50/p95/p99)
//
// 게이트웨이를 먼저 띄우십시오. 메모리 폴백으로도 됩니다.
//   GATEWAY_PORT=8280 ADMIN_PASSWORD=<비밀번호> npm run dev:gateway
//   BENCH_API_KEY=<API 키> BENCH_ENCRYPTION_KEY=<base64 32바이트> \
//     node scripts/load-test.mjs --url http://localhost:8280 --slug sample
//
// 옵션:
//   --url <게이트웨이 URL>   기본 http://localhost:8280 (또는 BENCH_GATEWAY_URL)
//   --slug <라우트 슬러그>   기본 sample
//   --path <업스트림 경로>   기본 /echo (POST로 호출)
//   --modes plain,v1,v2     기본 plain,v1,v2 (v1/v2는 암호화 키 필요)
//   --sizes 1024,16384      본문 크기 목록
//   --concurrency 1,10,50   동시성 목록
//   --requests 300          조합당 요청 수
//   --api-key / --encryption-key  환경 변수 대신 직접 지정
//   --app-id <클라이언트 appId>   기본 demo-web (AAD 바인딩)
//   --json                  결과를 JSON으로도 출력
//
// 봉투·알고리즘 벤치마크까지 함께 보려면 scripts/bench.mjs를 쓰십시오.

import {
  parseArgs,
  positiveInts,
  printLoadResults,
  runLoadTest,
  validateModes,
} from "./bench.mjs";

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
      "사용법: node scripts/load-test.mjs [--url http://localhost:8280] [--slug sample] " +
        "[--path /echo] [--modes plain,v1,v2] [--sizes 1024,16384] " +
        "[--concurrency 1,10,50] [--requests 300] [--json]",
    );
    return;
  }
  const baseUrl =
    args.url || process.env.BENCH_GATEWAY_URL || "http://localhost:8280";
  const apiKey = process.env.BENCH_API_KEY || args["api-key"] || "";
  const rawKey =
    process.env.BENCH_ENCRYPTION_KEY || args["encryption-key"] || "";
  const encryptionKey = rawKey ? Buffer.from(rawKey, "base64") : null;
  const modes = validateModes(parseList(args.modes, ["plain", "v1", "v2"]));
  const sizes = positiveInts(args.sizes, [1024, 16384], "sizes");
  const concurrencies = positiveInts(args.concurrency, [1, 10, 50], "concurrency");
  const requests = positiveInts(args.requests, [300], "requests")[0];

  console.log(`# SUNSET GATEWAY 부하 실측 (${baseUrl})`);
  console.log("");
  const rows = [];
  for (const mode of modes) {
    if (mode !== "plain" && (!encryptionKey || encryptionKey.length !== 32)) {
      console.log(
        `- ${mode}: BENCH_ENCRYPTION_KEY(base64 32바이트)가 없어 건너뜁니다.`,
      );
      continue;
    }
    for (const size of sizes) {
      for (const concurrency of concurrencies) {
        rows.push(
          await runLoadTest({
            baseUrl,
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
  printLoadResults(rows);
  if (rows.some((row) => row.errors > 0)) {
    console.log("");
    console.log(
      "오류가 있는 조합이 있습니다. 라우트 encryptionMode, API 키, 암호화 키를 확인하십시오.",
    );
    process.exitCode = 1;
  }
  if (args.json) {
    console.log("");
    console.log(JSON.stringify(rows, null, 2));
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
