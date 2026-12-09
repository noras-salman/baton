// Fetches your open PRs using the GitHub CLI's existing login (gh auth) — no new credentials.
const { execFile } = require('child_process');
const fs = require('fs');

// Apps launched from Finder get a minimal PATH, so look in the usual install locations.
function ghPath() {
  const candidates =
    process.platform === 'win32'
      ? [`${process.env.ProgramFiles || 'C:\\Program Files'}\\GitHub CLI\\gh.exe`, `${process.env.LOCALAPPDATA || ''}\\Programs\\GitHub CLI\\gh.exe`]
      : ['/opt/homebrew/bin/gh', '/usr/local/bin/gh', '/usr/bin/gh', '/home/linuxbrew/.linuxbrew/bin/gh', '/snap/bin/gh'];
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return 'gh';
}

const AUTHOR = 'author { login __typename }';
const PR_FIELDS = `
  ... on PullRequest {
    number title url isDraft createdAt updatedAt
    headRefName headRefOid baseRefName mergeable reviewDecision
    autoMergeRequest { enabledAt mergeMethod }
    additions deletions
    ${AUTHOR}
    repository { nameWithOwner squashMergeAllowed mergeCommitAllowed rebaseMergeAllowed autoMergeAllowed deleteBranchOnMerge viewerDefaultMergeMethod }
    commits(last: 1) { nodes { commit { statusCheckRollup { state contexts(first: 100) { nodes {
      __typename
      ... on CheckRun { name status conclusion startedAt checkSuite { workflowRun { workflow { name } } } }
      ... on StatusContext { context state createdAt }
    } } } } } }
    reviewThreads(first: 60) {
      nodes { id isResolved comments(last: 1) { nodes { id ${AUTHOR} body url createdAt } } }
    }
    reviews(last: 15) { nodes { id state ${AUTHOR} body url submittedAt } }
    comments(last: 15) { nodes { id ${AUTHOR} body url createdAt } }
  }`;

// Small pages: large PR searches with nested threads tend to 502 on GitHub's side.
const PAGE = 15;
const searchQuery = (q, after) => `
query {
  viewer { login }
  search(query: "${q}", type: ISSUE, first: ${PAGE}${after ? `, after: "${after}"` : ''}) {
    pageInfo { hasNextPage endCursor }
    nodes { ${PR_FIELDS} }
  }
}`;

function run(args) {
  return new Promise((resolve, reject) => {
    execFile(ghPath(), args, { maxBuffer: 64 * 1024 * 1024, timeout: 60000 }, (err, out, stderr) => {
      if (err) {
        const msg = err.code === 'ENOENT' ? 'GitHub CLI (gh) not found. Install it with `brew install gh`.' : (stderr || err.message).trim();
        return reject(new Error(msg));
      }
      resolve(out);
    });
  });
}

const isBot = (a) => !a || a.__typename === 'Bot' || /\[bot\]$/.test(a.login || '');
// Bots plus AI review accounts that run as regular users (e.g. "*-review-agent").
const isAutomated = (a) => isBot(a) || /(^|[-_])(bot|agent|ai)([-_]|$)|review-?agent|copilot|coderabbit/i.test(a?.login || '');
// Plain-text preview of a markdown/HTML comment body.
const snippet = (s) =>
  String(s || '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/```[\s\S]*?```/g, ' [code] ')
    .replace(/<[^>]+>/g, '')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/[*_`#>]+/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 280);

// GitHub's rollup state counts every run on the commit, including runs that were cancelled
// and then superseded by a newer run of the same check (common with re-runs and
// "cancel in progress" workflows). Like `gh pr checks` and GitHub's checks list, keep only
// the most recently started run of each check, then decide from those.
const FAILING = new Set(['FAILURE', 'TIMED_OUT', 'STARTUP_FAILURE', 'ACTION_REQUIRED', 'ERROR', 'CANCELLED']);
const WAITING = new Set(['PENDING', 'EXPECTED', 'QUEUED', 'IN_PROGRESS', 'WAITING', 'REQUESTED']);
function checksState(rollup) {
  if (!rollup) return null;
  const nodes = rollup.contexts?.nodes || [];
  if (!nodes.length) return rollup.state || null;
  const latest = new Map();
  for (const c of nodes) {
    const isRun = c.__typename === 'CheckRun';
    const key = isRun ? `${c.checkSuite?.workflowRun?.workflow?.name || ''}|${c.name}` : `status|${c.context}`;
    const at = Date.parse(isRun ? c.startedAt : c.createdAt) || 0;
    // GitHub sometimes leaves a finished run's status at IN_PROGRESS while its conclusion
    // and completedAt are filled in; a conclusion means the run is over.
    const outcome = isRun ? (c.status === 'COMPLETED' || c.conclusion ? c.conclusion : c.status) : c.state;
    const prev = latest.get(key);
    if (!prev || at >= prev.at) latest.set(key, { at, outcome });
  }
  const outcomes = [...latest.values()].map((x) => x.outcome);
  if (outcomes.some((o) => FAILING.has(o))) return 'FAILURE';
  if (outcomes.some((o) => WAITING.has(o))) return 'PENDING';
  return 'SUCCESS';
}

function normalize(n, viewer) {
  if (!n || !n.url) return null;
  const threads = n.reviewThreads?.nodes || [];
  const unresolved = threads.filter((t) => !t.isResolved);
  // A thread needs a response when someone other than you spoke last.
  const awaiting = unresolved.filter((t) => {
    const last = t.comments?.nodes?.[0];
    return last && last.author?.login !== viewer;
  });

  // Every comment from someone else that could be "new" — used for notifications.
  const incoming = [];
  for (const t of threads) {
    const c = t.comments?.nodes?.[0];
    if (c && c.author?.login !== viewer) incoming.push({ id: c.id, author: c.author?.login || 'ghost', bot: isAutomated(c.author), body: snippet(c.body), url: c.url, at: c.createdAt, kind: 'review comment' });
  }
  for (const r of n.reviews?.nodes || []) {
    if (r.author?.login === viewer) continue;
    if (!r.body && r.state !== 'CHANGES_REQUESTED' && r.state !== 'APPROVED') continue;
    const kind = r.state === 'CHANGES_REQUESTED' ? 'requested changes' : r.state === 'APPROVED' ? 'approved' : 'reviewed';
    incoming.push({ id: r.id, author: r.author?.login || 'ghost', bot: isAutomated(r.author), body: snippet(r.body), url: r.url, at: r.submittedAt, kind });
  }
  for (const c of n.comments?.nodes || []) {
    if (c.author?.login === viewer || isBot(c.author)) continue; // skip CI/deploy bot chatter on the conversation tab
    incoming.push({ id: c.id, author: c.author?.login || 'ghost', bot: isAutomated(c.author), body: snippet(c.body), url: c.url, at: c.createdAt, kind: 'comment' });
  }
  incoming.sort((a, b) => String(a.at).localeCompare(String(b.at)));

  return {
    url: n.url,
    number: n.number,
    title: n.title,
    repo: n.repository?.nameWithOwner || '',
    headSha: n.headRefOid,
    autoMerge: n.autoMergeRequest ? { since: n.autoMergeRequest.enabledAt, method: n.autoMergeRequest.mergeMethod } : null,
    mergeOptions: n.repository
      ? {
          methods: [
            n.repository.squashMergeAllowed && 'SQUASH',
            n.repository.mergeCommitAllowed && 'MERGE',
            n.repository.rebaseMergeAllowed && 'REBASE',
          ].filter(Boolean),
          defaultMethod: n.repository.viewerDefaultMergeMethod,
          autoMergeAllowed: n.repository.autoMergeAllowed,
          deletesBranch: n.repository.deleteBranchOnMerge, // repo deletes head branches itself
        }
      : null,
    author: n.author?.login || '',
    draft: n.isDraft,
    branch: n.headRefName,
    base: n.baseRefName,
    createdAt: n.createdAt,
    updatedAt: n.updatedAt,
    mergeable: n.mergeable, // MERGEABLE | CONFLICTING | UNKNOWN
    reviewDecision: n.reviewDecision, // APPROVED | CHANGES_REQUESTED | REVIEW_REQUIRED | null
    checks: checksState(n.commits?.nodes?.[0]?.commit?.statusCheckRollup), // SUCCESS | FAILURE | PENDING | null
    unresolvedThreads: unresolved.length,
    awaitingReply: awaiting.length,
    incoming: incoming.slice(-40),
    additions: n.additions,
    deletions: n.deletions,
  };
}

async function search(q, max) {
  const prs = [];
  let after = null;
  let viewer = '';
  while (prs.length < max) {
    const out = await run(['api', 'graphql', '-f', `query=${searchQuery(q, after)}`]);
    const { data, errors } = JSON.parse(out);
    if (!data && errors) throw new Error(errors.map((e) => e.message).join('; '));
    viewer = data.viewer.login;
    prs.push(...data.search.nodes.map((n) => normalize(n, viewer)).filter(Boolean));
    if (!data.search.pageInfo.hasNextPage) break;
    after = data.search.pageInfo.endCursor;
  }
  return { viewer, prs: prs.slice(0, max) };
}

async function fetchPRs() {
  const [mine, review] = await Promise.all([
    search('is:open is:pr author:@me archived:false sort:updated-desc', 100),
    search('is:open is:pr review-requested:@me archived:false sort:updated-desc', 60),
  ]);
  return { viewer: mine.viewer, mine: mine.prs, review: review.prs, fetchedAt: new Date().toISOString() };
}

// Merge (or queue auto-merge for) a PR. --match-head-commit makes GitHub refuse if the branch
// moved since Pitstack showed it to you. Runs outside any checkout so --delete-branch only
// touches the remote branch.
const FLAG = { SQUASH: '--squash', MERGE: '--merge', REBASE: '--rebase' };
async function mergePR(url, { method, deleteBranch, auto, headSha }) {
  if (!/^https:\/\/github\.com\/[^/]+\/[^/]+\/pull\/\d+$/.test(url)) throw new Error('Not a GitHub pull request URL');
  if (!FLAG[method]) throw new Error(`Unknown merge method ${method}`);
  const args = ['pr', 'merge', url, FLAG[method]];
  if (auto) args.push('--auto');
  if (deleteBranch) args.push('--delete-branch');
  if (headSha) args.push('--match-head-commit', headSha);
  return new Promise((resolve, reject) => {
    execFile(ghPath(), args, { cwd: require('os').tmpdir(), timeout: 120000 }, (err, out, stderr) => {
      if (err) return reject(new Error((stderr || err.message).trim().split('\n').slice(-3).join(' ')));
      resolve((out || stderr || '').trim());
    });
  });
}

async function disableAutoMerge(url) {
  return new Promise((resolve, reject) =>
    execFile(ghPath(), ['pr', 'merge', url, '--disable-auto'], { cwd: require('os').tmpdir(), timeout: 60000 }, (err, out, stderr) =>
      err ? reject(new Error((stderr || err.message).trim())) : resolve(out.trim()),
    ),
  );
}

// Full conversation for one PR: description, review threads, reviews, and comments.
const CONVO_QUERY = `
query($url: URI!) {
  resource(url: $url) {
    ... on PullRequest {
      body createdAt author { login }
      comments(first: 100) { nodes { id author { login __typename } body createdAt url } }
      reviews(first: 100) { nodes { id state author { login __typename } body submittedAt url } }
      reviewThreads(first: 100) {
        nodes {
          id isResolved isOutdated path line
          comments(first: 50) { nodes { id author { login __typename } body createdAt url } }
        }
      }
    }
  }
}`;

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'", apos: "'", nbsp: ' ' };
const cleanBody = (s) =>
  String(s || '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/\r/g, '')
    .replace(/<a\s[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi, (_m, href, text) => {
      const t = text.replace(/<[^>]+>/g, '').trim();
      return t && t !== href ? `[${t}](${href})` : href;
    })
    .replace(/<img\s[^>]*alt="([^"]*)"[^>]*>/gi, (_m, alt) => (alt ? `[${alt}]` : ''))
    .replace(/<br\s*\/?>|<\/(p|div|li|tr|h\d|summary|details)>/gi, '\n')
    .replace(/<li[^>]*>/gi, '• ')
    .replace(/<[^>]+>/g, '')
    .replace(/&(amp|lt|gt|quot|#39|apos|nbsp);/g, (_m, e) => ENTITIES[e])
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
const who = (a) => ({ login: a?.login || 'ghost', bot: isAutomated(a) });

async function fetchPRConversation(url) {
  const out = await run(['api', 'graphql', '-f', `query=${CONVO_QUERY}`, '-F', `url=${url}`]);
  const { data, errors } = JSON.parse(out);
  const pr = data && data.resource;
  if (!pr) throw new Error((errors || []).map((e) => e.message).join('; ') || 'PR not found');
  return {
    url,
    fetchedAt: new Date().toISOString(),
    description: { author: pr.author?.login || 'ghost', at: pr.createdAt, body: cleanBody(pr.body) },
    comments: pr.comments.nodes.map((c) => ({ id: c.id, ...who(c.author), body: cleanBody(c.body), at: c.createdAt, url: c.url })),
    reviews: pr.reviews.nodes
      .filter((r) => r.body || r.state === 'APPROVED' || r.state === 'CHANGES_REQUESTED')
      .map((r) => ({ id: r.id, ...who(r.author), state: r.state, body: cleanBody(r.body), at: r.submittedAt, url: r.url })),
    threads: pr.reviewThreads.nodes.map((t) => ({
      id: t.id,
      resolved: t.isResolved,
      outdated: t.isOutdated,
      path: t.path,
      line: t.line,
      comments: t.comments.nodes.map((c) => ({ id: c.id, ...who(c.author), body: cleanBody(c.body), at: c.createdAt, url: c.url })),
    })),
  };
}

// Approve a PR with your gh login, optionally with a comment.
async function approvePR(url, body) {
  if (!/^https:\/\/github\.com\/[^/]+\/[^/]+\/pull\/\d+$/.test(url)) throw new Error('Not a GitHub pull request URL');
  const args = ['pr', 'review', url, '--approve'];
  if (body && body.trim()) args.push('--body', body.trim());
  return new Promise((resolve, reject) =>
    execFile(ghPath(), args, { cwd: require('os').tmpdir(), timeout: 60000 }, (err, out, stderr) =>
      err ? reject(new Error((stderr || err.message).trim().split('\n').slice(-2).join(' '))) : resolve((out || stderr || '').trim()),
    ),
  );
}

// ---- CI checks ----------------------------------------------------------------------
// gh exits non-zero when checks fail (1) or are pending (8) but still prints the JSON.
function ghOutput(args, timeout = 60000) {
  return new Promise((resolve, reject) => {
    execFile(ghPath(), args, { maxBuffer: 32 * 1024 * 1024, timeout, cwd: require('os').tmpdir() }, (err, out, stderr) => {
      if (out && out.trim()) return resolve(out);
      if (err) return reject(new Error((stderr || err.message).trim().split('\n').slice(-2).join(' ')));
      resolve(out);
    });
  });
}

const repoOf = (url) => (/github\.com\/([^/]+\/[^/]+)\/pull\/\d+/.exec(url) || [])[1];
const actionsIds = (link) => {
  const m = /\/actions\/runs\/(\d+)\/job\/(\d+)/.exec(link || '');
  return m ? { runId: m[1], jobId: m[2] } : null;
};
const ORDER = { fail: 0, cancel: 1, pending: 2, skipping: 3, pass: 4 };

// Every check on the PR's latest commit; failed GitHub Actions jobs also get the failed step names.
const CONCLUSION_BUCKET = { success: 'pass', neutral: 'pass', skipped: 'skipping', cancelled: 'cancel', failure: 'fail', timed_out: 'fail', action_required: 'fail', startup_failure: 'fail' };
async function fetchPRChecks(url) {
  const repo = repoOf(url);
  if (!repo) throw new Error('Not a GitHub pull request URL');
  const out = await ghOutput(['pr', 'checks', url, '--json', 'name,state,bucket,link,workflow,description,startedAt,completedAt']);
  const checks = JSON.parse(out || '[]').map((c) => ({ ...c, ...(actionsIds(c.link) || {}) }));
  // A "pending" check with a real completedAt can be a finished job whose status GitHub never
  // updated. Ask the jobs API for its conclusion and file it under that.
  await Promise.all(
    checks
      .filter((c) => c.bucket === 'pending' && c.jobId && c.completedAt && !c.completedAt.startsWith('0001'))
      .slice(0, 20)
      .map(async (c) => {
        try {
          const conclusion = (await ghOutput(['api', `repos/${repo}/actions/jobs/${c.jobId}`, '--jq', '.conclusion // ""'])).trim();
          const bucket = CONCLUSION_BUCKET[conclusion];
          if (bucket) Object.assign(c, { bucket, state: conclusion.toUpperCase() });
        } catch {
          /* leave it pending */
        }
      }),
  );
  await Promise.all(
    checks
      .filter((c) => c.bucket === 'fail' && c.jobId)
      .slice(0, 10)
      .map(async (c) => {
        try {
          const steps = JSON.parse(await ghOutput(['api', `repos/${repo}/actions/jobs/${c.jobId}`, '--jq', '[.steps[] | select(.conclusion == "failure") | .name]']));
          c.failedSteps = steps;
        } catch {
          /* steps are a nice-to-have */
        }
      }),
  );
  checks.sort((a, b) => (ORDER[a.bucket] ?? 5) - (ORDER[b.bucket] ?? 5) || a.name.localeCompare(b.name));
  return { url, repo, checks, fetchedAt: new Date().toISOString() };
}

// The failing part of a job's log. gh labels every log line "UNKNOWN STEP", so instead we
// take the failed step's start/end times from the jobs API and keep the log lines written
// in that window. Job logs are available as soon as the job finishes (not the whole run).
const TS = /^\uFEFF?(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z)\s?/;
async function fetchCheckLog(repo, jobId) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo) || !/^\d+$/.test(String(jobId))) throw new Error('Bad check reference');
  const job = JSON.parse(await ghOutput(['api', `repos/${repo}/actions/jobs/${jobId}`]));
  if (job.status !== 'completed') throw new Error('This job is still running; its log will be here when it finishes.');
  const failed = (job.steps || []).filter((st) => st.conclusion === 'failure');
  const raw = await ghOutput(['api', `repos/${repo}/actions/jobs/${jobId}/logs`], 120000);
  let rows = raw.split('\n').map((l) => {
    const m = TS.exec(l);
    return { t: m ? Date.parse(m[1]) : NaN, text: (m ? l.slice(m[0].length) : l).replace(/\x1b\[[0-9;]*m/g, '') };
  });
  // Lines without a timestamp continue the previous line.
  for (let i = 1; i < rows.length; i++) if (Number.isNaN(rows[i].t)) rows[i].t = rows[i - 1].t;
  let step = null;
  if (failed.length) {
    const from = Math.min(...failed.map((st) => Date.parse(st.started_at))) - 1000;
    const to = Math.max(...failed.map((st) => Date.parse(st.completed_at || job.completed_at))) + 1000;
    const inStep = rows.filter((r) => r.t >= from && r.t <= to);
    // Teardown can start in the same second the step ends; it always opens with this line.
    const cut = inStep.findIndex((r) => r.text.startsWith('Post job cleanup.'));
    if (cut > 0) inStep.length = cut;
    if (inStep.length) {
      rows = inStep;
      step = failed.map((st) => st.name).join(', ');
    }
  }
  const NOISE = /^(##\[(start-action|end-action|endgroup|debug)|Post job cleanup\.|Cleaning up orphan processes)/;
  const lines = rows
    .map((r) => r.text)
    .filter((l) => !NOISE.test(l))
    .filter((l, i, arr) => l.trim() || (i > 0 && arr[i - 1].trim()));
  const errors = [...new Set(lines.filter((l) => l.startsWith('##[error]')).map((l) => l.slice(9).trim()))].slice(-8);
  return { step, lines: lines.slice(-80).map((l) => l.replace(/^##\[(error|warning|group|endgroup)\]/, '')), errors, total: lines.length };
}

// Re-run only the failed jobs of a workflow run.
async function rerunFailed(repo, runId) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo) || !/^\d+$/.test(String(runId))) throw new Error('Bad run reference');
  return new Promise((resolve, reject) =>
    execFile(ghPath(), ['run', 'rerun', String(runId), '--failed', '-R', repo], { timeout: 60000 }, (err, out, stderr) =>
      err ? reject(new Error((stderr || err.message).trim().split('\n').slice(-2).join(' '))) : resolve((out || stderr).trim()),
    ),
  );
}

module.exports = { fetchPRs, mergePR, disableAutoMerge, fetchPRConversation, approvePR, fetchPRChecks, fetchCheckLog, rerunFailed };
