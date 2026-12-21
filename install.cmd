@echo off
rem Voidia one-click installer launcher.
rem Keep this file ASCII + CRLF: cmd.exe parses .cmd files in the OEM code page.
setlocal
cd /d "%~dp0"
set "PS_SCRIPT=%~dp0install.ps1"
if not exist "%PS_SCRIPT%" (
  echo [Voidia] Error: install.ps1 not found next to install.cmd.
  pause
  exit /b 1
)
powershell -NoLogo -NoProfile -ExecutionPolicy Bypass -File "%PS_SCRIPT%" %*
set "RC=%errorlevel%"
if not "%RC%"=="0" (
  echo.
  echo [Voidia] Installer exited with code %RC%.
  pause
)
exit /b %RC%
