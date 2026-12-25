@echo off
cd /d "%~dp0"
echo Starting AgentHub on 127.0.0.1:3847 ...
echo Open 127.0.0.1:3847 in your browser once started.
node src/server.js
pause
