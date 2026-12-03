export const FACTORY_BOT = 'wasabi-factory[bot]';
export const SIZE_LIMITS = { lines: 400, files: 15 } as const;
export const HELD_PATHS = [
  '.github/**',
  '.claude/**',
  'wrangler.jsonc',
  'package.json',
  'package-lock.json',
  'voice/package.json',
  'voice/package-lock.json',
  'voice/Dockerfile',
  'src/storage.ts',
  'src/env.ts',
  'scripts/deploy.sh',
  'lint/**',
  'vite.config.ts',
  'AGENTS.md',
] as const;

const STALE_PENDING_MS = 2 * 60 * 60 * 1000;

export type RawPull = {
  number: number;
  state: 'open' | 'closed';
  draft: boolean;
  merged: boolean;
  closed_at: string | null;
  title: string;
  user: { login: string };
  additions: number;
  deletions: number;
  changed_files: number;
  head: { ref: string; sha: string; repo: { full_name: string } | null };
  base: { repo: { full_name: string; owner: { login: string } } };
};
export type RawFile = { filename: string; previous_filename?: string };
export type RawIssue = { number: number; user: { login: string } };
export type RawCheckRun = { id: number; name: string; status: string; conclusion: string | null };
export type RawStatus = {
  context: string;
  state: 'success' | 'failure' | 'error' | 'pending';
  description: string | null;
  target_url: string | null;
  updated_at: string;
};
export type Raw = {
  pull: RawPull;
  files: RawFile[];
  issue: RawIssue | null;
  checkRuns: RawCheckRun[];
  statuses: RawStatus[];
};

export type CheckName = 'verify' | 'discord-e2e';
export type Check =
  | { state: 'success' }
  | { state: 'failure'; conclusion: string }
  | { state: 'running' }
  | { state: 'missing' };
export type Status = {
  state: 'success' | 'failure' | 'error' | 'pending' | 'none';
  description: string;
  url: string | null;
  stale: boolean;
};
export type Facts = {
  pr: number;
  sha: string;
  open: boolean;
  draft: boolean;
  author: string;
  branch: string;
  fork: boolean;
  issue: { number: number; author: string } | null;
  owner: string;
  lines: number;
  fileCount: number;
  paths: string[];
  checks: Record<CheckName, Check>;
  review: Status;
  risk: Status;
};

export type Outcome = 'pass' | 'hold' | 'wait' | 'skip';
export type Verdict = 'merge' | 'hold' | 'wait';
export type Input = { name: string; outcome: Outcome; reason: string };
export type Decision = { verdict: Verdict; needsRisk: boolean; inputs: Input[] };

export function issueNumberOf(branch: string): number | null {
  const match = /^factory\/issue-(\d+)$/.exec(branch);
  return match ? Number(match[1]) : null;
}

export function factsFrom(raw: Raw, now: Date): Facts {
  const { pull } = raw;
  return {
    pr: pull.number,
    sha: pull.head.sha,
    open: pull.state === 'open',
    draft: pull.draft,
    author: pull.user.login,
    branch: pull.head.ref,
    fork: pull.head.repo?.full_name !== pull.base.repo.full_name,
    issue: raw.issue && { number: raw.issue.number, author: raw.issue.user.login },
    owner: pull.base.repo.owner.login,
    lines: pull.additions + pull.deletions,
    fileCount: pull.changed_files,
    paths: raw.files.flatMap(({ filename, previous_filename }) =>
      previous_filename ? [filename, previous_filename] : [filename],
    ),
    checks: {
      verify: checkFrom(raw.checkRuns, 'verify'),
      'discord-e2e': checkFrom(raw.checkRuns, 'discord-e2e'),
    },
    review: statusFrom(raw.statuses, 'factory/review', now),
    risk: statusFrom(raw.statuses, 'factory/risk', now),
  };
}

function checkFrom(runs: RawCheckRun[], name: CheckName): Check {
  const newest = runs.filter((run) => run.name === name).sort((a, b) => b.id - a.id)[0];
  if (!newest) return { state: 'missing' };
  if (newest.status !== 'completed') return { state: 'running' };
  if (newest.conclusion === 'success') return { state: 'success' };
  return { state: 'failure', conclusion: newest.conclusion ?? 'unknown' };
}

export function statusFrom(statuses: RawStatus[], context: string, now: Date): Status {
  const newest = statuses.find((status) => status.context === context);
  if (!newest) return { state: 'none', description: '', url: null, stale: false };
  return {
    state: newest.state,
    description: newest.description ?? '',
    url: newest.target_url,
    stale:
      newest.state === 'pending' &&
      now.getTime() - Date.parse(newest.updated_at) > STALE_PENDING_MS,
  };
}

type Judgement = { outcome: Outcome; reason: string; needsRisk?: boolean };
type Rule = { name: string; judge: (facts: Facts, earlier: readonly Input[]) => Judgement };

const pass = (reason: string): Judgement => ({ outcome: 'pass', reason });
const hold = (reason: string): Judgement => ({ outcome: 'hold', reason });
const wait = (reason: string): Judgement => ({ outcome: 'wait', reason });
const skip = (reason: string): Judgement => ({ outcome: 'skip', reason });

const statusVerbs = {
  success: 'passed',
  failure: 'failed',
  error: 'errored',
  pending: 'running',
  none: 'not run',
} satisfies Record<Status['state'], string>;

function quote(status: Status) {
  const verb = statusVerbs[status.state];
  return status.description ? `${verb}: "${status.description}"` : verb;
}

const originFaults: ((facts: Facts) => string | null)[] = [
  ({ author }) => (author === FACTORY_BOT ? null : `${author} opened it, not ${FACTORY_BOT}`),
  ({ fork }) => (fork ? 'it comes from a fork' : null),
  ({ issue, branch }) => (issue ? null : `its branch ${branch} isn't factory/issue-<n>`),
  ({ issue, owner }) =>
    issue && issue.author !== owner
      ? `issue #${issue.number} was opened by ${issue.author}, not ${owner}`
      : null,
];

function judgeOrigin(facts: Facts): Judgement {
  const faults = originFaults.map((fault) => fault(facts)).filter((fault) => fault !== null);
  if (faults.length > 0) return hold(faults.join('; '));
  return pass(`${facts.author} opened it from ${facts.branch}, for an issue ${facts.owner} opened`);
}

function judgeState({ open, draft }: Facts): Judgement {
  if (!open) return hold('the PR is closed');
  if (draft) return wait('the PR is a draft');
  return pass('the PR is open and ready for review');
}

function judgeSize({ lines, fileCount }: Facts): Judgement {
  const reason = `${lines} changed lines (limit ${SIZE_LIMITS.lines}), ${fileCount} files (limit ${SIZE_LIMITS.files})`;
  return lines > SIZE_LIMITS.lines || fileCount > SIZE_LIMITS.files ? hold(reason) : pass(reason);
}

function isHeld(path: string) {
  return HELD_PATHS.some((pattern) =>
    pattern.endsWith('/**') ? path.startsWith(pattern.slice(0, -2)) : path === pattern,
  );
}

function judgePaths({ paths }: Facts): Judgement {
  const held = [...new Set(paths.filter(isHeld))];
  return held.length > 0
    ? hold(`touches held paths: ${held.join(', ')}`)
    : pass('touches no held path');
}

function checkRule(name: CheckName): Rule {
  return {
    name,
    judge: ({ checks }) => {
      const check = checks[name];
      switch (check.state) {
        case 'success':
          return pass('the check succeeded');
        case 'running':
          return wait('the check is running');
        case 'missing':
          return wait("the check hasn't started");
        case 'failure':
          return hold(`the check ended ${check.conclusion}`);
      }
    },
  };
}

function judgeReview({ review }: Facts): Judgement {
  switch (review.state) {
    case 'success':
      return pass(quote(review));
    case 'pending':
      return wait(quote(review));
    case 'none':
      return wait('no review yet');
    case 'failure':
    case 'error':
      return hold(quote(review));
  }
}

function judgeRisk({ risk }: Facts, earlier: readonly Input[]): Judgement {
  if (earlier.some(({ outcome }) => outcome === 'hold')) {
    return skip('not assessed: the PR is already held');
  }
  if (risk.state === 'success') return pass(quote(risk));
  if (risk.state === 'failure' || risk.state === 'error') return hold(quote(risk));
  if (risk.state === 'pending' && !risk.stale) return wait(quote(risk));
  if (earlier.every(({ outcome }) => outcome === 'pass')) {
    return { ...wait('assessing the blast radius'), needsRisk: true };
  }
  return wait('assessed once CI and the review pass');
}

const rules: Rule[] = [
  { name: 'origin', judge: judgeOrigin },
  { name: 'state', judge: judgeState },
  { name: 'size', judge: judgeSize },
  { name: 'paths', judge: judgePaths },
  checkRule('verify'),
  checkRule('discord-e2e'),
  { name: 'review', judge: judgeReview },
  { name: 'risk', judge: judgeRisk },
];

export function decide(facts: Facts): Decision {
  const inputs: Input[] = [];
  let needsRisk = false;
  for (const { name, judge } of rules) {
    const judgement = judge(facts, inputs);
    inputs.push({ name, outcome: judgement.outcome, reason: judgement.reason });
    needsRisk ||= judgement.needsRisk === true;
  }
  const verdict = inputs.some(({ outcome }) => outcome === 'hold')
    ? 'hold'
    : inputs.some(({ outcome }) => outcome === 'wait')
      ? 'wait'
      : 'merge';
  return { verdict, needsRisk, inputs };
}

export const GATE_MARKER = '<!-- factory-gate -->';
const DESCRIPTION_LIMIT = 140;

export type StatusWrite = {
  state: 'success' | 'failure' | 'error' | 'pending';
  description: string;
};

function clip(text: string) {
  return text.length > DESCRIPTION_LIMIT ? `${text.slice(0, DESCRIPTION_LIMIT - 1)}…` : text;
}

function namesWith(decision: Decision, outcome: Outcome) {
  return decision.inputs
    .filter((input) => input.outcome === outcome)
    .map(({ name }) => name)
    .join(', ');
}

export function gateStatus(decision: Decision): StatusWrite {
  switch (decision.verdict) {
    case 'merge':
      return { state: 'success', description: 'Would merge: every input passes' };
    case 'hold':
      return { state: 'failure', description: clip(`Would hold: ${namesWith(decision, 'hold')}`) };
    case 'wait':
      return { state: 'pending', description: clip(`Waiting on ${namesWith(decision, 'wait')}`) };
  }
}

const headings = {
  merge: 'would merge',
  hold: 'would hold',
  wait: 'waiting',
} satisfies Record<Verdict, string>;

const marks = { pass: '✅', hold: '🛑', wait: '⏳', skip: '➖' } satisfies Record<Outcome, string>;

function cell(text: string) {
  return text.replaceAll('|', '\\|').replace(/\s*\n\s*/g, ' ');
}

export function gateComment(decision: Decision, facts: Facts, runUrl: string | null): string {
  const rows = decision.inputs.map(({ name, outcome, reason }) => {
    const link = name === 'risk' && facts.risk.url ? ` ([assessment](${facts.risk.url}))` : '';
    return `| ${marks[outcome]} | ${name} | ${cell(reason)}${link} |`;
  });
  return [
    GATE_MARKER,
    `## Factory gate (shadow): ${headings[decision.verdict]}`,
    '',
    `At \`${facts.sha.slice(0, 7)}\`. The Gate is in shadow mode, so it only reports and Kyle still merges by hand.`,
    '',
    '| | Input | Reason |',
    '| --- | --- | --- |',
    ...rows,
    '',
    runUrl ? `Evaluated by [this run](${runUrl}).` : 'Evaluated locally.',
  ].join('\n');
}

export function gateReport(decision: Decision, facts: Facts): string {
  return [
    `PR #${facts.pr} at ${facts.sha.slice(0, 7)}:`,
    ...decision.inputs.map(({ name, outcome, reason }) => `${name}: ${outcome}, ${reason}`),
    `verdict: ${decision.verdict}`,
  ].join('\n');
}

const riskStates = {
  low: 'success',
  medium: 'failure',
  high: 'failure',
} as const satisfies Record<string, StatusWrite['state']>;

function isRiskLevel(value: unknown): value is keyof typeof riskStates {
  return value === 'low' || value === 'medium' || value === 'high';
}

export function riskStatus(result: unknown): StatusWrite {
  const { level, reasons, summary } =
    typeof result === 'object' && result !== null ? (result as Record<string, unknown>) : {};
  const wellFormed =
    isRiskLevel(level) &&
    typeof summary === 'string' &&
    Array.isArray(reasons) &&
    reasons.every((reason) => typeof reason === 'string');
  if (!wellFormed) return { state: 'error', description: "The risk assessment didn't finish" };
  return { state: riskStates[level], description: clip(`${level}: ${summary}`) };
}

export const LOG_TITLE = 'Gate shadow log';
const FOLLOWUP_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

export type Call = 'merge' | 'hold' | 'wait' | 'none';
export type Followup = { kind: 'revert' | 'mention'; ref: string; title: string; url: string };
export type LogEntry = {
  pr: number;
  issue: number | null;
  title: string;
  head: string;
  gate: { call: Call; description: string };
  outcome: 'merged' | 'closed';
  closed_at: string;
  subjects: string[];
  followups: Followup[] | null;
};
export type Activity = {
  commits: { sha: string; message: string; html_url: string }[];
  items: {
    number: number;
    title: string;
    body: string | null;
    created_at: string;
    html_url: string;
    pull_request?: unknown;
  }[];
};

const calls = {
  success: 'merge',
  failure: 'hold',
  pending: 'wait',
  error: 'none',
  none: 'none',
} satisfies Record<Status['state'], Call>;

export function logEntry(closed: {
  facts: Facts;
  gate: Status;
  merged: boolean;
  closedAt: string;
  title: string;
  subjects: string[];
}): LogEntry {
  const { facts, gate, merged } = closed;
  return {
    pr: facts.pr,
    issue: facts.issue?.number ?? null,
    title: closed.title,
    head: facts.sha,
    gate: { call: calls[gate.state], description: gate.description },
    outcome: merged ? 'merged' : 'closed',
    closed_at: closed.closedAt,
    subjects: closed.subjects,
    followups: merged ? null : [],
  };
}

export function followupWindow(closedAt: string) {
  const since = Date.parse(closedAt);
  return { since, until: since + FOLLOWUP_WINDOW_MS };
}

export function followupsDue(entry: LogEntry, now: Date): boolean {
  return (
    entry.outcome === 'merged' &&
    entry.followups === null &&
    now.getTime() >= followupWindow(entry.closed_at).until
  );
}

export function followupsFor(entry: LogEntry, { commits, items }: Activity): Followup[] {
  const { since, until } = followupWindow(entry.closed_at);
  const reverts = commits.flatMap(({ sha, message, html_url }): Followup[] => {
    const subject = message.split('\n')[0] ?? '';
    const isRevert =
      /revert/i.test(subject) &&
      !entry.subjects.includes(subject) &&
      entry.subjects.some((reverted) => subject.includes(reverted));
    return isRevert
      ? [{ kind: 'revert', ref: sha.slice(0, 7), title: subject, url: html_url }]
      : [];
  });
  const mention = new RegExp(`(#|/pull/)${entry.pr}(?!\\d)`);
  const mentions = items.flatMap(({ number, title, body, created_at, html_url }): Followup[] => {
    const created = Date.parse(created_at);
    const isMention =
      number !== entry.pr &&
      created >= since &&
      created <= until &&
      mention.test(`${title}\n${body ?? ''}`);
    return isMention ? [{ kind: 'mention', ref: `#${number}`, title, url: html_url }] : [];
  });
  return [...reverts, ...mentions];
}

export function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

export function logEntryFrom(body: string): LogEntry | null {
  const value = parseJson(body);
  if (typeof value !== 'object' || value === null) return null;
  const { pr, outcome, closed_at, subjects, followups } = value as Record<string, unknown>;
  const isEntry =
    typeof pr === 'number' &&
    (outcome === 'merged' || outcome === 'closed') &&
    typeof closed_at === 'string' &&
    Array.isArray(subjects) &&
    (followups === null || Array.isArray(followups));
  return isEntry ? (value as LogEntry) : null;
}

export function logIssueIn(
  issues: { number: number; title: string; user: { login: string }; pull_request?: unknown }[],
  owner: string,
): number | null {
  const issue = issues.find(
    ({ title, user, pull_request }) =>
      title === LOG_TITLE && user.login === owner && pull_request === undefined,
  );
  return issue?.number ?? null;
}
