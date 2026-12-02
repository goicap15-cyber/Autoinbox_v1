@echo off
cd /d "%~dp0"

echo ============================================
echo  EasyChat CRM - Restart server (port 5050)
echo ============================================

REM Tim process dang nghe port 5050 va tat no (neu co)
set FOUND=0
for /f "tokens=5" %%a in ('netstat -ano ^| findstr ":5050" ^| findstr "LISTENING"') do (
  set FOUND=1
  echo Tat process cu: PID %%a
  taskkill /F /PID %%a
)
if "%FOUND%"=="0" echo Khong co process nao dang chay tren port 5050.

REM Cho port giai phong het
timeout /t 2 /nobreak >nul

REM Khoi dong server trong cua so console rieng
REM (co cua so = xem duoc log, can tat thi Ctrl+C)
start "EasyChat CRM Server" cmd /k node desktop/backend/index.js

REM Khoi dong tunnel fbcrm.adsup.vn neu chua mo cua so "EasyChat Tunnel"
REM (check theo window title - co the co cloudflared cua tunnel khac dang chay)
tasklist /FI "WINDOWTITLE eq EasyChat Tunnel*" 2>nul | findstr /i "cmd.exe" >nul
if errorlevel 1 (
  echo Khoi dong tunnel fbcrm.adsup.vn...
  start "EasyChat Tunnel" cmd /k node desktop\scripts\tunnel-autoinbox.js
) else (
  echo Tunnel da dang chay, bo qua.
)

REM Khoi dong site server easychat.vn - port 3005 doc tu .env cua site_server
REM (check theo port LISTENING - khong dung window title, khong dat ngoac trong echo)
netstat -ano | findstr ":3005" | findstr "LISTENING" >nul
if errorlevel 1 (
  echo Khoi dong site server port 3005...
  start "EasyChat Site" cmd /k node portal\site_server\server.js
) else (
  echo Site server da dang chay, bo qua.
)

echo Da khoi dong. Cac cua so: "EasyChat CRM Server", "EasyChat Tunnel", "EasyChat Site".
