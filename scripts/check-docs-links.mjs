#!/usr/bin/env node
// 문서(Markdown)의 상대 링크가 실제 파일을 가리키는지 검사합니다.
// 외부 URL(http/https/mailto 등)과 문서 내 앵커(#...)는 검사하지 않습니다.
// 코드 블록·인라인 코드·HTML 주석 안의 예시 링크도 검사하지 않습니다.
// 사용법: node scripts/check-docs-links.mjs [검사할 루트 폴더]
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const args = process.argv.slice(2);
if (args.includes("--help") || args.includes("-h")) {
  console.log("사용법: node scripts/check-docs-links.mjs [검사할 루트 폴더]");
  console.log("Markdown 문서의 상대 링크 대상이 존재하는지 검사합니다.");
  process.exit(0);
}

// 실행 위치와 무관하게 저장소 루트를 기준으로 검사합니다(인자로 바꿀 수 있음).
const root = args[0]
  ? resolve(args[0])
  : join(dirname(fileURLToPath(import.meta.url)), "..");

// 빌드 산출물·로컬 캡쳐처럼 저장소 문서가 아닌 폴더는 건너뜁니다.
const SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  ".next",
  "dist",
  "out",
  "coverage",
  "playwright-report",
  "test-results",
  "captures",
  "captures-integration",
]);

function collectMarkdown(dir, found = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) collectMarkdown(join(dir, entry.name), found);
    } else if (/\.md$/i.test(entry.name)) {
      found.push(join(dir, entry.name));
    }
  }
  return found;
}

// 한 줄에서 인라인 링크/이미지와 참조 링크 정의를 뽑습니다.
const INLINE_LINK =
  /!?\[(?:[^\[\]]|\[[^\]]*\])*\]\(\s*(<[^>]+>|[^\s)]+)(?:\s+(?:"[^"]*"|'[^']*'))?\s*\)/g;
const REFERENCE_LINK = /^\s{0,3}\[[^\]]+\]:\s*(<[^>]+>|\S+)/;

function targetsInLine(line) {
  const targets = [];
  for (const match of line.matchAll(INLINE_LINK)) targets.push(match[1]);
  const reference = line.match(REFERENCE_LINK);
  if (reference) targets.push(reference[1]);
  return targets;
}

function isExternal(target) {
  return /^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith("//");
}

const documents = collectMarkdown(root).sort();
const broken = [];
let checked = 0;

for (const documentPath of documents) {
  const lines = readFileSync(documentPath, "utf8").split(/\r?\n/);
  let fence = null; // 코드 블록 울타리(``` 또는 ~~~)
  let inComment = false; // HTML 주석이 여러 줄로 이어지는 경우
  lines.forEach((rawLine, index) => {
    const fenceMatch = rawLine.match(/^\s*(```+|~~~+)/);
    if (fenceMatch) {
      if (fence === null) fence = fenceMatch[1][0];
      else if (fenceMatch[1][0] === fence) fence = null;
      return;
    }
    if (fence !== null) return;

    // HTML 주석과 인라인 코드를 지워 예시 링크를 검사 대상에서 뺍니다.
    let line = rawLine;
    if (inComment) {
      const end = line.indexOf("-->");
      if (end === -1) return;
      line = line.slice(end + 3);
      inComment = false;
    }
    line = line.replace(/<!--[\s\S]*?-->/g, "");
    const commentStart = line.indexOf("<!--");
    if (commentStart !== -1) {
      line = line.slice(0, commentStart);
      inComment = true;
    }
    line = line.replace(/`[^`]*`/g, "");

    for (const rawTarget of targetsInLine(line)) {
      const target = rawTarget.replace(/^<|>$/g, "");
      if (!target || target.startsWith("#") || isExternal(target)) continue;
      // 앵커·쿼리를 떼고 실제 경로만 확인합니다.
      const pathPart = target.split("#")[0].split("?")[0];
      if (!pathPart) continue;
      let decoded = pathPart;
      try {
        decoded = decodeURIComponent(pathPart);
      } catch {
        // 잘못 인코딩된 경로는 원문 그대로 검사합니다.
      }
      const resolved = decoded.startsWith("/")
        ? join(root, decoded)
        : resolve(dirname(documentPath), decoded);
      checked += 1;
      if (!existsSync(resolved)) {
        broken.push(
          `${relative(root, documentPath)}:${index + 1} -> ${target}`,
        );
      }
    }
  });
}

if (broken.length > 0) {
  console.error(`문서 링크 검사 실패: 깨진 상대 링크 ${broken.length}건`);
  for (const entry of broken) console.error(`  ${entry}`);
  process.exit(1);
}
console.log(
  `문서 링크 검사 통과: 문서 ${documents.length}개, 상대 링크 ${checked}건 확인`,
);
