@echo off
setlocal
title Even Brain - Simulador G2

cd /d "%~dp0.."

echo.
echo ======================================================
echo   EVEN BRAIN - SIMULADOR OFICIAL DO EVEN REALITIES G2
echo ======================================================
echo.
echo O simulador abrira em uma janela separada.
echo.
echo Controles:
echo   Up / Down    = navegar ou trocar de menu
echo   Click        = selecionar ou iniciar audio
echo   Double Click = voltar ou sair
echo.
echo Menus principais:
echo   Cockpit 1/5 - Search 2/5 - Workout 3/5 - System 4/5 - Meetings 5/5
echo.
echo Para encerrar tudo, volte a esta janela e pressione Ctrl+C.
echo.

if not exist "node_modules\@evenrealities\evenhub-simulator" (
  echo ERRO: dependencias do simulador nao encontradas.
  echo Execute npm install nesta pasta e tente novamente.
  echo.
  pause
  exit /b 1
)

call npm run simulate:local

echo.
echo O simulador foi encerrado.
pause
