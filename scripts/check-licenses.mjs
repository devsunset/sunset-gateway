#!/usr/bin/env node
// 의존성 라이선스가 허용 목록(MIT/Apache/ISC/BSD 등) 안에 있는지 검사합니다.
// 상용 판매·배포에 문제가 되는 라이선스가 섞이면 실패합니다.
// 사용법: node scripts/check-licenses.mjs
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// 실행 위치와 무관하게 저장소 루트를 기준으로 검사합니다.
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const ALLOWED = new Set([
  "MIT",
  "MIT-0",
  "Apache-2.0",
  "ISC",
  "BSD-2-Clause",
  "BSD-3-Clause",
  "0BSD",
  "Unlicense",
  "CC0-1.0",
  "BlueOak-1.0.0",
  "Python-2.0",
  // 파일 단위 약한 카피레프트와 데이터 라이선스는 수정 없이 라이브러리로
  // 쓰는 한 상용 배포에 문제가 없어 허용합니다(예: lightningcss, caniuse-lite).
  "MPL-2.0",
  "CC-BY-4.0",
]);

// 이름으로 한정한 예외입니다. Next.js 이미지 최적화용 sharp의 플랫폼별
// 선택적 바이너리(libvips)가 LGPL이라, 수정 없이 동적 링크로 쓰는
// 이 패키지들에만 허용합니다. 다른 LGPL 패키지는 여전히 실패합니다.
const NAME_EXCEPTIONS = [
  { prefix: "@img/sharp-", licenseIncludes: "LGPL-3.0-or-later" },
];

// SPDX 식을 평가합니다. OR는 하나만 허용돼도 되고, AND는 전부 허용돼야 합니다.
function isAllowed(expr) {
  if (!expr || typeof expr !== "string") return false;
  const cleaned = expr.replace(/[()]/g, " ").trim();
  if (cleaned.includes(" OR ")) {
    return cleaned.split(" OR ").some((part) => isAllowed(part.trim()));
  }
  if (cleaned.includes(" AND ")) {
    return cleaned.split(" AND ").every((part) => isAllowed(part.trim()));
  }
  // "MIT*" 같은 표기와 WITH 예외 조항을 정리합니다.
  const base = cleaned.split(" WITH ")[0].replace(/\*$/, "").trim();
  return ALLOWED.has(base);
}

function licenseOf(pkg) {
  if (typeof pkg.license === "string") return pkg.license;
  if (pkg.license && typeof pkg.license.type === "string") return pkg.license.type;
  if (Array.isArray(pkg.licenses)) {
    return pkg.licenses
      .map((entry) => (typeof entry === "string" ? entry : entry.type))
      .filter(Boolean)
      .join(" OR ");
  }
  return "";
}

const found = new Map();
const foundNames = new Set();

// 1. package-lock.json 기준 (설치 여부와 무관하게 전체 의존성 확인)
const lockPath = join(root, "package-lock.json");
if (existsSync(lockPath)) {
  const lock = JSON.parse(readFileSync(lockPath, "utf8"));
  for (const [path, entry] of Object.entries(lock.packages ?? {})) {
    if (!path || !entry || entry.dev === undefined && !path.includes("node_modules")) continue;
    const name = path.split("node_modules/").pop();
    // 같은 이름의 다른 버전이 서로를 가리지 않도록 경로를 키로 씁니다.
    if (name && entry.license) { found.set(`${name} (${path})`, entry.license); foundNames.add(name); }
  }
}

// 2. node_modules 실물 기준 (lock에 라이선스가 없는 항목 보완)
const modulesDir = join(root, "node_modules");
if (existsSync(modulesDir)) {
  const visit = (dir, prefix) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
      if (entry.name.startsWith("@")) {
        visit(join(dir, entry.name), `${entry.name}/`);
        continue;
      }
      const pkgPath = join(dir, entry.name, "package.json");
      if (!existsSync(pkgPath)) continue;
      try {
        const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
        const name = pkg.name ?? `${prefix}${entry.name}`;
        if (!foundNames.has(name)) { found.set(name, licenseOf(pkg)); foundNames.add(name); }
      } catch {
        // 깨진 package.json은 건너뜁니다. 설치 단계에서 이미 드러납니다.
      }
    }
  };
  visit(modulesDir, "");
}

if (found.size === 0) {
  console.error("라이선스 검사 실패: package-lock.json에서 의존성을 찾지 못했습니다.");
  process.exit(1);
}

const violations = [];
const summary = new Map();
for (const [name, license] of [...found.entries()].sort()) {
  summary.set(license || "(없음)", (summary.get(license || "(없음)") ?? 0) + 1);
  const excepted = NAME_EXCEPTIONS.some(
    (rule) => name.startsWith(rule.prefix) && license.includes(rule.licenseIncludes),
  );
  if (!isAllowed(license) && !excepted) {
    violations.push(`${name}: ${license || "(라이선스 정보 없음)"}`);
  }
}

console.log(`라이선스 검사: 의존성 ${found.size}개`);
for (const [license, count] of [...summary.entries()].sort((a, b) => b[1] - a[1])) {
  console.log(`  ${license}: ${count}`);
}

if (violations.length > 0) {
  console.error("\n허용 목록 밖 라이선스가 있습니다:");
  for (const line of violations) console.error(`  - ${line}`);
  console.error("허용 목록은 scripts/check-licenses.mjs의 ALLOWED를 참고하십시오.");
  process.exit(1);
}
console.log("라이선스 검사 통과");
