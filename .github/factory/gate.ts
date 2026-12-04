import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';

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
  'e2e/verify.mjs',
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
export type RawIssue = { number: number; user: { login: string }; labels: { name: string }[] };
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
  issue: { number: number; author: string; labels: string[] } | null;
  owner: string;
  lines: number;
  fileCount: number;
  paths: string[];
  checks: Record<CheckName, Check>;
  review: Status;
  risk: Status;
  door: Status;
};

export type Outcome = 'pass' | 'hold' | 'wait' | 'skip';
export type Verdict = 'merge' | 'hold' | 'wait';
export type Input = { name: string; outcome: Outcome; reason: string };
export type Decision = {
  verdict: Verdict;
  needsRisk: boolean;
  needsHuman: boolean;
  inputs: Input[];
};
export type AutoMerge = 'on' | 'off';

export function autoMergeFrom(value: string | undefined): AutoMerge {
  return value === 'on' ? 'on' : 'off';
}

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
    issue: raw.issue && {
      number: raw.issue.number,
      author: raw.issue.user.login,
      labels: raw.issue.labels.map(({ name }) => name),
    },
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
    door: statusFrom(raw.statuses, 'factory/door', now),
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

type Judgement = {
  outcome: Outcome;
  reason: string;
  needsRisk?: boolean;
  answeredBy?: 'rework';
};
type Rule = { name: string; judge: (facts: Facts, earlier: readonly Input[]) => Judgement };

const pass = (reason: string): Judgement => ({ outcome: 'pass', reason });
const hold = (reason: string): Judgement => ({ outcome: 'hold', reason });
const reworkHold = (reason: string): Judgement => ({ ...hold(reason), answeredBy: 'rework' });

const REWORKED_CONCLUSIONS = new Set([
  'failure',
  'timed_out',
  'cancelled',
  'startup_failure',
  'action_required',
]);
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

function count(amount: number, noun: string) {
  return `${amount} ${noun}${amount === 1 ? '' : 's'}`;
}

function judgeSize({ lines, fileCount }: Facts): Judgement {
  const reason = `${count(lines, 'changed line')} (limit ${SIZE_LIMITS.lines}), ${count(fileCount, 'file')} (limit ${SIZE_LIMITS.files})`;
  return lines > SIZE_LIMITS.lines || fileCount > SIZE_LIMITS.files ? hold(reason) : pass(reason);
}

function matches(patterns: readonly string[], path: string) {
  return patterns.some((pattern) =>
    pattern.endsWith('/**') ? path.startsWith(pattern.slice(0, -2)) : path === pattern,
  );
}

export function heldPaths(paths: readonly string[]): string[] {
  return [...new Set(paths.filter((path) => matches(HELD_PATHS, path)))];
}

function judgePaths({ paths }: Facts): Judgement {
  const held = heldPaths(paths);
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
          return (REWORKED_CONCLUSIONS.has(check.conclusion) ? reworkHold : hold)(
            `the check ended ${check.conclusion}`,
          );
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
      return reworkHold(quote(review));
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

function judgeDoor({ door }: Facts, earlier: readonly Input[]): Judgement {
  if (earlier.some(({ outcome }) => outcome === 'hold')) {
    return skip('not assessed: the PR is already held');
  }
  if (door.state === 'success') return pass(quote(door));
  if (door.state === 'failure' || door.state === 'error') return hold(quote(door));
  if (door.state === 'none' && earlier.every(({ outcome }) => outcome === 'pass')) {
    return { ...wait('reassessing: the risk was recorded without a door'), needsRisk: true };
  }
  return wait('assessed with the risk');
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
  { name: 'door', judge: judgeDoor },
];

export function decide(facts: Facts): Decision {
  const inputs: Input[] = [];
  let needsRisk = false;
  let needsHuman = false;
  for (const { name, judge } of rules) {
    const judgement = judge(facts, inputs);
    inputs.push({ name, outcome: judgement.outcome, reason: judgement.reason });
    needsRisk ||= judgement.needsRisk === true;
    needsHuman ||= judgement.outcome === 'hold' && judgement.answeredBy !== 'rework';
  }
  const verdict = inputs.some(({ outcome }) => outcome === 'hold')
    ? 'hold'
    : inputs.some(({ outcome }) => outcome === 'wait')
      ? 'wait'
      : 'merge';
  return { verdict, needsRisk, needsHuman, inputs };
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

const statusLeads = {
  off: { merge: 'Would merge:', hold: 'Would hold:' },
  on: { merge: 'Merging:', hold: 'Holding:' },
} satisfies Record<AutoMerge, Record<'merge' | 'hold', string>>;

export function gateStatus(decision: Decision, mode: AutoMerge): StatusWrite {
  const leads = statusLeads[mode];
  switch (decision.verdict) {
    case 'merge':
      return { state: 'success', description: `${leads.merge} every input passes` };
    case 'hold':
      return {
        state: 'failure',
        description: clip(`${leads.hold} ${namesWith(decision, 'hold')}`),
      };
    case 'wait':
      return { state: 'pending', description: clip(`Waiting on ${namesWith(decision, 'wait')}`) };
  }
}

const titles = {
  off: 'Factory gate (shadow)',
  on: 'Factory gate',
} satisfies Record<AutoMerge, string>;

const headings = {
  off: { merge: 'would merge', hold: 'would hold', wait: 'waiting' },
  on: { merge: 'merging', hold: 'holding', wait: 'waiting' },
} satisfies Record<AutoMerge, Record<Verdict, string>>;

type NextStep = 'shadow' | 'merge' | 'person' | 'rework' | 'wait';

const nextSteps = {
  shadow: 'The Gate is in shadow mode, so it only reports and Kyle still merges by hand.',
  merge: 'Auto-merge is on, so the Gate is merging this head into `main` now.',
  person:
    'Auto-merge is on, but only a person can clear this hold, so the issue gets `factory:needs-human`.',
  rework: 'Auto-merge is on, and the rework loop answers this hold before the Gate decides again.',
  wait: 'Auto-merge is on, so the Gate merges the PR once every input passes.',
} satisfies Record<NextStep, string>;

function nextStep(decision: Decision, mode: AutoMerge): NextStep {
  if (mode === 'off') return 'shadow';
  if (decision.verdict === 'hold') return decision.needsHuman ? 'person' : 'rework';
  return decision.verdict;
}

const marks = { pass: '✅', hold: '🛑', wait: '⏳', skip: '➖' } satisfies Record<Outcome, string>;

function cell(text: string) {
  return text.replaceAll('|', '\\|').replace(/\s*\n\s*/g, ' ');
}

const settled = new Set<Status['state']>(['success', 'failure', 'error']);

function headline(decision: Decision, name: string, status: Status) {
  if (settled.has(status.state)) return status.description;
  return decision.inputs.find((input) => input.name === name)?.reason ?? '';
}

export function gateComment(
  decision: Decision,
  facts: Facts,
  mode: AutoMerge,
  runUrl: string | null,
): string {
  const assessment = facts.risk.url ? ` ([assessment](${facts.risk.url}))` : '';
  return [
    GATE_MARKER,
    `## ${titles[mode]}: ${headings[mode][decision.verdict]}`,
    '',
    `- **Risk** ${headline(decision, 'risk', facts.risk)}${assessment}`,
    `- **Door** ${headline(decision, 'door', facts.door)}`,
    `- **Size** ${count(facts.lines, 'changed line')} in ${count(facts.fileCount, 'file')}`,
    '',
    `At \`${facts.sha.slice(0, 7)}\`. ${nextSteps[nextStep(decision, mode)]}`,
    '',
    '<details><summary>Inputs</summary>',
    '',
    '| | Input | Reason |',
    '| --- | --- | --- |',
    ...decision.inputs.map(
      ({ name, outcome, reason }) => `| ${marks[outcome]} | ${name} | ${cell(reason)} |`,
    ),
    '',
    '</details>',
    ...(runUrl ? ['', `Evaluated by [this run](${runUrl}).`] : []),
  ].join('\n');
}

export function gateReport(decision: Decision, facts: Facts): string {
  return [
    `PR #${facts.pr} at ${facts.sha.slice(0, 7)}:`,
    ...decision.inputs.map(({ name, outcome, reason }) => `${name}: ${outcome}, ${reason}`),
    `verdict: ${decision.verdict}`,
  ].join('\n');
}

export type Action =
  | { kind: 'merge'; pr: number; sha: string }
  | { kind: 'add-label' | 'remove-label'; issue: number; label: string };

function converge(issue: NonNullable<Facts['issue']>, label: string, wanted: boolean): Action[] {
  if (issue.labels.includes(label) === wanted) return [];
  return [{ kind: wanted ? 'add-label' : 'remove-label', issue: issue.number, label }];
}

export function actionsFor(decision: Decision, facts: Facts, mode: AutoMerge): Action[] {
  const merging = mode === 'on' && decision.verdict === 'merge';
  const needsPerson = mode === 'on' && decision.verdict === 'hold' && decision.needsHuman;
  const { issue } = facts;
  const labels = issue
    ? [
        ...converge(issue, 'factory:safe', merging),
        ...(needsPerson ? converge(issue, 'factory:needs-human', true) : []),
      ]
    : [];
  return merging ? [...labels, { kind: 'merge', pr: facts.pr, sha: facts.sha }] : labels;
}

export function tidyActions({ pull, issue }: Raw): Action[] {
  if (!pull.merged || !issue) return [];
  return issue.labels
    .filter(({ name }) => name.startsWith('factory:'))
    .map(({ name }) => ({ kind: 'remove-label', issue: issue.number, label: name }));
}

const riskStates = {
  low: 'success',
  medium: 'failure',
  high: 'failure',
} as const satisfies Record<string, StatusWrite['state']>;

const doorStates = {
  'two-way': 'success',
  'one-way': 'failure',
} as const satisfies Record<string, StatusWrite['state']>;

export function isKeyOf<T extends object>(table: T, value: unknown): value is keyof T & string {
  return typeof value === 'string' && Object.hasOwn(table, value);
}

export function fieldsOf(result: unknown): Record<string, unknown> {
  return typeof result === 'object' && result !== null ? (result as Record<string, unknown>) : {};
}

export function riskStatus(result: unknown): StatusWrite {
  const { level, reasons, summary } = fieldsOf(result);
  const wellFormed =
    isKeyOf(riskStates, level) &&
    typeof summary === 'string' &&
    Array.isArray(reasons) &&
    reasons.every((reason) => typeof reason === 'string');
  if (!wellFormed) return { state: 'error', description: "The risk assessment didn't finish" };
  return { state: riskStates[level], description: clip(`${level}: ${summary}`) };
}

export function doorStatus(result: unknown): StatusWrite {
  const { door, door_reason } = fieldsOf(result);
  if (!isKeyOf(doorStates, door) || typeof door_reason !== 'string') {
    return { state: 'error', description: 'The risk assessment gave no door' };
  }
  return { state: doorStates[door], description: clip(`${door}: ${door_reason}`) };
}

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

export function issueFault(
  issue: { state: string; user: { login: string }; pull_request?: unknown },
  owner: string,
): string | null {
  if (issue.pull_request !== undefined) return 'is a pull request';
  if (issue.user.login !== owner) return `was opened by ${issue.user.login}, not ${owner}`;
  if (issue.state !== 'open') return 'is closed';
  return null;
}

export type Ctx = {
  repo: string;
  owner: string;
  publish: boolean;
  runUrl: string | null;
  bot: string;
  now: Date;
};
type RawComment = { id: number; user: { login: string }; body: string };
type RawCommit = { sha: string; html_url: string; commit: { message: string } };
type RawItem = Activity['items'][number] & { user: { login: string } };

function gh(args: string[], what: string, token?: string): string {
  try {
    return execFileSync('gh', args, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 256 * 1024 * 1024,
      env: token ? { ...process.env, GH_TOKEN: token } : process.env,
    });
  } catch (error) {
    const stderr = String((error as { stderr?: unknown }).stderr ?? '').trim();
    throw new Error(`gh couldn't ${what}${stderr ? `:\n${stderr}` : '.'}`);
  }
}

export function read<T>(path: string): T {
  return JSON.parse(gh(['api', path], `read ${path}`)) as T;
}

export function readPages<T>(path: string): T[] {
  return JSON.parse(gh(['api', '--paginate', '--slurp', path], `read ${path}`)) as T[];
}

function shellQuote(arg: string) {
  return /^[\w@%+=:,./[\]-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", "'\\''")}'`;
}

function tokenFrom(name: string) {
  const token = process.env[name];
  if (!token) throw new Error(`Set ${name} to the token this write needs.`);
  return token;
}

export function write(
  ctx: Ctx,
  method: 'POST' | 'PATCH' | 'PUT' | 'DELETE',
  path: string,
  fields: Record<string, string>,
  tokenVar?: 'MERGE_TOKEN',
) {
  const args = [
    'api',
    '--method',
    method,
    path,
    ...Object.entries(fields).flatMap(([key, value]) => ['-f', `${key}=${value}`]),
  ];
  const as = tokenVar ? `GH_TOKEN=$${tokenVar} ` : '';
  if (ctx.publish) gh([...args, '--silent'], `${method} ${path}`, tokenVar && tokenFrom(tokenVar));
  else console.log(`Would run: ${as}gh ${args.map(shellQuote).join(' ')}`);
}

export function apply(ctx: Ctx, action: Action) {
  const repo = `repos/${ctx.repo}`;
  switch (action.kind) {
    case 'add-label':
      return write(ctx, 'POST', `${repo}/issues/${action.issue}/labels`, {
        'labels[]': action.label,
      });
    case 'remove-label':
      return write(
        ctx,
        'DELETE',
        `${repo}/issues/${action.issue}/labels/${encodeURIComponent(action.label)}`,
        {},
      );
    case 'merge':
      return write(
        ctx,
        'PUT',
        `${repo}/pulls/${action.pr}/merge`,
        { merge_method: 'rebase', sha: action.sha },
        'MERGE_TOKEN',
      );
  }
}

function postStatus(ctx: Ctx, sha: string, context: string, status: StatusWrite) {
  write(ctx, 'POST', `repos/${ctx.repo}/statuses/${sha}`, {
    state: status.state,
    context,
    description: status.description,
    ...(ctx.runUrl ? { target_url: ctx.runUrl } : {}),
  });
}

export function upsertComment(
  ctx: Ctx,
  issue: number,
  existing: { id: number; body: string } | undefined,
  body: string,
) {
  if (!existing) {
    write(ctx, 'POST', `repos/${ctx.repo}/issues/${issue}/comments`, { body });
  } else if (existing.body === body) {
    console.log(`Comment ${existing.id} is already up to date.`);
  } else {
    write(ctx, 'PATCH', `repos/${ctx.repo}/issues/comments/${existing.id}`, { body });
  }
}

export function botComments(ctx: Ctx, issue: number) {
  return readPages<RawComment[]>(`repos/${ctx.repo}/issues/${issue}/comments?per_page=100`)
    .flat()
    .filter(({ user }) => user.login === ctx.bot);
}

function readPull(ctx: Ctx, pr: number): Raw {
  const repo = `repos/${ctx.repo}`;
  const pull = read<RawPull>(`${repo}/pulls/${pr}`);
  const issue = issueNumberOf(pull.head.ref);
  const { sha } = pull.head;
  return {
    pull,
    files: readPages<RawFile[]>(`${repo}/pulls/${pr}/files?per_page=100`).flat(),
    issue: issue === null ? null : read<RawIssue>(`${repo}/issues/${issue}`),
    checkRuns: readPages<{ check_runs: RawCheckRun[] }>(
      `${repo}/commits/${sha}/check-runs?per_page=100`,
    ).flatMap((page) => page.check_runs),
    statuses: readPages<RawStatus[]>(`${repo}/commits/${sha}/statuses?per_page=100`).flat(),
  };
}

export function setOutputs(outputs: Record<string, string>) {
  const file = process.env['GITHUB_OUTPUT'];
  if (!file) return;
  appendFileSync(
    file,
    Object.entries(outputs)
      .map(([key, value]) => `${key}=${value}\n`)
      .join(''),
  );
}

function evaluate(ctx: Ctx, pr: number) {
  const mode = autoMergeFrom(process.env['AUTO_MERGE']);
  const facts = factsFrom(readPull(ctx, pr), ctx.now);
  const decision = decide(facts);
  console.log(gateReport(decision, facts));
  console.log(`auto-merge: ${mode}`);
  setOutputs({
    verdict: decision.verdict,
    needs_risk: String(decision.needsRisk),
    sha: facts.sha,
  });
  if (!facts.open) {
    console.log(`PR #${pr} is closed, so the Gate publishes nothing.`);
    return;
  }
  postStatus(ctx, facts.sha, 'factory/gate', gateStatus(decision, mode));
  const sticky = botComments(ctx, pr).find(({ body }) => body.startsWith(GATE_MARKER));
  upsertComment(ctx, pr, sticky, gateComment(decision, facts, mode, ctx.runUrl));
  if (decision.needsRisk) {
    postStatus(ctx, facts.sha, 'factory/risk', {
      state: 'pending',
      description: 'Assessing the blast radius',
    });
  }
  for (const action of actionsFor(decision, facts, mode)) apply(ctx, action);
}

function tidy(ctx: Ctx, pr: number) {
  const actions = tidyActions(readPull(ctx, pr));
  if (actions.length === 0) console.log(`PR #${pr} left no factory label to remove.`);
  for (const action of actions) apply(ctx, action);
}

function recordRisk(ctx: Ctx, sha: string) {
  const result = parseJson(process.env['RISK_RESULT'] ?? '');
  const doorBeforeRisk: [string, StatusWrite][] = [
    ['factory/door', doorStatus(result)],
    ['factory/risk', riskStatus(result)],
  ];
  for (const [context, status] of doorBeforeRisk) {
    console.log(`${context} on ${sha.slice(0, 7)}: ${status.state}, ${status.description}`);
    postStatus(ctx, sha, context, status);
  }
}

function findLogIssue(ctx: Ctx): number {
  const number = Number(process.env['GATE_LOG_ISSUE']);
  if (!Number.isInteger(number) || number <= 0) {
    throw new Error("Set GATE_LOG_ISSUE to the number of the Gate's shadow log issue.");
  }
  const issue = read<RawItem & { state: string }>(`repos/${ctx.repo}/issues/${number}`);
  const fault = issueFault(issue, ctx.owner);
  if (fault !== null) throw new Error(`Issue #${number} can't be the Gate's log: it ${fault}.`);
  return number;
}

function logComments(ctx: Ctx, issue: number) {
  return botComments(ctx, issue).flatMap(({ id, body }) => {
    const entry = logEntryFrom(body);
    return entry ? [{ id, body, entry }] : [];
  });
}

function log(ctx: Ctx, pr: number) {
  const raw = readPull(ctx, pr);
  const { pull } = raw;
  if (pull.state === 'open' || pull.closed_at === null) {
    console.log(`PR #${pr} is still open, so there's nothing to log.`);
    return;
  }
  const logIssue = findLogIssue(ctx);
  const subjects = readPages<RawCommit[]>(`repos/${ctx.repo}/pulls/${pr}/commits?per_page=100`)
    .flat()
    .map(({ commit }) => commit.message.split('\n')[0] ?? '');
  const entry = logEntry({
    facts: factsFrom(raw, ctx.now),
    gate: statusFrom(raw.statuses, 'factory/gate', ctx.now),
    merged: pull.merged,
    closedAt: pull.closed_at,
    title: pull.title,
    subjects,
  });
  const body = JSON.stringify(entry);
  console.log(body);
  const existing = logComments(ctx, logIssue).find((comment) => comment.entry.pr === pr);
  upsertComment(ctx, logIssue, existing, body);
}

function followups(ctx: Ctx) {
  const logIssue = findLogIssue(ctx);
  const due = logComments(ctx, logIssue).filter(({ entry }) => followupsDue(entry, ctx.now));
  if (due.length === 0) console.log('No merged PR is due for its follow-up check.');
  for (const comment of due) {
    const { entry } = comment;
    const window = followupWindow(entry.closed_at);
    const since = new Date(window.since).toISOString();
    const until = new Date(window.until).toISOString();
    const commits = readPages<RawCommit[]>(
      `repos/${ctx.repo}/commits?sha=main&since=${since}&until=${until}&per_page=100`,
    )
      .flat()
      .map(({ sha, html_url, commit }) => ({ sha, html_url, message: commit.message }));
    const items = readPages<RawItem[]>(
      `repos/${ctx.repo}/issues?state=all&since=${since}&per_page=100`,
    ).flat();
    const found = followupsFor(entry, { commits, items });
    console.log(`PR #${entry.pr}: ${found.length} follow-up(s) within a week`);
    upsertComment(ctx, logIssue, comment, JSON.stringify({ ...entry, followups: found }));
  }
}

const usage =
  'Usage: node .github/factory/gate.ts evaluate <pr> | record-risk <sha> | log <pr> | tidy <pr> | followups [--publish]';

function prNumber(arg: string | undefined) {
  if (!arg || !/^\d+$/.test(arg)) throw new Error(usage);
  return Number(arg);
}

function commitSha(arg: string | undefined) {
  if (!arg || !/^[0-9a-f]{40}$/.test(arg)) throw new Error(usage);
  return arg;
}

const commands = new Map<string, (ctx: Ctx, args: string[]) => void>([
  ['evaluate', (ctx, [pr]) => evaluate(ctx, prNumber(pr))],
  ['record-risk', (ctx, [sha]) => recordRisk(ctx, commitSha(sha))],
  ['log', (ctx, [pr]) => log(ctx, prNumber(pr))],
  ['tidy', (ctx, [pr]) => tidy(ctx, prNumber(pr))],
  ['followups', (ctx) => followups(ctx)],
]);

function main([name = '', ...rest]: string[]) {
  const command = commands.get(name);
  if (!command) throw new Error(usage);
  const repo = process.env['GITHUB_REPOSITORY'] ?? '';
  const [, owner] = /^([^/]+)\/[^/]+$/.exec(repo) ?? [];
  if (!owner) throw new Error('Set GITHUB_REPOSITORY to owner/name.');
  command(
    {
      repo,
      owner,
      publish: rest.includes('--publish'),
      runUrl: process.env['RUN_URL'] || null,
      bot: process.env['GATE_BOT'] || 'github-actions[bot]',
      now: new Date(),
    },
    rest.filter((arg) => arg !== '--publish'),
  );
}

if (import.meta.main) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
