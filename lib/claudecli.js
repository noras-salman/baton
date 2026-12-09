// Shared helpers for running the user's own `claude` CLI from Pitstack.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const IS_WIN = process.platform === 'win32';

function claudeBin() {
  const home = os.homedir();
  const candidates = IS_WIN
    ? [path.join(home, '.local', 'bin', 'claude.exe'), path.join(process.env.LOCALAPPDATA || '', 'Programs', 'claude', 'claude.exe')]
    : [path.join(home, '.local/bin/claude'), '/opt/homebrew/bin/claude', '/usr/local/bin/claude', '/usr/bin/claude', path.join(home, '.claude/local/claude')];
  for (const p of candidates) if (fs.existsSync(p)) return p;
  return 'claude';
}

// Apps opened from the Dock/Finder get a minimal PATH, so Claude's shell commands
// (npm, git, gh, ...) would fail. Ask the login shell for the real PATH once.
let shellPath = null;
function loginPath() {
  if (shellPath !== null) return shellPath;
  shellPath = process.env.PATH || '';
  if (IS_WIN) return shellPath;
  try {
    const shell = process.env.SHELL || '/bin/zsh';
    const out = execFileSync(shell, ['-ilc', 'printf "__PITSTACK_PATH__%s" "$PATH"'], { encoding: 'utf8', timeout: 8000, stdio: ['ignore', 'pipe', 'ignore'] });
    const m = /__PITSTACK_PATH__(.*)$/s.exec(out);
    if (m && m[1].trim()) shellPath = m[1].trim();
  } catch {
    /* keep the inherited PATH */
  }
  // Make sure the usual places are present even if the shell lookup failed.
  const extra = [path.join(os.homedir(), '.local/bin'), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin'];
  const parts = shellPath.split(path.delimiter).filter(Boolean);
  for (const p of extra) if (!parts.includes(p)) parts.push(p);
  shellPath = parts.join(path.delimiter);
  return shellPath;
}

// Environment for a `claude` we start: the app's (already scrubbed of inherited
// Claude/VS Code markers in main.js) plus the login PATH.
function claudeEnv(extra = {}) {
  return { ...process.env, PATH: loginPath(), ...extra };
}

module.exports = { claudeBin, loginPath, claudeEnv };
