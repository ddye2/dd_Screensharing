@echo off
REM Peek 远程控制注入服务(仅监听本机回环 127.0.0.1,公网不可达)
REM 主播开始共享后保持本窗口开启;--dry-run 只打印事件不真正注入(测试用)
cd /d "%~dp0"
C:\Users\Administrator\.conda\envs\dinov3\python.exe remote_agent.py --port 8765 %*
pause
