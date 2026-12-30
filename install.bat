@echo off
chcp 65001 >nul
setlocal EnableDelayedExpansion
rem SUNSET GATEWAY 원클릭 설치 (Windows)
rem
rem 클론 후 이 파일 하나로:
rem   Podman 확인·설치 시도(winget) -> Podman 머신 시작 -> compose 제공자 탐색
rem   -> 비밀값 생성(.env, 추적 파일은 수정하지 않음) -> 이미지 빌드 -> 기동
rem   -> 헬스 체크 대기 -> 접속 URL과 관리자 계정 안내
rem 실패하면 기존 sunset-gateway 서비스 종료, 머신 재시작, 제공자 재탐색 후
rem 자동으로 다시 시도합니다. 여러 번 실행해도 안전합니다(멱등).
rem
rem 사용법:
rem   install.bat            설치 또는 재기동
rem   install.bat --reset    기존 데이터(볼륨)와 .env를 지우고 새로 설치
rem                             (확인 프롬프트에서 기본값은 취소입니다)
rem   install.bat --yes      확인 프롬프트 없이 진행(--reset과 함께 사용)

cd /d "%~dp0"
set "COMPOSE_FILE=deploy/podman/compose.yaml"
set "ENV_FILE=.env"
set "ASSUME_YES=0"
set "RESET=0"
set "COMPOSE="

:parse_args
if "%~1"=="" goto args_done
if /i "%~1"=="--yes" set "ASSUME_YES=1"
if /i "%~1"=="-y" set "ASSUME_YES=1"
if /i "%~1"=="--reset" set "RESET=1"
if /i "%~1"=="--help" goto show_help
if /i "%~1"=="-h" goto show_help
if /i "%~1"=="--yes" goto next_arg
if /i "%~1"=="-y" goto next_arg
if /i "%~1"=="--reset" goto next_arg
echo [install] 실패: 알 수 없는 옵션입니다: %~1 (--help 참고)
exit /b 2
:next_arg
shift
goto parse_args
:args_done

call :ensure_podman
if errorlevel 1 goto fail_exit
call :ensure_compose
if errorlevel 1 goto fail_exit
call :maybe_reset
if errorlevel 1 goto fail_exit
call :ensure_env
if errorlevel 1 goto fail_exit
call :capture_old_images
call :start_stack
if errorlevel 1 goto stack_failed
call :cleanup_old_images
call :print_result
exit /b 0

:show_help
echo 사용법: install.bat [--reset] [--yes]
echo   --reset  기존 데이터와 .env를 삭제하고 새로 설치합니다(기본 취소 프롬프트).
echo   --yes    확인 프롬프트 없이 진행합니다.
exit /b 0

:stack_failed
call :show_diagnostics
echo [install] 실패: 자동 복구 후에도 기동하지 못했습니다. 위 로그를 확인하십시오.
echo [install] 데이터가 꼬인 경우 install.bat --reset 으로 새로 시작할 수 있습니다(기존 데이터 삭제).
exit /b 1

:fail_exit
exit /b 1

rem ------------------------------------------------------------------ Podman
:ensure_podman
where podman >nul 2>&1
if not errorlevel 1 goto podman_found
echo [install] Podman이 없어 winget으로 자동 설치를 시도합니다.
where winget >nul 2>&1
if errorlevel 1 goto podman_missing
winget install --id RedHat.Podman --exact --accept-source-agreements --accept-package-agreements
set "PATH=%PATH%;%ProgramFiles%\RedHat\Podman"
where podman >nul 2>&1
if errorlevel 1 goto podman_missing
:podman_found
for /f "delims=" %%V in ('podman --version 2^>nul') do echo [install] Podman 확인: %%V
podman info >nul 2>&1
if not errorlevel 1 exit /b 0
echo [install] Podman 머신을 시작합니다(처음이면 초기화에 몇 분 걸릴 수 있습니다).
podman machine init >nul 2>&1
podman machine start
if errorlevel 1 (
  echo [install] 실패: Podman 머신을 시작하지 못했습니다. podman machine start 를 직접 실행해 오류를 확인하십시오.
  exit /b 1
)
podman info >nul 2>&1
if errorlevel 1 (
  echo [install] 실패: Podman에 연결할 수 없습니다. podman info 출력을 확인하십시오.
  exit /b 1
)
exit /b 0
:podman_missing
echo [install] 실패: Podman을 자동 설치하지 못했습니다.
echo [install] https://podman.io/docs/installation 에서 설치한 뒤 새 터미널에서 다시 실행하십시오.
exit /b 1

:restart_machine
echo [install] 자동 복구: Podman 머신을 재시작합니다.
podman machine stop >nul 2>&1
podman machine start >nul 2>&1
exit /b 0

rem ---------------------------------------------------------- compose 제공자
:detect_compose
set "COMPOSE="
podman compose version >nul 2>&1
if not errorlevel 1 (
  set "COMPOSE=podman compose"
  exit /b 0
)
where podman-compose >nul 2>&1
if not errorlevel 1 (
  set "COMPOSE=podman-compose"
  exit /b 0
)
where py >nul 2>&1
if not errorlevel 1 (
  py -c "import podman_compose" >nul 2>&1
  if not errorlevel 1 (
    set "COMPOSE=py -m podman_compose"
    exit /b 0
  )
)
exit /b 1

:ensure_compose
call :detect_compose
if not errorlevel 1 (
  echo [install] compose 제공자: !COMPOSE!
  exit /b 0
)
echo [install] compose 제공자가 없어 podman-compose 자동 설치를 시도합니다.
where pip >nul 2>&1
if not errorlevel 1 pip install --user podman-compose
call :detect_compose
if not errorlevel 1 (
  echo [install] compose 제공자: !COMPOSE!
  exit /b 0
)
where py >nul 2>&1
if not errorlevel 1 py -m pip install --user podman-compose
call :detect_compose
if not errorlevel 1 (
  echo [install] compose 제공자: !COMPOSE!
  exit /b 0
)
echo [install] 실패: compose 제공자를 찾지 못했습니다.
echo [install] pip install podman-compose 를 실행하거나 Podman을 최신으로 올린 뒤 다시 실행하십시오.
exit /b 1

rem -------------------------------------------------------------------- .env
:random_secret
rem %1 = 바이트 수, 결과는 RANDOM_SECRET 변수에 담깁니다.
set "RANDOM_SECRET="
for /f "delims=" %%S in ('powershell -NoProfile -Command "$b=New-Object byte[] %1; [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($b); -join ($b ^| ForEach-Object { $_.ToString('x2') })"') do set "RANDOM_SECRET=%%S"
exit /b 0

:read_env
rem %1 = 키, 결과는 READ_ENV_VALUE 변수에 담깁니다.
set "READ_ENV_VALUE="
if not exist "%ENV_FILE%" exit /b 0
for /f "usebackq tokens=1,* delims==" %%A in ("%ENV_FILE%") do (
  if "%%A"=="%~1" set "READ_ENV_VALUE=%%B"
)
exit /b 0

:string_length
rem %1 = 문자열(16진수 비밀값), 결과는 STRING_LENGTH에 담깁니다(최대 256자까지 셉니다).
set "STRING_LENGTH=0"
set "_LEN_VALUE=%~1"
for /l %%I in (1,1,256) do (
  if not "!_LEN_VALUE!"=="" (
    set "_LEN_VALUE=!_LEN_VALUE:~1!"
    set /a STRING_LENGTH+=1
  )
)
exit /b 0

:set_env_value
rem %1 = 키, %2 = 값. 기존 키 줄을 모두 지우고 한 줄만 남깁니다(중복 방지).
set "_SET_KEY=%~1"
set "_SET_VALUE=%~2"
set "_ENV_TMP=%ENV_FILE%.tmp"
if exist "%_ENV_TMP%" del /q "%_ENV_TMP%"
findstr /v /b /c:"%_SET_KEY%=" "%ENV_FILE%" > "%_ENV_TMP%" 2>nul
rem 남은 줄이 없으면 findstr가 errorlevel 1을 내지만 임시 파일은 만들어집니다.
move /y "%_ENV_TMP%" "%ENV_FILE%" >nul
if not exist "%ENV_FILE%" exit /b 1
>>"%ENV_FILE%" echo %_SET_KEY%=%_SET_VALUE%
exit /b 0

:ensure_env
if exist "%ENV_FILE%" goto env_exists
echo [install] 비밀값을 생성해 .env를 만듭니다(이 파일은 git에 올라가지 않습니다).
call :random_secret 18
set "PG_PASSWORD=!RANDOM_SECRET!"
call :random_secret 32
set "JWT_VALUE=!RANDOM_SECRET!"
call :random_secret 12
set "ADMIN_VALUE=!RANDOM_SECRET!"
call :string_length "!PG_PASSWORD!"
if !STRING_LENGTH! LSS 36 goto secret_failed
call :string_length "!JWT_VALUE!"
if !STRING_LENGTH! LSS 64 goto secret_failed
call :string_length "!ADMIN_VALUE!"
if !STRING_LENGTH! LSS 24 goto secret_failed
goto secret_ok
:secret_failed
echo [install] 실패: 비밀값 생성에 실패했습니다. PowerShell 실행이 막혀 있는지 확인하십시오.
exit /b 1
:secret_ok
> "%ENV_FILE%" echo # SUNSET GATEWAY 로컬 설정 - install이 생성했습니다. 비밀값을 공유·커밋하지 마십시오.
>>"%ENV_FILE%" echo POSTGRES_DB=sunset_gateway
>>"%ENV_FILE%" echo POSTGRES_USER=sunset
>>"%ENV_FILE%" echo POSTGRES_PASSWORD=!PG_PASSWORD!
>>"%ENV_FILE%" echo DATABASE_URL=postgresql://sunset:!PG_PASSWORD!@localhost:55432/sunset_gateway
>>"%ENV_FILE%" echo REDIS_URL=redis://localhost:56379
>>"%ENV_FILE%" echo JWT_SECRET=!JWT_VALUE!
>>"%ENV_FILE%" echo ADMIN_USERNAME=admin
>>"%ENV_FILE%" echo ADMIN_PASSWORD=!ADMIN_VALUE!
>>"%ENV_FILE%" echo SEED_DEMO=true
>>"%ENV_FILE%" echo SAMPLE_SERVICE_URL=http://localhost:8281
>>"%ENV_FILE%" echo CONSOLE_PORT=3200
>>"%ENV_FILE%" echo CLIENT_TEST_PORT=3201
>>"%ENV_FILE%" echo GATEWAY_PORT=8280
>>"%ENV_FILE%" echo SAMPLE_PORT=8281
>>"%ENV_FILE%" echo NGINX_HOST_PORT=8088
>>"%ENV_FILE%" echo POSTGRES_HOST_PORT=55432
>>"%ENV_FILE%" echo REDIS_HOST_PORT=56379
>>"%ENV_FILE%" echo GATEWAY_INTERNAL_URL=http://localhost:8280
>>"%ENV_FILE%" echo CORS_ORIGINS=
>>"%ENV_FILE%" echo TRUST_PROXY=false
>>"%ENV_FILE%" echo BODY_LIMIT_BYTES=104857600
>>"%ENV_FILE%" echo OTEL_EXPORTER_OTLP_ENDPOINT=
>>"%ENV_FILE%" echo AI_BASE_URL=
>>"%ENV_FILE%" echo AI_API_KEY=
>>"%ENV_FILE%" echo AI_MODEL=
>>"%ENV_FILE%" echo UPLOAD_DIR=./data/uploads
exit /b 0
:env_exists
echo [install] 기존 .env를 재사용합니다(비밀값과 관리자 계정 유지).
for %%K in (JWT_SECRET ADMIN_PASSWORD POSTGRES_PASSWORD DATABASE_URL) do (
  findstr /b /r /c:"%%K=.*change-me" "%ENV_FILE%" >nul 2>&1
  if not errorlevel 1 (
    echo [install] 실패: .env의 %%K가 예제 값^(change-me^)입니다.
    echo [install] 실제 무작위 값으로 바꾸거나, .env를 지우고 다시 실행해 자동 생성하십시오.
    exit /b 1
  )
)
for %%K in (JWT_SECRET ADMIN_PASSWORD POSTGRES_PASSWORD) do (
  call :read_env %%K
  if "!READ_ENV_VALUE!"=="" (
    call :random_secret 24
    call :string_length "!RANDOM_SECRET!"
    if !STRING_LENGTH! LSS 48 (
      echo [install] 실패: 비밀값 생성에 실패했습니다. PowerShell 실행이 막혀 있는지 확인하십시오.
      exit /b 1
    )
    call :set_env_value %%K "!RANDOM_SECRET!"
    if errorlevel 1 (
      echo [install] 실패: .env의 %%K를 교체하지 못했습니다.
      exit /b 1
    )
    echo [install] .env에 %%K를 새로 생성했습니다.
  )
)
rem 새 환경 변수는 없을 때만 기본값으로 보충합니다(업그레이드 시 자동 반영).
rem 키가 이미 있으면(빈 값 포함) 운영자가 정한 값으로 보고 건드리지 않습니다.
findstr /b /c:"CLIENT_TEST_PORT=" "%ENV_FILE%" >nul 2>&1 || >>"%ENV_FILE%" echo CLIENT_TEST_PORT=3201
findstr /b /c:"CORS_ORIGINS=" "%ENV_FILE%" >nul 2>&1 || >>"%ENV_FILE%" echo CORS_ORIGINS=
findstr /b /c:"TRUST_PROXY=" "%ENV_FILE%" >nul 2>&1 || >>"%ENV_FILE%" echo TRUST_PROXY=false
findstr /b /c:"BODY_LIMIT_BYTES=" "%ENV_FILE%" >nul 2>&1 || >>"%ENV_FILE%" echo BODY_LIMIT_BYTES=104857600
findstr /b /c:"OTEL_EXPORTER_OTLP_ENDPOINT=" "%ENV_FILE%" >nul 2>&1 || >>"%ENV_FILE%" echo OTEL_EXPORTER_OTLP_ENDPOINT=
exit /b 0

rem ------------------------------------------------------------------ 초기화
:maybe_reset
if not "%RESET%"=="1" exit /b 0
if "%ASSUME_YES%"=="1" goto do_reset
echo 기존 SUNSET GATEWAY 데이터(데이터베이스·Redis·업로드 볼륨)와 .env를 모두 삭제합니다.
set "ANSWER="
set /p "ANSWER=계속하시겠습니까? [y/N] "
if /i "!ANSWER!"=="y" goto do_reset
if /i "!ANSWER!"=="yes" goto do_reset
echo [install] 실패: 초기화를 취소했습니다. 데이터는 그대로입니다.
exit /b 1
:do_reset
echo [install] 기존 스택과 볼륨을 삭제합니다.
if not exist "%ENV_FILE%" >"%ENV_FILE%" echo POSTGRES_PASSWORD=reset-placeholder
%COMPOSE% -f "%COMPOSE_FILE%" --env-file "%ENV_FILE%" down -v --remove-orphans >nul 2>&1
if errorlevel 1 echo [install] 주의: 기존 스택 종료에 실패했습니다. 볼륨이 남아 있으면 비밀번호 불일치가 날 수 있습니다.
del /q "%ENV_FILE%"
exit /b 0

rem ---------------------------------------------------------------- 헬스 체크
:http_ok
powershell -NoProfile -Command "try { $r = Invoke-WebRequest -UseBasicParsing -TimeoutSec 5 -Uri '%~1'; if ($r.StatusCode -ge 200 -and $r.StatusCode -lt 400) { exit 0 } else { exit 1 } } catch { exit 1 }" >nul 2>&1
exit /b %errorlevel%

:wait_healthy
call :read_env GATEWAY_PORT
set "GW_PORT=!READ_ENV_VALUE!"
if "!GW_PORT!"=="" set "GW_PORT=8280"
call :read_env CONSOLE_PORT
set "CS_PORT=!READ_ENV_VALUE!"
if "!CS_PORT!"=="" set "CS_PORT=3200"
call :read_env CLIENT_TEST_PORT
set "CT_PORT=!READ_ENV_VALUE!"
if "!CT_PORT!"=="" set "CT_PORT=3201"
call :read_env NGINX_HOST_PORT
set "NX_PORT=!READ_ENV_VALUE!"
if "!NX_PORT!"=="" set "NX_PORT=8088"
call :read_env SAMPLE_PORT
set "SM_PORT=!READ_ENV_VALUE!"
if "!SM_PORT!"=="" set "SM_PORT=8281"
echo [install] 서비스가 응답할 때까지 기다립니다(최대 4분).
set /a WAITED=0
:wait_loop
call :http_ok "http://localhost:!GW_PORT!/ready"
if errorlevel 1 goto wait_more
call :http_ok "http://localhost:!CS_PORT!/login"
if errorlevel 1 goto wait_more
call :http_ok "http://localhost:!CT_PORT!/"
if errorlevel 1 goto wait_more
call :http_ok "http://localhost:!SM_PORT!/health"
if errorlevel 1 goto wait_more
call :http_ok "http://localhost:!NX_PORT!/health"
if errorlevel 1 goto wait_more
echo [install] 게이트웨이·콘솔·클라이언트 테스트·샘플·nginx 모두 응답합니다.
exit /b 0
:wait_more
if !WAITED! GEQ 240 exit /b 1
ping -n 4 127.0.0.1 >nul
set /a WAITED+=3
goto wait_loop

:show_diagnostics
echo [install] 주의: 현재 스택 상태와 최근 로그입니다.
%COMPOSE% -f "%COMPOSE_FILE%" --env-file "%ENV_FILE%" ps
%COMPOSE% -f "%COMPOSE_FILE%" --env-file "%ENV_FILE%" logs --tail=80
exit /b 0

rem ------------------------------------------------------------- 옛 이미지 정리
rem 재실행 재빌드로 밀려난 이 프로젝트의 옛 이미지만 정리합니다.
rem 다른 프로젝트 이미지는 건드리지 않으며, 정리 실패는 설치를 막지 않습니다.
:capture_old_images
set "OLD_IMAGE_IDS="
for /f "delims=" %%I in ('podman images --filter "reference=sunset-gateway/*" --format "{{.ID}}" 2^>nul') do (
  set "OLD_IMAGE_IDS=!OLD_IMAGE_IDS! %%I"
)
exit /b 0

:cleanup_old_images
set /a REMOVED=0
for %%I in (!OLD_IMAGE_IDS!) do (
  set "STILL_TAGGED=0"
  for /f "delims=" %%C in ('podman images --filter "reference=sunset-gateway/*" --format "{{.ID}}" 2^>nul') do (
    if "%%C"=="%%I" set "STILL_TAGGED=1"
  )
  set "IN_USE=0"
  for /f "delims=" %%U in ('podman ps -a --format "{{.ImageID}}" 2^>nul') do (
    echo %%U | findstr /c:"%%I" >nul && set "IN_USE=1"
  )
  if "!STILL_TAGGED!"=="0" if "!IN_USE!"=="0" (
    podman rmi %%I >nul 2>&1
    if errorlevel 1 (
      echo [install] 주의: 옛 이미지 %%I 정리에 실패했습니다^(설치는 정상 완료^).
    ) else (
      echo [install] 옛 이미지 정리: %%I
      set /a REMOVED+=1
    )
  )
)
for /f "delims=" %%P in ('podman image prune --force --filter "label=org.sunset.project=sunset-gateway" 2^>nul') do (
  echo [install] 라벨 dangling 이미지 정리: %%P
  set /a REMOVED+=1
)
if !REMOVED! EQU 0 echo [install] 정리할 옛 이미지가 없습니다.
exit /b 0

rem ---------------------------------------------------------------- 기동·복구
:start_stack
set /a ATTEMPT=1
:start_loop
echo [install] 이미지 빌드와 기동을 시도합니다(!ATTEMPT!/3). 처음에는 몇 분 걸릴 수 있습니다.
%COMPOSE% -f "%COMPOSE_FILE%" --env-file "%ENV_FILE%" up -d --build
if errorlevel 1 goto start_failed
call :wait_healthy
if not errorlevel 1 exit /b 0
:start_failed
echo [install] 주의: 기동 또는 헬스 체크에 실패했습니다. 자동 복구를 진행합니다.
call :show_diagnostics
%COMPOSE% -f "%COMPOSE_FILE%" --env-file "%ENV_FILE%" down --remove-orphans >nul 2>&1
if !ATTEMPT! GEQ 2 call :restart_machine
call :ensure_compose
if errorlevel 1 exit /b 1
set /a ATTEMPT+=1
if !ATTEMPT! LEQ 3 goto start_loop
exit /b 1

:print_result
call :read_env CONSOLE_PORT
set "CS_PORT=!READ_ENV_VALUE!"
if "!CS_PORT!"=="" set "CS_PORT=3200"
call :read_env CLIENT_TEST_PORT
set "CT_PORT=!READ_ENV_VALUE!"
if "!CT_PORT!"=="" set "CT_PORT=3201"
call :read_env GATEWAY_PORT
set "GW_PORT=!READ_ENV_VALUE!"
if "!GW_PORT!"=="" set "GW_PORT=8280"
call :read_env SAMPLE_PORT
set "SM_PORT=!READ_ENV_VALUE!"
if "!SM_PORT!"=="" set "SM_PORT=8281"
call :read_env NGINX_HOST_PORT
set "NX_PORT=!READ_ENV_VALUE!"
if "!NX_PORT!"=="" set "NX_PORT=8088"
call :read_env ADMIN_USERNAME
set "ADMIN_USER=!READ_ENV_VALUE!"
if "!ADMIN_USER!"=="" set "ADMIN_USER=admin"
call :read_env ADMIN_PASSWORD
set "ADMIN_PASS=!READ_ENV_VALUE!"
echo.
echo ================================================================
echo SUNSET GATEWAY가 실행 중입니다.
echo.
echo   관리 콘솔         http://localhost:!CS_PORT!
echo   클라이언트 테스트 http://localhost:!CT_PORT!
echo   nginx 경유        http://localhost:!NX_PORT!
echo   게이트웨이        http://localhost:!GW_PORT!/health
echo   샘플 서비스       http://localhost:!SM_PORT!/health
echo.
echo   관리자 아이디     !ADMIN_USER!
echo   관리자 비밀번호   !ADMIN_PASS!
echo   (첫 로그인 후 비밀번호 변경이 강제됩니다. 이 값은 .env에도 있습니다.)
echo.
echo   데모 흐름: 클라이언트 테스트에서 전체 시나리오 원클릭 실행
echo              -^> 콘솔 요청 로그·모니터링에서 호출 기록 확인
echo   종료:      !COMPOSE! -f %COMPOSE_FILE% --env-file %ENV_FILE% down
echo   데이터까지 삭제: install.bat --reset
echo ================================================================
exit /b 0
