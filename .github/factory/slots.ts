import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { FACTORY_BOT, issueNumberOf } from './gate.ts';

const QUEUED_LABEL = 'factory:queued';
const STALE_AFTER_MS = 150 * 60_000;
const DEFAULT_MAX_BUILDERS = 3;
const DEFAULT_PREFIX = 'refs/factory/builder-slot-';
const POLL_MS = 30_000;
const READ_ATTEMPTS = 3;
const SLOT_IDENTITY = {
  GIT_AUTHOR_NAME: 'factory-builder-slots',
  GIT_AUTHOR_EMAIL: 'factory-builder-slots@localhost',
  GIT_COMMITTER_NAME: 'factory-builder-slots',
  GIT_COMMITTER_EMAIL: 'factory-builder-slots@localhost',
};

export type Holder = { sha: string; takenAt: number; label: string };
export type Slot = { ref: string; holder: Holder | null };
export type Pick =
  | { kind: 'free'; ref: string }
  | { kind: 'stale'; ref: string; holder: Holder }
  | { kind: 'full' };
export type QueuedIssue = { number: number; author: string };
export type OpenPull = { branch: string; author: string; fork: boolean };
export type Queue = { owner: string; issues: QueuedIssue[]; pulls: OpenPull[] };
export type Promotion = { issue: number; label: 'factory:ready' | 'factory:rework' };

export function maxBuildersFrom(value: string | undefined): number {
  return value && /^[1-9]\d*$/.test(value) ? Number(value) : DEFAULT_MAX_BUILDERS;
}

function isStale(holder: Holder, now: number) {
  return now - holder.takenAt > STALE_AFTER_MS;
}

export function pickSlot(slots: readonly Slot[], now: number): Pick {
  const free = slots.find(({ holder }) => holder === null);
  if (free) return { kind: 'free', ref: free.ref };
  for (const { ref, holder } of slots) {
    if (holder && isStale(holder, now)) return { kind: 'stale', ref, holder };
  }
  return { kind: 'full' };
}

export function freeSlots(slots: readonly Slot[], now: number): number {
  return slots.filter(({ holder }) => holder === null || isStale(holder, now)).length;
}

export function promotions(free: number, { owner, issues, pulls }: Queue): Promotion[] {
  const withFactoryPr = new Set(
    pulls
      .filter(({ author, fork }) => author === FACTORY_BOT && !fork)
      .map(({ branch }) => issueNumberOf(branch)),
  );
  return issues
    .filter(({ author }) => author === owner)
    .toSorted((a, b) => a.number - b.number)
    .slice(0, free)
    .map(({ number }) => ({
      issue: number,
      label: withFactoryPr.has(number) ? 'factory:rework' : 'factory:ready',
    }));
}

type Ctx = { prefix: string; max: number };

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

function lines(text: string) {
  return text.split('\n').filter(Boolean);
}

function git(args: string[], input = '') {
  return execFileSync('git', args, {
    encoding: 'utf8',
    input,
    env: { ...process.env, ...SLOT_IDENTITY },
    stdio: ['pipe', 'pipe', 'pipe'],
  }).trim();
}

function pushed(refspecs: string[]) {
  try {
    git(['push', '-q', 'origin', ...refspecs]);
    return true;
  } catch {
    return false;
  }
}

function slotRefs({ prefix, max }: Ctx) {
  return Array.from({ length: max }, (_, i) => `${prefix}${i + 1}`);
}

function remoteShas(refs: string[]) {
  return new Map(
    lines(git(['ls-remote', 'origin', ...refs])).map((line) => {
      const [sha = '', ref = ''] = line.split('\t');
      return [ref, sha];
    }),
  );
}

function readSlotsOnce(refs: string[]): Slot[] {
  const shas = remoteShas(refs);
  const held = refs.filter((ref) => shas.has(ref));
  if (held.length === 0) return refs.map((ref) => ({ ref, holder: null }));
  git(['fetch', '-q', '--no-tags', 'origin', ...held]);
  const log = git([
    'log',
    '--no-walk=unsorted',
    '--format=%H%x09%ct%x09%s',
    ...held.map((ref) => shas.get(ref) ?? ''),
  ]);
  const holders = new Map(
    lines(log).map((line) => {
      const [sha = '', time = '', ...label] = line.split('\t');
      return [sha, { sha, takenAt: Number(time) * 1_000, label: label.join('\t') }];
    }),
  );
  return refs.map((ref) => ({ ref, holder: holders.get(shas.get(ref) ?? '') ?? null }));
}

function readSlots(ctx: Ctx): Slot[] {
  for (let attempt = 1; ; attempt++) {
    try {
      return readSlotsOnce(slotRefs(ctx));
    } catch (error) {
      if (attempt >= READ_ATTEMPTS) throw error;
    }
  }
}

function minutesSince(takenAt: number) {
  return Math.round((Date.now() - takenAt) / 60_000);
}

function slotSummary(slots: readonly Slot[]) {
  return slots
    .map(({ ref, holder }) =>
      holder ? `${ref} by ${holder.label} for ${minutesSince(holder.takenAt)} min` : `${ref} free`,
    )
    .join('; ');
}

function setOutputs(outputs: Record<string, string>) {
  const file = process.env['GITHUB_OUTPUT'];
  if (!file) return;
  appendFileSync(
    file,
    Object.entries(outputs)
      .map(([key, value]) => `${key}=${value}\n`)
      .join(''),
  );
}

async function take(ctx: Ctx, holder: string, waitMs: number) {
  const deadline = Date.now() + waitMs;
  const tree = git(['mktree']);
  let lastFailed = '';
  let repeats = 0;
  for (;;) {
    const slots = readSlots(ctx);
    const pick = pickSlot(slots, Date.now());
    if (pick.kind === 'full') {
      lastFailed = '';
      const left = deadline - Date.now();
      if (left <= 0) {
        console.log(
          `No Builder slot freed within ${Math.round(waitMs / 1_000)}s: ${slotSummary(slots)}.`,
        );
        return null;
      }
      console.log(`Waiting for a Builder slot: ${slotSummary(slots)}.`);
      await sleep(Math.min(POLL_MS, left));
      continue;
    }
    const attempt = JSON.stringify(pick);
    repeats = attempt === lastFailed ? repeats + 1 : 0;
    if (repeats >= 3) throw new Error(`Could not push ${pick.ref} to origin.`);
    const commit = git(['commit-tree', tree, '-m', holder]);
    const lease =
      pick.kind === 'stale' ? [`--force-with-lease=${pick.ref}:${pick.holder.sha}`] : [];
    if (pushed([...lease, `${commit}:${pick.ref}`])) {
      console.log(
        pick.kind === 'stale'
          ? `Took over ${pick.ref} from ${pick.holder.label}, abandoned ${minutesSince(pick.holder.takenAt)} min ago.`
          : `Took ${pick.ref} as ${holder}.`,
      );
      return { ref: pick.ref, commit };
    }
    lastFailed = attempt;
  }
}

async function takeCommand(ctx: Ctx, args: string[]) {
  const { values } = parseArgs({
    args,
    options: { holder: { type: 'string' }, 'wait-ms': { type: 'string' } },
  });
  const waitMs = Number(values['wait-ms'] ?? 0);
  if (!values.holder || !Number.isInteger(waitMs) || waitMs < 0) throw new Error(usage);
  const taken = await take(ctx, values.holder, waitMs);
  setOutputs({ slot: taken?.ref ?? '', commit: taken?.commit ?? '' });
}

function release(ref: string, commit: string) {
  if (pushed([`--force-with-lease=${ref}:${commit}`, `:${ref}`])) {
    console.log(`Released ${ref}.`);
    return;
  }
  const now = remoteShas([ref]).get(ref);
  if (now === commit) throw new Error(`Could not release ${ref} on origin.`);
  console.log(
    `${ref} was already ${now ? `taken over by ${now}` : 'released'}, so there's nothing to free.`,
  );
}

function releaseCommand(ctx: Ctx, args: string[]) {
  const { values } = parseArgs({
    args,
    options: { ref: { type: 'string' }, commit: { type: 'string' } },
  });
  const { ref = '', commit = '' } = values;
  const isSlot = ref.startsWith(ctx.prefix) && /^[1-9]\d*$/.test(ref.slice(ctx.prefix.length));
  if (!isSlot || !/^[0-9a-f]{40}$/.test(commit)) throw new Error(usage);
  release(ref, commit);
}

function gh(args: string[]) {
  return execFileSync('gh', args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 64 * 1024 * 1024,
  });
}

function readPages<T>(path: string): T[] {
  return (JSON.parse(gh(['api', '--paginate', '--slurp', path])) as T[][]).flat();
}

type RawIssue = { number: number; user: { login: string }; pull_request?: unknown };
type RawPull = {
  user: { login: string };
  head: { ref: string; repo: { full_name: string } | null };
};

function readQueue(repo: string, owner: string): Queue {
  const issues = readPages<RawIssue>(
    `repos/${repo}/issues?state=open&labels=${encodeURIComponent(QUEUED_LABEL)}&per_page=100`,
  )
    .filter(({ pull_request }) => !pull_request)
    .map(({ number, user }) => ({ number, author: user.login }));
  const pulls = readPages<RawPull>(`repos/${repo}/pulls?state=open&per_page=100`).map(
    ({ user, head }) => ({
      branch: head.ref,
      author: user.login,
      fork: head.repo?.full_name !== repo,
    }),
  );
  return { owner, issues, pulls };
}

function promoteCommand(ctx: Ctx, args: string[]) {
  const { values } = parseArgs({ args, options: { 'dry-run': { type: 'boolean' } } });
  const repo = process.env['GITHUB_REPOSITORY'] ?? '';
  const [, owner] = /^([^/]+)\/[^/]+$/.exec(repo) ?? [];
  if (!owner) throw new Error('Set GITHUB_REPOSITORY to owner/name.');
  const slots = readSlots(ctx);
  const free = freeSlots(slots, Date.now());
  console.log(`${free} of ${ctx.max} Builder slots free: ${slotSummary(slots)}.`);
  const queue = readQueue(repo, owner);
  const queued = queue.issues.map(({ number, author }) => `#${number} by ${author}`);
  console.log(`Queued: ${queued.join(', ') || 'none'}.`);
  for (const { issue, label } of promotions(free, queue)) {
    const edit = [
      'issue',
      'edit',
      String(issue),
      '--repo',
      repo,
      '--add-label',
      label,
      '--remove-label',
      QUEUED_LABEL,
    ];
    if (values['dry-run']) {
      console.log(`Would run: gh ${edit.join(' ')}`);
    } else {
      gh(edit);
      console.log(`Started #${issue} with ${label}.`);
    }
  }
}

const usage = [
  'Usage:',
  '  node .github/factory/slots.ts take --holder <text> --wait-ms <ms>',
  '  node .github/factory/slots.ts release --ref <ref> --commit <sha>',
  '  node .github/factory/slots.ts promote [--dry-run]',
  'FACTORY_MAX_BUILDERS sets the number of slots (default 3); FACTORY_SLOT_PREFIX their refs.',
].join('\n');

const commands = new Map<string, (ctx: Ctx, args: string[]) => void | Promise<void>>([
  ['take', takeCommand],
  ['release', releaseCommand],
  ['promote', promoteCommand],
]);

async function main([name = '', ...rest]: string[]) {
  const command = commands.get(name);
  if (!command) throw new Error(usage);
  await command(
    {
      prefix: process.env['FACTORY_SLOT_PREFIX'] || DEFAULT_PREFIX,
      max: maxBuildersFrom(process.env['FACTORY_MAX_BUILDERS']),
    },
    rest,
  );
}

if (import.meta.main) {
  main(process.argv.slice(2)).catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
