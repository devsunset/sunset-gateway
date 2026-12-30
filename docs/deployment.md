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
| 게이트웨이 | 8080 | 8280 |
| 샘플 서비스 | 8081 | 8281 |
| nginx | 80 | 8088 |
| PostgreSQL | 5432 | 55432 |
| Redis | 6379 | 56379 |

SUNSET CMS(3000/3001)와 겹치지 않습니다. 호스트 포트는 `.env`의
`CONSOLE_PORT`, `GATEWAY_PORT`, `SAMPLE_PORT`, `NGINX_HOST_PORT`,
`POSTGRES_HOST_PORT`, `REDIS_HOST_PORT`로 바꿀 수 있습니다.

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
6. 게이트웨이·콘솔·nginx 헬스 체크 대기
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
podman compose -f deploy/podman/compose.yaml ps
podman compose -f deploy/podman/compose.yaml logs -f gateway
podman compose -f deploy/podman/compose.yaml down          # 데이터 유지
podman compose -f deploy/podman/compose.yaml down -v       # 데이터까지 삭제
```

`podman compose`가 없는 환경에서는 `podman-compose`로 같은 명령을 실행하십시오.

스택 구성은 `deploy/podman/compose.yaml`에 있습니다.
console, gateway, sample, nginx, PostgreSQL 17, Redis 8이 각자 컨테이너로 뜨고,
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
```

이미지는 Node 26 Alpine 멀티스테이지 빌드이고 비root(`node`) 사용자로 실행됩니다.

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

3. nginx 설정 사본을 만들고 upstream 호스트명을 Quadlet 컨테이너 이름으로 바꿉니다.
   compose에서는 `console`/`gateway`, Quadlet에서는
   `sunset-gateway-console`/`sunset-gateway-gateway`입니다.
   `deploy/quadlet/sunset-gateway-nginx.container`의 볼륨 경로도
   실제 저장소 위치에 맞게 수정하십시오.

4. 단위 파일을 설치하고 시작합니다.

   ```bash
   cp deploy/quadlet/*.container deploy/quadlet/*.network \
      deploy/quadlet/*.volume ~/.config/containers/systemd/
   systemctl --user daemon-reload
   systemctl --user start sunset-gateway-nginx.service
   systemctl --user status sunset-gateway-gateway.service
   journalctl --user -u sunset-gateway-gateway.service -f
   ```

   의존 서비스(네트워크, PostgreSQL, Redis, 샘플, 콘솔)는 단위 파일의
   `After`/`Wants`로 함께 시작됩니다. 부팅 시 자동 시작하려면
   `loginctl enable-linger $USER`를 실행하십시오.

## Kubernetes

### 매니페스트 (kustomize)

이미지를 레지스트리에 올리고 매니페스트의 이미지 이름을 맞춘 뒤 적용합니다.
기본값은 `ghcr.io/devsunset/sunset-gateway-*:latest`입니다.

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

구성: gateway(2개, HPA 2~10), console(2개), nginx(2개), sample(1개),
PostgreSQL·Redis(각 1개, PVC), ConfigMap, Ingress(TLS).
`deploy/kubernetes/secret.example.yaml`은 예제이므로 그대로 적용하지 마십시오.
Ingress 도메인(`gateway.example.com`)과 TLS Secret은 환경에 맞게 바꾸십시오.

### Helm

```bash
helm install sunset-gateway deploy/helm/sunset-gateway \
  --namespace sunset-gateway --create-namespace \
  --set secrets.jwtSecret='<32자 이상 무작위 값>' \
  --set secrets.adminPassword='<최초 관리자 비밀번호>' \
  --set secrets.postgresPassword='<PostgreSQL 비밀번호>' \
  --set ingress.host=gateway.example.com
```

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

TLS를 켜려면 그 파일 하단의 주석 가이드를 따라 인증서를 읽기 전용으로
마운트하고 443 서버 블록을 활성화하십시오. 인증서와 개인키는
저장소에 넣지 마십시오. Kubernetes에서는 Ingress의 TLS 설정을 씁니다.

업로드 한계는 세 곳이 함께 결정합니다. 가장 작은 값이 실제 한계입니다.

- 콘솔 설정 `upload.maxBytes`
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
CI도 compose 실스택을 띄워 같은 스크립트를 실행합니다.

### 백업

PostgreSQL 데이터가 핵심입니다. compose 기준:

```bash
podman exec sunset-gateway-postgres \
  pg_dump -U sunset sunset_gateway > backup-$(date +%F).sql
```

복원은 빈 데이터베이스에 `psql`로 넣습니다. Redis는 속도 제한·세션
캐시라 백업이 필수는 아니지만, 볼륨 스냅샷을 떠 두면 세션이 유지됩니다.
샘플 서비스 업로드 볼륨은 데모 데이터이니 백업 대상이 아닙니다.
`.env`(또는 Kubernetes Secret)의 비밀값은 별도로 안전하게 보관하십시오.
`JWT_SECRET`을 잃으면 저장된 암호화 키를 복호화할 수 없습니다.

### 업그레이드

```bash
git pull
./full-setup.sh    # 이미지 재빌드와 재기동, 데이터와 .env는 유지
```

스키마는 애플리케이션이 기동 시 맞춥니다. 업그레이드 전에는
위 백업을 먼저 뜨는 것을 권장합니다. 문제가 생기면 이전 커밋으로
돌아가 같은 명령을 실행하십시오.

### 로그와 모니터링

- 컨테이너 로그: `podman compose -f deploy/podman/compose.yaml logs -f`
- 호출 로그와 집계: 콘솔의 로그·모니터링 메뉴, 관리자 API `/api/logs`
- 감사 로그: 누가 설정을 바꿨는지 콘솔과 `/api/audit-logs`에서 확인

### 규모 확장

게이트웨이와 콘솔은 무상태라 복제본을 늘릴 수 있습니다(Kubernetes HPA 포함).
속도 제한과 세션은 Redis를 공유하므로 복제본 간에 일관됩니다.
PostgreSQL과 Redis를 외부 관리형 서비스로 분리하면 단일 서버 한계를 넘을 수 있습니다.
실제 동시 접속 한계는 부하 테스트로 측정해 정하십시오. 측정 없이 수치를 약속하지 않습니다.
