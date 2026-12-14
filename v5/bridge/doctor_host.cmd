@echo off
setlocal DisableDelayedExpansion
chcp 65001 >nul 2>nul
"C:\Users\이병우\AppData\Local\Programs\Python\PYTHON~1\python.exe" -B "%~dp0doctor_host.py" --native %*
