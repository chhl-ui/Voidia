@echo off
rem voidia-desktop launcher: start chat:serve if it is not alive, then open the Electron window.
rem Keep this file ASCII + CRLF: cmd.exe parses .cmd files in the OEM code page.
setlocal
for %%I in ("%~dp0..") do set "VOIDIA_BUNDLE_ROOT=%%~fI"
if not defined VOIDIA_SYSTEM_DIR set "VOIDIA_SYSTEM_DIR=%VOIDIA_BUNDLE_ROOT%\voidia-system"
if not defined VOIDIA_DATA_ROOT set "VOIDIA_DATA_ROOT=%VOIDIA_BUNDLE_ROOT%\voidia-data"
if not defined VOIDIA_WORKSPACE set "VOIDIA_WORKSPACE=%VOIDIA_BUNDLE_ROOT%\voidia-workspace"
if defined VOIDIA_CONFIG_PATH if not exist "%VOIDIA_CONFIG_PATH%" set "VOIDIA_CONFIG_PATH="
if not defined VOIDIA_CONFIG if defined VOIDIA_CONFIG_PATH set "VOIDIA_CONFIG=%VOIDIA_CONFIG_PATH%"
if defined VOIDIA_CONFIG if not exist "%VOIDIA_CONFIG%" set "VOIDIA_CONFIG="
if not defined VOIDIA_CONFIG if exist "%VOIDIA_DATA_ROOT%\voidia.config.json" set "VOIDIA_CONFIG=%VOIDIA_DATA_ROOT%\voidia.config.json"
set "VOIDIA_CONFIG_PATH=%VOIDIA_CONFIG%"
if not defined VOIDIA_SANDBOX_BACKEND set "VOIDIA_SANDBOX_BACKEND=appcontainer"
if not defined VOIDIA_NET_ALLOW set "VOIDIA_NET_ALLOW=api.firecrawl.dev,export.arxiv.org,api.crossref.org"
if not defined VOIDIA_PRICE_INPUT_PER_M set "VOIDIA_PRICE_INPUT_PER_M=0.28"
if not defined VOIDIA_PRICE_OUTPUT_PER_M set "VOIDIA_PRICE_OUTPUT_PER_M=0.42"
if not defined VOIDIA_PRICE_CACHE_READ_PER_M set "VOIDIA_PRICE_CACHE_READ_PER_M=0.028"
if not defined VOIDIA_PRICE_CACHE_WRITE_PER_M set "VOIDIA_PRICE_CACHE_WRITE_PER_M=0.28"
if not defined VOIDIA_PRICE_CONSOLIDATION_INPUT_PER_M set "VOIDIA_PRICE_CONSOLIDATION_INPUT_PER_M=0"
if not defined VOIDIA_PRICE_CONSOLIDATION_OUTPUT_PER_M set "VOIDIA_PRICE_CONSOLIDATION_OUTPUT_PER_M=0"
if not defined VOIDIA_COST_CAP_USD set "VOIDIA_COST_CAP_USD=10"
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
start "voidia-serve" cmd /k "cd /d ""%VOIDIA_SYSTEM_DIR%"" && npm run chat:supervised"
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
