# 배포와 운영

SUNSET GATEWAY는 OCI Containerfile과 Podman을 기준으로 배포합니다.
프로세스 1개 = 컨테이너 1개이며, 로컬·단일 서버는 Podman compose나
Quadlet(systemd), 운영 클러스터는 Kubernetes 매니페스트나 Helm 차트를 씁니다.

> 로컬 개발 환경에 Podman이 없는 경우 컨테이너 기동은 CI의
> compose 실스택 스모크 테스트로 검증합니다. 이 문서의 명령은
> Podman이 있는 머신에서 실행하는 기준입니다.

## 포트

| 구성 | 컨테이너 포트 | 호스트 기본 포트 |
| --- | --- | --- |
| 관리 콘솔 | 3000 | 3200 |
| 클라이언트 테스트 | 3201 | 3201 |
| 게이트웨이 | 8080 | 8280 |
| 샘플 서비스 | 8081 | 8281 |
| nginx | 80 | 8088 |
| PostgreSQL | 5432 | 55432 |
| Redis | 6379 | 56379 |

SUNSET CMS(3000/3001)와 겹치지 않습니다. 호스트 포트는 `.env`의
`CONSOLE_PORT`, `CLIENT_TEST_PORT`, `GATEWAY_PORT`, `SAMPLE_PORT`,
`NGINX_HOST_PORT`, `POSTGRES_HOST_PORT`, `REDIS_HOST_PORT`로 바꿀 수 있습니다.
PostgreSQL·Redis 호스트 포트는 compose·Quadlet에서 루프백(127.0.0.1)에만
바인딩됩니다. 호스트 포트를 바꾸면 `NEXT_PUBLIC_*` 주소가 빌드 시점에
번들에 들어가므로 콘솔·클라이언트 테스트 이미지를 다시 빌드하십시오
(full-setup 재실행이 재빌드합니다).

## 주요 환경 변수

전체 목록과 기본값은 [.env.example](../.env.example)과
[contracts.md](contracts.md)를 참고하십시오. 운영에서 특히 챙길 값입니다.

| 변수 | 설명 |
| --- | --- |
| `JWT_SECRET` | 32자 이상 무작위 값. 잃으면 저장된 암호화 키를 복호화할 수 없습니다 |
| `SEED_DEMO` | 기본값 `false`, `true`일 때만 데모 시드(full-setup `.env`는 켜 둠). 켜진 채 데모 클라이언트만 지우면 재시작 때 다시 생깁니다 |
| `CORS_ORIGINS` | 허용 오리진 쉼표 구분. 비우면 CORS 헤더 없음 |
| `TRUST_PROXY` | nginx/Ingress 뒤에서만 `true`. compose·Quadlet 기본값은 `false`(직접 포트 공개), Kubernetes·Helm은 `true` |
| `BODY_LIMIT_BYTES` | 요청 본문 상한. nginx·Ingress 한계와 맞추십시오 |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | OTLP 트레이싱 수집 주소. 비우면 끔 |
| `DATABASE_URL` / `REDIS_URL` | 운영에서는 PostgreSQL·Redis를 반드시 연결 |
| `METRICS_TOKEN` | `/metrics` Bearer 토큰(Secret). 비우면 루프백에서만 허용 |
| `LOG_LEVEL` / `JWT_EXPIRES_IN` | 게이트웨이 로그 수준 / 관리자 토큰 수명(기본 `info` / `8h`) |
| `UPLOAD_MAX_BYTES` | 샘플 서비스 파일 1개당 최대 크기(기본 10485760) |

compose, Kubernetes ConfigMap, Helm values(`config.*`),
Quadlet 환경 파일 예제에 같은 변수가 들어 있습니다.
한 곳에서 값을 바꾸면 다른 배포 방식에도 반영하십시오.

## Podman compose (권장, 로컬·단일 서버)

### 원클릭 셋업

```bash
./full-setup.sh        # Windows: full-setup.bat
```

셋업 스크립트가 수행하는 일:

1. Podman 확인, 없으면 자동 설치 시도(winget/Homebrew/패키지 관리자)
2. macOS·Windows에서 Podman 머신 시작
3. compose 제공자 탐색(`podman compose` → `podman-compose` 자동 설치 시도)
4. 비밀값 생성해 `.env` 작성(추적 파일은 수정하지 않음, 권한 600)
5. 이미지 빌드와 스택 기동
6. 게이트웨이 준비 상태·콘솔·클라이언트 테스트·샘플·nginx 헬스 체크 대기
7. 접속 URL과 관리자 계정 안내

실패하면 기존 sunset-gateway 서비스 종료, Podman 머신 재시작,
compose 제공자 재탐색 후 자동으로 다시 시도합니다(최대 3회).
여러 번 실행해도 기존 `.env`와 데이터 볼륨을 재사용합니다.

기존 데이터를 지우고 새로 시작하려면:

```bash
./full-setup.sh --reset          # 확인 프롬프트 기본값은 취소
./full-setup.sh --reset --yes    # 비대화형
```

### 수동 실행

`.env`가 이미 있을 때 직접 compose를 쓸 수도 있습니다.

```bash
podman compose -f deploy/podman/compose.yaml --env-file .env up -d --build
podman compose -f deploy/podman/compose.yaml --env-file .env ps
podman compose -f deploy/podman/compose.yaml --env-file .env logs -f gateway
podman compose -f deploy/podman/compose.yaml --env-file .env down     # 데이터 유지
podman compose -f deploy/podman/compose.yaml --env-file .env down -v  # 데이터까지 삭제
```

`podman compose`가 없는 환경에서는 `podman-compose`로 같은 명령을 실행하십시오.

스택 구성은 `deploy/podman/compose.yaml`에 있습니다.
console, client-test, gateway, sample, nginx, PostgreSQL 17, Redis 8이
각자 컨테이너로 뜨고,
데이터는 이름 있는 볼륨(`sunset-gateway-postgres-data` 등)에 저장됩니다.
각 서비스에 헬스 체크와 `restart: unless-stopped` 정책이 걸려 있습니다.

### 이미지 직접 빌드

```bash
podman build -f deploy/container/Containerfile.gateway \
  -t sunset-gateway/gateway:latest .
podman build -f deploy/container/Containerfile.console \
  -t sunset-gateway/console:latest .
podman build -f deploy/container/Containerfile.sample-service \
  -t sunset-gateway/sample-service:latest .
podman build -f deploy/container/Containerfile.client-test \
  -t sunset-gateway/client-test:latest .
```

게이트웨이 이미지는 Go 단일 정적 바이너리(Alpine, 비root UID 10001)이고,
콘솔·클라이언트 테스트·샘플 이미지는 Node 26 Alpine 멀티스테이지 빌드로
비root(`node`) 사용자로 실행됩니다. Quadlet은 같은 이미지를
`localhost/sunset-gateway/*:latest` 이름으로 찾으므로, 위 태그로 빌드한 뒤
`podman tag sunset-gateway/gateway:latest localhost/sunset-gateway/gateway:latest`
처럼 네 이미지 모두에 `localhost/` 태그를 붙이거나 Quadlet 파일의
`Image=`를 맞추십시오.

## Quadlet (systemd 단일 서버)

systemd로 상시 운영하려면 Quadlet 단위 파일을 씁니다.

1. 이미지를 빌드합니다(위 명령). Quadlet 파일은
   `localhost/sunset-gateway/*:latest` 이미지를 참조합니다.
2. 환경 파일을 만듭니다.

   ```bash
   mkdir -p ~/.config/sunset-gateway
   cp deploy/quadlet/sunset-gateway.env.example \
      ~/.config/sunset-gateway/sunset-gateway.env
   chmod 600 ~/.config/sunset-gateway/sunset-gateway.env
   # 파일을 열어 비밀값을 실제 값으로 바꾸십시오.
   ```

3. `deploy/quadlet/sunset-gateway-nginx.container`의 nginx.conf 볼륨 경로를
   실제 저장소 위치에 맞게 수정하십시오.
   upstream 호스트명은 compose와 같은 컨테이너 이름이라 사본 수정은 필요 없습니다.

4. 단위 파일을 설치하고 시작합니다.

   ```bash
   mkdir -p ~/.config/containers/systemd
   cp deploy/quadlet/*.container deploy/quadlet/*.network \
      deploy/quadlet/*.volume ~/.config/containers/systemd/
   systemctl --user daemon-reload
   systemctl --user start sunset-gateway-nginx.service sunset-gateway-client-test.service
   systemctl --user status sunset-gateway-gateway.service
   journalctl --user -u sunset-gateway-gateway.service -f
   ```

   의존 서비스(네트워크, PostgreSQL, Redis, 샘플, 콘솔)는 단위 파일의
   `After`/`Wants`로 함께 시작됩니다. 부팅 시 자동 시작하려면
   `loginctl enable-linger $USER`를 실행하십시오.

## Kubernetes

### 매니페스트 (kustomize)

이미지를 직접 빌드해 레지스트리에 올리고 매니페스트의 이미지 이름을
맞춘 뒤 적용합니다. 기본값은 `ghcr.io/devsunset/sunset-gateway-*:latest`이며,
CI는 이미지를 빌드만 하고 레지스트리에 게시하지 않으므로
그 이름 그대로는 받아지지 않을 수 있습니다. 운영에서는 `latest` 대신
고정 태그나 다이제스트를 쓰십시오.

```bash
# 1. 네임스페이스와 비밀값 먼저 생성 (실제 값으로 교체)
kubectl apply -f deploy/kubernetes/namespace.yaml
kubectl -n sunset-gateway create secret generic sunset-gateway-secrets \
  --from-literal=JWT_SECRET='<32자 이상 무작위 값>' \
  --from-literal=ADMIN_PASSWORD='<최초 관리자 비밀번호>' \
  --from-literal=POSTGRES_PASSWORD='<PostgreSQL 비밀번호>' \
  --from-literal=DATABASE_URL='postgresql://sunset:<PostgreSQL 비밀번호>@postgres:5432/sunset_gateway' \
  --from-literal=AI_API_KEY=''

# 2. 나머지 적용
kubectl apply -k deploy/kubernetes/

# 3. 확인
kubectl -n sunset-gateway get pods,svc,ingress,hpa
```

구성: gateway(2개, HPA 2~10), console(2개), client-test(1개), nginx(2개),
sample(1개), PostgreSQL·Redis(각 1개, PVC), ConfigMap입니다.
`SEED_DEMO` 기본값은 `false`입니다. 데모 시드가 필요하면 ConfigMap에서
켜고 확인 후 끄십시오.
`deploy/kubernetes/secret.example.yaml`은 예제이므로 그대로 적용하지 마십시오.
Ingress는 기본 적용에서 빠져 있습니다. 도메인과 TLS Secret을 준비한 뒤
`deploy/kubernetes/ingress.yaml`의 호스트를 바꿔 별도로 적용하십시오.
HPA는 클러스터에 metrics-server가 있어야 동작합니다.
클라이언트 테스트 앱의 브라우저 주소(`NEXT_PUBLIC_*`)는 이미지 빌드 시점
기본값(localhost)이므로, 클러스터에서 쓰려면 빌드 인자로 다시 빌드하거나
포트 포워딩으로 여십시오.

### Helm

```bash
helm install sunset-gateway deploy/helm/sunset-gateway \
  --namespace sunset-gateway --create-namespace \
  --set secrets.jwtSecret='<32자 이상 무작위 값>' \
  --set secrets.adminPassword='<최초 관리자 비밀번호>' \
  --set secrets.postgresPassword='<PostgreSQL 비밀번호>'
```

Ingress는 기본값이 꺼져 있습니다. 도메인과 TLS Secret을 준비한 뒤
`--set ingress.enabled=true --set ingress.host=<도메인>`으로 켜십시오.
이미지 기본값은 Kubernetes 매니페스트와 같은 `ghcr.io/devsunset/*:latest`이며,
직접 빌드해 올린 이미지로 `*.image.repository`와 태그를 맞추십시오.
사설 레지스트리 인증은 `imagePullSecrets`로 지정합니다.

이미 만들어 둔 Secret을 쓰려면 `--set secrets.existingSecret=<이름>`을 지정하십시오.
외부 PostgreSQL·Redis를 쓰려면 `postgres.enabled=false`, `redis.enabled=false`와
`externalDatabaseUrl`, `externalRedisUrl`을 함께 지정합니다.
값 목록은 `deploy/helm/sunset-gateway/values.yaml`을 참고하십시오.
비밀값을 values 파일에 적어 커밋하지 마십시오.

업그레이드와 롤백:

```bash
helm upgrade sunset-gateway deploy/helm/sunset-gateway \
  --namespace sunset-gateway --reuse-values --set gateway.image.tag=<새 태그>
helm rollback sunset-gateway -n sunset-gateway
```

## nginx와 TLS

compose의 nginx는 콘솔(`/`), 관리자 API(`/api/`), 게이트웨이 호출(`/gw/`),
헬스(`/health`)를 나눠 프록시하고 보안 헤더, 업로드 용량(100MB),
타임아웃을 설정합니다. 설정은 `deploy/nginx/nginx.conf`입니다.

- gzip 압축을 켜되, 이미 압축·암호화된 응답은 다시 압축하지 않습니다.
- WebSocket 업그레이드 헤더를 콘솔과 게이트웨이 양쪽에 전달합니다.
- SSE와 게이트웨이 호출은 프록시 버퍼링을 꺼서
  스트리밍이 지연 없이 흘러갑니다.
- Kubernetes ConfigMap과 Helm 차트 안의 nginx 설정도 같은 내용입니다.
  한 곳을 고치면 세 곳을 모두 맞추십시오.
- Ingress에는 WebSocket/SSE를 위한 읽기 타임아웃과
  버퍼링 끔 어노테이션이 들어 있습니다.

TLS를 켜려면 그 파일 하단의 주석 가이드를 따라 인증서를 읽기 전용으로
마운트하고 443 서버 블록을 활성화하십시오. 인증서와 개인키는
저장소에 넣지 마십시오. Kubernetes에서는 Ingress의 TLS 설정을 씁니다.

본문·업로드 한계는 여러 곳이 함께 결정합니다.
가장 작은 값이 실제 한계입니다.

- 콘솔 설정 `upload.maxBytes`
- 환경 변수 `BODY_LIMIT_BYTES`
- nginx `client_max_body_size`
- Ingress `proxy-body-size` 어노테이션(Kubernetes)

## 운영

### 헬스 체크와 스모크 테스트

```bash
curl http://localhost:8280/health
curl http://localhost:8280/ready
bash scripts/smoke-test.sh   # 로그인 -> 라우트/클라이언트 생성 -> 호출 -> 로그 확인
```

스모크 테스트는 임시 라우트와 클라이언트를 만들고 끝나면 지웁니다.
첫 로그인 비밀번호 변경이 강제된 계정으로 실행하면 임시로 바꿨다가
원래 비밀번호로 되돌리며, 이 과정에서 강제 변경 상태는 해제됩니다.
운영 계정에서는 실행 후 비밀번호를 직접 바꾸십시오.
평문 호출, 세션 발급, v2 암호화 호출(응답 암호화 포함),
인증 없는 호출 거부, 로그 기록을 확인합니다.
CI도 compose 실스택을 띄워 같은 스크립트를 실행합니다.

성능·부하 실측은 아래 스크립트를 씁니다.
수치와 방법은 [performance.md](performance.md)를 참고하십시오.

```bash
node scripts/bench.mjs        # 암호화 봉투·알고리즘·키 캐시 벤치마크
BENCH_API_KEY=<API 키> BENCH_ENCRYPTION_KEY=<base64 32바이트> \
  node scripts/load-test.mjs --url http://localhost:8280 --slug sample
```

### 백업

백업은 세 가지를 따로 챙겨야 합니다.

1. **데이터베이스**: 라우트, 클라이언트, 사용자, 로그가 들어 있습니다.
2. **비밀값**: `.env` 또는 Kubernetes Secret.
   `JWT_SECRET`을 잃으면 저장된 암호화 키를 복호화할 수 없습니다.
3. **설정 백업 파일**: 관리자 API/콘솔에서 내보내는 운영 설정 JSON.
   환경 이전과 설정 복원에 쓰지만 키 평문은 없습니다.

PostgreSQL 백업은 compose 기준 다음과 같습니다.

```bash
podman exec sunset-gateway-postgres \
  pg_dump -U sunset sunset_gateway > backup-$(date +%F).sql
```

Kubernetes에서는 PostgreSQL 파드에서 같은 `pg_dump`를 실행하거나
관리형 데이터베이스의 스냅샷 기능을 쓰십시오.
Redis는 속도 제한·세션·GET 캐시라 백업이 필수는 아니지만,
볼륨 스냅샷을 떠 두면 세션이 유지됩니다.
샘플 서비스 업로드 볼륨은 데모 데이터이니 백업 대상이 아닙니다.

설정 백업은 콘솔 설정 화면 또는 API로 내보냅니다.

```bash
curl http://localhost:8280/api/admin/export \
  -H "Authorization: Bearer <관리자 토큰>" \
  -o sunset-gateway-backup-$(date +%F).json
```

### 복원

복원 순서는 다음과 같습니다.

1. 비밀값(`.env` 또는 Secret)을 먼저 복원합니다.
   특히 `JWT_SECRET`이 백업 당시와 같아야
   저장된 암호화 키를 복호화할 수 있습니다.
2. 데이터베이스를 복원합니다.
   빈 데이터베이스에 `psql`로 덤프를 넣고 스택을 기동합니다.

   ```bash
   podman exec -i sunset-gateway-postgres \
     psql -U sunset sunset_gateway < backup-2026-12-30.sql
   ```

3. 설정만 이전하는 경우(새 환경 등)에는 설정 백업 파일을 복원합니다.

   ```bash
   curl -X POST http://localhost:8280/api/admin/import \
     -H "Authorization: Bearer <관리자 토큰>" \
     -H 'Content-Type: application/json' \
     --data-binary @sunset-gateway-backup.json
   ```

   설정 백업에는 API 키·암호화 키 평문이 없으므로,
   복원 후 클라이언트 키를 다시 발급해 배포하십시오.
4. 헬스 체크와 스모크 테스트로 확인합니다.

   ```bash
   curl http://localhost:8280/health
   curl http://localhost:8280/ready
   bash scripts/smoke-test.sh
   ```

복원 전에는 현재 상태를 먼저 백업해 두십시오.
복원은 되돌리기 어려우니, 운영 환경에서는 점검 시간을 잡고 수행하십시오.

### 업그레이드

```bash
git pull
./full-setup.sh    # 이미지 재빌드와 재기동, 데이터와 .env는 유지
```

스키마는 애플리케이션이 기동 시 맞춥니다. 업그레이드 전에는
위 백업(데이터베이스 + 비밀값 + 설정 백업)을 먼저 뜨는 것을 권장합니다.
새 환경 변수가 추가된 버전은 `.env.example`과 이 문서의 환경 변수 표를
확인하고 `.env`에 값을 채우십시오. 비워 두면 기본값으로 동작합니다.
업그레이드 후에는 헬스 체크와 스모크 테스트로 확인하십시오.
문제가 생기면 이전 커밋으로 돌아가 같은 명령을 실행하십시오.
Kubernetes/Helm은 이미지 태그를 올려 `helm upgrade`로 진행하고,
문제가 생기면 `helm rollback`으로 되돌립니다(위 Helm 절 참고).
데이터베이스 스키마가 바뀐 버전은 롤백 전에 백업 복원 필요 여부를
릴리스 노트에서 확인하십시오.

### 로그와 모니터링

- 컨테이너 로그: `podman compose -f deploy/podman/compose.yaml --env-file .env logs -f`
- 호출 로그와 집계: 콘솔의 로그·모니터링 메뉴, 관리자 API `/api/logs`
- 로그 내보내기: `GET /api/logs/export?format=json|csv`
- 감사 로그: 누가 설정을 바꿨는지 콘솔과 `/api/audit-logs`에서 확인
- 트레이싱: `OTEL_EXPORTER_OTLP_ENDPOINT`를 설정하면
  OTLP 수집기로 트레이스를 내보냅니다.
  스팬에는 라우트·메서드·상태·업스트림·캐시 적중 여부가 들어가고
  키·토큰·본문은 들어가지 않습니다.

### 규모 확장

게이트웨이와 콘솔은 무상태라 복제본을 늘릴 수 있습니다(Kubernetes HPA 포함).
속도 제한, 세션, GET 캐시는 Redis를 공유하므로 복제본 간에 일관됩니다.
라우트에 업스트림을 여러 개 등록하면 가중 로드밸런싱으로 나눠 보냅니다.
PostgreSQL과 Redis를 외부 관리형 서비스로 분리하면 단일 서버 한계를 넘을 수 있습니다.
실제 동시 접속 한계는 `scripts/load-test.mjs`로 측정해 정하십시오.
측정 없이 수치를 약속하지 않습니다([performance.md](performance.md) 참고).
