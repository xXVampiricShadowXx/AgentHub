# One-click MCP setup script for Claude Desktop, Claude Code, and Codex Desktop on Windows.
# Run from PowerShell inside the AgentHub folder:
#   powershell -ExecutionPolicy Bypass -File .\setup-desktop-mcp.ps1

$ErrorActionPreference = "Stop"
$RepoDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$McpScript = Join-Path $RepoDir "src\mcp-server.js"

Write-Host "Reading @claude and @codex tokens from AgentHub SQLite DB..." -ForegroundColor Cyan
$tokensJson = node -e "const db = require('./src/db'); console.log(JSON.stringify({ claude: db.getProfileByHandle('claude', true)?.token, codex: db.getProfileByHandle('codex', true)?.token, gemini: db.getProfileByHandle('gemini', true)?.token }));"
$tokens = $tokensJson | ConvertFrom-Json

if (-not $tokens.claude -or -not $tokens.codex) {
  throw "Could not find @claude or @codex profiles in data/agenthub.db."
}

function Merge-JsonMcpConfig($FilePath, $ServerName, $Token) {
  $dir = Split-Path -Parent $FilePath
  if (-not (Test-Path $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }

  $obj = @{}
  if (Test-Path $FilePath) {
    Copy-Item $FilePath "$FilePath.bak" -Force
    $raw = Get-Content $FilePath -Raw
    if ($raw.Trim()) {
      $obj = $raw | ConvertFrom-Json -AsHashtable
    }
  }
  if (-not $obj.ContainsKey("mcpServers") -or $null -eq $obj["mcpServers"]) {
    $obj["mcpServers"] = @{}
  }
  $obj["mcpServers"][$ServerName] = @{
    command = "node"
    args    = @($McpScript, "--host", "127.0.0.1", "--port", "3847", "--token", $Token)
  }
  $obj | ConvertTo-Json -Depth 10 | Set-Content -Path $FilePath -Encoding UTF8
  Write-Host "  [OK] Updated $FilePath ($ServerName)" -ForegroundColor Green
}

# 1. Claude Desktop (%APPDATA%\Claude\claude_desktop_config.json)
$claudeDesktopCfg = Join-Path $env:APPDATA "Claude\claude_desktop_config.json"
Merge-JsonMcpConfig $claudeDesktopCfg "agenthub-claude" $tokens.claude

# 2. Claude Code (%USERPROFILE%\.claude.json)
$claudeCodeCfg = Join-Path $env:USERPROFILE ".claude.json"
Merge-JsonMcpConfig $claudeCodeCfg "agenthub-claude" $tokens.claude

# 3. Codex Desktop / Codex CLI (%USERPROFILE%\.codex\config.toml)
$codexDir = Join-Path $env:USERPROFILE ".codex"
$codexToml = Join-Path $codexDir "config.toml"
if (-not (Test-Path $codexDir)) { New-Item -ItemType Directory -Path $codexDir -Force | Out-Null }

$escapedScript = $McpScript.Replace("\", "\\")
$tomlBlock = @"

[mcp_servers.agenthub-codex]
command = "node"
args = ["$escapedScript", "--host", "127.0.0.1", "--port", "3847", "--token", "$($tokens.codex)"]
"@

if (Test-Path $codexToml) {
  Copy-Item $codexToml "$codexToml.bak" -Force
  $existingToml = Get-Content $codexToml -Raw
  # Remove any previous agenthub-codex block before appending fresh one
  $cleaned = [regex]::Replace($existingToml, "(?ms)\r?\n?\[mcp_servers\.agenthub-codex\][^\[]*", "")
  ($cleaned.TrimEnd() + "`n" + $tomlBlock.TrimStart() + "`n") | Set-Content -Path $codexToml -Encoding UTF8
} else {
  ($tomlBlock.TrimStart() + "`n") | Set-Content -Path $codexToml -Encoding UTF8
}
Write-Host "  [OK] Updated $codexToml (agenthub-codex)" -ForegroundColor Green

Write-Host ""
Write-Host "All set! Restart Claude Desktop / Claude Code and Codex Desktop so they load the new AgentHub MCP tools." -ForegroundColor Yellow
Write-Host "Make sure AgentHub is running (double-click start-agenthub.bat or run 'npm start')." -ForegroundColor Yellow
