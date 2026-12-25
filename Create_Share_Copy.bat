@echo off
cd /d "%~dp0"
title TelePlay - Create Clean Shareable Copy
color 0a
echo ==========================================
echo    TELEPLAY - CREATE CLEAN SHARE COPY
echo ==========================================
echo.

set "DEST=%~dp0..\TelePlay_Shareable"
if exist "%DEST%" (
    echo Removing previous TelePlay_Shareable folder...
    rmdir /s /q "%DEST%"
)
mkdir "%DEST%"

echo Copying clean application files (without your personal .env or playlists)...
for %%F in (start.bat server.js auth.js package.json package-lock.json teleplay.html USER_GUIDE.md README.md .gitignore) do (
    if exist "%%F" copy /y "%%F" "%DEST%\" >nul
)

echo.
echo [DONE] Clean folder created at:
echo %DEST%
echo.
echo Copy the "TelePlay_Shareable" folder onto your pendrive and share it!
echo On any new laptop, it will open completely fresh with its own Telegram login screen.
echo.
pause