/* global api, state, h, $, md, toast, ago, home, folder, render, renderList, renderListHead, select, card,
   recentFolders, avatar, openNewTask, sessionById, loadSessions, isEditing */
// Claude sessions driven from Pitstack: start one in a folder, watch it work, answer its
// questions and permission prompts, and keep talking to it.

state.liveRuns = {}; // runId -> summary (no items)
state.liveItems = {}; // runId -> items (loaded when opened)
state.liveTodos = {}; // runId -> todos
state.liveDrafts = {}; // runId -> unsent text
state.liveOpenTools = new Set(); // expanded tool rows

const LIVE_MODES = [
  ['default', 'Ask before changes'],
  ['acceptEdits', 'Auto-accept edits'],
  ['plan', 'Plan only'],
  ['auto', 'Auto mode'],
];
const STATUS_LABEL = { working: 'Working', waiting: 'Needs you', idle: 'Ready', ended: 'Ended', error: 'Error' };

const liveRunsList = () => Object.values(state.liveRuns);
const liveRunById = (id) => state.liveRuns[id];
const liveRunFor = (sessionId) => liveRunsList().find((r) => r.sessionId === sessionId && r.status !== 'ended');

function openLiveRun(id) {
  state.view = 'live';
  state.search = '';
  $('#search').value = '';
  select(id);
}

async function continueInPitstack(sessionId, cwd) {
  const existing = liveRunFor(sessionId);
  if (existing) return openLiveRun(existing.id);
  try {
    const run = await api.liveStart({ cwd, resumeId: sessionId });
    state.liveRuns[run.id] = run;
    openLiveRun(run.id);
  } catch (e) {
    toast(cleanErr(e));
  }
}

const cleanErr = (e) => String(e.message || e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');

// ---- list pane -------------------------------------------------------------------------
function liveHeadActions() {
  return [h('button', { class: 'btn small primary', onclick: () => select('new') }, '+ New session')];
}

const statusRank = { waiting: 0, working: 1, idle: 2, error: 3, ended: 4 };
function liveStatusDot(run) {
  if (run.status === 'working') return h('span', { class: 'ci-spin live-dot', title: 'Working' });
  return h('span', { class: `live-dot ${run.status}`, title: STATUS_LABEL[run.status] || run.status });
}

function liveList(list) {
  const runs = liveRunsList().sort((a, b) => statusRank[a.status] - statusRank[b.status] || b.lastActivity.localeCompare(a.lastActivity));
  list.append(
    h(
      'div',
      { class: `item live-new ${state.selected === 'new' ? 'selected' : ''}`, onclick: () => select('new') },
      h('span', { class: 'live-plus' }, '+'),
      h('div', { class: 'item-main' }, h('div', { class: 'item-title' }, 'New Claude session'), h('div', { class: 'item-meta' }, h('span', {}, 'Pick a folder and tell Claude what to do'))),
    ),
  );
  if (!runs.length) {
    list.append(h('div', { class: 'empty' }, 'Sessions you start or continue in Pitstack show up here while they run.'));
    return;
  }
  for (const r of runs) {
    list.append(
      h(
        'div',
        { class: `item live-item ${r.status} ${state.selected === r.id ? 'selected' : ''}`, onclick: () => select(r.id) },
        liveStatusDot(r),
        h(
          'div',
          { class: 'item-main' },
          h('div', { class: 'item-title' }, r.title),
          h(
            'div',
            { class: 'item-meta' },
            r.pending ? h('span', { class: 'pill wait' }, `⏸ needs you`) : h('span', { class: `live-status ${r.status}` }, STATUS_LABEL[r.status] || r.status),
            h('span', { class: 'mono' }, folder(r.cwd)),
            h('span', {}, ago(r.lastActivity)),
          ),
          r.preview ? h('div', { class: 'live-preview' }, r.preview) : null,
        ),
      ),
    );
  }
}

// ---- detail pane ---------------------------------------------------------------------------
let liveUI = null; // refs into the rendered detail, so live events can patch it in place

function liveDetail() {
  liveUI = null;
  const run = state.liveRuns[state.selected];
  if (!run) return newSessionForm();
  if (!state.liveItems[run.id]) {
    api.liveGet(run.id).then((snap) => {
      if (!snap) return;
      state.liveItems[run.id] = snap.items;
      state.liveTodos[run.id] = snap.todos;
      if (state.view === 'live' && state.selected === run.id) render();
    });
    return h('div', { class: 'live-view' }, h('div', { class: 'job', style: 'padding:24px' }, h('span', { class: 'spinner' }), 'Loading session…'));
  }

  const feed = h('div', { class: 'live-feed' });
  const working = h('div', { class: 'live-working' }, h('span', { class: 'ci-spin' }), h('span', { class: 'live-working-text' }, 'Claude is working…'));
  const items = state.liveItems[run.id];
  let shownHistory = false;
  for (const item of items) {
    if (item.type === 'history' && !shownHistory) {
      feed.append(h('div', { class: 'live-divider' }, 'Earlier in this session'));
      shownHistory = true;
    }
    if (item.type !== 'history' && shownHistory === true) {
      feed.append(h('div', { class: 'live-divider' }, 'Continued in Pitstack'));
      shownHistory = 'done';
    }
    feed.append(renderLiveItem(run, item));
  }
  feed.append(working);
  if (!items.length) feed.prepend(h('div', { class: 'live-empty' }, 'Send a message to start.'));

  const plan = h('div', { class: 'live-plan' });
  const head = h('div', { class: 'live-head' });
  const composer = liveComposer(run);
  const wrap = h('div', { class: 'live-view' }, head, plan, feed, composer.el);
  liveUI = { runId: run.id, feed, working, plan, head, composer };
  drawLiveHead(run);
  drawPlan(run.id);
  syncWorking(run);
  requestAnimationFrame(() => (feed.scrollTop = feed.scrollHeight));
  return wrap;
}

function drawLiveHead(run) {
  if (!liveUI) return;
  const modeSel = h(
    'select',
    { class: 'inline-select', title: 'Permission mode', onchange: (e) => api.liveMode({ id: run.id, mode: e.target.value }) },
    LIVE_MODES.map(([v, l]) => h('option', { value: v, selected: run.mode === v ? true : null }, l)),
  );
  const task = run.taskId && state.tasks.find((t) => t.id === run.taskId);
  liveUI.head.replaceChildren(
    h(
      'div',
      { class: 'live-title-row' },
      liveStatusDot(run),
      h('div', { class: 'live-title', title: run.title }, run.title),
      h('div', { style: 'flex:1' }),
      h('button', { class: 'btn small ghost', title: 'Open this folder in VS Code', onclick: () => api.openVSCode(run.cwd) }, 'VS Code'),
      run.status === 'ended'
        ? h('button', { class: 'btn small ghost', onclick: () => removeRun(run.id) }, 'Remove')
        : h('button', { class: 'btn small ghost danger', title: 'Stop Claude and close this session (you can continue it later)', onclick: () => api.liveClose(run.id) }, 'End session'),
    ),
    h(
      'div',
      { class: 'row live-meta' },
      h('span', { class: `pill live-status-pill ${run.status}` }, STATUS_LABEL[run.status] || run.status),
      h('span', { class: 'pill mono', title: run.cwd }, home(run.cwd)),
      run.model ? h('span', { class: 'pill' }, run.model.replace(/^claude-/, '')) : null,
      task
        ? h(
            'button',
            {
              class: 'pill link',
              onclick: () => {
                state.view = task.status === 'done' ? 'done' : 'open';
                select(task.id);
              },
            },
            `Task: ${task.title}`,
          )
        : null,
      run.cost ? h('span', { class: 'pill', title: 'Usage so far, priced at API rates' }, `≈ $${run.cost.toFixed(2)}`) : null,
      h('div', { style: 'flex:1' }),
      modeSel,
    ),
  );
}

function drawPlan(runId) {
  if (!liveUI || liveUI.runId !== runId) return;
  const todos = state.liveTodos[runId] || [];
  if (!todos.length) return liveUI.plan.replaceChildren();
  const done = todos.filter((t) => t.status === 'completed').length;
  const open = localStorage.getItem('livePlanOpen') !== '0';
  liveUI.plan.replaceChildren(
    h(
      'button',
      {
        class: 'live-plan-head',
        onclick: () => {
          localStorage.setItem('livePlanOpen', open ? '0' : '1');
          drawPlan(runId);
        },
      },
      h('span', {}, open ? '▾' : '▸'),
      h('b', {}, 'Plan'),
      h('span', { class: 'muted' }, `${done} of ${todos.length} done`),
      h('span', { class: 'plan-bar' }, h('span', { style: `width:${Math.round((done / todos.length) * 100)}%` })),
    ),
    open
      ? h(
          'ol',
          { class: 'plan-list' },
          todos.map((t) => h('li', { class: t.status }, h('span', { class: 'plan-check' }, t.status === 'completed' ? '✓' : t.status === 'in_progress' ? '◐' : '○'), t.status === 'in_progress' ? t.activeForm || t.content : t.content)),
        )
      : null,
  );
}

function syncWorking(run) {
  if (!liveUI || liveUI.runId !== run.id) return;
  const busy = run.status === 'working';
  liveUI.working.hidden = !busy;
  liveUI.composer.sync(run);
}

// ---- composer ----------------------------------------------------------------------------
function liveComposer(run) {
  const text = h('textarea', { rows: 2, class: 'live-input', placeholder: 'Message Claude…', value: state.liveDrafts[run.id] || '' });
  const hint = h('span', { class: 'toggle-hint' });
  const stop = h('button', { class: 'btn', title: 'Stop what Claude is doing (⌘.)', onclick: () => api.liveInterrupt(run.id) }, '■ Stop');
  const sendBtn = h('button', { class: 'btn primary', onclick: () => sendIt() }, 'Send');
  const grow = () => {
    text.style.height = 'auto';
    text.style.height = `${Math.min(220, text.scrollHeight)}px`;
  };
  const sendIt = async () => {
    const value = text.value.trim();
    if (!value) return;
    text.value = '';
    state.liveDrafts[run.id] = '';
    grow();
    try {
      const s = await api.liveSend({ id: run.id, text: value });
      state.liveRuns[s.id] = s;
    } catch (e) {
      text.value = value;
      toast(cleanErr(e));
    }
  };
  text.addEventListener('input', () => {
    state.liveDrafts[run.id] = text.value;
    grow();
  });
  text.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      sendIt();
    }
    if (e.key === '.' && e.metaKey) api.liveInterrupt(run.id);
  });
  const el = h('div', { class: 'live-composer' }, text, h('div', { class: 'row live-composer-row' }, hint, h('div', { style: 'flex:1' }), stop, sendBtn));
  const sync = (r) => {
    const busy = r.status === 'working' || r.status === 'waiting';
    stop.hidden = !busy;
    sendBtn.textContent = r.status === 'working' ? 'Queue' : 'Send';
    hint.textContent =
      r.status === 'ended'
        ? 'This session ended. Send a message to pick it up again.'
        : r.status === 'waiting'
          ? 'Claude is waiting for your answer above.'
          : r.status === 'working'
            ? 'Messages you send now are queued for Claude. ⌘. stops.'
            : 'Enter to send · Shift+Enter for a new line';
    text.placeholder = r.status === 'ended' ? 'Continue this session…' : 'Message Claude…';
  };
  setTimeout(() => text.focus(), 0);
  return { el, sync };
}

// ---- items ---------------------------------------------------------------------------------
const rel = (p, cwd) => (p && cwd && p.startsWith(cwd + '/') ? p.slice(cwd.length + 1) : home(p || ''));
const clip = (s, n) => (s.length > n ? s.slice(0, n) + '…' : s);

function toolInfo(name, input = {}, cwd) {
  const m = /^mcp__(.+?)__(.+)$/.exec(name);
  if (m) return { icon: '⧉', label: `${m[1].replace(/^claude_ai_/, '').replace(/_/g, ' ')} · ${m[2].replace(/_/g, ' ')}`, detail: '' };
  switch (name) {
    case 'Bash':
      return { icon: '›_', label: input.description || 'Run a command', detail: clip(String(input.command || '').split('\n')[0], 120), mono: true };
    case 'Read':
      return { icon: '▤', label: 'Read', detail: rel(input.file_path, cwd) + (input.offset ? ` · from line ${input.offset}` : '') };
    case 'Edit':
    case 'MultiEdit':
      return { icon: '✎', label: 'Edit', detail: rel(input.file_path, cwd) };
    case 'Write':
      return { icon: '✚', label: 'Write', detail: rel(input.file_path, cwd) };
    case 'NotebookEdit':
      return { icon: '✎', label: 'Edit notebook', detail: rel(input.notebook_path, cwd) };
    case 'Grep':
      return { icon: '⌕', label: 'Search code', detail: `“${clip(String(input.pattern || ''), 60)}”${input.path ? ` in ${rel(input.path, cwd)}` : ''}` };
    case 'Glob':
      return { icon: '⌕', label: 'Find files', detail: input.pattern || '' };
    case 'WebFetch':
      return { icon: '◎', label: 'Read a web page', detail: input.url || '' };
    case 'WebSearch':
      return { icon: '◎', label: 'Search the web', detail: input.query || '' };
    case 'Task':
    case 'Agent':
      return { icon: '◆', label: 'Subagent', detail: input.description || '' };
    case 'TodoWrite':
      return { icon: '☑', label: 'Updated the plan', detail: '' };
    case 'AskUserQuestion':
      return { icon: '?', label: 'Asked you a question', detail: '' };
    case 'ExitPlanMode':
      return { icon: '☰', label: 'Proposed a plan', detail: '' };
    default:
      return { icon: '•', label: name, detail: '' };
  }
}

// Red/green view of an edit.
function diffView(input) {
  const edits = input.edits || [{ old_string: input.old_string, new_string: input.new_string }];
  const out = h('div', { class: 'diff' });
  for (const e of edits.slice(0, 6)) {
    for (const l of String(e.old_string || '').split('\n').slice(0, 40)) if (e.old_string) out.append(h('div', { class: 'diff-del' }, '− ' + l));
    for (const l of String(e.new_string || '').split('\n').slice(0, 40)) out.append(h('div', { class: 'diff-add' }, '+ ' + l));
    out.append(h('div', { class: 'diff-gap' }));
  }
  return out;
}
function writeView(input) {
  const lines = String(input.content || '').split('\n');
  return h('div', { class: 'diff' }, lines.slice(0, 40).map((l) => h('div', { class: 'diff-add' }, '+ ' + l)), lines.length > 40 ? h('div', { class: 'diff-gap' }, `… ${lines.length - 40} more lines`) : null);
}

function toolBody(item, cwd) {
  const { name, input = {} } = item;
  const parts = [];
  if (name === 'Bash') parts.push(h('pre', { class: 'tool-pre cmd' }, '$ ' + (input.command || '')));
  else if (name === 'Edit' || name === 'MultiEdit') parts.push(diffView(input));
  else if (name === 'Write') parts.push(writeView(input));
  else if (name !== 'TodoWrite') parts.push(h('pre', { class: 'tool-pre' }, clip(JSON.stringify(input, null, 2), 3000)));
  if (item.result && !(name === 'Edit' || name === 'Write' || name === 'TodoWrite')) parts.push(h('pre', { class: `tool-pre result ${item.status === 'error' ? 'err' : ''}` }, clip(item.result, 6000)));
  else if (item.status === 'error' && item.result) parts.push(h('pre', { class: 'tool-pre result err' }, clip(item.result, 2000)));
  return parts;
}

function renderLiveItem(run, item) {
  const node = (() => {
    switch (item.type) {
      case 'history':
        return h('div', { class: `live-msg ${item.role === 'user' ? 'you' : 'claude'} faded` }, item.role === 'user' ? h('div', { class: 'live-who' }, 'You') : null, md(item.text));
      case 'user':
        return h('div', { class: 'live-msg you' }, h('div', { class: 'live-who' }, 'You'), md(item.text));
      case 'text':
        return h('div', { class: 'live-msg claude' }, md(item.text));
      case 'tool':
        // Questions and plans are shown as their own cards; the tool row would repeat them.
        if (item.name === 'AskUserQuestion' || item.name === 'ExitPlanMode') return h('div', { hidden: true });
        return toolRow(run, item);
      case 'permission':
        return permissionCard(run, item);
      case 'note':
        return h('div', { class: `live-note ${item.tone}` }, item.text);
      case 'turn':
        return h(
          'div',
          { class: `live-turn ${item.isError ? 'err' : ''}` },
          item.subtype === 'error_during_execution' ? 'Stopped' : item.isError ? 'Ended with an error' : 'Done',
          item.durationMs ? ` · ${fmtDuration(item.durationMs)}` : '',
          item.turns ? ` · ${item.turns} step${item.turns === 1 ? '' : 's'}` : '',
        );
      default:
        return h('div');
    }
  })();
  node.dataset.id = item.id;
  return node;
}

const fmtDuration = (ms) => (ms < 60000 ? `${Math.round(ms / 1000)}s` : `${Math.floor(ms / 60000)}m ${Math.round((ms % 60000) / 1000)}s`);

function toolRow(run, item) {
  const info = toolInfo(item.name, item.input, run.cwd);
  const open = state.liveOpenTools.has(item.id);
  const statusEl =
    item.status === 'running' ? h('span', { class: 'ci-spin' }) : item.status === 'error' ? h('span', { class: 'tool-st err' }, '✗') : item.status === 'cancelled' ? h('span', { class: 'tool-st' }, '–') : h('span', { class: 'tool-st ok' }, '✓');
  return h(
    'div',
    { class: `tool-row ${item.status} ${open ? 'open' : ''}` },
    h(
      'button',
      {
        class: 'tool-head',
        onclick: (e) => {
          state.liveOpenTools.has(item.id) ? state.liveOpenTools.delete(item.id) : state.liveOpenTools.add(item.id);
          patchItem(run.id, item);
          e.currentTarget.blur();
        },
      },
      h('span', { class: 'tool-icon' }, info.icon),
      h('span', { class: 'tool-label' }, info.label),
      info.detail ? h('span', { class: `tool-detail ${info.mono ? 'mono' : ''}` }, info.detail) : null,
      h('span', { style: 'flex:1' }),
      statusEl,
    ),
    open ? h('div', { class: 'tool-body' }, toolBody(item, run.cwd)) : null,
  );
}

// ---- permission prompts, questions and plans ---------------------------------------------
function suggestionLabel(s) {
  if (s.type === 'setMode' && s.mode === 'acceptEdits') return 'Allow all edits this session';
  if (s.type === 'setMode') return `Switch to ${s.mode}`;
  if (s.type === 'addRules' && s.rules?.length) {
    const r = s.rules[0];
    const where = s.destination === 'session' ? 'this session' : 'in this project';
    return `Always allow ${r.toolName}${r.ruleContent ? ` ${clip(r.ruleContent, 30)}` : ''} ${where}`;
  }
  return 'Allow and remember';
}

function answer(run, item, decision) {
  api.livePermission({ id: run.id, requestId: item.requestId, decision }).catch((e) => toast(cleanErr(e)));
}

function permissionCard(run, item) {
  const resolved = item.state !== 'pending';
  if (item.toolName === 'AskUserQuestion') return questionCard(run, item, resolved);
  if (item.toolName === 'ExitPlanMode') return planCard(run, item, resolved);
  const input = item.input || {};
  const info = toolInfo(item.toolName, input, run.cwd);
  const what =
    item.toolName === 'Bash'
      ? h('pre', { class: 'tool-pre cmd' }, '$ ' + (input.command || ''))
      : item.toolName === 'Edit' || item.toolName === 'MultiEdit'
        ? diffView(input)
        : item.toolName === 'Write'
          ? writeView(input)
          : h('pre', { class: 'tool-pre' }, clip(JSON.stringify(input, null, 2), 2000));
  const title = item.toolName === 'Bash' ? 'Run this command?' : /Edit|Write/.test(item.toolName) ? `Change ${info.detail}?` : `Allow ${info.label}${info.detail ? `: ${info.detail}` : ''}?`;
  const feedback = h('input', { type: 'text', placeholder: 'Tell Claude what to do instead (optional)', class: 'perm-feedback', hidden: true });
  return h(
    'div',
    { class: `perm-card ${item.state}` },
    h('div', { class: 'perm-title' }, h('span', { class: 'perm-icon' }, '⏸'), title),
    item.description && item.toolName === 'Bash' && input.description ? h('div', { class: 'muted' }, input.description) : null,
    what,
    resolved
      ? h('div', { class: `perm-result ${item.state}` }, { allowed: '✓ Allowed', denied: '✗ Denied', cancelled: '– Cancelled' }[item.state], item.answer ? ` · ${item.answer}` : '')
      : [
          feedback,
          h(
            'div',
            { class: 'row perm-actions' },
            h('button', { class: 'btn primary', onclick: () => answer(run, item, { behavior: 'allow', label: 'once' }) }, 'Allow'),
            (item.suggestions || []).slice(0, 2).map((s) => h('button', { class: 'btn', onclick: () => answer(run, item, { behavior: 'allow', updatedPermissions: [s], label: suggestionLabel(s) }) }, suggestionLabel(s))),
            h('div', { style: 'flex:1' }),
            h(
              'button',
              {
                class: 'btn ghost danger',
                onclick: () => {
                  if (feedback.hidden) {
                    feedback.hidden = false;
                    feedback.focus();
                    return;
                  }
                  answer(run, item, { behavior: 'deny', message: feedback.value.trim() || 'The user declined this.', label: feedback.value.trim() });
                },
              },
              'Deny',
            ),
          ),
        ],
  );
}

function questionCard(run, item, resolved) {
  const qs = item.input?.questions || [];
  const picked = qs.map(() => new Set());
  const other = qs.map(() => '');
  const submit = h('button', { class: 'btn primary', disabled: true }, 'Send answer');
  const ready = () => (submit.disabled = !qs.every((q, i) => picked[i].size || other[i].trim()));
  const blocks = qs.map((q, i) => {
    const opts = h('div', { class: 'q-options' });
    const draw = () =>
      opts.replaceChildren(
        ...(q.options || []).map((o) =>
          h(
            'button',
            {
              class: `q-option ${picked[i].has(o.label) ? 'on' : ''}`,
              disabled: resolved ? true : null,
              onclick: () => {
                if (!q.multiSelect) picked[i].clear();
                picked[i].has(o.label) ? picked[i].delete(o.label) : picked[i].add(o.label);
                draw();
                ready();
              },
            },
            h('span', { class: 'q-label' }, o.label),
            o.description ? h('span', { class: 'q-desc' }, o.description) : null,
          ),
        ),
      );
    draw();
    const otherInput = h('input', {
      type: 'text',
      placeholder: 'Or type your own answer',
      disabled: resolved ? true : null,
      oninput: (e) => {
        other[i] = e.target.value;
        ready();
      },
    });
    return h('div', { class: 'q-block' }, q.header ? h('span', { class: 'pill tiny' }, q.header) : null, h('div', { class: 'q-text' }, q.question), q.multiSelect ? h('div', { class: 'toggle-hint' }, 'Pick one or more') : null, opts, otherInput);
  });
  submit.addEventListener('click', () => {
    const answers = {};
    qs.forEach((q, i) => (answers[q.question] = other[i].trim() || [...picked[i]].join(', ')));
    answer(run, item, { behavior: 'allow', updatedInput: { ...item.input, answers }, label: Object.values(answers).join(' · ') });
  });
  return h(
    'div',
    { class: `perm-card question ${item.state}` },
    h('div', { class: 'perm-title' }, h('span', { class: 'perm-icon' }, '?'), 'Claude has a question'),
    blocks,
    resolved ? h('div', { class: `perm-result ${item.state}` }, item.state === 'allowed' ? `✓ Answered${item.answer ? `: ${item.answer}` : ''}` : '– Not answered') : h('div', { class: 'row perm-actions' }, submit, h('div', { style: 'flex:1' }), h('button', { class: 'btn ghost', onclick: () => answer(run, item, { behavior: 'deny', message: 'The user chose not to answer.' }) }, 'Skip')),
  );
}

function planCard(run, item, resolved) {
  const feedback = h('input', { type: 'text', placeholder: 'What should change in the plan?', class: 'perm-feedback', hidden: true });
  const approve = (mode, label) => {
    answer(run, item, { behavior: 'allow', label });
    api.liveMode({ id: run.id, mode });
  };
  return h(
    'div',
    { class: `perm-card plan ${item.state}` },
    h('div', { class: 'perm-title' }, h('span', { class: 'perm-icon' }, '☰'), 'Claude has a plan'),
    h('div', { class: 'plan-body' }, md(item.input?.plan || '')),
    resolved
      ? h('div', { class: `perm-result ${item.state}` }, item.state === 'allowed' ? `✓ Approved${item.answer ? ` · ${item.answer}` : ''}` : item.state === 'denied' ? '✎ Sent back for changes' : '– Cancelled')
      : [
          feedback,
          h(
            'div',
            { class: 'row perm-actions' },
            h('button', { class: 'btn primary', onclick: () => approve('acceptEdits', 'auto-accept edits') }, 'Approve · auto-accept edits'),
            h('button', { class: 'btn', onclick: () => approve('default', 'ask before changes') }, 'Approve · ask before changes'),
            h('div', { style: 'flex:1' }),
            h(
              'button',
              {
                class: 'btn ghost',
                onclick: () => {
                  if (feedback.hidden) {
                    feedback.hidden = false;
                    feedback.focus();
                    return;
                  }
                  answer(run, item, { behavior: 'deny', message: `Keep planning. ${feedback.value.trim()}`.trim() });
                },
              },
              'Keep planning…',
            ),
          ),
        ],
  );
}

// ---- new session -----------------------------------------------------------------------
function newSessionForm() {
  const folders = [...new Set([state.settings?.defaultFolder, localStorage.getItem('lastStartFolder'), ...recentFolders()].filter(Boolean))];
  let cwd = folders[0] || '';
  let mode = localStorage.getItem('liveMode') || 'default';
  const folderSel = h('select', {});
  const drawFolders = () =>
    folderSel.replaceChildren(...[...new Set([cwd, ...folders].filter(Boolean))].map((f) => h('option', { value: f, selected: f === cwd ? true : null }, home(f))), h('option', { value: '__pick' }, 'Choose another folder…'));
  folderSel.addEventListener('change', async () => {
    if (folderSel.value === '__pick') {
      const f = await api.pickFolder(cwd);
      if (f) cwd = f;
    } else cwd = folderSel.value;
    drawFolders();
  });
  drawFolders();
  const modes = h('div', { class: 'seg' });
  const drawModes = () =>
    modes.replaceChildren(
      ...LIVE_MODES.map(([v, l]) =>
        h(
          'button',
          {
            class: mode === v ? 'on' : '',
            onclick: () => {
              mode = v;
              drawModes();
            },
          },
          l,
        ),
      ),
    );
  drawModes();
  const text = h('textarea', { rows: 5, class: 'live-input big', placeholder: 'What should Claude do? e.g. “Find why the invoice export test is flaky and fix it.”' });
  const start = async () => {
    if (!cwd) return toast('Pick a project folder first');
    if (!text.value.trim()) return text.focus();
    localStorage.setItem('liveMode', mode);
    localStorage.setItem('lastStartFolder', cwd);
    try {
      const run = await api.liveStart({ cwd, prompt: text.value, mode });
      state.liveRuns[run.id] = run;
      openLiveRun(run.id);
    } catch (e) {
      toast(cleanErr(e));
    }
  };
  text.addEventListener('keydown', (e) => e.key === 'Enter' && e.metaKey && start());
  const recent = state.sessions.filter((s) => !s.live && !liveRunFor(s.id)).slice(0, 5);
  setTimeout(() => text.focus(), 0);
  return h(
    'div',
    { class: 'live-new-form' },
    h('div', { class: 'title-input', style: 'border:none' }, 'New Claude session'),
    h('div', { class: 'muted', style: 'margin-bottom:6px' }, 'Claude works in the folder you pick, using your Claude Code setup. You’ll see every step here and approve anything it needs.'),
    h('label', { class: 'field-label' }, 'Project folder'),
    folderSel,
    h('label', { class: 'field-label' }, 'Mode'),
    modes,
    h('label', { class: 'field-label' }, 'What should Claude do?'),
    text,
    h('div', { class: 'row', style: 'margin-top:12px' }, h('span', { class: 'toggle-hint' }, '⌘↩ to start'), h('div', { style: 'flex:1' }), h('button', { class: 'btn primary', onclick: start }, 'Start Claude ✦')),
    recent.length
      ? card(
          'Or continue a recent session',
          null,
          recent.map((s) =>
            h(
              'div',
              { class: 'sess-row' },
              h('div', { class: 'grow' }, h('div', { class: 't' }, s.title), h('div', { class: 'm' }, h('span', {}, folder(s.cwd)), h('span', {}, ago(s.modifiedAt)))),
              h('button', { class: 'btn small', onclick: () => continueInPitstack(s.id, s.cwd) }, 'Continue here'),
            ),
          ),
        )
      : null,
  );
}

async function removeRun(id) {
  await api.liveRemove(id);
  delete state.liveRuns[id];
  delete state.liveItems[id];
  select(null);
}

// ---- live updates ------------------------------------------------------------------------
function patchItem(runId, item) {
  if (!liveUI || liveUI.runId !== runId) return;
  const feed = liveUI.feed;
  const nearBottom = feed.scrollTop + feed.clientHeight >= feed.scrollHeight - 120;
  const run = state.liveRuns[runId];
  const fresh = renderLiveItem(run, item);
  const old = feed.querySelector(`[data-id="${item.id}"]`);
  if (old) old.replaceWith(fresh);
  else {
    feed.querySelector('.live-empty')?.remove();
    feed.insertBefore(fresh, liveUI.working);
  }
  if (nearBottom || item.type === 'user' || item.type === 'permission') feed.scrollTop = feed.scrollHeight;
}

api.on('live:item', ({ runId, item }) => {
  const list = state.liveItems[runId];
  if (list) {
    const i = list.findIndex((x) => x.id === item.id);
    if (i >= 0) list[i] = item;
    else list.push(item);
  }
  patchItem(runId, item);
});
api.on('live:summary', (s) => {
  const before = state.liveRuns[s.id];
  state.liveRuns[s.id] = s;
  if (liveUI && liveUI.runId === s.id) {
    drawLiveHead(s);
    syncWorking(s);
  }
  // Sidebar counts and the list (cheap); keep the detail pane as is.
  if (!before || before.status !== s.status || before.pending !== s.pending || before.title !== s.title || state.view === 'live') render({ keepDetail: true });
});
api.on('live:todos', ({ runId, todos }) => {
  state.liveTodos[runId] = todos;
  drawPlan(runId);
});
api.on('live:focus', (id) => openLiveRun(id));

api.liveList().then((runs) => {
  for (const r of runs) state.liveRuns[r.id] = r;
  render({ keepDetail: isEditing() });
});
