import { describe, expect, it } from 'vite-plus/test';
import {
  decide,
  factsFrom,
  gateComment,
  gateReport,
  gateStatus,
  riskStatus,
  type Decision,
  type Raw,
  type RawCheckRun,
  type RawFile,
  type RawIssue,
  type RawPull,
  type RawStatus,
} from '../.github/factory/gate.ts';

const now = new Date('2026-12-03T12:00:00Z');
const sha = '27e29df7a747e6377c22f11d5115748d8d82960d';

function run(name: string, conclusion: string | null, id = 1): RawCheckRun {
  return { id, name, status: conclusion === null ? 'in_progress' : 'completed', conclusion };
}

function status(
  context: string,
  state: RawStatus['state'],
  description: string,
  updated_at = '2026-12-03T11:30:00Z',
): RawStatus {
  return { context, state, description, target_url: null, updated_at };
}

const passing: Raw = {
  pull: {
    number: 20,
    state: 'open',
    draft: false,
    merged: false,
    closed_at: null,
    title: 'let /choose pick several different options',
    user: { login: 'wasabi-factory[bot]' },
    additions: 218,
    deletions: 18,
    changed_files: 5,
    head: { ref: 'factory/issue-19', sha, repo: { full_name: 'kjhickman/wasabi-bot' } },
    base: { repo: { full_name: 'kjhickman/wasabi-bot', owner: { login: 'kjhickman' } } },
  },
  files: [
    { filename: 'src/commands/choose.ts' },
    { filename: 'src/chat/tools.ts' },
    { filename: 'test/choose.test.ts' },
    { filename: 'test/tools.test.ts' },
    { filename: 'test/fixtures/builders.ts' },
  ],
  issue: { number: 19, user: { login: 'kjhickman' } },
  checkRuns: [run('verify', 'success', 11), run('discord-e2e', 'success', 12)],
  statuses: [
    status('factory/risk', 'success', 'low: one command and its tests'),
    status('factory/review', 'success', 'No findings'),
  ],
};

type Change = {
  pull?: Partial<RawPull>;
  files?: RawFile[];
  issue?: RawIssue | null;
  checkRuns?: RawCheckRun[];
  statuses?: RawStatus[];
};

function github(change: Change = {}): Raw {
  return { ...passing, ...change, pull: { ...passing.pull, ...change.pull } };
}

function decision(change: Change = {}) {
  return decide(factsFrom(github(change), now));
}

function input(result: Decision, name: string) {
  return result.inputs.find((each) => each.name === name);
}

const reviewPassed = status('factory/review', 'success', 'No findings');
const riskLow = status('factory/risk', 'success', 'low: one command and its tests');

describe('decide', () => {
  it('would merge a small factory PR when every input passes', () => {
    expect(decision()).toEqual({
      verdict: 'merge',
      needsRisk: false,
      inputs: [
        {
          name: 'origin',
          outcome: 'pass',
          reason:
            'wasabi-factory[bot] opened it from factory/issue-19, for an issue kjhickman opened',
        },
        { name: 'state', outcome: 'pass', reason: 'the PR is open and ready for review' },
        {
          name: 'size',
          outcome: 'pass',
          reason: '236 changed lines (limit 400), 5 files (limit 15)',
        },
        { name: 'paths', outcome: 'pass', reason: 'touches no held path' },
        { name: 'verify', outcome: 'pass', reason: 'the check succeeded' },
        { name: 'discord-e2e', outcome: 'pass', reason: 'the check succeeded' },
        { name: 'review', outcome: 'pass', reason: 'passed: "No findings"' },
        { name: 'risk', outcome: 'pass', reason: 'passed: "low: one command and its tests"' },
      ],
    });
  });

  it.each([
    {
      why: 'someone other than the factory opened it',
      change: { pull: { user: { login: 'octocat' } } },
      reason: 'octocat opened it, not wasabi-factory[bot]',
    },
    {
      why: 'it comes from a fork',
      change: { pull: { head: { ref: 'factory/issue-19', sha, repo: { full_name: 'o/wasabi' } } } },
      reason: 'it comes from a fork',
    },
    {
      why: 'its fork was deleted',
      change: { pull: { head: { ref: 'factory/issue-19', sha, repo: null } } },
      reason: 'it comes from a fork',
    },
    {
      why: 'its branch is not a factory issue branch',
      change: {
        pull: { head: { ref: 'factory/radio-fix', sha, repo: passing.pull.head.repo } },
        issue: null,
      },
      reason: "its branch factory/radio-fix isn't factory/issue-<n>",
    },
    {
      why: 'someone other than the owner opened its issue',
      change: { issue: { number: 19, user: { login: 'octocat' } } },
      reason: 'issue #19 was opened by octocat, not kjhickman',
    },
    {
      why: 'several parts fail',
      change: {
        pull: {
          user: { login: 'octocat' },
          head: { ref: 'fix-radio', sha, repo: { full_name: 'octocat/wasabi-bot' } },
        },
        issue: null,
      },
      reason:
        "octocat opened it, not wasabi-factory[bot]; it comes from a fork; its branch fix-radio isn't factory/issue-<n>",
    },
  ])('holds the origin when $why', ({ change, reason }) => {
    const result = decision(change);
    expect(result.verdict).toBe('hold');
    expect(input(result, 'origin')).toEqual({ name: 'origin', outcome: 'hold', reason });
  });

  it('holds a closed PR', () => {
    const result = decision({ pull: { state: 'closed' } });
    expect(result.verdict).toBe('hold');
    expect(input(result, 'state')).toEqual({
      name: 'state',
      outcome: 'hold',
      reason: 'the PR is closed',
    });
  });

  it('waits on a draft PR', () => {
    const result = decision({ pull: { draft: true } });
    expect(result.verdict).toBe('wait');
    expect(input(result, 'state')).toEqual({
      name: 'state',
      outcome: 'wait',
      reason: 'the PR is a draft',
    });
  });

  it.each([
    {
      why: 'it changes more than 400 lines',
      pull: { additions: 380, deletions: 21, changed_files: 5 },
      outcome: 'hold',
      reason: '401 changed lines (limit 400), 5 files (limit 15)',
    },
    {
      why: 'it changes more than 15 files',
      pull: { additions: 30, deletions: 0, changed_files: 16 },
      outcome: 'hold',
      reason: '30 changed lines (limit 400), 16 files (limit 15)',
    },
    {
      why: 'it sits exactly on both limits',
      pull: { additions: 300, deletions: 100, changed_files: 15 },
      outcome: 'pass',
      reason: '400 changed lines (limit 400), 15 files (limit 15)',
    },
  ])('judges the size when $why', ({ pull, outcome, reason }) => {
    expect(input(decision({ pull }), 'size')).toEqual({ name: 'size', outcome, reason });
  });

  it.each([
    '.github/workflows/ci.yml',
    '.github/factory/gate.ts',
    '.claude/skills/verify-wasabi-bot/SKILL.md',
    '.claude/skills/verify-wasabi-bot/.env',
    'wrangler.jsonc',
    'package.json',
    'package-lock.json',
    'voice/package.json',
    'voice/package-lock.json',
    'voice/Dockerfile',
    'src/storage.ts',
    'src/env.ts',
    'scripts/deploy.sh',
    'lint/no-comments.ts',
    'vite.config.ts',
    'AGENTS.md',
  ])('holds a PR that touches %s', (path) => {
    const result = decision({
      files: [{ filename: 'src/commands/choose.ts' }, { filename: path }],
    });
    expect(result.verdict).toBe('hold');
    expect(input(result, 'paths')).toEqual({
      name: 'paths',
      outcome: 'hold',
      reason: `touches held paths: ${path}`,
    });
  });

  it.each([
    'src/storage/helpers.ts',
    'src/environment.ts',
    'test/storage.test.ts',
    'voice/src/server.ts',
    'docs/AGENTS.md',
    'linting/rules.ts',
    '.githubusercontent/notes.md',
  ])('lets %s through', (path) => {
    expect(input(decision({ files: [{ filename: path }] }), 'paths')).toEqual({
      name: 'paths',
      outcome: 'pass',
      reason: 'touches no held path',
    });
  });

  it('holds a rename away from a held path and names every held path once', () => {
    const result = decision({
      files: [
        { filename: 'src/config.ts', previous_filename: 'src/env.ts' },
        { filename: 'package.json' },
        { filename: 'src/env.ts' },
      ],
    });
    expect(input(result, 'paths')).toEqual({
      name: 'paths',
      outcome: 'hold',
      reason: 'touches held paths: src/env.ts, package.json',
    });
  });

  describe.each(['verify', 'discord-e2e'])('the %s check', (name) => {
    const other = name === 'verify' ? 'discord-e2e' : 'verify';
    const otherPassed = run(other, 'success', 50);

    it.each([
      {
        why: 'it succeeded',
        runs: [run(name, 'success', 60)],
        verdict: 'merge',
        outcome: 'pass',
        reason: 'the check succeeded',
      },
      {
        why: 'it is still running',
        runs: [run(name, null, 60)],
        verdict: 'wait',
        outcome: 'wait',
        reason: 'the check is running',
      },
      {
        why: 'it has no run yet',
        runs: [],
        verdict: 'wait',
        outcome: 'wait',
        reason: "the check hasn't started",
      },
      {
        why: 'it failed',
        runs: [run(name, 'failure', 60)],
        verdict: 'hold',
        outcome: 'hold',
        reason: 'the check ended failure',
      },
      {
        why: 'it timed out',
        runs: [run(name, 'timed_out', 60)],
        verdict: 'hold',
        outcome: 'hold',
        reason: 'the check ended timed_out',
      },
      {
        why: 'it was skipped',
        runs: [run(name, 'skipped', 60)],
        verdict: 'hold',
        outcome: 'hold',
        reason: 'the check ended skipped',
      },
      {
        why: 'a rerun succeeded after a failure',
        runs: [run(name, 'failure', 60), run(name, 'success', 61)],
        verdict: 'merge',
        outcome: 'pass',
        reason: 'the check succeeded',
      },
      {
        why: 'a newer success is listed before an older failure',
        runs: [run(name, 'success', 62), run(name, 'failure', 61)],
        verdict: 'merge',
        outcome: 'pass',
        reason: 'the check succeeded',
      },
      {
        why: 'a rerun failed after a success',
        runs: [run(name, 'success', 61), run(name, 'failure', 62)],
        verdict: 'hold',
        outcome: 'hold',
        reason: 'the check ended failure',
      },
      {
        why: 'a rerun is running after a failure',
        runs: [run(name, 'failure', 61), run(name, null, 62)],
        verdict: 'wait',
        outcome: 'wait',
        reason: 'the check is running',
      },
    ])('is $outcome when $why', ({ runs, verdict, outcome, reason }) => {
      const result = decision({ checkRuns: [otherPassed, ...runs] });
      expect(result.verdict).toBe(verdict);
      expect(input(result, name)).toEqual({ name, outcome, reason });
    });
  });

  it.each([
    { review: [reviewPassed], verdict: 'merge', outcome: 'pass', reason: 'passed: "No findings"' },
    {
      review: [status('factory/review', 'pending', 'Adversaries are reviewing')],
      verdict: 'wait',
      outcome: 'wait',
      reason: 'running: "Adversaries are reviewing"',
    },
    { review: [], verdict: 'wait', outcome: 'wait', reason: 'no review yet' },
    {
      review: [status('factory/review', 'failure', '2 verified finding(s)')],
      verdict: 'hold',
      outcome: 'hold',
      reason: 'failed: "2 verified finding(s)"',
    },
    {
      review: [status('factory/review', 'error', 'The review timed out')],
      verdict: 'hold',
      outcome: 'hold',
      reason: 'errored: "The review timed out"',
    },
    {
      review: [
        status('factory/review', 'failure', '1 verified finding(s)', '2026-12-03T11:50:00Z'),
        status('factory/review', 'success', 'No findings', '2026-12-03T11:40:00Z'),
      ],
      verdict: 'hold',
      outcome: 'hold',
      reason: 'failed: "1 verified finding(s)"',
    },
  ])('judges the review as $outcome: $reason', ({ review, verdict, outcome, reason }) => {
    const result = decision({ statuses: [riskLow, ...review] });
    expect(result.verdict).toBe(verdict);
    expect(input(result, 'review')).toEqual({ name: 'review', outcome, reason });
  });

  it('skips the risk assessment once an earlier input holds', () => {
    const result = decision({ files: [{ filename: 'package.json' }], statuses: [reviewPassed] });
    expect(result).toMatchObject({ verdict: 'hold', needsRisk: false });
    expect(input(result, 'risk')).toEqual({
      name: 'risk',
      outcome: 'skip',
      reason: 'not assessed: the PR is already held',
    });
  });

  it.each([
    {
      risk: status('factory/risk', 'failure', 'high: drops the radio lock'),
      verdict: 'hold',
      outcome: 'hold',
      reason: 'failed: "high: drops the radio lock"',
    },
    {
      risk: status('factory/risk', 'failure', 'medium: changes the chat prompt'),
      verdict: 'hold',
      outcome: 'hold',
      reason: 'failed: "medium: changes the chat prompt"',
    },
    {
      risk: status('factory/risk', 'error', "The risk assessment didn't finish"),
      verdict: 'hold',
      outcome: 'hold',
      reason: 'errored: "The risk assessment didn\'t finish"',
    },
    {
      risk: status('factory/risk', 'pending', 'Assessing the blast radius', '2026-12-03T10:01:00Z'),
      verdict: 'wait',
      outcome: 'wait',
      reason: 'running: "Assessing the blast radius"',
    },
  ])('judges a risk status of $risk.state as $outcome', ({ risk, verdict, outcome, reason }) => {
    const result = decision({ statuses: [risk, reviewPassed] });
    expect(result).toMatchObject({ verdict, needsRisk: false });
    expect(input(result, 'risk')).toEqual({ name: 'risk', outcome, reason });
  });

  it.each([
    { why: 'no assessment exists', risk: [] },
    {
      why: 'the last assessment has been pending for over 2 hours',
      risk: [
        status('factory/risk', 'pending', 'Assessing the blast radius', '2026-12-03T09:59:00Z'),
      ],
    },
  ])('asks for a risk assessment when $why and everything else passes', ({ risk }) => {
    const result = decision({ statuses: [...risk, reviewPassed] });
    expect(result).toMatchObject({ verdict: 'wait', needsRisk: true });
    expect(input(result, 'risk')).toEqual({
      name: 'risk',
      outcome: 'wait',
      reason: 'assessing the blast radius',
    });
  });

  it('waits to assess the risk until CI and the review pass', () => {
    const result = decision({ checkRuns: [run('verify', 'success', 1)], statuses: [reviewPassed] });
    expect(result).toMatchObject({ verdict: 'wait', needsRisk: false });
    expect(input(result, 'discord-e2e')?.outcome).toBe('wait');
    expect(input(result, 'risk')).toEqual({
      name: 'risk',
      outcome: 'wait',
      reason: 'assessed once CI and the review pass',
    });
  });

  it('holds rather than waits when one input holds and another waits', () => {
    const result = decision({ pull: { draft: true }, files: [{ filename: 'AGENTS.md' }] });
    expect(result.verdict).toBe('hold');
    expect(result.inputs.map(({ name, outcome }) => `${name}: ${outcome}`)).toEqual([
      'origin: pass',
      'state: wait',
      'size: pass',
      'paths: hold',
      'verify: pass',
      'discord-e2e: pass',
      'review: pass',
      'risk: skip',
    ]);
  });
});

describe('gateStatus', () => {
  it('reports a merge as success', () => {
    expect(gateStatus(decision())).toEqual({
      state: 'success',
      description: 'Would merge: every input passes',
    });
  });

  it('reports a hold as failure, naming the held inputs', () => {
    const result = decision({
      files: [{ filename: 'package.json' }],
      checkRuns: [run('verify', 'failure', 1), run('discord-e2e', 'success', 2)],
    });
    expect(gateStatus(result)).toEqual({
      state: 'failure',
      description: 'Would hold: paths, verify',
    });
  });

  it('reports a wait as pending, naming the inputs it waits on', () => {
    const result = decision({ checkRuns: [run('verify', null, 1)], statuses: [] });
    expect(gateStatus(result)).toEqual({
      state: 'pending',
      description: 'Waiting on verify, discord-e2e, review, risk',
    });
  });

  it('clips the description to the 140 characters GitHub allows', () => {
    const inputs = Array.from({ length: 30 }, (_, index) => ({
      name: `input-${index}`,
      outcome: 'hold' as const,
      reason: 'held',
    }));
    const { description } = gateStatus({ verdict: 'hold', needsRisk: false, inputs });
    expect(description).toHaveLength(140);
    expect(description).toMatch(/^Would hold: input-0, input-1, .*…$/);
  });
});

describe('gateComment', () => {
  it('renders a sticky comment with a row per input and links the risk run', () => {
    const facts = factsFrom(
      github({
        pull: { changed_files: 2 },
        files: [{ filename: 'src/commands/choose.ts' }, { filename: '.claude/skills/x/SKILL.md' }],
        statuses: [
          { ...riskLow, target_url: 'https://github.com/kjhickman/wasabi-bot/actions/runs/7' },
          status('factory/review', 'failure', 'blocker | the lock leaks'),
        ],
      }),
      now,
    );
    expect(
      gateComment(decide(facts), facts, 'https://github.com/kjhickman/wasabi-bot/actions/runs/9'),
    ).toBe(`<!-- factory-gate -->
## Factory gate (shadow): would hold

At \`27e29df\`. The Gate is in shadow mode, so it only reports and Kyle still merges by hand.

| | Input | Reason |
| --- | --- | --- |
| ✅ | origin | wasabi-factory[bot] opened it from factory/issue-19, for an issue kjhickman opened |
| ✅ | state | the PR is open and ready for review |
| ✅ | size | 236 changed lines (limit 400), 2 files (limit 15) |
| 🛑 | paths | touches held paths: .claude/skills/x/SKILL.md |
| ✅ | verify | the check succeeded |
| ✅ | discord-e2e | the check succeeded |
| 🛑 | review | failed: "blocker \\| the lock leaks" |
| ➖ | risk | not assessed: the PR is already held ([assessment](https://github.com/kjhickman/wasabi-bot/actions/runs/7)) |

Evaluated by [this run](https://github.com/kjhickman/wasabi-bot/actions/runs/9).`);
  });

  it.each([
    { verdict: 'merge', change: {}, heading: '## Factory gate (shadow): would merge' },
    { verdict: 'wait', change: { statuses: [] }, heading: '## Factory gate (shadow): waiting' },
    {
      verdict: 'hold',
      change: { pull: { draft: true, state: 'closed' as const } },
      heading: '## Factory gate (shadow): would hold',
    },
  ])('heads a $verdict with "$heading"', ({ change, heading }) => {
    const facts = factsFrom(github(change), now);
    const lines = gateComment(decide(facts), facts, null).split('\n');
    expect(lines.slice(0, 2)).toEqual(['<!-- factory-gate -->', heading]);
    expect(lines.at(-1)).toBe('Evaluated locally.');
  });

  it('shows the waiting risk row without a link before any assessment', () => {
    const facts = factsFrom(github({ statuses: [reviewPassed] }), now);
    expect(gateComment(decide(facts), facts, null)).toContain(
      '| ⏳ | risk | assessing the blast radius |',
    );
  });
});

describe('gateReport', () => {
  it('prints one line per input and then the verdict', () => {
    const facts = factsFrom(github({ statuses: [reviewPassed] }), now);
    expect(gateReport(decide(facts), facts)).toBe(`PR #20 at 27e29df:
origin: pass, wasabi-factory[bot] opened it from factory/issue-19, for an issue kjhickman opened
state: pass, the PR is open and ready for review
size: pass, 236 changed lines (limit 400), 5 files (limit 15)
paths: pass, touches no held path
verify: pass, the check succeeded
discord-e2e: pass, the check succeeded
review: pass, passed: "No findings"
risk: wait, assessing the blast radius
verdict: wait`);
  });
});

describe('riskStatus', () => {
  it.each([
    { level: 'low', state: 'success' },
    { level: 'medium', state: 'failure' },
    { level: 'high', state: 'failure' },
  ])('maps a $level assessment to $state', ({ level, state }) => {
    expect(
      riskStatus({
        level,
        reasons: ['touches only /choose'],
        summary: 'one command and its tests',
      }),
    ).toEqual({ state, description: `${level}: one command and its tests` });
  });

  it('clips a long summary to 140 characters', () => {
    const { description } = riskStatus({ level: 'low', reasons: [], summary: 'x'.repeat(200) });
    expect(description).toBe(`low: ${'x'.repeat(134)}…`);
  });

  it.each([
    { why: 'nothing came back', result: undefined },
    { why: 'the result is null', result: null },
    { why: 'the result is a string', result: 'low' },
    { why: 'the level is unknown', result: { level: 'none', reasons: [], summary: 'fine' } },
    { why: 'the summary is missing', result: { level: 'low', reasons: [] } },
    { why: 'the reasons are missing', result: { level: 'low', summary: 'fine' } },
    { why: 'a reason is not text', result: { level: 'low', reasons: [3], summary: 'fine' } },
  ])('reports an error when $why', ({ result }) => {
    expect(riskStatus(result)).toEqual({
      state: 'error',
      description: "The risk assessment didn't finish",
    });
  });
});
