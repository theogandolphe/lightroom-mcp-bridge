@echo off
cd /d "%~dp0"
if "%~1"=="" (
    start "" pythonw scripts\desk.py
) else (
    start "" pythonw scripts\desk.py "%~1"
)
