import { writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import {
  FACTORY_BOT,
  HELD_PATHS,
  SIZE_LIMITS,
  apply,
  botComments,
  fieldsOf,
  heldPaths,
  isKeyOf,
  issueFault,
  parseJson,
  readPages,
  read,
  setOutputs,
  upsertComment,
  write,
  type Action as GateAction,
  type Ctx,
} from './gate.ts';

export const TRIAGE_MARKER = '<!-- factory-triage -->';
const SKIP_LABELS = new Set(['factory:working', 'factory:rework', 'factory:queued']);
const READY = 'factory:ready';
const BLOCKED = 'factory:blocked';
const MAX_QUESTIONS = 3;

type LabelStyle = { color: string; description: string };

const sizeStyle = { color: 'C5DEF5', description: "Triage's size estimate" };
const sizeLabels = { S: sizeStyle, M: sizeStyle, L: sizeStyle } satisfies Record<
  string,
  LabelStyle
>;

const riskLabels = {
  low: { color: '0E8A16', description: "Triage's risk rating" },
  medium: { color: 'FBCA04', description: "Triage's risk rating" },
  high: { color: 'B60205', description: "Triage's risk rating" },
} satisfies Record<string, LabelStyle>;

export type Size = keyof typeof sizeLabels;
export type Risk = keyof typeof riskLabels;
export type Question = { question: string; recommended: string };
export type Clarity =
  | { kind: 'ready' }
  | { kind: 'needs-info'; questions: [Question, ...Question[]] };
export type Triage = {
  goal: string;
  clarity: Clarity;
  size: Size;
  risk: Risk;
  riskReasons: string[];
  acceptance: string[];
  files: string[];
  answersBlocker: boolean;
  summary: string;
};

export type AutoReady = 'on' | 'off';
export type Standing = 'fresh' | 'blocked' | 'labeled';
export type Next =
  | 'answer'
  | 'answer-builder'
  | 'resume'
  | 'resume-auto'
  | 'build'
  | 'build-by-hand'
  | 'start';
export type Action =
  | Extract<GateAction, { kind: 'add-label' | 'remove-label' }>
  | ({ kind: 'create-label'; label: string } & LabelStyle);

export type RawIssue = {
  number: number;
  title: string;
  body: string | null;
  state: string;
  user: { login: string };
  labels: { name: string }[];
  pull_request?: unknown;
};
export type RawComment = { id: number; user: { login: string }; body: string; created_at: string };

export function autoReadyFrom(value: string | undefined): AutoReady {
  return value === 'on' ? 'on' : 'off';
}

function stringsFrom(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  return value.filter((item): item is string => typeof item === 'string' && item.trim() !== '');
}

function questionsFrom(value: unknown): Question[] | null {
  if (!Array.isArray(value)) return null;
  return value
    .flatMap((item): Question[] => {
      const { question, recommended } = fieldsOf(item);
      return typeof question === 'string' && typeof recommended === 'string' && question.trim()
        ? [{ question, recommended }]
        : [];
    })
    .slice(0, MAX_QUESTIONS);
}

function heldReason(paths: string[]) {
  const list = paths.map((path) => `\`${path}\``).join(', ');
  return `The Gate holds any PR that touches these for a human: ${list}.`;
}

export function triageFrom(result: unknown): Triage | null {
  const fields = fieldsOf(result);
  const { goal, clarity, size, risk, summary } = fields;
  const questions = questionsFrom(fields['questions']);
  const riskReasons = stringsFrom(fields['risk_reasons']);
  const acceptance = stringsFrom(fields['acceptance']);
  const files = stringsFrom(fields['files']);
  const wellFormed =
    typeof goal === 'string' &&
    goal.trim() !== '' &&
    typeof summary === 'string' &&
    (clarity === 'ready' || clarity === 'needs-info') &&
    isKeyOf(sizeLabels, size) &&
    isKeyOf(riskLabels, risk) &&
    questions !== null &&
    riskReasons !== null &&
    acceptance !== null &&
    files !== null;
  if (!wellFormed) return null;
  const [first, ...rest] = questions;
  if (clarity === 'needs-info' && !first) return null;
  const held = heldPaths(files);
  const unnamed = held.filter((path) => !riskReasons.some((reason) => reason.includes(path)));
  return {
    goal,
    clarity: first ? { kind: 'needs-info', questions: [first, ...rest] } : { kind: 'ready' },
    size,
    risk: held.length > 0 && risk === 'low' ? 'medium' : risk,
    riskReasons: unnamed.length > 0 ? [...riskReasons, heldReason(unnamed)] : riskReasons,
    acceptance,
    files,
    answersBlocker: fields['answers_blocker'] === true,
    summary,
  };
}

function standingOf(labels: readonly string[]): Standing {
  if (labels.includes(BLOCKED)) return 'blocked';
  return labels.some((label) => label.startsWith('factory:')) ? 'labeled' : 'fresh';
}

type Case = { triage: Triage; standing: Standing; mode: AutoReady };

const nextRules: [(c: Case) => boolean, Next][] = [
  [({ triage }) => triage.clarity.kind === 'needs-info', 'answer'],
  [({ triage, standing }) => standing === 'blocked' && !triage.answersBlocker, 'answer-builder'],
  [({ standing, mode }) => standing === 'blocked' && mode === 'on', 'resume-auto'],
  [({ standing }) => standing === 'blocked', 'resume'],
  [({ mode }) => mode === 'off', 'build'],
  [
    ({ triage, standing }) => standing === 'fresh' && triage.size === 'S' && triage.risk === 'low',
    'start',
  ],
];

export function nextStep(triage: Triage, labels: readonly string[], mode: AutoReady): Next {
  const c = { triage, standing: standingOf(labels), mode };
  return nextRules.find(([applies]) => applies(c))?.[1] ?? 'build-by-hand';
}

const nextSteps = {
  answer: {
    heading: 'needs info',
    addsReady: false,
    text: 'Answer the questions below in a comment. Triage reads the issue again after each comment you write.',
  },
  'answer-builder': {
    heading: "the Builder's question is open",
    addsReady: false,
    text: "The Builder's question is still open. Answer it in a comment, and triage reads the issue again.",
  },
  resume: {
    heading: 'ready to resume',
    addsReady: false,
    text: "Your comments answer the Builder's question, so add `factory:ready` again to resume the build.",
  },
  'resume-auto': {
    heading: 'resuming',
    addsReady: true,
    text: "Your comments answer the Builder's question, so triage added `factory:ready` and the Builder picks the issue up again.",
  },
  build: {
    heading: 'ready to build',
    addsReady: false,
    text: 'Add `factory:ready` to build it.',
  },
  'build-by-hand': {
    heading: 'ready to build',
    addsReady: false,
    text: 'Auto-ready only starts `S`, low-risk issues with no `factory:` label, so add `factory:ready` to build this one.',
  },
  start: {
    heading: 'building',
    addsReady: true,
    text: 'It is `S` and low-risk and auto-ready is on, so triage added `factory:ready` and the Builder picks it up.',
  },
} satisfies Record<Next, { heading: string; addsReady: boolean; text: string }>;

function bullets(items: string[]) {
  return items.map((item) => `- ${item}`);
}

function section(title: string, lines: string[]) {
  return lines.length > 0 ? ['', `### ${title}`, '', ...lines] : [];
}

function footer(runUrl: string | null) {
  return runUrl ? ['', `<sub>Triaged by [this run](${runUrl}).</sub>`] : [];
}

export function triageComment(
  outcome: { triage: Triage; next: Next } | null,
  runUrl: string | null,
): string {
  if (!outcome) {
    return [
      TRIAGE_MARKER,
      "## Factory triage: didn't finish",
      '',
      'Triage gave no usable result, so the labels are unchanged. It runs again when you edit the issue or comment on it.',
      ...footer(runUrl),
    ].join('\n');
  }
  const { triage, next } = outcome;
  const step = nextSteps[next];
  const questions =
    triage.clarity.kind === 'needs-info'
      ? triage.clarity.questions.map(
          ({ question, recommended }, index) =>
            `${index + 1}. ${question}\n   **Recommended:** ${recommended}`,
        )
      : [];
  return [
    TRIAGE_MARKER,
    `## Factory triage: ${step.heading}`,
    '',
    `**Goal.** ${triage.goal}`,
    '',
    `**Next.** ${step.text}`,
    ...section('Questions', questions),
    '',
    `### Size ${triage.size}, risk ${triage.risk}`,
    ...(triage.riskReasons.length > 0 ? ['', ...bullets(triage.riskReasons)] : []),
    ...section('Acceptance', bullets(triage.acceptance)),
    ...section(
      'Files the Builder is likely to change',
      bullets(triage.files.map((file) => `\`${file}\``)),
    ),
    ...(triage.summary.trim() ? ['', triage.summary] : []),
    ...footer(runUrl),
  ].join('\n');
}

const ownedLabels = new Set([
  ...Object.keys(sizeLabels).map((size) => `size:${size}`),
  ...Object.keys(riskLabels).map((risk) => `risk:${risk}`),
]);

export function triageActions(
  issue: { number: number; labels: readonly string[] },
  repoLabels: readonly string[],
  triage: Triage,
  next: Next,
): Action[] {
  const wanted = [
    { label: `size:${triage.size}`, ...sizeLabels[triage.size] },
    { label: `risk:${triage.risk}`, ...riskLabels[triage.risk] },
  ];
  const names = new Set(wanted.map(({ label }) => label));
  const add = (label: string): Action => ({ kind: 'add-label', issue: issue.number, label });
  return [
    ...wanted
      .filter(({ label }) => !repoLabels.includes(label))
      .map((style): Action => ({ kind: 'create-label', ...style })),
    ...issue.labels
      .filter((label) => ownedLabels.has(label) && !names.has(label))
      .map((label): Action => ({ kind: 'remove-label', issue: issue.number, label })),
    ...wanted.filter(({ label }) => !issue.labels.includes(label)).map(({ label }) => add(label)),
    ...(nextSteps[next].addsReady && !issue.labels.includes(READY) ? [add(READY)] : []),
  ];
}

export function skipReason(issue: RawIssue, owner: string, openPulls: number[]): string | null {
  const fault = issueFault(issue, owner);
  if (fault !== null) return fault;
  const busy = issue.labels.find(({ name }) => SKIP_LABELS.has(name));
  if (busy) return `carries \`${busy.name}\`, so a Builder owns it`;
  const [pull] = openPulls;
  if (pull !== undefined) return `has PR #${pull} open from factory/issue-${issue.number}`;
  return null;
}

function isTriage({ user, body }: RawComment) {
  return user.login === FACTORY_BOT && body.startsWith(TRIAGE_MARKER);
}

export function contextFile(issue: RawIssue, comments: RawComment[], owner: string): string {
  const labels = issue.labels.map(({ name }) => `\`${name}\``);
  const thread = comments.filter(
    (comment) =>
      (comment.user.login === owner || comment.user.login === FACTORY_BOT) && !isTriage(comment),
  );
  const left = comments.filter(({ user }) => user.login !== owner && user.login !== FACTORY_BOT);
  const lastTriage = comments.find(isTriage);
  const blocked = issue.labels.some(({ name }) => name === BLOCKED);
  const question = blocked && thread.findLast(({ user }) => user.login === FACTORY_BOT);
  return [
    `# Issue #${issue.number}: ${issue.title}`,
    '',
    `Opened by ${issue.user.login}. Labels: ${labels.length > 0 ? labels.join(', ') : 'none'}.`,
    '',
    '<issue>',
    issue.body?.trim() || '(The issue has no description.)',
    '</issue>',
    '',
    '## Comments, oldest first',
    ...thread.flatMap(({ user, created_at, body }) => [
      '',
      `<comment author="${user.login}" created="${created_at}">`,
      body.trim(),
      '</comment>',
    ]),
    ...(thread.length === 0 ? ['', 'No comments yet.'] : []),
    ...(left.length === 1 ? ['', 'A comment by another account is left out.'] : []),
    ...(left.length > 1 ? ['', `${left.length} comments by other accounts are left out.`] : []),
    ...(question
      ? [
          '',
          "## The Builder's question",
          '',
          `The issue is \`${BLOCKED}\`: a Builder stopped to ask the question in the comment by ${FACTORY_BOT} at ${question.created_at}. Judge whether ${owner}'s comments after it settle that question.`,
        ]
      : []),
    ...(lastTriage
      ? [
          '',
          '## Your last triage',
          '',
          `Triage edits one comment in place, so ${owner}'s comments above may answer its questions wherever they fall.`,
          '',
          '<triage>',
          lastTriage.body.trim(),
          '</triage>',
        ]
      : []),
    '',
    "## The Gate's limits",
    '',
    `The Gate holds a finished PR for a human when it changes more than ${SIZE_LIMITS.lines} lines or ${SIZE_LIMITS.files} files, or when it touches any of these paths:`,
    '',
    ...HELD_PATHS.map((path) => `- \`${path}\``),
    '',
  ].join('\n');
}

function readIssue(ctx: Ctx, issue: number) {
  return read<RawIssue>(`repos/${ctx.repo}/issues/${issue}`);
}

function openPulls(ctx: Ctx, issue: number) {
  const head = encodeURIComponent(`${ctx.owner}:factory/issue-${issue}`);
  return readPages<{ number: number }[]>(`repos/${ctx.repo}/pulls?state=open&head=${head}`)
    .flat()
    .map(({ number }) => number);
}

function check(ctx: Ctx, issue: number) {
  const reason = skipReason(readIssue(ctx, issue), ctx.owner, openPulls(ctx, issue));
  console.log(reason ? `Issue #${issue} ${reason}, so triage skips it.` : `Triaging #${issue}.`);
  setOutputs({ triage: String(reason === null) });
}

function context(ctx: Ctx, issue: number, out: string) {
  const comments = readPages<RawComment[]>(
    `repos/${ctx.repo}/issues/${issue}/comments?per_page=100`,
  ).flat();
  writeFileSync(out, contextFile(readIssue(ctx, issue), comments, ctx.owner));
  console.log(`Wrote issue #${issue} and ${comments.length} comment(s) to ${out}.`);
}

function applyAction(ctx: Ctx, action: Action) {
  if (action.kind !== 'create-label') return apply(ctx, action);
  const { label, color, description } = action;
  try {
    write(ctx, 'POST', `repos/${ctx.repo}/labels`, { name: label, color, description });
  } catch (error) {
    console.log(`Couldn't create ${label}: ${error instanceof Error ? error.message : error}`);
  }
}

function post(ctx: Ctx, issue: number) {
  const raw = readIssue(ctx, issue);
  const skip = skipReason(raw, ctx.owner, openPulls(ctx, issue));
  if (skip !== null) {
    console.log(`Issue #${issue} ${skip}, so triage posts nothing.`);
    return;
  }
  const triage = triageFrom(parseJson(process.env['RESULT'] ?? ''));
  const labels = raw.labels.map(({ name }) => name);
  const mode = autoReadyFrom(process.env['AUTO_READY']);
  const outcome = triage && { triage, next: nextStep(triage, labels, mode) };
  console.log(
    outcome
      ? `Issue #${issue}: ${outcome.triage.clarity.kind}, size ${outcome.triage.size}, risk ${outcome.triage.risk}, auto-ready ${mode}, next ${outcome.next}.`
      : `Issue #${issue}: the triage result is missing or malformed.`,
  );
  const sticky = botComments(ctx, issue).find((comment) => comment.body.startsWith(TRIAGE_MARKER));
  upsertComment(ctx, issue, sticky, triageComment(outcome, ctx.runUrl));
  if (!outcome) return;
  const repoLabels = readPages<{ name: string }[]>(`repos/${ctx.repo}/labels?per_page=100`)
    .flat()
    .map(({ name }) => name);
  const issueLabels = { number: issue, labels };
  for (const action of triageActions(issueLabels, repoLabels, outcome.triage, outcome.next)) {
    applyAction(ctx, action);
  }
}

const usage =
  'Usage: node .github/factory/triage.ts check --issue <n> | context --issue <n> --out <file> | post --issue <n> [--dry-run]';

function main(args: string[]) {
  const { values, positionals } = parseArgs({
    args,
    options: {
      issue: { type: 'string' },
      out: { type: 'string' },
      'dry-run': { type: 'boolean', default: false },
    },
    allowPositionals: true,
  });
  const [command] = positionals;
  const issue = values.issue;
  if (positionals.length !== 1 || !issue || !/^\d+$/.test(issue)) throw new Error(usage);
  const repo = process.env['GITHUB_REPOSITORY'] ?? '';
  const [, owner] = /^([^/]+)\/[^/]+$/.exec(repo) ?? [];
  if (!owner) throw new Error('Set GITHUB_REPOSITORY to owner/name.');
  const ctx: Ctx = {
    repo,
    owner,
    publish: !values['dry-run'],
    runUrl: process.env['RUN_URL'] || null,
    bot: FACTORY_BOT,
    now: new Date(),
  };
  switch (command) {
    case 'check':
      return check(ctx, Number(issue));
    case 'context':
      if (!values.out) throw new Error(usage);
      return context(ctx, Number(issue), values.out);
    case 'post':
      return post(ctx, Number(issue));
    default:
      throw new Error(usage);
  }
}

if (import.meta.main) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
