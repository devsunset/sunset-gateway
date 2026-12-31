@echo off
setlocal EnableDelayedExpansion
rem SUNSET GATEWAY one-click installer (Windows)
rem
rem ASCII-only file with CRLF line endings on purpose: cmd.exe misparses
rem batch files that contain non-ASCII text with LF endings.
rem
rem After cloning, this single file:
rem   checks/installs Podman (winget) -> starts the Podman machine
rem   -> finds a compose provider -> generates secrets (.env only,
rem   tracked files are never modified) -> builds images -> starts
rem   -> waits for health checks -> prints URLs and the admin account.
rem On failure it stops the existing sunset-gateway stack, restarts the
rem machine, re-detects the compose provider, and retries automatically.
rem Safe to run repeatedly (idempotent).
rem
rem Usage:
rem   install.bat            install or restart
rem   install.bat --reset    delete existing data (volumes) and .env,
rem                          then install fresh (prompt defaults to cancel)
rem   install.bat --yes      skip the confirmation prompt (use with --reset)

cd /d "%~dp0"
set "COMPOSE_FILE=deploy/podman/compose.yaml"
set "ENV_FILE=.env"
set "ASSUME_YES=0"
set "RESET=0"
set "COMPOSE="
set "SECRET_ERROR_FILE=%TEMP%\sunset-gateway-secret-error.txt"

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
echo [install] ERROR: unknown option: %~1 (see --help)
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
echo Usage: install.bat [--reset] [--yes]
echo   --reset  Delete existing data and .env, then install fresh.
echo            The confirmation prompt defaults to cancel.
echo   --yes    Skip the confirmation prompt.
exit /b 0

:stack_failed
call :show_diagnostics
echo [install] ERROR: the stack did not start even after automatic recovery. Check the logs above.
echo [install] If the data is corrupted, run install.bat --reset to start over (deletes existing data).
exit /b 1

:fail_exit
exit /b 1

rem ------------------------------------------------------------------ Podman
:ensure_podman
where podman >nul 2>&1
if not errorlevel 1 goto podman_found
echo [install] Podman not found. Trying automatic install with winget.
where winget >nul 2>&1
if errorlevel 1 goto podman_missing
winget install --id RedHat.Podman --exact --accept-source-agreements --accept-package-agreements
set "PATH=%PATH%;%ProgramFiles%\RedHat\Podman"
where podman >nul 2>&1
if errorlevel 1 goto podman_missing
:podman_found
for /f "delims=" %%V in ('podman --version 2^>nul') do echo [install] Podman found: %%V
podman info >nul 2>&1
if not errorlevel 1 exit /b 0
echo [install] Starting the Podman machine (first run may take a few minutes to initialize).
podman machine init >nul 2>&1
podman machine start
if errorlevel 1 (
  echo [install] ERROR: could not start the Podman machine. Run "podman machine start" manually to see the error.
  exit /b 1
)
podman info >nul 2>&1
if errorlevel 1 (
  echo [install] ERROR: cannot connect to Podman. Check the output of "podman info".
  exit /b 1
)
exit /b 0
:podman_missing
echo [install] ERROR: could not install Podman automatically.
echo [install] Install it from https://podman.io/docs/installation, then rerun in a new terminal.
exit /b 1

:restart_machine
echo [install] Automatic recovery: restarting the Podman machine.
podman machine stop >nul 2>&1
podman machine start >nul 2>&1
exit /b 0

rem ---------------------------------------------------------- compose provider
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
  echo [install] compose provider: !COMPOSE!
  exit /b 0
)
echo [install] No compose provider found. Trying to install podman-compose automatically.
where pip >nul 2>&1
if not errorlevel 1 pip install --user podman-compose
call :detect_compose
if not errorlevel 1 (
  echo [install] compose provider: !COMPOSE!
  exit /b 0
)
where py >nul 2>&1
if not errorlevel 1 py -m pip install --user podman-compose
call :detect_compose
if not errorlevel 1 (
  echo [install] compose provider: !COMPOSE!
  exit /b 0
)
echo [install] ERROR: no compose provider found.
echo [install] Run "pip install podman-compose" or update Podman, then rerun.
exit /b 1

rem -------------------------------------------------------------------- .env
:random_secret
rem %1 = number of bytes. Result is stored in RANDOM_SECRET.
rem PowerShell stderr goes to a file so failures can be shown as-is.
set "RANDOM_SECRET="
if exist "%SECRET_ERROR_FILE%" del /q "%SECRET_ERROR_FILE%" >nul 2>&1
for /f "delims=" %%S in ('powershell -NoProfile -ExecutionPolicy Bypass -Command "$b = New-Object byte[] %1; $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create(); $rng.GetBytes($b); $rng.Dispose(); [System.BitConverter]::ToString($b).Replace('-','').ToLower()" 2^>"%SECRET_ERROR_FILE%"') do set "RANDOM_SECRET=%%S"
exit /b 0

:secret_failed
echo [install] ERROR: failed to generate a secret with PowerShell.
if exist "%SECRET_ERROR_FILE%" (
  echo [install] PowerShell error output:
  type "%SECRET_ERROR_FILE%"
)
echo [install] Check that powershell.exe runs in this terminal: powershell -NoProfile -Command "1+1"
exit /b 1

:read_env
rem %1 = key. Result is stored in READ_ENV_VALUE.
set "READ_ENV_VALUE="
if not exist "%ENV_FILE%" exit /b 0
for /f "usebackq tokens=1,* delims==" %%A in ("%ENV_FILE%") do (
  if "%%A"=="%~1" set "READ_ENV_VALUE=%%B"
)
exit /b 0

:string_length
rem %1 = string (hex secret). Result is stored in STRING_LENGTH (max 256).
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
rem %1 = key, %2 = value. Removes existing lines for the key, keeps one line.
set "_SET_KEY=%~1"
set "_SET_VALUE=%~2"
set "_ENV_TMP=%ENV_FILE%.tmp"
if exist "%_ENV_TMP%" del /q "%_ENV_TMP%"
findstr /v /b /c:"%_SET_KEY%=" "%ENV_FILE%" > "%_ENV_TMP%" 2>nul
rem findstr exits with errorlevel 1 when no lines remain, but the temp file exists.
move /y "%_ENV_TMP%" "%ENV_FILE%" >nul
if not exist "%ENV_FILE%" exit /b 1
>>"%ENV_FILE%" echo %_SET_KEY%=%_SET_VALUE%
exit /b 0

:ensure_env
if exist "%ENV_FILE%" goto env_exists
echo [install] Generating secrets and creating .env (this file is not committed to git).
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
> "%ENV_FILE%" echo # SUNSET GATEWAY local settings - generated by install. Do not share or commit secrets.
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
echo [install] Reusing existing .env (secrets and admin account are kept).
for %%K in (JWT_SECRET ADMIN_PASSWORD POSTGRES_PASSWORD DATABASE_URL) do (
  findstr /b /r /c:"%%K=.*change-me" "%ENV_FILE%" >nul 2>&1
  if not errorlevel 1 (
    echo [install] ERROR: %%K in .env is still the example value ^(change-me^).
    echo [install] Replace it with a real random value, or delete .env and rerun to generate one.
    exit /b 1
  )
)
for %%K in (JWT_SECRET ADMIN_PASSWORD POSTGRES_PASSWORD) do (
  call :read_env %%K
  if "!READ_ENV_VALUE!"=="" (
    call :random_secret 24
    call :string_length "!RANDOM_SECRET!"
    if !STRING_LENGTH! LSS 48 goto secret_failed
    call :set_env_value %%K "!RANDOM_SECRET!"
    if errorlevel 1 (
      echo [install] ERROR: could not update %%K in .env.
      exit /b 1
    )
    echo [install] Generated a new %%K in .env.
  )
)
rem New variables are backfilled with defaults only when missing (upgrade path).
rem Existing keys (including empty values) are treated as operator settings.
findstr /b /c:"CLIENT_TEST_PORT=" "%ENV_FILE%" >nul 2>&1 || >>"%ENV_FILE%" echo CLIENT_TEST_PORT=3201
findstr /b /c:"CORS_ORIGINS=" "%ENV_FILE%" >nul 2>&1 || >>"%ENV_FILE%" echo CORS_ORIGINS=
findstr /b /c:"TRUST_PROXY=" "%ENV_FILE%" >nul 2>&1 || >>"%ENV_FILE%" echo TRUST_PROXY=false
findstr /b /c:"BODY_LIMIT_BYTES=" "%ENV_FILE%" >nul 2>&1 || >>"%ENV_FILE%" echo BODY_LIMIT_BYTES=104857600
findstr /b /c:"OTEL_EXPORTER_OTLP_ENDPOINT=" "%ENV_FILE%" >nul 2>&1 || >>"%ENV_FILE%" echo OTEL_EXPORTER_OTLP_ENDPOINT=
exit /b 0

rem ------------------------------------------------------------------- reset
:maybe_reset
if not "%RESET%"=="1" exit /b 0
if "%ASSUME_YES%"=="1" goto do_reset
echo This deletes all SUNSET GATEWAY data (database, Redis, upload volumes) and .env.
set "ANSWER="
set /p "ANSWER=Continue? [y/N] "
if /i "!ANSWER!"=="y" goto do_reset
if /i "!ANSWER!"=="yes" goto do_reset
echo [install] ERROR: reset cancelled. Your data is unchanged.
exit /b 1
:do_reset
echo [install] Removing the existing stack and volumes.
if not exist "%ENV_FILE%" >"%ENV_FILE%" echo POSTGRES_PASSWORD=reset-placeholder
%COMPOSE% -f "%COMPOSE_FILE%" --env-file "%ENV_FILE%" down -v --remove-orphans >nul 2>&1
if errorlevel 1 echo [install] WARNING: stopping the existing stack failed. Leftover volumes may cause password mismatches.
del /q "%ENV_FILE%"
exit /b 0

rem ------------------------------------------------------------ health checks
:http_ok
powershell -NoProfile -ExecutionPolicy Bypass -Command "try { $r = Invoke-WebRequest -UseBasicParsing -TimeoutSec 5 -Uri '%~1'; if ($r.StatusCode -ge 200 -and $r.StatusCode -lt 400) { exit 0 } else { exit 1 } } catch { exit 1 }" >nul 2>&1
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
echo [install] Waiting for services to respond (up to 4 minutes).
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
echo [install] Gateway, console, client test, sample and nginx are all responding.
exit /b 0
:wait_more
if !WAITED! GEQ 240 exit /b 1
ping -n 4 127.0.0.1 >nul
set /a WAITED+=3
goto wait_loop

:show_diagnostics
echo [install] Current stack status and recent logs:
%COMPOSE% -f "%COMPOSE_FILE%" --env-file "%ENV_FILE%" ps
%COMPOSE% -f "%COMPOSE_FILE%" --env-file "%ENV_FILE%" logs --tail=80
exit /b 0

rem --------------------------------------------------------- old image cleanup
rem Removes only this project's old images left behind by rebuilds.
rem Other projects' images are never touched, and cleanup failures
rem do not fail the install.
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
      echo [install] WARNING: could not remove old image %%I ^(install itself succeeded^).
    ) else (
      echo [install] Removed old image: %%I
      set /a REMOVED+=1
    )
  )
)
for /f "delims=" %%P in ('podman image prune --force --filter "label=org.sunset.project=sunset-gateway" 2^>nul') do (
  echo [install] Pruned dangling labeled image: %%P
  set /a REMOVED+=1
)
if !REMOVED! EQU 0 echo [install] No old images to clean up.
exit /b 0

rem ------------------------------------------------------------- start/recover
:start_stack
set /a ATTEMPT=1
:start_loop
echo [install] Building images and starting the stack (!ATTEMPT!/3). First run may take a few minutes.
%COMPOSE% -f "%COMPOSE_FILE%" --env-file "%ENV_FILE%" up -d --build
if errorlevel 1 goto start_failed
call :wait_healthy
if not errorlevel 1 exit /b 0
:start_failed
echo [install] WARNING: start or health check failed. Running automatic recovery.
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
echo SUNSET GATEWAY is running.
echo.
echo   Admin console     http://localhost:!CS_PORT!
echo   Client test       http://localhost:!CT_PORT!
echo   Via nginx         http://localhost:!NX_PORT!
echo   Gateway           http://localhost:!GW_PORT!/health
echo   Sample service    http://localhost:!SM_PORT!/health
echo.
echo   Admin username    !ADMIN_USER!
echo   Admin password    !ADMIN_PASS!
echo   (Password change is forced on first login. Also stored in .env.)
echo.
echo   Demo flow: run the full scenario in the client test page,
echo              then check request logs and monitoring in the console.
echo   Stop:      !COMPOSE! -f %COMPOSE_FILE% --env-file %ENV_FILE% down
echo   Delete data too: install.bat --reset
echo ================================================================
exit /b 0
