# SUNSET 샘플 서비스 (@sunset/sample-service)

SUNSET GATEWAY를 거치는 전체 흐름을 설치 직후 바로 확인할 수 있는 샘플 업스트림 서비스입니다.
로그인, 에코, 아이템 CRUD, 파일 업로드/다운로드를 제공합니다.

데이터는 메모리(아이템·토큰·파일 메타데이터)와 업로드 디렉터리(파일 본문)에만 두는 데모입니다.
재시작하면 아이템과 토큰은 초기화되고 시드 아이템이 다시 채워집니다.
업로드된 파일은 디렉터리에 남아 있으면 기동 시 다시 목록에 등록됩니다.

## 실행

```bash
npm run dev -w @sunset/sample-service    # 개발 (tsx watch)
npm run build -w @sunset/sample-service  # 빌드
npm run start -w @sunset/sample-service  # 빌드 결과 실행
npm run test -w @sunset/sample-service   # 테스트
```

## 환경 변수

| 이름 | 기본값 | 설명 |
| --- | --- | --- |
| `SAMPLE_PORT` | `8281` | 서비스 포트 |
| `UPLOAD_DIR` | `./data/uploads` | 업로드 파일 저장 경로 |
| `UPLOAD_MAX_BYTES` | `10485760` (10MiB) | 파일 1개당 최대 크기 |

## 엔드포인트

| 메서드 | 경로 | 설명 |
| --- | --- | --- |
| GET | `/health` | 상태 확인 |
| POST | `/auth/login` | 데모 계정 `demo` / `demo1234` 로그인, 토큰 반환 |
| POST | `/auth/logout` | `Authorization: Bearer <token>` 토큰 폐기 |
| GET | `/auth/me` | 로그인 사용자 조회 |
| GET, POST | `/echo` | 받은 헤더·쿼리·본문을 그대로 반환 |
| GET | `/items?q=&category=&page=&pageSize=&sort=&order=` | 아이템 목록 (검색·필터·정렬·페이징) |
| POST | `/items` | 아이템 생성 `{name, description, category, price, stock}` |
| GET, PUT, DELETE | `/items/:id` | 아이템 단건 조회·수정·삭제 |
| POST | `/files` | 멀티파트 파일 업로드 (파일 필드, 최대 10개) |
| GET | `/files?q=&page=&pageSize=` | 파일 목록 |
| GET | `/files/:id` | 파일 메타데이터 |
| GET | `/files/:id/download` | 파일 다운로드 |
| DELETE | `/files/:id` | 파일 삭제 |

목록 응답은 `{items, total, page, pageSize}`, 오류 응답은 `{error: {code, message}}` 형식입니다.
