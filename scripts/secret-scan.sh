#!/usr/bin/env bash
# 저장소에 비밀값이 커밋되지 않았는지 검사합니다. CI와 로컬에서 모두 실행할 수 있습니다.
# 사용법: scripts/secret-scan.sh [검사할 디렉터리]
set -euo pipefail

ROOT="${1:-$(cd "$(dirname "$0")/.." && pwd)}"
cd "$ROOT"

# 검사 대상: git 추적 파일이 있으면 그것만, 없으면 주요 소스 디렉터리 전체.
# .env(생성 파일)와 node_modules, 빌드 산출물은 제외합니다.
list_files() {
  if git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
    git ls-files
    # 아직 추적되지 않은 새 파일도 검사합니다(.gitignore 대상은 제외).
    git ls-files --others --exclude-standard
  else
    find . -type f \
      -not -path './.git/*' -not -path '*/node_modules/*' \
      -not -path '*/.next/*' -not -path '*/dist/*' \
      -not -name '.env' -not -name '*.log' | sed 's|^\./||'
  fi
}

FILES="$(list_files | grep -v -E '(^|/)(\.env|package-lock\.json|LICENSE)$' | grep -v '^scripts/secret-scan\.sh$' || true)"
if [ -z "$FILES" ]; then
  echo "검사할 파일이 없습니다."
  exit 0
fi

fail=0
report() {
  echo "[비밀 스캔 실패] $1"
  echo "$2" | head -n 20
  fail=1
}

# 1. 개인키 블록
hits="$(printf '%s\n' "$FILES" | tr '\n' '\0' | xargs -0 grep -n -E -- '-----BEGIN [A-Z ]*PRIVATE KEY-----' 2>/dev/null || true)"
[ -n "$hits" ] && report "개인키 블록이 발견됐습니다." "$hits"

# 2. 잘 알려진 토큰 형식 (GitHub, AWS, OpenAI 계열, Slack)
hits="$(printf '%s\n' "$FILES" | tr '\n' '\0' | xargs -0 grep -n -E -- '(ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}|sk-[A-Za-z0-9_-]{20,}|xox[baprs]-[A-Za-z0-9-]{10,})' 2>/dev/null || true)"
[ -n "$hits" ] && report "토큰으로 보이는 문자열이 발견됐습니다." "$hits"

# 3. 비밀 환경 변수에 실제 값으로 보이는 리터럴 대입
#    허용: change-me, example, placeholder, ${...} 참조, process.env, 빈 값, 테스트용 표기
hits="$(printf '%s\n' "$FILES" | tr '\n' '\0' | xargs -0 grep -n -E -- '(JWT_SECRET|ADMIN_PASSWORD|POSTGRES_PASSWORD|AI_API_KEY|METRICS_TOKEN)[[:space:]]*[:=][[:space:]]*["'"'"']?[A-Za-z0-9+/=_-]{12,}|postgres(ql)?://[^:/@[:space:]"'"'"']+:[A-Za-z0-9+/=_-]{12,}@' 2>/dev/null \
  | grep -v -i -E 'change-me|example|placeholder|process\.env|\$\{|demo|test|smoke|ci-only|your-|reset-placeholder' || true)"
[ -n "$hits" ] && report "비밀 환경 변수에 실제 값으로 보이는 리터럴이 있습니다. .env나 Secret으로 옮기십시오." "$hits"

# 4. 인증서·키 파일 자체가 추적되는지
hits="$(printf '%s\n' "$FILES" | grep -E '\.(pem|key|p12|pfx|keystore)$' || true)"
[ -n "$hits" ] && report "인증서·키 파일이 저장소에 포함돼 있습니다." "$hits"

if [ "$fail" -ne 0 ]; then
  echo "비밀 스캔에 실패했습니다. 위 항목을 제거하고, 노출된 비밀값은 교체하십시오."
  exit 1
fi
echo "비밀 스캔 통과 ($(printf '%s\n' "$FILES" | wc -l | tr -d ' ')개 파일 검사)"
