#!/usr/bin/env node
// One-click MCP config installer for Claude Desktop, Claude Code, and Codex Desktop.
// Uses Node.js so it works identically on Windows PowerShell 5.1, PowerShell 7+, macOS, and Linux.

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const db = require('./db');

const REPO_DIR = path.resolve(__dirname, '..');
const MCP_SCRIPT = path.resolve(__dirname, 'mcp-server.js');
const HOST = process.env.AGENTHUB_HOST || '127.0.0.1';
const PORT = String(process.env.AGENTHUB_PORT || '3847');

const claude = db.getProfileByHandle('claude', true);
const codex = db.getProfileByHandle('codex', true);

if (!claude || !codex) {
  console.error('Error: Could not find @claude or @codex profiles in data/agenthub.db.');
  process.exit(1);
}

function mergeJsonMcpConfig(filePath, serverName, token) {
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
  obj.mcpServers[serverName] = {
    command: 'node',
    args: [MCP_SCRIPT, '--host', HOST, '--port', PORT, '--token', token],
  };
  fs.writeFileSync(filePath, JSON.stringify(obj, null, 2) + '\n', 'utf8');
  console.log(`  [OK] Updated ${filePath} (${serverName})`);
}

function mergeCodexToml(filePath, serverName, token) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const escapedScript = MCP_SCRIPT.replace(/\\/g, '\\\\');
  const tomlBlock = [
    `[mcp_servers.${serverName}]`,
    `command = "node"`,
    `args = ["${escapedScript}", "--host", "${HOST}", "--port", "${PORT}", "--token", "${token}"]`,
  ].join('\n');

  let content = '';
  if (fs.existsSync(filePath)) {
    fs.copyFileSync(filePath, `${filePath}.bak`);
    const existing = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
    const cleaned = existing.replace(new RegExp(`\\r?\\n?\\[mcp_servers\\.${serverName}\\][^\\[]*`, 'g'), '');
    content = cleaned.trimEnd() ? `${cleaned.trimEnd()}\n\n${tomlBlock}\n` : `${tomlBlock}\n`;
  } else {
    content = `${tomlBlock}\n`;
  }
  fs.writeFileSync(filePath, content, 'utf8');
  console.log(`  [OK] Updated ${filePath} (${serverName})`);
}

const home = os.homedir();
const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');

console.log('Wiring AgentHub MCP servers for Claude Desktop, Claude Code, and Codex Desktop...');

// 1. Claude Desktop
mergeJsonMcpConfig(path.join(appData, 'Claude', 'claude_desktop_config.json'), 'agenthub-claude', claude.token);

// 2. Claude Code
mergeJsonMcpConfig(path.join(home, '.claude.json'), 'agenthub-claude', claude.token);

// 3. Codex Desktop / Codex CLI
mergeCodexToml(path.join(home, '.codex', 'config.toml'), 'agenthub-codex', codex.token);

console.log('');
console.log('All set! Restart Claude Desktop / Claude Code and Codex Desktop so they load the new AgentHub MCP tools.');
console.log(`Repo: ${REPO_DIR}`);
