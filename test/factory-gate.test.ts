import { describe, expect, it } from 'vite-plus/test';
import {
  actionsFor,
  autoMergeFrom,
  decide,
  doorStatus,
  factsFrom,
  followupsDue,
  followupsFor,
  gateComment,
  gateReport,
  gateStatus,
  logEntry,
  logEntryFrom,
  logIssueFault,
  riskStatus,
  statusFrom,
  tidyActions,
  type Action,
  type Activity,
  type AutoMerge,
  type LogEntry,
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
  issue: { number: 19, user: { login: 'kjhickman' }, labels: [] },
  checkRuns: [run('verify', 'success', 11), run('discord-e2e', 'success', 12)],
  statuses: [
    status('factory/risk', 'success', 'low: one command and its tests'),
    status('factory/door', 'success', 'two-way: reverting restores the old /choose'),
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
const doorTwoWay = status('factory/door', 'success', 'two-way: reverting restores the old /choose');
const reviewFindings = status('factory/review', 'failure', '2 verified finding(s)');
const heldPath = { filename: 'package.json' };

function labeled(...names: string[]): RawIssue {
  return { number: 19, user: { login: 'kjhickman' }, labels: names.map((name) => ({ name })) };
}

describe('factsFrom', () => {
  it("carries the issue's label names", () => {
    expect(
      factsFrom(github({ issue: labeled('factory:working', 'enhancement') }), now).issue,
    ).toEqual({ number: 19, author: 'kjhickman', labels: ['factory:working', 'enhancement'] });
  });
});

describe('autoMergeFrom', () => {
  it('turns auto-merge on for exactly "on"', () => {
    expect(autoMergeFrom('on')).toBe('on');
  });

  it.each([undefined, '', 'off', 'ON', 'On', ' on', 'on ', 'true', '1'])(
    'keeps shadow mode for %j',
    (value) => {
      expect(autoMergeFrom(value)).toBe('off');
    },
  );
});

describe('decide', () => {
  it('would merge a small factory PR when every input passes', () => {
    expect(decision()).toEqual({
      verdict: 'merge',
      needsRisk: false,
      needsHuman: false,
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
        {
          name: 'door',
          outcome: 'pass',
          reason: 'passed: "two-way: reverting restores the old /choose"',
        },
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
      change: { issue: { number: 19, user: { login: 'octocat' }, labels: [] } },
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
    '.claude/skills/verify-wasabi-bot/features/quick-commands.md',
    'e2e/verify.mjs',
    '.claude/settings.json',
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
    'e2e/features/quick-commands.md',
    'e2e/fixtures/green-circle.png',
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
    const result = decision({ statuses: [riskLow, doorTwoWay, ...review] });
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
      'door: skip',
    ]);
  });

  it.each([
    {
      door: doorTwoWay,
      verdict: 'merge',
      outcome: 'pass',
      reason: 'passed: "two-way: reverting restores the old /choose"',
    },
    {
      door: status('factory/door', 'failure', 'one-way: drops the radio_sessions table'),
      verdict: 'hold',
      outcome: 'hold',
      reason: 'failed: "one-way: drops the radio_sessions table"',
    },
    {
      door: status('factory/door', 'error', 'The risk assessment gave no door'),
      verdict: 'hold',
      outcome: 'hold',
      reason: 'errored: "The risk assessment gave no door"',
    },
  ])('judges a door status of $door.state as $outcome', ({ door, verdict, outcome, reason }) => {
    const result = decision({ statuses: [riskLow, door, reviewPassed] });
    expect(result).toMatchObject({ verdict, needsRisk: false });
    expect(input(result, 'door')).toEqual({ name: 'door', outcome, reason });
  });

  it.each([
    { why: 'an earlier input holds', change: { files: [{ filename: 'package.json' }] } },
    {
      why: 'the risk holds',
      change: {
        statuses: [
          status('factory/risk', 'failure', 'high: drops the radio lock'),
          status('factory/door', 'failure', 'one-way: drops the radio lock'),
          reviewPassed,
        ],
      },
    },
  ])('skips the door when $why', ({ change }) => {
    const result = decision(change);
    expect(result).toMatchObject({ verdict: 'hold', needsRisk: false });
    expect(input(result, 'door')).toEqual({
      name: 'door',
      outcome: 'skip',
      reason: 'not assessed: the PR is already held',
    });
  });

  it.each([
    { why: 'the risk is being assessed', risk: [status('factory/risk', 'pending', 'Assessing')] },
    { why: 'nothing is assessed yet', risk: [] },
  ])('waits on the door with the risk when $why', ({ risk }) => {
    const result = decision({ statuses: [...risk, reviewPassed] });
    expect(result.verdict).toBe('wait');
    expect(input(result, 'door')).toEqual({
      name: 'door',
      outcome: 'wait',
      reason: 'assessed with the risk',
    });
  });

  it('reassesses the risk when it passed before doors were recorded', () => {
    const result = decision({ statuses: [riskLow, reviewPassed] });
    expect(result).toMatchObject({ verdict: 'wait', needsRisk: true });
    expect(input(result, 'risk')?.outcome).toBe('pass');
    expect(input(result, 'door')).toEqual({
      name: 'door',
      outcome: 'wait',
      reason: 'reassessing: the risk was recorded without a door',
    });
  });

  it('waits without asking again once the reassessment has started', () => {
    const reassessing = status('factory/risk', 'pending', 'Assessing the blast radius');
    const result = decision({ statuses: [reassessing, riskLow, reviewPassed] });
    expect(result).toMatchObject({ verdict: 'wait', needsRisk: false });
    expect(input(result, 'risk')?.outcome).toBe('wait');
    expect(input(result, 'door')).toEqual({
      name: 'door',
      outcome: 'wait',
      reason: 'assessed with the risk',
    });
  });

  it.each<{ why: string; change: Change; needsHuman: boolean }>([
    { why: 'the origin holds', change: { pull: { user: { login: 'octocat' } } }, needsHuman: true },
    { why: 'the size holds', change: { pull: { additions: 500 } }, needsHuman: true },
    { why: 'it touches a held path', change: { files: [heldPath] }, needsHuman: true },
    {
      why: 'the risk holds',
      change: {
        statuses: [status('factory/risk', 'failure', 'high: drops the lock'), reviewPassed],
      },
      needsHuman: true,
    },
    {
      why: 'the door holds',
      change: {
        statuses: [
          riskLow,
          status('factory/door', 'failure', 'one-way: drops a table'),
          reviewPassed,
        ],
      },
      needsHuman: true,
    },
    {
      why: 'verify failed',
      change: { checkRuns: [run('verify', 'failure', 1), run('discord-e2e', 'success', 2)] },
      needsHuman: false,
    },
    {
      why: 'discord-e2e failed',
      change: { checkRuns: [run('verify', 'success', 1), run('discord-e2e', 'failure', 2)] },
      needsHuman: false,
    },
    { why: 'the review has findings', change: { statuses: [reviewFindings] }, needsHuman: false },
    {
      why: "the review errored, which rework doesn't answer",
      change: { statuses: [status('factory/review', 'error', "The review didn't finish")] },
      needsHuman: true,
    },
    {
      why: "a check was skipped, which rework doesn't answer",
      change: { checkRuns: [run('verify', 'skipped', 1), run('discord-e2e', 'success', 2)] },
      needsHuman: true,
    },
    {
      why: 'a check timed out',
      change: { checkRuns: [run('verify', 'success', 1), run('discord-e2e', 'timed_out', 2)] },
      needsHuman: false,
    },
    {
      why: 'the review has findings and it touches a held path',
      change: { files: [heldPath], statuses: [reviewFindings] },
      needsHuman: true,
    },
  ])('needs a person ($needsHuman) when $why', ({ change, needsHuman }) => {
    expect(decision(change)).toMatchObject({ verdict: 'hold', needsHuman });
  });
});

describe('gateStatus', () => {
  it('reports a merge as success', () => {
    expect(gateStatus(decision(), 'off')).toEqual({
      state: 'success',
      description: 'Would merge: every input passes',
    });
  });

  it('reports a hold as failure, naming the held inputs', () => {
    const result = decision({
      files: [{ filename: 'package.json' }],
      checkRuns: [run('verify', 'failure', 1), run('discord-e2e', 'success', 2)],
    });
    expect(gateStatus(result, 'off')).toEqual({
      state: 'failure',
      description: 'Would hold: paths, verify',
    });
  });

  it('reports a wait as pending, naming the inputs it waits on', () => {
    const result = decision({ checkRuns: [run('verify', null, 1)], statuses: [] });
    expect(gateStatus(result, 'off')).toEqual({
      state: 'pending',
      description: 'Waiting on verify, discord-e2e, review, risk, door',
    });
  });

  it('clips the description to the 140 characters GitHub allows', () => {
    const inputs = Array.from({ length: 30 }, (_, index) => ({
      name: `input-${index}`,
      outcome: 'hold' as const,
      reason: 'held',
    }));
    const { description } = gateStatus(
      { verdict: 'hold', needsRisk: false, needsHuman: false, inputs },
      'off',
    );
    expect(description).toHaveLength(140);
    expect(description).toMatch(/^Would hold: input-0, input-1, .*…$/);
  });

  it.each<{ verdict: string; change: Change; expected: object }>([
    {
      verdict: 'merge',
      change: {},
      expected: { state: 'success', description: 'Merging: every input passes' },
    },
    {
      verdict: 'hold',
      change: {
        files: [heldPath],
        checkRuns: [run('verify', 'failure', 1), run('discord-e2e', 'success', 2)],
      },
      expected: { state: 'failure', description: 'Holding: paths, verify' },
    },
    {
      verdict: 'wait',
      change: { checkRuns: [run('verify', null, 1)], statuses: [] },
      expected: {
        state: 'pending',
        description: 'Waiting on verify, discord-e2e, review, risk, door',
      },
    },
  ])('reports a $verdict in the present tense when auto-merge is on', ({ change, expected }) => {
    expect(gateStatus(decision(change), 'on')).toEqual(expected);
  });
});

describe('gateComment', () => {
  it('leads with the risk, door and size, then folds a row per input away', () => {
    const facts = factsFrom(
      github({
        pull: { changed_files: 2 },
        files: [{ filename: 'src/commands/choose.ts' }, { filename: '.claude/skills/x/SKILL.md' }],
        statuses: [
          { ...riskLow, target_url: 'https://github.com/kjhickman/wasabi-bot/actions/runs/7' },
          doorTwoWay,
          status('factory/review', 'failure', 'blocker | the lock leaks'),
        ],
      }),
      now,
    );
    expect(
      gateComment(
        decide(facts),
        facts,
        'off',
        'https://github.com/kjhickman/wasabi-bot/actions/runs/9',
      ),
    ).toBe(`<!-- factory-gate -->
## Factory gate (shadow): would hold

- **Risk** low: one command and its tests ([assessment](https://github.com/kjhickman/wasabi-bot/actions/runs/7))
- **Door** two-way: reverting restores the old /choose
- **Size** 236 changed lines in 2 files

At \`27e29df\`. The Gate is in shadow mode, so it only reports and Kyle still merges by hand.

<details><summary>Inputs</summary>

| | Input | Reason |
| --- | --- | --- |
| ✅ | origin | wasabi-factory[bot] opened it from factory/issue-19, for an issue kjhickman opened |
| ✅ | state | the PR is open and ready for review |
| ✅ | size | 236 changed lines (limit 400), 2 files (limit 15) |
| 🛑 | paths | touches held paths: .claude/skills/x/SKILL.md |
| ✅ | verify | the check succeeded |
| ✅ | discord-e2e | the check succeeded |
| 🛑 | review | failed: "blocker \\| the lock leaks" |
| ➖ | risk | not assessed: the PR is already held |
| ➖ | door | not assessed: the PR is already held |

</details>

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
  ])(
    'heads a $verdict with "$heading" and ends at the table without a run',
    ({ change, heading }) => {
      const facts = factsFrom(github(change), now);
      const lines = gateComment(decide(facts), facts, 'off', null).split('\n');
      expect(lines.slice(0, 2)).toEqual(['<!-- factory-gate -->', heading]);
      expect(lines.at(-1)).toBe('</details>');
    },
  );

  it.each<{ why: string; change: Change; heading: string; next: string }>([
    {
      why: 'every input passes',
      change: {},
      heading: '## Factory gate: merging',
      next: 'Auto-merge is on, so the Gate is merging this head into `main` now.',
    },
    {
      why: 'it touches a held path',
      change: { files: [heldPath] },
      heading: '## Factory gate: holding',
      next: 'Auto-merge is on, but only a person can clear this hold, so the issue gets `factory:needs-human`.',
    },
    {
      why: 'the review has findings',
      change: { statuses: [reviewFindings] },
      heading: '## Factory gate: holding',
      next: 'Auto-merge is on, and the rework loop answers this hold before the Gate decides again.',
    },
    {
      why: 'CI is running',
      change: { checkRuns: [run('verify', null, 1)] },
      heading: '## Factory gate: waiting',
      next: 'Auto-merge is on, so the Gate merges the PR once every input passes.',
    },
  ])('says what happens next with auto-merge on when $why', ({ change, heading, next }) => {
    const facts = factsFrom(github(change), now);
    const comment = gateComment(decide(facts), facts, 'on', null);
    expect(comment.split('\n').slice(0, 2)).toEqual(['<!-- factory-gate -->', heading]);
    expect(comment).toContain(`\nAt \`27e29df\`. ${next}\n`);
  });

  function bullets(change: Change) {
    const facts = factsFrom(github(change), now);
    return gateComment(decide(facts), facts, 'off', null)
      .split('\n')
      .filter((line) => line.startsWith('- **'));
  }

  it.each([
    {
      why: 'nothing is assessed yet',
      change: { statuses: [reviewPassed] },
      risk: 'assessing the blast radius',
      door: 'assessed with the risk',
    },
    {
      why: 'the assessment is running',
      change: {
        statuses: [status('factory/risk', 'pending', 'Assessing the blast radius'), reviewPassed],
      },
      risk: 'running: "Assessing the blast radius"',
      door: 'assessed with the risk',
    },
    {
      why: 'the PR is held before any assessment',
      change: { files: [{ filename: 'package.json' }], statuses: [reviewPassed] },
      risk: 'not assessed: the PR is already held',
      door: 'not assessed: the PR is already held',
    },
    {
      why: 'the risk was recorded before doors',
      change: { statuses: [riskLow, reviewPassed] },
      risk: 'low: one command and its tests',
      door: 'reassessing: the risk was recorded without a door',
    },
    {
      why: 'the assessment found no door',
      change: {
        statuses: [
          status('factory/risk', 'error', "The risk assessment didn't finish"),
          status('factory/door', 'error', 'The risk assessment gave no door'),
          reviewPassed,
        ],
      },
      risk: "The risk assessment didn't finish",
      door: 'The risk assessment gave no door',
    },
  ])('states the risk and door when $why', ({ change, risk, door }) => {
    expect(bullets(change).slice(0, 2)).toEqual([`- **Risk** ${risk}`, `- **Door** ${door}`]);
  });

  it('counts a one-line change in one file in the singular', () => {
    const facts = factsFrom(
      github({ pull: { additions: 1, deletions: 0, changed_files: 1 } }),
      now,
    );
    const comment = gateComment(decide(facts), facts, 'off', null);
    expect(comment).toContain('\n- **Size** 1 changed line in 1 file\n');
    expect(comment).toContain('| ✅ | size | 1 changed line (limit 400), 1 file (limit 15) |');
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
door: wait, assessed with the risk
verdict: wait`);
  });
});

describe('actionsFor', () => {
  const addSafe: Action = { kind: 'add-label', issue: 19, label: 'factory:safe' };
  const removeSafe: Action = { kind: 'remove-label', issue: 19, label: 'factory:safe' };
  const addNeedsHuman: Action = { kind: 'add-label', issue: 19, label: 'factory:needs-human' };
  const merge: Action = { kind: 'merge', pr: 20, sha };
  const ciRunning = [run('verify', null, 1)];

  it.each<{ does: string; why: string; mode: AutoMerge; change: Change; actions: Action[] }>([
    {
      does: 'labels the issue safe, then merges the head it judged',
      why: 'auto-merge is on and every input passes',
      mode: 'on',
      change: {},
      actions: [addSafe, merge],
    },
    {
      does: 'only merges',
      why: 'the issue is already labeled safe',
      mode: 'on',
      change: { issue: labeled('factory:safe') },
      actions: [merge],
    },
    {
      does: 'removes a stale safe label',
      why: 'it waits on CI',
      mode: 'on',
      change: { issue: labeled('factory:safe'), checkRuns: ciRunning },
      actions: [removeSafe],
    },
    {
      does: 'swaps safe for needs-human',
      why: 'it touches a held path',
      mode: 'on',
      change: { files: [heldPath], issue: labeled('factory:working', 'factory:safe') },
      actions: [removeSafe, addNeedsHuman],
    },
    {
      does: 'removes a stale safe label without asking for a person',
      why: 'only the review holds',
      mode: 'on',
      change: { statuses: [reviewFindings], issue: labeled('factory:safe') },
      actions: [removeSafe],
    },
    {
      does: 'does nothing',
      why: 'the issue already needs a person',
      mode: 'on',
      change: { files: [heldPath], issue: labeled('factory:needs-human') },
      actions: [],
    },
    {
      does: 'leaves needs-human in place',
      why: 'rework handed the issue to a person and the review still holds',
      mode: 'on',
      change: { statuses: [reviewFindings], issue: labeled('factory:needs-human') },
      actions: [],
    },
    {
      does: 'does nothing',
      why: 'auto-merge is off and every input passes',
      mode: 'off',
      change: {},
      actions: [],
    },
    {
      does: 'does nothing',
      why: 'auto-merge is off and it touches a held path',
      mode: 'off',
      change: { files: [heldPath] },
      actions: [],
    },
    {
      does: 'removes a stale safe label',
      why: 'auto-merge is off',
      mode: 'off',
      change: { issue: labeled('factory:safe') },
      actions: [removeSafe],
    },
    {
      does: 'labels nothing',
      why: 'the branch names no issue',
      mode: 'on',
      change: {
        pull: { head: { ref: 'factory/radio-fix', sha, repo: passing.pull.head.repo } },
        issue: null,
      },
      actions: [],
    },
  ])('$does when $why', ({ mode, change, actions }) => {
    const facts = factsFrom(github(change), now);
    expect(actionsFor(decide(facts), facts, mode)).toEqual(actions);
  });
});

describe('tidyActions', () => {
  const merged = { state: 'closed' as const, merged: true };

  it('removes every factory label left on the issue once its PR merges', () => {
    const raw = github({
      pull: merged,
      issue: labeled('factory:safe', 'enhancement', 'factory:working'),
    });
    expect(tidyActions(raw)).toEqual([
      { kind: 'remove-label', issue: 19, label: 'factory:safe' },
      { kind: 'remove-label', issue: 19, label: 'factory:working' },
    ]);
  });

  it.each<{ why: string; change: Change }>([
    {
      why: 'the PR closed without merging',
      change: { pull: { state: 'closed' }, issue: labeled('factory:safe') },
    },
    {
      why: 'the branch names no issue',
      change: {
        pull: { ...merged, head: { ref: 'factory/radio-fix', sha, repo: passing.pull.head.repo } },
        issue: null,
      },
    },
    { why: 'the issue has no factory label', change: { pull: merged, issue: labeled('bug') } },
  ])('removes nothing when $why', ({ change }) => {
    expect(tidyActions(github(change))).toEqual([]);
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

describe('doorStatus', () => {
  it.each([
    { door: 'two-way', state: 'success' },
    { door: 'one-way', state: 'failure' },
  ])('maps a $door door to $state', ({ door, state }) => {
    expect(
      doorStatus({
        level: 'low',
        reasons: [],
        summary: 'one command',
        door,
        door_reason: 'reverting restores the old /choose',
      }),
    ).toEqual({ state, description: `${door}: reverting restores the old /choose` });
  });

  it('clips a long reason to 140 characters', () => {
    const { description } = doorStatus({ door: 'two-way', door_reason: 'x'.repeat(200) });
    expect(description).toBe(`two-way: ${'x'.repeat(130)}…`);
  });

  it.each([
    { why: 'nothing came back', result: undefined },
    { why: 'the result is null', result: null },
    { why: 'the result is a string', result: 'two-way' },
    {
      why: 'the risk came back without a door',
      result: { level: 'low', reasons: [], summary: 'fine' },
    },
    { why: 'the door is unknown', result: { door: 'revolving', door_reason: 'fine' } },
    { why: 'the reason is missing', result: { door: 'two-way' } },
    { why: 'the reason is not text', result: { door: 'two-way', door_reason: ['fine'] } },
  ])('reports an error when $why', ({ result }) => {
    expect(doorStatus(result)).toEqual({
      state: 'error',
      description: 'The risk assessment gave no door',
    });
  });
});

describe('logEntry', () => {
  const closedAt = '2026-12-04T09:00:00Z';
  const subjects = ['let /choose pick several options', 'test /choose with repeats'];

  it('records a merged factory PR and leaves its follow-ups to check later', () => {
    const facts = factsFrom(github({ pull: { state: 'closed', merged: true } }), now);
    const gate = status('factory/gate', 'success', 'Would merge: every input passes');
    expect(
      logEntry({
        facts,
        gate: statusFrom([gate], 'factory/gate', now),
        merged: true,
        closedAt,
        title: 'let /choose pick several different options',
        subjects,
      }),
    ).toEqual({
      pr: 20,
      issue: 19,
      title: 'let /choose pick several different options',
      head: sha,
      gate: { call: 'merge', description: 'Would merge: every input passes' },
      outcome: 'merged',
      closed_at: closedAt,
      subjects,
      followups: null,
    });
  });

  it('records a PR closed without merging with no follow-ups to check', () => {
    const facts = factsFrom(
      github({
        pull: { state: 'closed', head: { ref: 'radio-fix', sha, repo: passing.pull.head.repo } },
        issue: null,
      }),
      now,
    );
    expect(
      logEntry({
        facts,
        gate: statusFrom([], 'factory/gate', now),
        merged: false,
        closedAt,
        title: 'fix the radio',
        subjects: ['fix the radio'],
      }),
    ).toMatchObject({
      pr: 20,
      issue: null,
      gate: { call: 'none', description: '' },
      outcome: 'closed',
      followups: [],
    });
  });

  it.each([
    { state: 'success', call: 'merge' },
    { state: 'failure', call: 'hold' },
    { state: 'pending', call: 'wait' },
  ] as const)('records a $state gate status as a $call call', ({ state, call }) => {
    const gate = statusFrom([status('factory/gate', state, 'the call')], 'factory/gate', now);
    const entry = logEntry({
      facts: factsFrom(github(), now),
      gate,
      merged: true,
      closedAt,
      title: 't',
      subjects,
    });
    expect(entry.gate).toEqual({ call, description: 'the call' });
  });
});

describe('followupsFor', () => {
  const entry: LogEntry = {
    pr: 20,
    issue: 19,
    title: 'let /choose pick several different options',
    head: sha,
    gate: { call: 'merge', description: 'Would merge: every input passes' },
    outcome: 'merged',
    closed_at: '2026-12-04T09:00:00Z',
    subjects: ['let /choose pick several options', 'revert the old /choose limit'],
    followups: null,
  };

  function commit(message: string, id = 'a') {
    return {
      sha: id.repeat(40),
      message,
      html_url: `https://github.com/kjhickman/wasabi-bot/commit/${id.repeat(40)}`,
    };
  }

  function item(number: number, title: string, body: string | null, created_at: string) {
    return {
      number,
      title,
      body,
      created_at,
      html_url: `https://github.com/kjhickman/wasabi-bot/issues/${number}`,
    };
  }

  const none: Activity = { commits: [], items: [] };

  it("finds a revert of one of the PR's commits", () => {
    const revert = commit(
      'Revert "let /choose pick several options"\n\nThis reverts commit 1.',
      'b',
    );
    expect(followupsFor(entry, { ...none, commits: [revert] })).toEqual([
      {
        kind: 'revert',
        ref: 'bbbbbbb',
        title: 'Revert "let /choose pick several options"',
        url: revert.html_url,
      },
    ]);
  });

  it.each([
    { why: "the PR's own commit says revert", message: 'revert the old /choose limit' },
    { why: 'a revert names another change', message: 'Revert "add /roll"' },
    {
      why: "a fix names the PR's commit without reverting it",
      message: 'fix let /choose pick several options',
    },
    {
      why: 'only the body mentions a revert',
      message: 'tidy /choose\n\nrevert let /choose pick several options',
    },
  ])('ignores a commit when $why', ({ message }) => {
    expect(followupsFor(entry, { ...none, commits: [commit(message)] })).toEqual([]);
  });

  it.each([
    { why: 'its title', title: 'Fix /choose after #20', body: null },
    { why: 'its body', title: '/choose repeats options', body: 'Broke in #20.' },
    {
      why: 'the PR URL',
      title: '/choose repeats options',
      body: 'See https://github.com/kjhickman/wasabi-bot/pull/20 for the change.',
    },
  ])('finds an issue that mentions the PR in $why within a week', ({ title, body }) => {
    const followup = item(23, title, body, '2026-12-08T10:00:00Z');
    expect(followupsFor(entry, { ...none, items: [followup] })).toEqual([
      { kind: 'mention', ref: '#23', title, url: followup.html_url },
    ]);
  });

  it.each([
    {
      why: 'it names a longer number',
      number: 23,
      text: 'Broke in #201.',
      created: '2026-12-05T00:00:00Z',
    },
    {
      why: 'it links a longer PR number',
      number: 23,
      text: 'see /pull/203',
      created: '2026-12-05T00:00:00Z',
    },
    {
      why: 'it came before the PR closed',
      number: 18,
      text: 'Blocks #20.',
      created: '2026-12-04T08:59:00Z',
    },
    {
      why: 'it came over a week later',
      number: 30,
      text: 'Since #20.',
      created: '2026-12-11T09:00:01Z',
    },
    {
      why: 'it is the PR itself',
      number: 20,
      text: 'Follows #20.',
      created: '2026-12-05T00:00:00Z',
    },
  ])('ignores an item when $why', ({ number, text, created }) => {
    expect(
      followupsFor(entry, { ...none, items: [item(number, 'an issue', text, created)] }),
    ).toEqual([]);
  });
});

describe('followupsDue', () => {
  const merged: LogEntry = {
    pr: 20,
    issue: 19,
    title: 't',
    head: sha,
    gate: { call: 'merge', description: '' },
    outcome: 'merged',
    closed_at: '2026-11-26T12:00:00Z',
    subjects: [],
    followups: null,
  };

  it('is due once a merged PR has been closed for a week', () => {
    expect(followupsDue(merged, now)).toBe(true);
  });

  it.each([
    { why: 'the week is not over', entry: { ...merged, closed_at: '2026-11-26T12:00:01Z' } },
    { why: 'the PR was closed without merging', entry: { ...merged, outcome: 'closed' as const } },
    { why: 'its follow-ups are recorded', entry: { ...merged, followups: [] } },
  ])('is not due when $why', ({ entry }) => {
    expect(followupsDue(entry, now)).toBe(false);
  });
});

describe('the log issue', () => {
  it('reads back an entry the log wrote as one JSON line', () => {
    const entry = logEntry({
      facts: factsFrom(github(), now),
      gate: statusFrom([], 'factory/gate', now),
      merged: true,
      closedAt: '2026-12-04T09:00:00Z',
      title: 't',
      subjects: ['s'],
    });
    const body = JSON.stringify(entry);
    expect(body).not.toContain('\n');
    expect(logEntryFrom(body)).toEqual(entry);
  });

  it.each(['Gate is live.', '{"pr":"20"}', '[1]', 'null'])('ignores the comment %s', (body) => {
    expect(logEntryFrom(body)).toBeNull();
  });

  it('accepts an open log issue the owner opened', () => {
    expect(logIssueFault({ state: 'open', user: { login: 'kjhickman' } }, 'kjhickman')).toBeNull();
  });

  it.each([
    {
      issue: { state: 'open', user: { login: 'octocat' } },
      fault: 'was opened by octocat, not kjhickman',
    },
    { issue: { state: 'closed', user: { login: 'kjhickman' } }, fault: 'is closed' },
    {
      issue: { state: 'open', user: { login: 'kjhickman' }, pull_request: {} },
      fault: 'is a pull request',
    },
  ])('refuses a log issue that $fault', ({ issue, fault }) => {
    expect(logIssueFault(issue, 'kjhickman')).toBe(fault);
  });
});
