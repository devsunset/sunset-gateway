#!/usr/bin/env bash
# SUNSET GATEWAY 원클릭 설치 (Linux / macOS / Windows Git Bash)
#
# 클론 후 이 스크립트 하나로:
#   Podman 확인·설치 시도 -> 머신 시작(필요 시) -> compose 제공자 탐색
#   -> 비밀값 생성(.env, 추적 파일은 수정하지 않음) -> 이미지 빌드 -> 기동
#   -> 헬스 체크 대기 -> 접속 URL과 관리자 계정 안내
# 실패하면 기존 sunset-gateway 서비스 종료, 머신 재시작, 제공자 재탐색 후
# 자동으로 다시 시도합니다. 여러 번 실행해도 안전합니다(멱등).
#
# 사용법:
#   ./install.sh            설치 또는 재기동
#   ./install.sh --reset    기존 데이터(볼륨)와 .env를 지우고 새로 설치
#                              (확인 프롬프트에서 기본값은 취소입니다)
#   ./install.sh --yes      확인 프롬프트 없이 진행(--reset과 함께 사용)
set -uo pipefail

ROOT="$(cd "$(dirname "$0")" && pwd)"
cd "$ROOT" || exit 1
COMPOSE_FILE="deploy/podman/compose.yaml"
ENV_FILE=".env"
ASSUME_YES=0
RESET=0
COMPOSE=()

for arg in "$@"; do
  case "$arg" in
    --yes|-y) ASSUME_YES=1 ;;
    --reset) RESET=1 ;;
    --help|-h)
      grep '^# ' "$0" | head -n 20 | sed 's/^# //'
      exit 0
      ;;
    *)
      echo "알 수 없는 옵션입니다: $arg (--help 참고)" >&2
      exit 2
      ;;
  esac
done

log() { echo "[install] $*"; }
warn() { echo "[install] 주의: $*" >&2; }
die() { echo "[install] 실패: $*" >&2; exit 1; }

random_secret() {
  # $1 = 바이트 수. 영숫자만 남겨 URL·셸에서 안전하게 씁니다.
  if command -v openssl >/dev/null 2>&1; then
    openssl rand -hex "$1"
  else
    head -c "$1" /dev/urandom | od -An -tx1 | tr -d ' \n'
  fi
}

read_env() {
  # .env에서 키 값을 읽습니다(없으면 빈 문자열).
  # Windows에서 만든 .env의 CRLF와 따옴표로 감싼 값도 정리합니다.
  [ -f "$ENV_FILE" ] || return 0
  local value
  value="$(sed -n "s/^$1=//p" "$ENV_FILE" | tail -n 1 | tr -d '\r')"
  case "$value" in
    \"*\") value="${value#\"}"; value="${value%\"}" ;;
    \'*\') value="${value#\'}"; value="${value%\'}" ;;
  esac
  printf '%s' "$value"
}

# .env의 키를 한 줄로 교체합니다(중복 키를 남기지 않습니다).
set_env_value() {
  local key="$1" value="$2" tmp
  tmp="$(mktemp "./.env.tmp.XXXXXX")" || return 1
  grep -v "^$key=" "$ENV_FILE" > "$tmp" || true
  printf '%s=%s\n' "$key" "$value" >> "$tmp"
  chmod 600 "$tmp" 2>/dev/null || true
  mv "$tmp" "$ENV_FILE"
}

# ---------------------------------------------------------------- Podman 확인
install_podman() {
  log "Podman이 없어 자동 설치를 시도합니다."
  case "$(uname -s)" in
    Darwin)
      if command -v brew >/dev/null 2>&1; then
        brew install podman && return 0
      fi
      ;;
    MINGW*|MSYS*|CYGWIN*)
      if command -v winget >/dev/null 2>&1; then
        winget install --id RedHat.Podman --exact --accept-source-agreements --accept-package-agreements && return 0
      fi
      ;;
    Linux)
      if command -v dnf >/dev/null 2>&1; then
        sudo dnf install -y podman && return 0
      elif command -v apt-get >/dev/null 2>&1; then
        sudo apt-get update && sudo apt-get install -y podman && return 0
      elif command -v pacman >/dev/null 2>&1; then
        sudo pacman -Sy --noconfirm podman && return 0
      fi
      ;;
  esac
  return 1
}

ensure_podman() {
  if ! command -v podman >/dev/null 2>&1; then
    install_podman || die "Podman을 자동 설치하지 못했습니다. https://podman.io/docs/installation 에서 설치한 뒤 다시 실행하십시오."
    hash -r 2>/dev/null || true
    command -v podman >/dev/null 2>&1 || die "Podman을 설치했지만 이 터미널의 PATH에 아직 없습니다. 새 터미널을 열어 다시 실행하십시오."
  fi
  log "Podman 확인: $(podman --version 2>/dev/null || echo '버전 확인 불가')"

  # macOS/Windows에서는 Podman 머신이 떠 있어야 합니다.
  case "$(uname -s)" in
    Darwin|MINGW*|MSYS*|CYGWIN*)
      if ! podman info >/dev/null 2>&1; then
        log "Podman 머신을 시작합니다(처음이면 초기화에 몇 분 걸릴 수 있습니다)."
        podman machine init >/dev/null 2>&1 || true
        podman machine start || die "Podman 머신을 시작하지 못했습니다. 'podman machine start'를 직접 실행해 오류를 확인하십시오."
      fi
      ;;
  esac
  podman info >/dev/null 2>&1 || die "Podman에 연결할 수 없습니다. 'podman info' 출력을 확인하십시오."
}

restart_machine() {
  case "$(uname -s)" in
    Darwin|MINGW*|MSYS*|CYGWIN*)
      log "자동 복구: Podman 머신을 재시작합니다."
      podman machine stop >/dev/null 2>&1 || true
      podman machine start >/dev/null 2>&1 || warn "머신 재시작에 실패했습니다."
      ;;
  esac
}

# ------------------------------------------------------- compose 제공자 탐색
detect_compose() {
  COMPOSE=()
  if podman compose version >/dev/null 2>&1; then
    COMPOSE=(podman compose)
    return 0
  fi
  if command -v podman-compose >/dev/null 2>&1; then
    COMPOSE=(podman-compose)
    return 0
  fi
  # PATH에 없는 사용자 설치 위치도 확인합니다.
  if [ -x "$HOME/.local/bin/podman-compose" ]; then
    COMPOSE=("$HOME/.local/bin/podman-compose")
    return 0
  fi
  if command -v python3 >/dev/null 2>&1 && python3 -c 'import podman_compose' >/dev/null 2>&1; then
    COMPOSE=(python3 -m podman_compose)
    return 0
  fi
  return 1
}

ensure_compose() {
  if detect_compose; then
    log "compose 제공자: ${COMPOSE[*]}"
    return 0
  fi
  log "compose 제공자가 없어 podman-compose 자동 설치를 시도합니다."
  local pip=""
  command -v pip3 >/dev/null 2>&1 && pip="pip3"
  [ -z "$pip" ] && command -v pip >/dev/null 2>&1 && pip="pip"
  if [ -n "$pip" ]; then
    "$pip" install --user podman-compose || "$pip" install podman-compose || true
  fi
  if ! detect_compose && command -v brew >/dev/null 2>&1; then
    brew install podman-compose || true
  fi
  if detect_compose; then
    log "compose 제공자: ${COMPOSE[*]}"
    return 0
  fi
  die "compose 제공자를 찾지 못했습니다. 'pip install podman-compose' 또는 Podman 4.7 이상(podman compose 내장)을 설치한 뒤 다시 실행하십시오."
}

compose() {
  "${COMPOSE[@]}" -f "$COMPOSE_FILE" --env-file "$ENV_FILE" "$@"
}

# ------------------------------------------------------------------- .env 생성
ensure_env() {
  if [ -f "$ENV_FILE" ]; then
    log "기존 .env를 재사용합니다(비밀값과 관리자 계정 유지)."
    chmod 600 "$ENV_FILE" 2>/dev/null || true
    # 예제 파일의 change-me 비밀값으로는 기동하지 않습니다(알려진 값으로 열리는 사고 방지).
    local key value
    for key in JWT_SECRET ADMIN_PASSWORD POSTGRES_PASSWORD DATABASE_URL; do
      value="$(read_env "$key")"
      case "$value" in
        *change-me*)
          die ".env의 $key가 예제 값(change-me)입니다. 실제 무작위 값으로 바꾸거나, .env를 지우고 다시 실행해 자동 생성하십시오."
          ;;
      esac
    done
    # 빠진 필수 키만 보충합니다. 기존 값은 건드리지 않습니다.
    for key in JWT_SECRET ADMIN_PASSWORD POSTGRES_PASSWORD; do
      if [ -z "$(read_env "$key")" ]; then
        set_env_value "$key" "$(random_secret 24)"
        log ".env에 $key를 새로 생성했습니다."
      fi
    done
    # 새 환경 변수는 없을 때만 기본값으로 보충합니다(업그레이드 시 자동 반영).
    # 키가 이미 있으면(빈 값 포함) 운영자가 정한 값으로 보고 건드리지 않습니다.
    local pair
    for pair in "CLIENT_TEST_PORT=3201" "CORS_ORIGINS=" "TRUST_PROXY=false" \
                "BODY_LIMIT_BYTES=104857600" "OTEL_EXPORTER_OTLP_ENDPOINT="; do
      key="${pair%%=*}"
      if ! grep -q "^$key=" "$ENV_FILE"; then
        echo "$pair" >> "$ENV_FILE"
        log ".env에 $key 기본값을 추가했습니다."
      fi
    done
    return 0
  fi

  log "비밀값을 생성해 .env를 만듭니다(이 파일은 git에 올라가지 않습니다)."
  local postgres_password jwt_secret admin_password
  postgres_password="$(random_secret 18)"
  jwt_secret="$(random_secret 32)"
  admin_password="$(random_secret 12)"
  if [ "${#postgres_password}" -lt 32 ] || [ "${#jwt_secret}" -lt 64 ] || [ "${#admin_password}" -lt 24 ]; then
    die "비밀값 생성에 실패했습니다. openssl이 있는지 확인하십시오."
  fi
  cat > "$ENV_FILE" <<EOF
# SUNSET GATEWAY 로컬 설정 - install이 생성했습니다. 비밀값을 공유·커밋하지 마십시오.
POSTGRES_DB=sunset_gateway
POSTGRES_USER=sunset
POSTGRES_PASSWORD=$postgres_password
DATABASE_URL=postgresql://sunset:$postgres_password@localhost:55432/sunset_gateway
REDIS_URL=redis://localhost:56379
JWT_SECRET=$jwt_secret
ADMIN_USERNAME=admin
ADMIN_PASSWORD=$admin_password
SEED_DEMO=true
SAMPLE_SERVICE_URL=http://localhost:8281
CONSOLE_PORT=3200
CLIENT_TEST_PORT=3201
GATEWAY_PORT=8280
SAMPLE_PORT=8281
NGINX_HOST_PORT=8088
POSTGRES_HOST_PORT=55432
REDIS_HOST_PORT=56379
GATEWAY_INTERNAL_URL=http://localhost:8280
CORS_ORIGINS=
TRUST_PROXY=false
BODY_LIMIT_BYTES=104857600
OTEL_EXPORTER_OTLP_ENDPOINT=
AI_BASE_URL=
AI_API_KEY=
AI_MODEL=
UPLOAD_DIR=./data/uploads
EOF
  chmod 600 "$ENV_FILE" 2>/dev/null || true
}

# ------------------------------------------------------------------- 초기화
maybe_reset() {
  [ "$RESET" -eq 1 ] || return 0
  if [ "$ASSUME_YES" -ne 1 ]; then
    echo "기존 SUNSET GATEWAY 데이터(데이터베이스·Redis·업로드 볼륨)와 .env를 모두 삭제합니다."
    printf "계속하시겠습니까? [y/N] "
    local answer=""
    read -r answer || answer=""
    case "$answer" in
      y|Y|yes|YES) ;;
      *) die "초기화를 취소했습니다. 데이터는 그대로입니다." ;;
    esac
  fi
  log "기존 스택과 볼륨을 삭제합니다."
  if [ ! -f "$ENV_FILE" ]; then
    # compose 정의가 .env를 요구하므로 임시 파일을 만들어 볼륨까지 지웁니다.
    printf 'POSTGRES_PASSWORD=reset-placeholder\n' > "$ENV_FILE"
  fi
  compose down -v --remove-orphans >/dev/null 2>&1 || warn "기존 스택 종료에 실패했습니다. 볼륨이 남아 있으면 다음 기동에서 비밀번호 불일치가 날 수 있습니다."
  rm -f "$ENV_FILE"
}

# ---------------------------------------------------------------- 헬스 체크
http_ok() {
  if command -v curl >/dev/null 2>&1; then
    curl -fsS -o /dev/null --max-time 5 "$1" 2>/dev/null
  elif command -v wget >/dev/null 2>&1; then
    wget -q -O /dev/null -T 5 "$1" 2>/dev/null
  else
    # curl/wget이 없는 최소 환경용 폴백: bash /dev/tcp로 상태 줄만 확인합니다.
    local url="$1" hostport path port status
    hostport="${url#http://}"; path="/${hostport#*/}"; hostport="${hostport%%/*}"
    port="${hostport##*:}"
    (
      exec 3<>"/dev/tcp/127.0.0.1/$port" || exit 1
      printf 'GET %s HTTP/1.0\r\nHost: localhost\r\n\r\n' "$path" >&3
      IFS= read -r status <&3 || exit 1
      case "$status" in *" 200 "*|*" 3"*) exit 0 ;; *) exit 1 ;; esac
    ) 2>/dev/null
  fi
}

wait_healthy() {
  local gateway_port console_port client_test_port nginx_port sample_port
  gateway_port="$(read_env GATEWAY_PORT)"; gateway_port="${gateway_port:-8280}"
  console_port="$(read_env CONSOLE_PORT)"; console_port="${console_port:-3200}"
  client_test_port="$(read_env CLIENT_TEST_PORT)"; client_test_port="${client_test_port:-3201}"
  nginx_port="$(read_env NGINX_HOST_PORT)"; nginx_port="${nginx_port:-8088}"
  sample_port="$(read_env SAMPLE_PORT)"; sample_port="${sample_port:-8281}"

  log "서비스가 응답할 때까지 기다립니다(최대 4분)."
  local waited=0
  while [ "$waited" -lt 240 ]; do
    if http_ok "http://localhost:$gateway_port/ready" \
       && http_ok "http://localhost:$console_port/login" \
       && http_ok "http://localhost:$client_test_port/" \
       && http_ok "http://localhost:$sample_port/health" \
       && http_ok "http://localhost:$nginx_port/health"; then
      log "게이트웨이·콘솔·클라이언트 테스트·샘플·nginx 모두 응답합니다."
      return 0
    fi
    sleep 3
    waited=$((waited + 3))
  done
  return 1
}

show_diagnostics() {
  warn "현재 스택 상태와 최근 로그입니다."
  compose ps || true
  compose logs --tail=80 || true
}

# ------------------------------------------------------- 옛 이미지 정리
# 재실행할 때마다 재빌드로 밀려난 이 프로젝트의 옛 이미지가 쌓이지 않게,
# 기동 성공 후 sunset-gateway 이미지 중 교체된 구버전과 라벨이 붙은
# dangling 이미지만 정리합니다. 다른 프로젝트 이미지는 건드리지 않으며,
# 정리 실패는 설치 실패로 이어지지 않습니다.
OLD_IMAGE_IDS=()
capture_old_images() {
  OLD_IMAGE_IDS=()
  local id
  while IFS= read -r id; do
    [ -n "$id" ] && OLD_IMAGE_IDS+=("$id")
  done < <(podman images --filter 'reference=sunset-gateway/*' \
    --format '{{.ID}}' 2>/dev/null | sort -u || true)
}

cleanup_old_images() {
  local removed=0 id in_use
  in_use="$(podman ps -a --format '{{.ImageID}}' 2>/dev/null || true)"
  for id in "${OLD_IMAGE_IDS[@]}"; do
    # 지금 태그가 가리키는 이미지거나 컨테이너가 쓰는 이미지는 남깁니다.
    if grep -qx "$id" <<<"$(podman images --filter 'reference=sunset-gateway/*' --format '{{.ID}}' 2>/dev/null)"; then
      continue
    fi
    if grep -q "$id" <<<"$in_use"; then continue; fi
    if podman rmi "$id" >/dev/null 2>&1; then
      log "옛 이미지 정리: $id"
      removed=$((removed + 1))
    else
      warn "옛 이미지 $id 정리에 실패했습니다(설치는 정상 완료)."
    fi
  done
  # 라벨이 붙은 dangling(태그 없는) 이 프로젝트 이미지만 정리합니다.
  local pruned
  pruned="$(podman image prune --force --filter 'label=org.sunset.project=sunset-gateway' 2>/dev/null || true)"
  if [ -n "$pruned" ]; then
    log "라벨 dangling 이미지 정리:"
    while IFS= read -r line; do
      [ -n "$line" ] && log "  $line"
    done <<EOF_PRUNED
$pruned
EOF_PRUNED
  fi
  if [ "$removed" -eq 0 ] && [ -z "$pruned" ]; then
    log "정리할 옛 이미지가 없습니다."
  fi
  return 0
}

# ------------------------------------------------------------------- 기동·복구
start_stack() {
  local attempt
  for attempt in 1 2 3; do
    log "이미지 빌드와 기동을 시도합니다($attempt/3). 처음에는 몇 분 걸릴 수 있습니다."
    if compose up -d --build && wait_healthy; then
      return 0
    fi
    warn "기동 또는 헬스 체크에 실패했습니다. 자동 복구를 진행합니다."
    show_diagnostics
    # 자동 복구: 기존 sunset-gateway 서비스 종료 -> 머신 재시작 -> 제공자 재탐색
    compose down --remove-orphans >/dev/null 2>&1 || true
    if [ "$attempt" -ge 2 ]; then
      restart_machine
    fi
    ensure_compose
  done
  return 1
}

print_result() {
  local console_port client_test_port gateway_port sample_port nginx_port admin_user admin_pass
  console_port="$(read_env CONSOLE_PORT)"; console_port="${console_port:-3200}"
  client_test_port="$(read_env CLIENT_TEST_PORT)"; client_test_port="${client_test_port:-3201}"
  gateway_port="$(read_env GATEWAY_PORT)"; gateway_port="${gateway_port:-8280}"
  sample_port="$(read_env SAMPLE_PORT)"; sample_port="${sample_port:-8281}"
  nginx_port="$(read_env NGINX_HOST_PORT)"; nginx_port="${nginx_port:-8088}"
  admin_user="$(read_env ADMIN_USERNAME)"; admin_user="${admin_user:-admin}"
  admin_pass="$(read_env ADMIN_PASSWORD)"

  cat <<EOF

================================================================
SUNSET GATEWAY가 실행 중입니다.

  관리 콘솔         http://localhost:$console_port
  클라이언트 테스트 http://localhost:$client_test_port
  nginx 경유        http://localhost:$nginx_port
  게이트웨이        http://localhost:$gateway_port/health
  샘플 서비스       http://localhost:$sample_port/health

  관리자 아이디     $admin_user
  관리자 비밀번호   $admin_pass
  (첫 로그인 후 비밀번호 변경이 강제됩니다. 이 값은 .env에도 있습니다.)

  데모 흐름: 클라이언트 테스트에서 전체 시나리오 원클릭 실행
             -> 콘솔 요청 로그·모니터링에서 호출 기록 확인
  종료:      ${COMPOSE[*]} -f $COMPOSE_FILE --env-file $ENV_FILE down
  데이터까지 삭제: ./install.sh --reset
================================================================
EOF
}

main() {
  ensure_podman
  ensure_compose
  maybe_reset
  ensure_env
  capture_old_images
  if start_stack; then
    cleanup_old_images || true
    print_result
  else
    show_diagnostics
    die "자동 복구 후에도 기동하지 못했습니다. 위 로그를 확인하십시오. 데이터가 꼬인 경우 ./install.sh --reset 으로 새로 시작할 수 있습니다(기존 데이터 삭제)."
  fi
}

main "$@"
