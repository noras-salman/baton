// A Claude Code session that Pitstack drives directly: `claude -p` in stream-json mode, with
// Pitstack answering permission prompts (the same control protocol the Agent SDK uses).
// Sessions are ordinary Claude Code sessions: they show up in VS Code and the terminal too.
const { spawn } = require('child_process');
const { EventEmitter } = require('events');
const crypto = require('crypto');
const { claudeBin, claudeEnv } = require('./claudecli');

const MODES = new Set(['default', 'acceptEdits', 'plan', 'auto', 'bypassPermissions']);
const MAX_RESULT = 20000;

function resultText(content) {
  if (typeof content === 'string') return content.slice(0, MAX_RESULT);
  if (!Array.isArray(content)) return '';
  return content
    .map((b) => (b.type === 'text' ? b.text : b.type === 'image' ? '[image]' : b.type === 'tool_reference' ? `[${b.tool_name}]` : ''))
    .filter(Boolean)
    .join('\n')
    .slice(0, MAX_RESULT);
}

class LiveSession extends EventEmitter {
  // opts: { cwd, resumeId?, mode?, model?, name?, taskId?, entrypoint?, history? }
  constructor(opts) {
    super();
    this.id = crypto.randomUUID(); // Pitstack's run id
    this.cwd = opts.cwd;
    this.resumeId = opts.resumeId || null;
    this.sessionId = opts.resumeId || crypto.randomUUID();
    this.mode = MODES.has(opts.mode) ? opts.mode : 'default';
    this.model = opts.model || null;
    this.name = opts.name || '';
    this.taskId = opts.taskId || null;
    this.entrypoint = opts.entrypoint || 'cli';
    this.status = 'idle'; // idle | working | waiting | ended | error
    this.items = (opts.history || []).map((h) => ({ id: crypto.randomUUID(), type: 'history', role: h.role, text: h.text, at: h.ts }));
    this.todos = [];
    this.cost = 0;
    this.startedAt = new Date().toISOString();
    this.lastActivity = this.startedAt;
    this.proc = null;
    this.buf = '';
    this.toolItems = new Map(); // tool_use_id -> item
  }

  title() {
    if (this.name) return this.name;
    const first = this.items.find((i) => i.type === 'user' || (i.type === 'history' && i.role === 'user'));
    return first ? first.text.replace(/\s+/g, ' ').slice(0, 70) : 'New Claude session';
  }

  snapshot() {
    return {
      id: this.id,
      sessionId: this.sessionId,
      cwd: this.cwd,
      title: this.title(),
      mode: this.mode,
      model: this.model,
      status: this.status,
      items: this.items,
      todos: this.todos,
      cost: this.cost,
      taskId: this.taskId,
      startedAt: this.startedAt,
      lastActivity: this.lastActivity,
      pending: this.items.filter((i) => i.type === 'permission' && i.state === 'pending').length,
    };
  }

  // ---- process -------------------------------------------------------------------------
  start() {
    const args = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--permission-prompt-tool', 'stdio', '--permission-mode', this.mode];
    if (this.resumeId) args.push('--resume', this.resumeId);
    else args.push('--session-id', this.sessionId);
    if (this.name) args.push('--name', this.name.slice(0, 80));
    if (this.model) args.push('--model', this.model);
    this.proc = spawn(claudeBin(), args, {
      cwd: this.cwd,
      env: claudeEnv({ CLAUDE_CODE_ENTRYPOINT: this.entrypoint }),
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.proc.stdout.on('data', (d) => this.onData(d));
    let errText = '';
    this.proc.stderr.on('data', (d) => (errText = (errText + d).slice(-2000)));
    this.proc.on('error', (e) => this.fail(`Couldn’t start claude: ${e.message}`));
    this.proc.on('close', (code) => {
      if (this.status === 'ended') return;
      if (code && code !== 0 && errText.trim()) this.note(errText.trim().split('\n').slice(-3).join('\n'), 'error');
      this.setStatus('ended');
      this.emit('exit', code);
    });
  }

  write(obj) {
    if (!this.proc || this.proc.killed || !this.proc.stdin.writable) throw new Error('This session has ended. Start it again to continue.');
    this.proc.stdin.write(JSON.stringify(obj) + '\n');
  }

  onData(chunk) {
    this.buf += chunk;
    let i;
    while ((i = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, i);
      this.buf = this.buf.slice(i + 1);
      if (!line.trim()) continue;
      let ev;
      try {
        ev = JSON.parse(line);
      } catch {
        continue;
      }
      this.onEvent(ev);
    }
  }

  onEvent(ev) {
    this.lastActivity = new Date().toISOString();
    switch (ev.type) {
      case 'system':
        if (ev.subtype === 'init') {
          if (ev.session_id) this.sessionId = ev.session_id;
          if (ev.model) this.model = ev.model;
          if (ev.permissionMode) this.mode = ev.permissionMode;
          this.emit('meta');
        } else if (ev.subtype === 'compact_boundary') this.note('Conversation compacted to save context.', 'info');
        break;
      case 'assistant':
        for (const b of ev.message?.content || []) {
          if (b.type === 'text' && b.text.trim()) this.add({ type: 'text', text: b.text });
          else if (b.type === 'tool_use') {
            const item = this.add({ type: 'tool', toolId: b.id, name: b.name, input: b.input, status: 'running' });
            this.toolItems.set(b.id, item);
            if (b.name === 'TodoWrite' && Array.isArray(b.input?.todos)) {
              this.todos = b.input.todos;
              this.emit('todos');
            }
          }
        }
        if (this.status !== 'waiting') this.setStatus('working');
        break;
      case 'user':
        for (const b of Array.isArray(ev.message?.content) ? ev.message.content : []) {
          if (b.type !== 'tool_result') continue;
          const item = this.toolItems.get(b.tool_use_id);
          if (!item) continue;
          item.status = b.is_error ? 'error' : 'done';
          item.result = resultText(b.content);
          this.emit('item', item);
        }
        break;
      case 'result':
        this.cost = ev.total_cost_usd ?? this.cost;
        for (const item of this.toolItems.values()) if (item.status === 'running') ((item.status = 'cancelled'), this.emit('item', item));
        this.add({ type: 'turn', subtype: ev.subtype, isError: Boolean(ev.is_error), durationMs: ev.duration_ms, turns: ev.num_turns, cost: ev.total_cost_usd });
        this.setStatus('idle');
        this.emit('turn', ev);
        break;
      case 'control_request':
        if (ev.request?.subtype === 'can_use_tool') {
          const r = ev.request;
          this.add({ type: 'permission', requestId: ev.request_id, toolName: r.tool_name, input: r.input, description: r.description || '', suggestions: r.permission_suggestions || [], toolUseId: r.tool_use_id, state: 'pending' });
          this.setStatus('waiting');
          this.emit('permission', r);
        }
        break;
      case 'control_cancel_request': {
        const item = this.items.find((i) => i.type === 'permission' && i.requestId === ev.request_id);
        if (item && item.state === 'pending') {
          item.state = 'cancelled';
          this.emit('item', item);
          this.refreshWaiting();
        }
        break;
      }
      default:
        break;
    }
  }

  // ---- items & status ------------------------------------------------------------------
  add(fields) {
    const item = { id: crypto.randomUUID(), at: new Date().toISOString(), ...fields };
    this.items.push(item);
    if (this.items.length > 1500) this.items.splice(0, this.items.length - 1500);
    this.emit('item', item);
    return item;
  }
  note(text, tone = 'info') {
    return this.add({ type: 'note', text, tone });
  }
  setStatus(s) {
    if (this.status === s) return;
    this.status = s;
    this.emit('status', s);
  }
  fail(msg) {
    this.note(msg, 'error');
    this.setStatus('ended');
  }
  refreshWaiting() {
    const pending = this.items.some((i) => i.type === 'permission' && i.state === 'pending');
    if (!pending && this.status === 'waiting') this.setStatus('working');
  }

  // ---- actions -------------------------------------------------------------------------
  send(text) {
    if (!text || !text.trim()) return;
    if (!this.proc) this.start();
    this.add({ type: 'user', text });
    this.write({ type: 'user', message: { role: 'user', content: text } });
    if (this.status !== 'waiting') this.setStatus('working');
  }

  interrupt() {
    if (this.status !== 'working' && this.status !== 'waiting') return;
    for (const i of this.items) if (i.type === 'permission' && i.state === 'pending') ((i.state = 'cancelled'), this.emit('item', i));
    this.write({ type: 'control_request', request_id: crypto.randomUUID(), request: { subtype: 'interrupt' } });
    this.note('Stopped.', 'info');
  }

  // decision: { behavior: 'allow' | 'deny', updatedInput?, updatedPermissions?, message?, label? }
  answerPermission(requestId, decision) {
    const item = this.items.find((i) => i.type === 'permission' && i.requestId === requestId);
    if (!item || item.state !== 'pending') return;
    const response =
      decision.behavior === 'allow'
        ? { behavior: 'allow', updatedInput: decision.updatedInput || item.input, ...(decision.updatedPermissions ? { updatedPermissions: decision.updatedPermissions } : {}) }
        : { behavior: 'deny', message: decision.message || 'The user declined this.' };
    this.write({ type: 'control_response', response: { subtype: 'success', request_id: requestId, response } });
    item.state = decision.behavior === 'allow' ? 'allowed' : 'denied';
    item.answer = decision.label || '';
    this.emit('item', item);
    // "Allow for this session" can switch the mode (e.g. accept edits).
    for (const s of decision.updatedPermissions || []) if (s.type === 'setMode' && MODES.has(s.mode)) ((this.mode = s.mode), this.emit('meta'));
    this.refreshWaiting();
  }

  setMode(mode) {
    if (!MODES.has(mode)) return;
    this.mode = mode;
    if (this.proc && !this.proc.killed) this.write({ type: 'control_request', request_id: crypto.randomUUID(), request: { subtype: 'set_permission_mode', mode } });
    this.emit('meta');
  }

  close() {
    if (!this.proc) return this.setStatus('ended');
    try {
      this.proc.stdin.end();
    } catch {
      /* already closed */
    }
    const p = this.proc;
    setTimeout(() => !p.killed && p.exitCode === null && p.kill(), 3000);
    this.setStatus('ended');
  }
}

module.exports = { LiveSession };
