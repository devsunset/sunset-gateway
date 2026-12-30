# 기여 방법

SUNSET GATEWAY에 기여해 주셔서 감사합니다.

## 개발 환경

Node.js 24 이상이 필요합니다. 컨테이너로 띄우려면 Podman이 필요합니다.

```bash
git clone https://github.com/devsunset/sunset-gateway.git
cd sunset-gateway
npm ci
npm run dev:gateway    # 게이트웨이 http://localhost:8280
npm run dev:console    # 콘솔 http://localhost:3200
npm run dev:sample     # 샘플 http://localhost:8281
```

전체를 컨테이너로 확인하려면 `./full-setup.sh`(Windows는 `full-setup.bat`)를
실행하십시오. 자세한 배포 방법은 [docs/deployment.md](docs/deployment.md)에 있습니다.

## 작업 규칙

- 모듈 간 계약은 [docs/contracts.md](docs/contracts.md)가 기준입니다.
  계약을 바꿔야 하면 그 문서를 먼저 고치고 이유를 남기십시오.
- 코드 패턴은 [docs/code-guide.md](docs/code-guide.md)를 따릅니다.
  한 사람이 짠 소스처럼 backend·frontend가 같은 패턴이어야 합니다.
- 오픈소스 의존성은 MIT, Apache 2.0, ISC, BSD 등 허용 목록만 씁니다.
  새 의존성을 추가하면 [docs/licenses.md](docs/licenses.md)도 갱신하십시오.
- 비밀값을 커밋하지 마십시오. `.env`는 로컬 전용입니다.
- 옛 프로젝트 명칭을 새 코드와 문서에 쓰지 마십시오.
  역사 설명은 `docs/audit.md`에만 둡니다.

## 제출 전 검사

CI와 같은 검사를 로컬에서 먼저 돌려 주십시오.

```bash
npm run typecheck
npm test
npm run build
bash scripts/secret-scan.sh
bash scripts/check-legacy.sh
node scripts/check-licenses.mjs
node --check scripts/bench.mjs
node --check scripts/load-test.mjs
bash -n full-setup.sh
for script in scripts/*.sh; do bash -n "$script"; done
```

암호화·성능 관련 변경은 벤치마크로 전후를 비교해
수치를 풀 리퀘스트에 남겨 주십시오.

```bash
node scripts/bench.mjs --quick
```

스택 전체를 띄운 상태에서는 스모크 테스트도 실행할 수 있습니다.

```bash
bash scripts/smoke-test.sh
```

## 풀 리퀘스트

- 무엇을 왜 바꿨는지, 어떻게 검증했는지 적어 주십시오.
- 화면을 바꿨다면 캡처를 첨부해 주십시오. 게스트만이 아니라
  로그인 상태에서만 보이는 내용까지 확인해 주십시오.
- 설정값을 바꾸는 기능은 값이 저장되는 것뿐 아니라
  화면·동작에 실제로 반영되는지까지 확인해 주십시오.
- 확인하지 않은 것을 완료라고 적지 마십시오.
  검증 못 한 부분과 한계는 솔직하게 남겨 주십시오.

## 라이선스

기여한 코드는 프로젝트와 같은 Apache License 2.0으로 배포됩니다.
