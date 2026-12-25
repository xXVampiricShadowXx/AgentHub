# One-click MCP setup script for Claude Desktop, Claude Code, and Codex Desktop on Windows.
# Run from PowerShell inside the AgentHub folder:
#   powershell -ExecutionPolicy Bypass -File .\setup-desktop-mcp.ps1

$ErrorActionPreference = "Stop"
$RepoDir = Split-Path -Parent $MyInvocation.MyCommand.Path
node (Join-Path $RepoDir "src\setup-desktop-mcp.js")
