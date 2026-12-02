@echo off
setlocal
set "DEPLOY_BASH="
for /f "delims=" %%G in ('git --exec-path 2^>nul') do if exist "%%G\..\..\..\bin\bash.exe" set "DEPLOY_BASH=%%G\..\..\..\bin\bash.exe"
if not defined DEPLOY_BASH if exist "%ProgramFiles%\Git\bin\bash.exe" set "DEPLOY_BASH=%ProgramFiles%\Git\bin\bash.exe"
if not defined DEPLOY_BASH if exist "%LocalAppData%\Programs\Git\bin\bash.exe" set "DEPLOY_BASH=%LocalAppData%\Programs\Git\bin\bash.exe"
if not defined DEPLOY_BASH (
  echo Install Git for Windows with Git Bash, then run deploy.cmd again. 1>&2
  set "DEPLOY_RESULT=1"
  goto finish
)
set "DEPLOY_ENTRY=%~dp0deploy.sh"
"%DEPLOY_BASH%" "%DEPLOY_ENTRY:\=/%" %*
set "DEPLOY_RESULT=%ERRORLEVEL%"
:finish
if "%~1"=="" pause
exit /b %DEPLOY_RESULT%
