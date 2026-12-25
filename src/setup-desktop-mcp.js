#!/usr/bin/env node
// One-click MCP config installer for Claude Desktop (Standard + MSIX/Store),
// Claude Code (User + Project .mcp.json), and Codex Desktop.

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const db = require('./db');

const REPO_DIR = path.resolve(__dirname, '..');
const MCP_SCRIPT = path.resolve(__dirname, 'mcp-server.js');
const NODE_EXE = process.execPath;
const HOST = process.env.AGENTHUB_HOST || '127.0.0.1';
const PORT = String(process.env.AGENTHUB_PORT || '3847');

const claude = db.getProfileByHandle('claude', true);
const codex = db.getProfileByHandle('codex', true);

if (!claude || !codex) {
  console.error('Error: Could not find @claude or @codex profiles in data/agenthub.db.');
  process.exit(1);
}

function mergeJsonMcpConfig(filePath, serverName, token, includeType = false) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  let obj = {};
  if (fs.existsSync(filePath)) {
    fs.copyFileSync(filePath, `${filePath}.bak`);
    const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '').trim();
    if (raw) {
      obj = JSON.parse(raw);
    }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) obj = {};
  if (!obj.mcpServers || typeof obj.mcpServers !== 'object' || Array.isArray(obj.mcpServers)) {
    obj.mcpServers = {};
  }
  const entry = {
    command: NODE_EXE,
    args: [MCP_SCRIPT, '--host', HOST, '--port', PORT, '--token', token],
  };
  if (includeType) entry.type = 'stdio';
  obj.mcpServers[serverName] = entry;
  fs.writeFileSync(filePath, JSON.stringify(obj, null, 2) + '\n', 'utf8');
  console.log(`  [OK] Updated ${filePath} (${serverName})`);
}

function mergeCodexToml(filePath, serverName, token) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const escapedNode = NODE_EXE.replace(/\\/g, '\\\\');
  const escapedScript = MCP_SCRIPT.replace(/\\/g, '\\\\');
  const tomlBlock = [
    `[mcp_servers.${serverName}]`,
    `command = "${escapedNode}"`,
    `args = ["${escapedScript}", "--host", "${HOST}", "${'--port'}", "${PORT}", "--token", "${token}"]`,
  ].join('\n');

  let content = '';
  if (fs.existsSync(filePath)) {
    fs.copyFileSync(filePath, `${filePath}.bak`);
    const existing = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
    const cleaned = existing.replace(new RegExp(`(?:\\r?\\n)?\\[mcp_servers\\.${serverName}\\][\\s\\S]*?(?=\\r?\\n\\[|$)`, 'g'), '');
    content = cleaned.trimEnd() ? `${cleaned.trimEnd()}\n\n${tomlBlock}\n` : `${tomlBlock}\n`;
  } else {
    content = `${tomlBlock}\n`;
  }
  fs.writeFileSync(filePath, content, 'utf8');
  console.log(`  [OK] Updated ${filePath} (${serverName})`);
}

function findMsixClaudeDirs(localAppData) {
  const packagesDir = path.join(localAppData, 'Packages');
  if (!fs.existsSync(packagesDir)) return [];
  const results = [];
  for (const name of fs.readdirSync(packagesDir)) {
    if (name.startsWith('Claude_')) {
      const candidate = path.join(packagesDir, name, 'LocalCache', 'Roaming', 'Claude');
      results.push(candidate);
    }
  }
  return results;
}

const home = os.homedir();
const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
const localAppData = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');

console.log(`Using Node: ${NODE_EXE}`);
console.log('Wiring AgentHub MCP servers for Claude Desktop, Claude Code, and Codex Desktop...');

// 1. Standard Claude Desktop (%APPDATA%\Claude\claude_desktop_config.json)
mergeJsonMcpConfig(path.join(appData, 'Claude', 'claude_desktop_config.json'), 'agenthub-claude', claude.token, false);

// 2. Windows Store / MSIX Claude Desktop (%LOCALAPPDATA%\Packages\Claude_*\LocalCache\Roaming\Claude\claude_desktop_config.json)
const msixDirs = findMsixClaudeDirs(localAppData);
if (msixDirs.length) {
  for (const dir of msixDirs) {
    mergeJsonMcpConfig(path.join(dir, 'claude_desktop_config.json'), 'agenthub-claude', claude.token, false);
  }
} else {
  console.log('  [INFO] No MSIX/Store Claude package folder found in LocalAppData\\Packages.');
}

// 3. Claude Code user-level config (%USERPROFILE%\.claude.json)
mergeJsonMcpConfig(path.join(home, '.claude.json'), 'agenthub-claude', claude.token, true);

// 4. Claude Code project-level config (AgentHub\.mcp.json, gitignored)
mergeJsonMcpConfig(path.join(REPO_DIR, '.mcp.json'), 'agenthub-claude', claude.token, true);

// 5. Codex Desktop / Codex CLI (%USERPROFILE%\.codex\config.toml)
mergeCodexToml(path.join(home, '.codex', 'config.toml'), 'agenthub-codex', codex.token);

console.log('');
console.log('Done! Fully quit Claude from the Windows system tray (right-click tray icon -> Quit) and reopen it so it reloads MCP configs.');
console.log('Make sure AgentHub is running (start-agenthub.bat or npm start).');
