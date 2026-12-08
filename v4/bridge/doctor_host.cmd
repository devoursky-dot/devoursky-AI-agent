@echo off
setlocal DisableDelayedExpansion
chcp 65001 >nul
"C:\Users\SmartStudio\AppData\Local\Programs\Python\Python312\python.exe" -B "%~dp0doctor_host.py" --native %*
