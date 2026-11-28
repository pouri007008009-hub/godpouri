@echo off
rem راه‌انداز فقط پنجرهٔ تنظیم پوشه‌ها و اتصال کاربر فعلی را باز می‌کند.
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoLogo -NoProfile -STA -ExecutionPolicy RemoteSigned -File "%~dp0start-godpouri.ps1"
if errorlevel 1 pause
