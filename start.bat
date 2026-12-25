@echo off
cd /d "%~dp0"
title TelePlay Server
color 0b
echo ==========================================
echo        TELEPLAY STREAMING SERVER
echo ==========================================
echo.
where node >nul 2>&1
if errorlevel 1 (
    echo [ERROR] Node.js is not installed on this computer!
    echo Please install Node.js LTS from https://nodejs.org and run start.bat again.
    echo.
    pause
    exit /b 1
)
echo Starting server...
echo.
if not exist "node_modules\" (
    echo [INFO] Installing required packages ^(first time only^)...
    npm install
)
node server.js
pause