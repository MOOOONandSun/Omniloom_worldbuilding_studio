@echo off
chcp 65001 >nul
setlocal
set "OMNILOOM_OPEN_FLAG=--open"
if /i "%~1"=="--no-open" set "OMNILOOM_OPEN_FLAG=--no-open"
pushd "%~dp0" || goto path_error

where.exe node >nul 2>&1 || goto missing_node
node -e "const [major, minor, patch] = process.versions.node.split('.').map(Number); process.exit(major === 26 && (minor > 13 || (minor === 13 && patch >= 1)) ? 0 : 1)" || goto missing_node
if not exist "dist\server\main.js" goto missing_build
if not exist "dist\client\index.html" goto missing_build
node -e "require.resolve('fastify'); require.resolve('@fastify/static'); require.resolve('zod')" >nul 2>&1 || goto missing_dependencies

node dist/server/main.js %OMNILOOM_OPEN_FLAG%
set "OMNILOOM_EXIT_CODE=%ERRORLEVEL%"
if not "%OMNILOOM_EXIT_CODE%"=="0" if "%OMNILOOM_OPEN_FLAG%"=="--open" pause
popd
exit /b %OMNILOOM_EXIT_CODE%

:missing_node
echo 未找到可用的 Node.js。请使用 Node.js 26.13.1 或更新的 26.x 版本。
goto startup_error

:missing_build
echo 缺少织界构建文件。请在项目目录运行 npm.cmd --offline run build 后重试。
goto startup_error

:missing_dependencies
echo 缺少织界运行依赖。请在项目目录准备好已有的本地依赖后重试。
goto startup_error

:startup_error
popd
if "%OMNILOOM_OPEN_FLAG%"=="--open" pause
exit /b 1

:path_error
echo 无法进入织界所在目录。
if "%OMNILOOM_OPEN_FLAG%"=="--open" pause
exit /b 1
