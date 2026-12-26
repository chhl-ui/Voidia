@echo off
rem Voidia (blank-name-ASCII: Voidia / Kongxiang) owner terminal launcher (machine-local paths).
rem Double-click this file, or run it from any terminal.
rem If your directories differ, edit the lines below.

for %%I in ("%~dp0..") do set "ROOT_DIR=%%~fI"
if not defined VOIDIA_DATA_ROOT if defined PRTS_DATA_ROOT set "VOIDIA_DATA_ROOT=%PRTS_DATA_ROOT%"
if not defined VOIDIA_DATA_ROOT if exist "%ROOT_DIR%\voidia-data" set "VOIDIA_DATA_ROOT=%ROOT_DIR%\voidia-data"
if not defined VOIDIA_DATA_ROOT if exist "C:\voidia-data" (set "VOIDIA_DATA_ROOT=C:\voidia-data") else set "VOIDIA_DATA_ROOT=C:\prts-data"
if not defined VOIDIA_WORKSPACE if defined PRTS_WORKSPACE set "VOIDIA_WORKSPACE=%PRTS_WORKSPACE%"
if not defined VOIDIA_WORKSPACE if exist "%ROOT_DIR%\voidia-workspace" set "VOIDIA_WORKSPACE=%ROOT_DIR%\voidia-workspace"
if not defined VOIDIA_WORKSPACE if exist "C:\voidia-workspace" (set "VOIDIA_WORKSPACE=C:\voidia-workspace") else set "VOIDIA_WORKSPACE=C:\prts-workspace"
if not defined VOIDIA_SANDBOX_BACKEND if defined PRTS_SANDBOX_BACKEND set "VOIDIA_SANDBOX_BACKEND=%PRTS_SANDBOX_BACKEND%"
rem Sandbox backend default comes from server voidia.config.json (single config source).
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

if not exist "%VOIDIA_DATA_ROOT%\secrets\deepseek.key" (
  echo [!] Missing %VOIDIA_DATA_ROOT%\secrets\deepseek.key
  echo     It will still start, but model calls will fail.
  echo.
)

cd /d "%~dp0"
npm run chat

echo.
echo [voidia] exited.
pause
