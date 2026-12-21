@echo off
rem voidia-desktop launcher: start chat:serve if it is not alive, then open the Electron window.
rem Keep this file ASCII + CRLF: cmd.exe parses .cmd files in the OEM code page (GBK here),
rem UTF-8 Chinese text or LF-only line endings break labels and goto.
setlocal
for %%I in ("%~dp0..") do set "ROOT_DIR=%%~fI"
if not defined VOIDIA_SYSTEM_DIR if defined PRTS_SYSTEM_DIR set "VOIDIA_SYSTEM_DIR=%PRTS_SYSTEM_DIR%"
if not defined VOIDIA_SYSTEM_DIR if exist "%ROOT_DIR%\voidia-system" set "VOIDIA_SYSTEM_DIR=%ROOT_DIR%\voidia-system"
if not defined VOIDIA_SYSTEM_DIR if exist "C:\voidia-system" (set "VOIDIA_SYSTEM_DIR=C:\voidia-system") else set "VOIDIA_SYSTEM_DIR=C:\prts-system"
if not defined VOIDIA_DATA_ROOT if defined PRTS_DATA_ROOT set "VOIDIA_DATA_ROOT=%PRTS_DATA_ROOT%"
if not defined VOIDIA_DATA_ROOT if exist "%ROOT_DIR%\voidia-data" set "VOIDIA_DATA_ROOT=%ROOT_DIR%\voidia-data"
if not defined VOIDIA_DATA_ROOT if exist "C:\voidia-data" (set "VOIDIA_DATA_ROOT=C:\voidia-data") else set "VOIDIA_DATA_ROOT=C:\prts-data"
if not defined VOIDIA_WORKSPACE if defined PRTS_WORKSPACE set "VOIDIA_WORKSPACE=%PRTS_WORKSPACE%"
if not defined VOIDIA_WORKSPACE if exist "%ROOT_DIR%\voidia-workspace" set "VOIDIA_WORKSPACE=%ROOT_DIR%\voidia-workspace"
if not defined VOIDIA_WORKSPACE if exist "C:\voidia-workspace" (set "VOIDIA_WORKSPACE=C:\voidia-workspace") else set "VOIDIA_WORKSPACE=C:\prts-workspace"
rem Typed config is optional and JSON: prefer an explicit valid file, else <dataRoot>\voidia.config.json, else prts.config.json.
if defined VOIDIA_CONFIG_PATH if not exist "%VOIDIA_CONFIG_PATH%" set "VOIDIA_CONFIG_PATH="
if not defined VOIDIA_CONFIG_PATH if defined PRTS_CONFIG_PATH if exist "%PRTS_CONFIG_PATH%" set "VOIDIA_CONFIG_PATH=%PRTS_CONFIG_PATH%"
if not defined VOIDIA_CONFIG if defined VOIDIA_CONFIG_PATH set "VOIDIA_CONFIG=%VOIDIA_CONFIG_PATH%"
if not defined VOIDIA_CONFIG if defined PRTS_CONFIG if exist "%PRTS_CONFIG%" set "VOIDIA_CONFIG=%PRTS_CONFIG%"
if defined VOIDIA_CONFIG if not exist "%VOIDIA_CONFIG%" set "VOIDIA_CONFIG="
if not defined VOIDIA_CONFIG if exist "%VOIDIA_DATA_ROOT%\voidia.config.json" set "VOIDIA_CONFIG=%VOIDIA_DATA_ROOT%\voidia.config.json"
if not defined VOIDIA_CONFIG if exist "%VOIDIA_DATA_ROOT%\prts.config.json" set "VOIDIA_CONFIG=%VOIDIA_DATA_ROOT%\prts.config.json"
set "VOIDIA_CONFIG_PATH=%VOIDIA_CONFIG%"
if not defined VOIDIA_SANDBOX_BACKEND if defined PRTS_SANDBOX_BACKEND set "VOIDIA_SANDBOX_BACKEND=%PRTS_SANDBOX_BACKEND%"
if not defined VOIDIA_SANDBOX_BACKEND set "VOIDIA_SANDBOX_BACKEND=appcontainer"
if not defined VOIDIA_NET_ALLOW if defined PRTS_NET_ALLOW set "VOIDIA_NET_ALLOW=%PRTS_NET_ALLOW%"
if not defined VOIDIA_NET_ALLOW set "VOIDIA_NET_ALLOW=api.firecrawl.dev,export.arxiv.org,api.crossref.org"
if not defined VOIDIA_PRICE_INPUT_PER_M if defined PRTS_PRICE_INPUT_PER_M set "VOIDIA_PRICE_INPUT_PER_M=%PRTS_PRICE_INPUT_PER_M%"
if not defined VOIDIA_PRICE_INPUT_PER_M set "VOIDIA_PRICE_INPUT_PER_M=0.28"
if not defined VOIDIA_PRICE_OUTPUT_PER_M if defined PRTS_PRICE_OUTPUT_PER_M set "VOIDIA_PRICE_OUTPUT_PER_M=%PRTS_PRICE_OUTPUT_PER_M%"
if not defined VOIDIA_PRICE_OUTPUT_PER_M set "VOIDIA_PRICE_OUTPUT_PER_M=0.42"
if not defined VOIDIA_PRICE_CACHE_READ_PER_M if defined PRTS_PRICE_CACHE_READ_PER_M set "VOIDIA_PRICE_CACHE_READ_PER_M=%PRTS_PRICE_CACHE_READ_PER_M%"
if not defined VOIDIA_PRICE_CACHE_READ_PER_M set "VOIDIA_PRICE_CACHE_READ_PER_M=0.028"
if not defined VOIDIA_PRICE_CACHE_WRITE_PER_M if defined PRTS_PRICE_CACHE_WRITE_PER_M set "VOIDIA_PRICE_CACHE_WRITE_PER_M=%PRTS_PRICE_CACHE_WRITE_PER_M%"
if not defined VOIDIA_PRICE_CACHE_WRITE_PER_M set "VOIDIA_PRICE_CACHE_WRITE_PER_M=0.28"
if not defined VOIDIA_PRICE_CONSOLIDATION_INPUT_PER_M if defined PRTS_PRICE_CONSOLIDATION_INPUT_PER_M set "VOIDIA_PRICE_CONSOLIDATION_INPUT_PER_M=%PRTS_PRICE_CONSOLIDATION_INPUT_PER_M%"
if not defined VOIDIA_PRICE_CONSOLIDATION_INPUT_PER_M set "VOIDIA_PRICE_CONSOLIDATION_INPUT_PER_M=0"
if not defined VOIDIA_PRICE_CONSOLIDATION_OUTPUT_PER_M if defined PRTS_PRICE_CONSOLIDATION_OUTPUT_PER_M set "VOIDIA_PRICE_CONSOLIDATION_OUTPUT_PER_M=%PRTS_PRICE_CONSOLIDATION_OUTPUT_PER_M%"
if not defined VOIDIA_PRICE_CONSOLIDATION_OUTPUT_PER_M set "VOIDIA_PRICE_CONSOLIDATION_OUTPUT_PER_M=0"
if not defined VOIDIA_COST_CAP_USD if defined PRTS_COST_CAP_USD set "VOIDIA_COST_CAP_USD=%PRTS_COST_CAP_USD%"
if not defined VOIDIA_COST_CAP_USD set "VOIDIA_COST_CAP_USD=10"
if not defined VOIDIA_COST_SINCE if defined PRTS_COST_SINCE set "VOIDIA_COST_SINCE=%PRTS_COST_SINCE%"
if not defined VOIDIA_COST_SINCE set "VOIDIA_COST_SINCE=2026-11-24T00:00:00+08:00"
rem Some hosts (IDE terminals) export ELECTRON_RUN_AS_NODE, which turns electron into plain node.
set "ELECTRON_RUN_AS_NODE="
rem Use the Windows timeout.exe explicitly; Git for Windows puts GNU timeout on PATH.
set "WAIT=%SystemRoot%\System32\timeout.exe"
cd /d "%~dp0"

if exist "out\main\index.js" if exist "out\preload\index.js" if exist "out\renderer\index.html" goto check_serve
echo [voidia-desktop] Building desktop for first use...
call npm run build
if errorlevel 1 (
  echo [voidia-desktop] Build failed. Check npm install and the build output above.
  pause
  exit /b 1
)

:check_serve
node serve-alive.cjs
if not errorlevel 1 goto launch

echo [voidia-desktop] chat:serve is not running, starting supervised runtime in a new window...
start "voidia-serve" cmd /k "cd /d %VOIDIA_SYSTEM_DIR% && npm run chat:supervised"
set /a tries=0

:wait_serve
"%WAIT%" /t 1 /nobreak >nul
node serve-alive.cjs
if not errorlevel 1 goto launch
set /a tries+=1
if %tries% lss 30 goto wait_serve
echo [voidia-desktop] serve did not come up in 30s; opening the UI anyway (it keeps retrying).

:launch
call node_modules\.bin\electron.cmd . %*
if errorlevel 1 (
  echo [voidia-desktop] electron exited with code %errorlevel%
  pause
)
