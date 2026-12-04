@echo off
rem SPDX-License-Identifier: GPL-3.0-or-later
rem Ujwalam launcher (D133). Three places use this same file:
rem   <install folder>\Ujwalam.cmd           next to ujwalam-install.json (one folder, 1.0.4 on, D481): runs program\Ujwalam.cmd
rem   <install folder>\Ujwalam.cmd           next to current.txt (1.0.2/1.0.3, or the old setup): runs that version's copy
rem   <install folder>\program\Ujwalam.cmd   (or a version folder, or an unzipped build) runs this build
rem Arguments pass through, e.g.  Ujwalam.cmd --mock --no-open --stop-on-stdin   or   Ujwalam.cmd diag
setlocal
set "UJ_HERE=%~dp0"
if not exist "%UJ_HERE%ujwalam-install.json" goto versions
if not exist "%UJ_HERE%program\Ujwalam.cmd" (
  echo [ujwalam] the program folder is missing: run the Ujwalam setup again to repair it
  exit /b 3
)
call "%UJ_HERE%program\Ujwalam.cmd" %*
exit /b %ERRORLEVEL%

:versions
if not exist "%UJ_HERE%current.txt" goto run
set "UJ_VER="
set /p UJ_VER=<"%UJ_HERE%current.txt"
if "%UJ_VER%"=="" (
  echo [ujwalam] current.txt is empty: run Install-Ujwalam.ps1 again
  exit /b 3
)
if not exist "%UJ_HERE%%UJ_VER%\Ujwalam.cmd" (
  echo [ujwalam] version folder %UJ_VER% is missing: run Install-Ujwalam.ps1 again, or Install-Ujwalam.ps1 -Rollback
  exit /b 3
)
call "%UJ_HERE%%UJ_VER%\Ujwalam.cmd" %*
exit /b %ERRORLEVEL%

:run
rem The build's own Node.js (runtime\node\node.exe, bundled since 2026-11-19); else Node.js on PATH.
if exist "%UJ_HERE%runtime\node\node.exe" (
  "%UJ_HERE%runtime\node\node.exe" "%UJ_HERE%tools\package\run-installed.mjs" %*
  exit /b %ERRORLEVEL%
)
"%SystemRoot%\System32\where.exe" node >nul 2>nul
if errorlevel 1 (
  echo [ujwalam] this build has no runtime\node\node.exe and Node.js is not on PATH; nothing was started.
  exit /b 9
)
node "%UJ_HERE%tools\package\run-installed.mjs" %*
exit /b %ERRORLEVEL%
