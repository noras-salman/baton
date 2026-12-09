/* global api, state, h, $, md, toast, ago, render, select, card, avatar, openNewTask, isEditing, renderDetail */
// Slack inbox: what needs you in Slack, found every few minutes by your own Claude Code
// through its Slack connector (read-only, no Slack API key).

state.slack = null; // view model from main (status, settings, items)
state.slackShowHandled = false;

const slackNeedsCount = () => (state.slack?.items || []).filter((i) => i.status === 'needs_reply' && !i.dismissed).length;

async function loadSlack() {
  state.slack = await api.slackGet();
}

function openSlackItem(id) {
  state.view = 'slack';
  state.search = '';
  $('#search').value = '';
  select(id);
}

const GROUPS = [
  ['needs_reply', 'Needs your reply'],
  ['fyi', 'FYI'],
  ['done', 'Handled'],
];
const KIND_LABEL = { dm: 'DM', mention: 'Mention', thread_reply: 'Thread' };

function slackHeadActions() {
  const s = state.slack;
  if (!s || !s.available) return [];
  return [
    h(
      'button',
      { class: 'btn small', disabled: s.running ? true : null, title: 'Check Slack now', onclick: () => api.slackRefresh() },
      s.running ? h('span', { class: 'ci-spin' }) : null,
      s.running ? ' Checking…' : 'Refresh',
    ),
  ];
}

const hourLabel = (h) => `${String(h).padStart(2, '0')}:00`;
const hoursLabel = (st) => `${hourLabel(st.fromHour)}–${hourLabel(st.toHour)}${st.weekdaysOnly ? ', weekdays' : ''}`;
function whenLabel(iso) {
  const d = new Date(iso);
  const today = new Date();
  const tomorrow = new Date(today.getTime() + 86400000);
  const t = d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  if (d.toDateString() === today.toDateString()) return `at ${t}`;
  if (d.toDateString() === tomorrow.toDateString()) return `tomorrow at ${t}`;
  return `${d.toLocaleDateString(undefined, { weekday: 'long' })} at ${t}`;
}

function slackStatusLine(s) {
  const bits = [];
  if (s.running) bits.push('Checking Slack now…');
  else if (s.lastRunAt) bits.push(`Checked ${ago(s.lastRunAt)}`);
  if (s.settings.enabled && s.inHours && s.nextRunAt && !s.running) {
    const mins = Math.max(0, Math.round((new Date(s.nextRunAt) - Date.now()) / 60000));
    bits.push(mins ? `next check in ${mins} min` : 'next check soon');
  }
  if (!s.settings.enabled) bits.push('automatic checks are off');
  else if (!s.inHours) bits.push(`paused outside your hours (${hoursLabel(s.settings)})${s.nextOpen ? `, resumes ${whenLabel(s.nextOpen)}` : ''}`);
  if (s.lastCost) bits.push(`last check ≈ $${s.lastCost.toFixed(2)}`);
  return h('div', { class: `slack-status ${s.lastError ? 'err' : ''}` }, s.lastError ? `Last check failed: ${s.lastError}` : bits.join(' · '));
}

function slackUnavailable(s) {
  const checking = s.state === 'checking' || !s.checked;
  return h(
    'div',
    { class: 'empty slack-empty' },
    checking
      ? [h('span', { class: 'spinner' }), h('div', {}, 'Looking for Slack in your Claude Code setup…')]
      : [
          h('div', { class: 'slack-empty-title' }, s.state === 'needs-auth' ? 'Slack needs you to sign in again' : 'Slack isn’t connected to Claude Code'),
          h(
            'div',
            {},
            s.state === 'needs-auth'
              ? 'Claude Code found Slack but its sign-in expired. Reconnect it, then check again.'
              : 'Pitstack reads Slack through Claude Code, so there’s no Slack key to set up here. Connect Slack once in claude.ai (Settings → Connectors → Slack), or add a Slack MCP server to Claude Code, then check again.',
          ),
          h('button', { class: 'btn', style: 'margin-top:12px', onclick: () => api.slackDetect().then((v) => ((state.slack = v), render())) }, 'Check again'),
        ],
  );
}

function slackList(list) {
  const s = state.slack;
  if (!s) {
    list.append(h('div', { class: 'empty' }, 'Loading…'));
    return;
  }
  if (!s.available) return list.append(slackUnavailable(s));
  list.append(slackStatusLine(s));
  if (!s.settings.enabled)
    list.append(
      h(
        'div',
        { class: 'slack-off' },
        h('span', {}, 'Automatic checks are off.'),
        h('button', { class: 'btn small', onclick: () => api.slackSettings({ enabled: true }).then((v) => ((state.slack = v), render())) }, 'Turn on'),
      ),
    );
  const q = state.search.trim().toLowerCase();
  const items = s.items.filter((i) => !q || [i.from, i.channel, i.text, i.why].join(' ').toLowerCase().includes(q));
  if (!items.length) {
    list.append(h('div', { class: 'empty' }, s.lastRunAt ? 'Nothing in Slack needs you right now.' : 'The first check runs shortly after Pitstack starts.'));
    return;
  }
  for (const [status, label] of GROUPS) {
    const group = items.filter((i) => (status === 'done' ? i.status === 'done' || i.dismissed : i.status === status && !i.dismissed));
    if (!group.length) continue;
    const collapsed = status === 'done' && !state.slackShowHandled;
    list.append(
      h(
        'div',
        { class: 'section-head' },
        h('span', {}, label),
        status === 'done'
          ? h(
              'button',
              {
                class: 'link-btn',
                onclick: () => {
                  state.slackShowHandled = !state.slackShowHandled;
                  render({ keepDetail: true });
                },
              },
              collapsed ? `Show ${group.length}` : 'Hide',
            )
          : h('span', {}, group.length),
      ),
    );
    if (collapsed) continue;
    for (const i of group)
      list.append(
        h(
          'div',
          { class: `item slack-item ${i.status} ${i.dismissed ? 'dismissed' : ''} ${state.selected === i.id ? 'selected' : ''}`, onclick: () => select(i.id) },
          avatar(i.from),
          h(
            'div',
            { class: 'item-main' },
            h('div', { class: 'item-title' }, i.why || i.text),
            h('div', { class: 'item-meta' }, h('span', {}, i.from), h('span', { class: 'mono' }, i.channel), h('span', { class: 'pill tiny' }, KIND_LABEL[i.kind] || i.kind), h('span', {}, ago(i.ts))),
          ),
        ),
      );
  }
}

function slackDetail() {
  const s = state.slack;
  const i = s?.items.find((x) => x.id === state.selected);
  if (!i) {
    return h(
      'div',
      { class: 'detail-empty' },
      h(
        'div',
        { style: 'max-width:420px' },
        h('div', { class: 'slack-empty-title' }, 'Slack inbox'),
        h('div', {}, 'Every few minutes Pitstack asks your Claude Code to look through Slack for DMs, mentions and thread replies that need you. It only reads; it never sends anything.'),
        s?.available ? h('div', { class: 'toggle-hint', style: 'margin-top:10px' }, 'Change how often it checks in Settings → Slack inbox.') : null,
      ),
    );
  }
  const handled = i.status === 'done' || i.dismissed;
  return h(
    'div',
    {},
    h('div', { class: 'title-input', style: 'border:none' }, i.why || 'Slack message'),
    h(
      'div',
      { class: 'row', style: 'margin-top:8px' },
      h('span', { class: `pill ${i.status === 'needs_reply' && !i.dismissed ? 'wait' : i.status === 'done' || i.dismissed ? 'ok' : ''}` }, i.dismissed ? 'Marked handled' : { needs_reply: 'Needs your reply', fyi: 'FYI', done: 'Handled' }[i.status]),
      h('span', { class: 'pill' }, KIND_LABEL[i.kind] || i.kind),
      h('span', { class: 'pill mono' }, i.channel),
      h('span', { class: 'pill' }, ago(i.ts)),
    ),
    h(
      'div',
      { class: 'row', style: 'margin-top:14px' },
      i.url ? h('button', { class: 'btn primary', onclick: () => api.openUrl(i.url) }, 'Open in Slack ↗') : null,
      handled
        ? h('button', { class: 'btn', onclick: () => api.slackItem({ id: i.id, dismissed: false }) }, 'Move back to inbox')
        : h('button', { class: 'btn', onclick: () => api.slackItem({ id: i.id, dismissed: true }) }, '✓ Mark handled'),
      h('button', { class: 'btn', onclick: () => openNewTask({ title: i.why || `Reply to ${i.from}`, prUrls: [], sessionIds: [] }).then(() => fillNotes(`${i.from} in ${i.channel}: ${i.text}\n${i.url || ''}`)) }, '+ Create task'),
    ),
    h('div', { class: 'card slack-msg' }, h('div', { class: 'row', style: 'gap:10px;margin-bottom:8px' }, avatar(i.from), h('b', {}, i.from), h('span', { class: 'muted' }, `in ${i.channel} · ${new Date(i.ts).toLocaleString()}`)), md(i.text)),
    h('div', { class: 'foot-meta' }, `First seen ${ago(i.firstSeen)} · last checked ${ago(i.lastSeen)}`),
  );
}

function fillNotes(text) {
  const notes = document.querySelector('#newTaskForm textarea[name=notes]');
  if (notes && !notes.value) notes.value = text;
}

// ---- Settings card -----------------------------------------------------------------------
function hourSelect(value, disabled, onPick) {
  return h(
    'select',
    { class: 'inline-select', disabled: disabled ? true : null, onchange: (e) => onPick(Number(e.target.value)) },
    Array.from({ length: 24 }, (_, hr) => h('option', { value: hr, selected: value === hr ? true : null }, hourLabel(hr))),
  );
}
function slackSettingsCard() {
  const s = state.slack;
  const box = h('div', { class: 'card', id: 'set-slack' }, h('h3', {}, 'Slack inbox'));
  if (!s) return box;
  const set = async (patch) => {
    state.slack = await api.slackSettings(patch);
    render({ keepDetail: false });
  };
  const status = s.available
    ? `Connected through Claude Code (${s.server}).`
    : s.state === 'needs-auth'
      ? 'Claude Code found Slack, but it needs you to sign in again.'
      : s.state === 'checking' || !s.checked
        ? 'Checking your Claude Code setup…'
        : 'Slack isn’t connected to Claude Code.';
  box.append(
    h('div', { class: 'muted', style: 'margin:-4px 0 10px' }, status, ' ', h('button', { class: 'link-btn', onclick: () => api.slackDetect().then((v) => ((state.slack = v), render())) }, 'Check again')),
    h(
      'label',
      { class: 'toggle row-toggle' },
      h('input', { type: 'checkbox', checked: s.settings.enabled ? true : null, disabled: s.available ? null : true, onchange: (e) => set({ enabled: e.target.checked }) }),
      h('span', {}, h('span', { class: 'toggle-label' }, 'Check Slack for messages that need me'), h('span', { class: 'toggle-hint' }, 'DMs, mentions and thread replies. Claude only reads; it never sends.')),
    ),
    h(
      'label',
      { class: 'toggle row-toggle' },
      h('span', { class: 'toggle-label' }, 'Check every'),
      h(
        'select',
        { class: 'inline-select', onchange: (e) => set({ intervalMin: Number(e.target.value) }) },
        [10, 15, 30, 60].map((m) => h('option', { value: m, selected: s.settings.intervalMin === m ? true : null }, `${m} minutes`)),
      ),
    ),
    h(
      'label',
      { class: 'toggle row-toggle' },
      h('span', { class: 'toggle-label' }, 'Model'),
      h(
        'select',
        { class: 'inline-select', onchange: (e) => set({ model: e.target.value }) },
        [
          ['sonnet', 'Sonnet (recommended)'],
          ['haiku', 'Haiku (cheaper, less careful)'],
        ].map(([v, l]) => h('option', { value: v, selected: s.settings.model === v ? true : null }, l)),
      ),
    ),
    h(
      'label',
      { class: 'toggle row-toggle' },
      h('input', { type: 'checkbox', checked: s.settings.onlyWhenActive ? true : null, onchange: (e) => set({ onlyWhenActive: e.target.checked }) }),
      h('span', {}, h('span', { class: 'toggle-label' }, 'Skip checks while I’m away'), h('span', { class: 'toggle-hint' }, 'No checks after 20 minutes without keyboard or mouse activity')),
    ),
    h(
      'label',
      { class: 'toggle row-toggle' },
      h('input', { type: 'checkbox', checked: s.settings.useHours ? true : null, onchange: (e) => set({ useHours: e.target.checked }) }),
      h('span', {}, h('span', { class: 'toggle-label' }, 'Only check during my working hours'), h('span', { class: 'toggle-hint' }, 'Outside these hours automatic checks pause; Refresh still works.')),
    ),
    h(
      'div',
      { class: 'row hours-row', style: s.settings.useHours ? '' : 'opacity:.5' },
      h('span', { class: 'toggle-label' }, 'From'),
      hourSelect(s.settings.fromHour, !s.settings.useHours, (v) => set({ fromHour: v })),
      h('span', { class: 'toggle-label' }, 'to'),
      hourSelect(s.settings.toHour, !s.settings.useHours, (v) => set({ toHour: v })),
      h(
        'label',
        { class: 'toggle', style: 'margin-left:12px' },
        h('input', { type: 'checkbox', checked: s.settings.weekdaysOnly ? true : null, disabled: s.settings.useHours ? null : true, onchange: (e) => set({ weekdaysOnly: e.target.checked }) }),
        'Weekdays only',
      ),
    ),
    s.settings.useHours && s.settings.fromHour > s.settings.toHour ? h('div', { class: 'toggle-hint', style: 'margin-left:24px' }, `Runs overnight: ${hoursLabel(s.settings)}.`) : null,
    s.settings.useHours && s.settings.fromHour === s.settings.toHour ? h('div', { class: 'toggle-hint', style: 'margin-left:24px' }, 'Same start and end hour means all day.') : null,
    h('div', { class: 'toggle-hint', style: 'margin-top:8px' }, 'Each check uses some of your Claude usage (roughly $0.05–0.40 at API prices, depending on how busy Slack is). Turn on “A Slack message needs my reply” under Notifications to get a banner.'),
  );
  return box;
}

api.on('slack:updated', async () => {
  await loadSlack();
  render({ keepDetail: isEditing() || state.view === 'live' });
});

loadSlack().then(() => render({ keepDetail: isEditing() || state.view === 'live' }));
