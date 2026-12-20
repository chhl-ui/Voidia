@echo off
rem VOIDIA owner terminal launcher (portable relative defaults).
rem Double-click this file, or run it from any terminal.
rem Override VOIDIA_DATA_ROOT / VOIDIA_WORKSPACE before running if your directories differ.

setlocal
for %%I in ("%~dp0..") do set "VOIDIA_BUNDLE_ROOT=%%~fI"
if not defined VOIDIA_DATA_ROOT set "VOIDIA_DATA_ROOT=%VOIDIA_BUNDLE_ROOT%\voidia-data"
if not defined VOIDIA_WORKSPACE set "VOIDIA_WORKSPACE=%VOIDIA_BUNDLE_ROOT%\voidia-workspace"
if not defined VOIDIA_SANDBOX_BACKEND set "VOIDIA_SANDBOX_BACKEND=appcontainer"
if not defined VOIDIA_PRICE_INPUT_PER_M set "VOIDIA_PRICE_INPUT_PER_M=0.28"
if not defined VOIDIA_PRICE_OUTPUT_PER_M set "VOIDIA_PRICE_OUTPUT_PER_M=0.42"
if not defined VOIDIA_PRICE_CACHE_READ_PER_M set "VOIDIA_PRICE_CACHE_READ_PER_M=0.028"
if not defined VOIDIA_PRICE_CACHE_WRITE_PER_M set "VOIDIA_PRICE_CACHE_WRITE_PER_M=0.28"
if not defined VOIDIA_PRICE_CONSOLIDATION_INPUT_PER_M set "VOIDIA_PRICE_CONSOLIDATION_INPUT_PER_M=0"
if not defined VOIDIA_PRICE_CONSOLIDATION_OUTPUT_PER_M set "VOIDIA_PRICE_CONSOLIDATION_OUTPUT_PER_M=0"
if not defined VOIDIA_COST_CAP_USD set "VOIDIA_COST_CAP_USD=10"
if not defined VOIDIA_COST_SINCE set "VOIDIA_COST_SINCE=2026-11-24T00:00:00+08:00"

if not exist "%VOIDIA_DATA_ROOT%\secrets\deepseek.key" (
  echo [!] Missing %VOIDIA_DATA_ROOT%\secrets\deepseek.key
  echo     See %VOIDIA_DATA_ROOT%\secrets\README.md to configure your API key.
  echo.
)

cd /d "%~dp0"
npm run chat

echo.
echo [voidia] exited.
pause
