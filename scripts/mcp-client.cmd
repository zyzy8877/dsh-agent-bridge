@echo off
setlocal
if not defined DSH_BRIDGE_EXECUTABLE set "DSH_BRIDGE_EXECUTABLE=%LOCALAPPDATA%\Programs\DeepSeek Harness\DeepSeek Harness.exe"
set "ELECTRON_RUN_AS_NODE=1"
if "%~1"=="headers" goto start
if "%~1"=="stdio" goto start
exit /b 2
:start
"%DSH_BRIDGE_EXECUTABLE%" "%~dp0mcp-client.mjs" "%~1"
exit /b %errorlevel%
