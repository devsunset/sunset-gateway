#!/usr/bin/env bash
# 옛 프로젝트 명칭이 새 코드·문서에 남아 있지 않은지 검사합니다.
# 역사 설명을 담은 docs/audit.md만 예외입니다.
set -euo pipefail

ROOT="${1:-$(cd "$(dirname "$0")/.." && pwd)}"
cd "$ROOT"
# 검사 스크립트 자체가 패턴 문자열에 걸리지 않도록 나눠 씁니다.
PATTERN='rock''fish'

if git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  FILES="$( { git ls-files; git ls-files --others --exclude-standard; } | sort -u )"
else
  FILES="$(find . -type f -not -path './.git/*' -not -path '*/node_modules/*' \
    -not -path '*/.next/*' -not -path '*/dist/*' | sed 's|^\./||')"
fi

hits="$(printf '%s\n' "$FILES" \
  | grep -v '^docs/audit\.md$' \
  | grep -v '^scripts/check-legacy\.sh$' \
  | tr '\n' '\0' | xargs -0 grep -n -i -- "$PATTERN" 2>/dev/null || true)"

if [ -n "$hits" ]; then
  echo "[잔존 검사 실패] 옛 명칭이 남아 있습니다(docs/audit.md 제외):"
  echo "$hits" | head -n 50
  exit 1
fi
echo "잔존 검사 통과 (docs/audit.md 제외)"
