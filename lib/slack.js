// Slack attention inbox: every so often, ask the user's own Claude Code (which already has
// the Slack connector signed in) for Slack messages that need them. No Slack API key, and
// Claude may only use Slack's *read* tools.
const fs = require('fs');
const path = require('path');
const { execFile, spawn } = require('child_process');
const { claudeBin, claudeEnv } = require('./claudecli');
const { DATA_DIR } = require('./store');

const FILE = path.join(DATA_DIR, 'slack-inbox.json');
const READ_TOOLS = [
  'slack_search_public_and_private',
  'slack_search_public',
  'slack_read_channel',
  'slack_read_thread',
  'slack_read_user_profile',
  'slack_search_users',
  'slack_search_channels',
  'slack_list_user_channels',
];

const SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['items'],
  properties: {
    items: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'channel', 'from', 'text', 'kind', 'status', 'why', 'url', 'ts'],
        properties: {
          id: { type: 'string' },
          channel: { type: 'string' },
          from: { type: 'string' },
          text: { type: 'string' },
          kind: { type: 'string', enum: ['dm', 'mention', 'thread_reply'] },
          status: { type: 'string', enum: ['needs_reply', 'fyi', 'done'] },
          why: { type: 'string' },
          url: { type: 'string' },
          ts: { type: 'string' },
        },
      },
    },
  },
};

// ---- is Slack available to Claude Code? --------------------------------------------------
// `claude mcp list` prints one line per server: "<name>: <url or command> - <status>", e.g.
//   claude.ai Slack: https://… - ✔ Connected
//   plugin:slack:slack: https://mcp.slack.com/mcp (HTTP) - ✔ Connected
// Names can contain colons, so the name is everything before the first ": ".
function detect() {
  return new Promise((resolve) => {
    execFile(claudeBin(), ['mcp', 'list'], { env: claudeEnv(), timeout: 60000, cwd: require('os').homedir() }, (err, out) => {
      const servers = String(out || '')
        .split('\n')
        .map((l) => /^(.+?): (.+) - (.+)$/.exec(l.trim()))
        .filter((m) => m && /slack/i.test(m[1]))
        .map((m) => ({ name: m[1], status: m[3] }));
      if (!servers.length) return resolve({ available: false, server: null, state: err ? 'error' : 'missing' });
      // Claude may pick any connected Slack server, so remember all of them.
      const connected = servers.filter((sv) => /connected/i.test(sv.status) && !/needs auth/i.test(sv.status)).map((sv) => sv.name);
      if (connected.length) return resolve({ available: true, server: connected.join(', '), servers: connected, state: 'connected' });
      const sv = servers[0];
      resolve({ available: false, server: sv.name, state: /needs auth/i.test(sv.status) ? 'needs-auth' : 'error' });
    });
  });
}

// "claude.ai Slack" -> "mcp__claude_ai_Slack__"; "slack" -> "mcp__slack__"
const toolPrefix = (server) => `mcp__${server.replace(/[^A-Za-z0-9_-]/g, '_')}__`;

function prompt(sinceIso, recheck) {
  const lines = [
    `Build my Slack attention inbox for messages sent after ${sinceIso}.`,
    '',
    'Find messages from other people that involve me:',
    '- direct messages and group DMs to me',
    '- messages that @mention me',
    '- replies in threads I started or replied in',
    '',
    'Ignore messages I sent, and messages from bots and apps (GitHub, Linear, CI, alerts, etc.).',
    '',
    'For each remaining message, set status:',
    '- needs_reply: it asks me something or waits on me, and I have not answered after it in that thread or DM (check the thread or DM to be sure)',
    '- fyi: relevant to me, but no action is needed',
    '- done: I already answered or handled it',
    'Set why to a short reason under 12 words, e.g. "Jared asks if you can hold the merges".',
  ];
  if (recheck.length) {
    lines.push('', 'These earlier messages were waiting on me. Check each again and include it with its current status:');
    for (const r of recheck.slice(0, 15)) lines.push(`- ${r.id} | ${r.channel} | ${r.from} | ${r.url || 'no link'}`);
  }
  lines.push(
    '',
    'Return at most 25 items, newest first. text: the first 300 characters. ts: the message time in ISO 8601. url: the message permalink if you can get it (use response_format "detailed"), otherwise "". id: "<channel id>:<message ts>" when known, otherwise channel + time + sender; keep the same id for messages listed above.',
    'Only use read tools. Never send, edit or react to anything.',
  );
  return lines.join('\n');
}

// One digest run. Resolves { items, cost, durationMs } or rejects with a readable error.
function runDigest({ servers, sinceIso, recheck = [], model = 'sonnet' }) {
  // Inside a session Claude can see Slack servers that `claude mcp list` doesn't show (the
  // claude.ai connector), so allow the read tools under every name Slack usually has.
  const names = [...new Set([...(servers || []), 'claude.ai Slack', 'plugin:slack:slack', 'slack'])];
  const allowed = names.flatMap((sv) => READ_TOOLS.map((t) => toolPrefix(sv) + t));
  // --no-session-persistence: these background checks shouldn't pile up as sessions.
  const args = ['-p', prompt(sinceIso, recheck), '--no-session-persistence', '--output-format', 'json', '--model', model, '--effort', 'low', '--permission-mode', 'dontAsk', '--json-schema', JSON.stringify(SCHEMA), '--allowedTools', ...allowed];
  return new Promise((resolve, reject) => {
    const workdir = path.join(DATA_DIR, 'slack-runs');
    fs.mkdirSync(workdir, { recursive: true });
    const child = spawn(claudeBin(), args, { cwd: workdir, env: claudeEnv({ CLAUDE_CODE_ENTRYPOINT: 'sdk-cli' }), stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    const timer = setTimeout(() => child.kill(), 4 * 60 * 1000);
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err = (err + d).slice(-2000)));
    child.on('error', (e) => reject(e));
    child.on('close', (code) => {
      clearTimeout(timer);
      let r;
      try {
        r = JSON.parse(out.trim().split('\n').pop());
      } catch {
        return reject(new Error(err.trim().split('\n').pop() || `claude exited with code ${code}`));
      }
      if (r.is_error || !r.structured_output) return reject(new Error(String(r.result || 'Slack check failed').slice(0, 300)));
      // Blocked tool calls and nothing found means the check didn't really happen.
      const denied = (r.permission_denials || []).length;
      if (denied && !(r.structured_output.items || []).length) return reject(new Error(`Claude couldn’t use the Slack tools (${denied} call${denied > 1 ? 's' : ''} blocked).`));
      resolve({ items: r.structured_output.items || [], cost: r.total_cost_usd || 0, durationMs: r.duration_ms || 0 });
    });
  });
}

// ---- inbox store ---------------------------------------------------------------------------
function read() {
  try {
    return JSON.parse(fs.readFileSync(FILE, 'utf8'));
  } catch {
    return { items: {}, lastRunAt: null, lastError: '', lastCost: 0, runs: 0 };
  }
}
function write(data) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = `${FILE}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data));
  fs.renameSync(tmp, FILE);
}

// Merge a run's items; returns the items that newly need a reply (for notifications).
function merge(data, items) {
  const now = new Date().toISOString();
  const fresh = [];
  for (const it of items) {
    const key = it.id || `${it.channel}|${it.ts}|${it.from}`;
    const prev = data.items[key];
    const next = { ...(prev || {}), ...it, id: key, lastSeen: now, firstSeen: prev?.firstSeen || now, dismissed: prev?.dismissed || false };
    if (it.status === 'needs_reply' && (!prev || prev.status !== 'needs_reply') && !next.dismissed) fresh.push(next);
    data.items[key] = next;
  }
  // Keep the newest 300.
  const keys = Object.keys(data.items).sort((a, b) => String(data.items[b].ts).localeCompare(String(data.items[a].ts)));
  for (const k of keys.slice(300)) delete data.items[k];
  return fresh;
}

module.exports = { FILE, detect, runDigest, read, write, merge };
