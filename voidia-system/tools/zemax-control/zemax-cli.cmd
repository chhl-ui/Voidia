@echo off
setlocal
set "VENV_PY=C:\Users\Administrator\.venvs\zemax-api\Scripts\python.exe"
if not exist "%VENV_PY%" (
  echo [zemax-cli] Python environment unavailable: %VENV_PY% 1>&2
  echo [zemax-cli] Refusing to fall back to PATH python. 1>&2
  exit /b 127
)
"%VENV_PY%" "%~dp0cli.py" %*
set "RC=%ERRORLEVEL%"
if not "%RC%"=="0" echo [zemax-cli] command failed, or the Python environment was denied (exit %RC%): %VENV_PY% 1>&2
exit /b %RC%
