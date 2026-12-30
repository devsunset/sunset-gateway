#!/usr/bin/env bash
# 실스택 스모크 테스트: 헬스 -> 관리자 로그인 -> 라우트/클라이언트 생성 ->
# API 키 발급 -> 세션 발급 -> 게이트웨이 데모 호출 -> 로그 확인 -> 정리
#
# 사용법:
#   ADMIN_PASSWORD=... scripts/smoke-test.sh
# 환경 변수:
#   GATEWAY_URL   게이트웨이 주소 (기본 http://localhost:8280)
#   CONSOLE_URL   콘솔 주소 (기본 http://localhost:3200, 비우면 건너뜀)
#   ADMIN_USERNAME / ADMIN_PASSWORD  관리자 계정 (.env에서 자동 로드 시도)
#   SMOKE_UPSTREAM_URL  게이트웨이가 중계할 샘플 주소
#                       (compose 안에서는 http://sample:8081, 로컬 실행이면 http://localhost:8281)
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
GATEWAY_URL="${GATEWAY_URL:-http://localhost:8280}"
CONSOLE_URL="${CONSOLE_URL:-http://localhost:3200}"
SMOKE_UPSTREAM_URL="${SMOKE_UPSTREAM_URL:-http://sample:8081}"

# .env에서 관리자 계정을 읽습니다(이미 환경 변수로 준 값이 우선).
if [ -f "$ROOT/.env" ]; then
  while IFS='=' read -r key value; do
    case "$key" in
      ADMIN_USERNAME) ADMIN_USERNAME="${ADMIN_USERNAME:-$value}" ;;
      ADMIN_PASSWORD) ADMIN_PASSWORD="${ADMIN_PASSWORD:-$value}" ;;
    esac
  done < "$ROOT/.env"
fi
ADMIN_USERNAME="${ADMIN_USERNAME:-admin}"
if [ -z "${ADMIN_PASSWORD:-}" ]; then
  echo "ADMIN_PASSWORD가 필요합니다. full-setup으로 .env를 만들거나 환경 변수로 지정하십시오." >&2
  exit 1
fi
command -v curl >/dev/null || { echo "curl이 필요합니다." >&2; exit 1; }
command -v python3 >/dev/null || { echo "python3이 필요합니다(JSON 파싱용)." >&2; exit 1; }

step() { echo "[스모크] $*"; }
fail() { echo "[스모크 실패] $*" >&2; exit 1; }

# JSON에서 키를 재귀 탐색해 첫 값을 출력합니다.
json_get() {
  python3 -c '
import json, sys
key = sys.argv[1]
data = json.load(sys.stdin)
def walk(node):
    if isinstance(node, dict):
        if key in node and node[key] not in (None, ""):
            return node[key]
        for value in node.values():
            found = walk(value)
            if found not in (None, ""):
                return found
    elif isinstance(node, list):
        for value in node:
            found = walk(value)
            if found not in (None, ""):
                return found
    return None
result = walk(data)
print("" if result is None else result)
' "$1"
}

wait_url() {
  local url="$1" name="$2" tries="${3:-60}"
  for _ in $(seq 1 "$tries"); do
    if curl -fsS -o /dev/null --max-time 5 "$url" 2>/dev/null; then
      step "$name 응답 확인: $url"
      return 0
    fi
    sleep 2
  done
  fail "$name가 응답하지 않습니다: $url"
}

# 1. 헬스 체크
wait_url "$GATEWAY_URL/health" "게이트웨이 헬스"
wait_url "$GATEWAY_URL/ready" "게이트웨이 준비 상태"
if [ -n "$CONSOLE_URL" ]; then
  wait_url "$CONSOLE_URL/login" "콘솔 로그인 화면"
fi

# 2. 관리자 로그인
step "관리자 로그인 ($ADMIN_USERNAME)"
login_body="$(SMOKE_USER="$ADMIN_USERNAME" SMOKE_PASS="$ADMIN_PASSWORD" python3 -c '
import json, os
print(json.dumps({"username": os.environ["SMOKE_USER"], "password": os.environ["SMOKE_PASS"]}))
')"
login_response="$(curl -fsS --max-time 10 -X POST "$GATEWAY_URL/api/auth/login" \
  -H 'Content-Type: application/json' -d "$login_body")" \
  || fail "관리자 로그인 요청이 실패했습니다."
TOKEN="$(printf '%s' "$login_response" | json_get token)"
[ -n "$TOKEN" ] || fail "로그인 응답에 토큰이 없습니다: $login_response"
AUTH=(-H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json')
step "로그인 성공, 토큰 발급 확인"

# 첫 로그인 비밀번호 변경이 강제되면 임시로 바꿨다가 원래 비밀번호로 되돌립니다.
# (변경 전에는 관리자 API가 403으로 막히는 것이 정상 동작입니다.)
MUST_CHANGE="$(printf '%s' "$login_response" | json_get mustChangePassword)"
if [ "$MUST_CHANGE" = "True" ] || [ "$MUST_CHANGE" = "true" ]; then
  step "첫 로그인 비밀번호 변경 강제 확인, 임시 변경 후 원래 비밀번호로 복원"
  SMOKE_TMP_PASS="${ADMIN_PASSWORD}-smoke1"
  change_body="$(SMOKE_CUR="$ADMIN_PASSWORD" SMOKE_NEW="$SMOKE_TMP_PASS" python3 -c '
import json, os
print(json.dumps({"currentPassword": os.environ["SMOKE_CUR"], "newPassword": os.environ["SMOKE_NEW"]}))
')"
  curl -fsS --max-time 10 -X POST "${AUTH[@]}" "$GATEWAY_URL/api/auth/change-password" -d "$change_body" >/dev/null \
    || fail "첫 로그인 비밀번호 변경이 실패했습니다."
  restore_body="$(SMOKE_CUR="$SMOKE_TMP_PASS" SMOKE_NEW="$ADMIN_PASSWORD" python3 -c '
import json, os
print(json.dumps({"currentPassword": os.environ["SMOKE_CUR"], "newPassword": os.environ["SMOKE_NEW"]}))
')"
  curl -fsS --max-time 10 -X POST "${AUTH[@]}" "$GATEWAY_URL/api/auth/change-password" -d "$restore_body" >/dev/null \
    || fail "비밀번호 복원이 실패했습니다."
fi

# 3. 대시보드 요약
curl -fsS --max-time 10 "${AUTH[@]}" "$GATEWAY_URL/api/dashboard/summary" >/dev/null \
  || fail "대시보드 요약 조회가 실패했습니다."
step "대시보드 요약 조회 확인"

# 4. 스모크 전용 라우트와 클라이언트 생성
suffix="$(date +%s)"
slug="smoke-$suffix"
route_body="$(SMOKE_SLUG="$slug" SMOKE_UPSTREAM="$SMOKE_UPSTREAM_URL" python3 -c '
import json, os
print(json.dumps({
    "slug": os.environ["SMOKE_SLUG"],
    "name": "스모크 테스트 라우트",
    "description": "scripts/smoke-test.sh가 만들고 지우는 임시 라우트",
    "upstreamUrl": os.environ["SMOKE_UPSTREAM"],
    "upstreamPath": "",
    "methods": ["GET", "POST"],
    "authRequired": True,
    "sessionRequired": False,
    "requireEncryption": False,
    "rateLimitPerMinute": 600,
    "timeoutMs": 10000,
    "retryCount": 0,
    "stripPrefix": True,
    "enabled": True,
    "tags": ["smoke"],
    "headers": {},
    "healthPath": "/health",
}))
')"
route_response="$(curl -fsS --max-time 10 -X POST "${AUTH[@]}" \
  "$GATEWAY_URL/api/routes" -d "$route_body")" || fail "라우트 생성이 실패했습니다."
ROUTE_ID="$(printf '%s' "$route_response" | json_get id)"
[ -n "$ROUTE_ID" ] || fail "라우트 생성 응답에 id가 없습니다: $route_response"
step "라우트 생성 확인 ($slug)"

client_body="$(SMOKE_SLUG="$slug" SMOKE_SUFFIX="$suffix" python3 -c '
import json, os
print(json.dumps({
    "name": "스모크 테스트 클라이언트",
    "appId": "smoke-" + os.environ["SMOKE_SUFFIX"],
    "description": "scripts/smoke-test.sh가 만들고 지우는 임시 클라이언트",
    "enabled": True,
    "allowedRouteSlugs": [os.environ["SMOKE_SLUG"]],
    "rateLimitPerMinute": 600,
}))
')"
client_response="$(curl -fsS --max-time 10 -X POST "${AUTH[@]}" \
  "$GATEWAY_URL/api/clients" -d "$client_body")" || fail "클라이언트 생성이 실패했습니다."
CLIENT_ID="$(printf '%s' "$client_response" | json_get id)"
[ -n "$CLIENT_ID" ] || fail "클라이언트 생성 응답에 id가 없습니다: $client_response"
step "클라이언트 생성 확인"

cleanup() {
  curl -fsS --max-time 10 -X DELETE "${AUTH[@]}" \
    "$GATEWAY_URL/api/clients/$CLIENT_ID" >/dev/null 2>&1 || true
  curl -fsS --max-time 10 -X DELETE "${AUTH[@]}" \
    "$GATEWAY_URL/api/routes/$ROUTE_ID" >/dev/null 2>&1 || true
}
trap cleanup EXIT

# 5. API 키 발급
key_response="$(curl -fsS --max-time 10 -X POST "${AUTH[@]}" \
  "$GATEWAY_URL/api/clients/$CLIENT_ID/api-keys" -d '{}')" || fail "API 키 발급이 실패했습니다."
API_KEY="$(printf '%s' "$key_response" | json_get apiKey)"
[ -n "$API_KEY" ] || fail "API 키 발급 응답에 apiKey가 없습니다: $key_response"
step "API 키 발급 확인"

# 6. 세션 발급
session_response="$(curl -fsS --max-time 10 -X POST "$GATEWAY_URL/gw/_session" \
  -H "x-api-key: $API_KEY" -H 'Content-Type: application/json' -d '{}')" \
  || fail "세션 발급이 실패했습니다."
SESSION_TOKEN="$(printf '%s' "$session_response" | json_get sessionToken)"
[ -n "$SESSION_TOKEN" ] || fail "세션 응답에 sessionToken이 없습니다: $session_response"
step "세션 발급 확인"

# 7. 게이트웨이 데모 호출 (샘플 서비스 에코)
echo_response="$(curl -fsS --max-time 15 "$GATEWAY_URL/gw/$slug/echo?smoke=1" \
  -H "x-api-key: $API_KEY" \
  -H "x-session-token: $SESSION_TOKEN" \
  -H 'x-client-app: smoke-test' \
  -H 'x-client-os: ci')" || fail "게이트웨이 호출이 실패했습니다."
step "게이트웨이 호출 성공: $(printf '%s' "$echo_response" | head -c 200)"

# 8. 인증 없는 호출은 거부돼야 합니다.
status="$(curl -sS -o /dev/null -w '%{http_code}' --max-time 10 "$GATEWAY_URL/gw/$slug/echo")"
case "$status" in
  401|403) step "인증 없는 호출 거부 확인 (HTTP $status)" ;;
  *) fail "인증 없는 호출이 거부되지 않았습니다 (HTTP $status)" ;;
esac

# 9. 요청 로그 기록 확인 (비동기 기록을 감안해 잠시 재시도)
found=""
for _ in $(seq 1 10); do
  logs_response="$(curl -fsS --max-time 10 "${AUTH[@]}" \
    "$GATEWAY_URL/api/logs?q=$slug&page=1&pageSize=5" || true)"
  total="$(printf '%s' "$logs_response" | json_get total || true)"
  if [ -n "$total" ] && [ "$total" != "0" ]; then
    found="yes"
    break
  fi
  sleep 1
done
[ -n "$found" ] || fail "요청 로그에서 스모크 호출을 찾지 못했습니다."
step "요청 로그 기록 확인"

step "스모크 테스트 전체 통과"
