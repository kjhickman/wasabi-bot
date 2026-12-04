import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vite-plus/test';

const script = resolve('.github/factory/rework.sh');
const fakeGh = resolve('test/fixtures/fake-gh');
const sha = '0123456789abcdef0123456789abcdef01234567';
const bot = 'wasabi-factory[bot]';

type Pr = { number: number; branch: string; fork?: boolean; unreadable?: boolean };

type Repo = {
  prs?: Pr[];
  mergeable?: string[];
  review?: string;
  ci?: { status: string; conclusion: string; attempt: number };
  labels?: string[];
  comments?: { user: string; body: string }[];
};

const factoryPr: Pr = { number: 6, branch: 'factory/issue-4' };

function run(repo: Repo, env: Record<string, string> = {}) {
  const state = mkdtempSync(join(tmpdir(), 'fake-gh-'));
  const bin = join(state, 'bin');
  mkdirSync(bin);
  symlinkSync(fakeGh, join(bin, 'gh'));
  const prs = repo.prs ?? [factoryPr];
  const files: Record<string, unknown> = {
    prs: prs.map(({ number, branch, fork }) => ({
      number,
      headRefName: branch,
      isCrossRepository: fork ?? false,
    })),
    statuses: repo.review ? [{ context: 'factory/review', state: repo.review }] : [],
    runs: [
      {
        databaseId: 99,
        ...(repo.ci ?? { status: 'completed', conclusion: 'success', attempt: 1 }),
      },
    ],
    issue: { labels: (repo.labels ?? []).map((name) => ({ name })) },
    comments: (repo.comments ?? []).map(({ user, body }) => ({ user: { login: user }, body })),
  };
  for (const { number, branch, unreadable } of prs) {
    if (unreadable) continue;
    files[`pr-${number}`] = (repo.mergeable ?? ['MERGEABLE']).map((mergeable) => ({
      headRefName: branch,
      headRefOid: sha,
      state: 'OPEN',
      mergeable,
    }));
  }
  for (const [name, value] of Object.entries(files)) {
    writeFileSync(join(state, `${name}.json`), JSON.stringify(value));
  }
  const result = spawnSync('bash', [script], {
    encoding: 'utf8',
    env: {
      PATH: `${bin}:${process.env['PATH']}`,
      FAKE_GH_STATE: state,
      GITHUB_REPOSITORY: 'kjhickman/wasabi-bot',
      RUN_URL: 'https://run',
      MERGEABLE_WAIT: '0',
      ...env,
    },
  });
  const writesFile = join(state, 'writes');
  const writes = existsSync(writesFile) ? readFileSync(writesFile, 'utf8').trim().split('\n') : [];
  return { log: result.stdout, stderr: result.stderr, status: result.status, writes };
}

function decide(repo: Repo, env: Record<string, string> = {}) {
  const result = run(repo, env);
  expect(result.stderr).toBe('');
  expect(result.status).toBe(0);
  return result;
}

const roundComment =
  (kind: string, reason: string) =>
  (n: number, at = String(n).repeat(40)) => ({
    user: bot,
    body: `${kind} round ${n} of 3 for ${at}: ${reason}. Run: x`,
  });
const round = roundComment('Rework', 'the factory review has findings');
const rebaseRound = roundComment('Rebase', 'the PR conflicts with main');

describe('factory rework decision', () => {
  it('starts round 1 when the review has findings and CI passed', () => {
    const { writes } = decide({ review: 'failure' });
    expect(writes).toEqual([
      'issue edit 4 --add-label factory:rework',
      `pr comment 6 --body Rework round 1 of 3 for ${sha}: the factory review has findings. Run: https://run`,
    ]);
  });

  it('waits while the review is still running', () => {
    expect(decide({ review: 'pending' }).writes).toEqual([]);
  });

  it('waits while CI is still running', () => {
    const ci = { status: 'in_progress', conclusion: '', attempt: 1 };
    expect(decide({ review: 'failure', ci }).writes).toEqual([]);
  });

  it.each(['failure', 'timed_out', 'cancelled'])('reruns a first CI %s once', (conclusion) => {
    const ci = { status: 'completed', conclusion, attempt: 1 };
    expect(decide({ review: 'success', ci }).writes).toEqual(['run rerun 99 --failed']);
  });

  it('reruns failed CI without waiting for the review', () => {
    const ci = { status: 'completed', conclusion: 'failure', attempt: 1 };
    expect(decide({ review: 'pending', ci }).writes).toEqual(['run rerun 99 --failed']);
  });

  it('keeps the token out of a dry run of a rerun', () => {
    const ci = { status: 'completed', conclusion: 'failure', attempt: 1 };
    const { log } = decide(
      { review: 'success', ci },
      { DRY_RUN: 'true', GH_TOKEN: 'secret-token' },
    );
    expect(log).toContain('Would run: gh run rerun 99');
    expect(log).not.toContain('secret-token');
  });

  it.each(['failure', 'timed_out', 'cancelled'])(
    'reworks a CI %s that its rerun repeated',
    (conclusion) => {
      const ci = { status: 'completed', conclusion, attempt: 2 };
      const { writes } = decide({ review: 'success', ci });
      expect(writes[0]).toBe('issue edit 4 --add-label factory:rework');
      expect(writes[1]).toContain(`CI ended ${conclusion}`);
    },
  );

  it('reworks CI that could not start without waiting for a rerun', () => {
    const ci = { status: 'completed', conclusion: 'startup_failure', attempt: 1 };
    const { writes } = decide({ review: 'success', ci });
    expect(writes[1]).toContain('CI ended startup_failure');
  });

  it('does nothing when the review is clean and CI passed', () => {
    expect(decide({ review: 'success' }).writes).toEqual([]);
  });

  it('answers each head only once', () => {
    expect(decide({ review: 'failure', comments: [round(1, sha)] }).writes).toEqual([]);
  });

  it.each([
    'factory:working',
    'factory:rework',
    'factory:queued',
    'factory:blocked',
    'factory:needs-human',
  ])('leaves an issue labeled %s alone', (label) => {
    expect(decide({ review: 'failure', labels: [label] }).writes).toEqual([]);
    expect(decide({ mergeable: ['CONFLICTING'], labels: [label] }).writes).toEqual([]);
  });

  it('counts only its own rework comments as rounds', () => {
    const comments = [round(1), round(2), { user: 'kjhickman', body: round(3).body }];
    const { writes } = decide({ review: 'failure', comments });
    expect(writes[1]).toContain('Rework round 3 of 3');
  });

  it("counts the Builder's own summaries as no rounds", () => {
    const summary = { user: bot, body: 'Rework round 1: fixed finding 1.\n\nRework run: x' };
    const { writes } = decide({ review: 'failure', comments: [round(1), summary] });
    expect(writes[1]).toContain('Rework round 2 of 3');
  });

  it('refuses a cap that is not a whole number', () => {
    const { status, stderr, writes } = run(
      { review: 'failure', comments: [round(1), round(2), round(3)] },
      { REWORK_CAP: '3 rounds' },
    );
    expect(status).not.toBe(0);
    expect(stderr).toContain('REWORK_CAP');
    expect(writes).toEqual([]);
  });

  it('hands the PR to a person after the cap', () => {
    const { writes } = decide({ review: 'failure', comments: [round(1), round(2), round(3)] });
    expect(writes).toEqual([
      'issue edit 4 --add-label factory:needs-human',
      `pr comment 6 --body The factory stopped after 3 rework rounds: at ${sha}, the factory review has findings. The newest factory review and the PR's checks list what's still open. Run: https://run`,
    ]);
  });

  it('honors a lower cap', () => {
    const { writes } = decide({ review: 'failure' }, { REWORK_CAP: '0' });
    expect(writes[0]).toBe('issue edit 4 --add-label factory:needs-human');
  });

  it('only describes what it would do in a dry run', () => {
    const { log, writes } = decide({ review: 'failure' }, { DRY_RUN: 'true' });
    expect(writes).toEqual([]);
    expect(log).toContain('Would run: gh issue edit 4');
  });

  it('ignores a PR outside factory branches when asked about it by number', () => {
    const prs = [{ number: 6, branch: 'remove-dependabot' }];
    expect(decide({ prs, review: 'failure' }, { PR: '6' }).writes).toEqual([]);
  });

  it('starts a rebase round for a conflicting PR without waiting on the review or rerunning CI', () => {
    const ci = { status: 'completed', conclusion: 'failure', attempt: 1 };
    const { writes } = decide({ mergeable: ['CONFLICTING'], review: 'pending', ci });
    expect(writes).toEqual([
      'issue edit 4 --add-label factory:rework',
      `pr comment 6 --body Rebase round 1 of 3 for ${sha}: the PR conflicts with main. Run: https://run`,
    ]);
  });

  it('writes nothing while GitHub never works out whether the PR conflicts', () => {
    const ci = { status: 'completed', conclusion: 'failure', attempt: 1 };
    expect(decide({ mergeable: ['UNKNOWN'], review: 'failure', ci }).writes).toEqual([]);
  });

  it('starts a rebase round once GitHub works out that the PR conflicts', () => {
    const { writes } = decide({ mergeable: ['UNKNOWN', 'UNKNOWN', 'CONFLICTING'] });
    expect(writes[1]).toContain('Rebase round 1 of 3');
  });

  it('hands a conflicting PR to a person after 3 rebase rounds', () => {
    const comments = [rebaseRound(1), rebaseRound(2), rebaseRound(3)];
    const { writes } = decide({ mergeable: ['CONFLICTING'], comments });
    expect(writes).toEqual([
      'issue edit 4 --add-label factory:needs-human',
      `pr comment 6 --body The factory stopped after 3 rebase rounds: at ${sha}, the PR still conflicts with main. Run: https://run`,
    ]);
  });

  it('starts rebase round 1 after 3 rework rounds', () => {
    const comments = [round(1), round(2), round(3)];
    const { writes } = decide({ mergeable: ['CONFLICTING'], comments });
    expect(writes[1]).toContain('Rebase round 1 of 3');
  });

  it('starts rework round 1 after 3 rebase rounds', () => {
    const comments = [rebaseRound(1), rebaseRound(2), rebaseRound(3)];
    const { writes } = decide({ review: 'failure', comments });
    expect(writes[1]).toContain('Rework round 1 of 3');
  });

  it('answers each conflicting head only once', () => {
    const comments = [rebaseRound(1, sha)];
    expect(decide({ mergeable: ['CONFLICTING'], review: 'failure', comments }).writes).toEqual([]);
  });

  it('decides every open factory PR and skips fork PRs and other branches', () => {
    const prs = [
      factoryPr,
      { number: 7, branch: 'factory/issue-4', fork: true },
      { number: 9, branch: 'remove-dependabot' },
      { number: 8, branch: 'factory/issue-5' },
    ];
    const { writes } = decide({ prs, mergeable: ['CONFLICTING'] });
    expect(writes).toEqual([
      'issue edit 4 --add-label factory:rework',
      `pr comment 6 --body Rebase round 1 of 3 for ${sha}: the PR conflicts with main. Run: https://run`,
      'issue edit 5 --add-label factory:rework',
      `pr comment 8 --body Rebase round 1 of 3 for ${sha}: the PR conflicts with main. Run: https://run`,
    ]);
  });

  it('keeps deciding the other factory PRs when one fails, then fails', () => {
    const prs = [
      { ...factoryPr, unreadable: true },
      { number: 8, branch: 'factory/issue-5' },
    ];
    const { status, writes } = run({ prs, mergeable: ['CONFLICTING'] });
    expect(status).not.toBe(0);
    expect(writes).toEqual([
      'issue edit 5 --add-label factory:rework',
      `pr comment 8 --body Rebase round 1 of 3 for ${sha}: the PR conflicts with main. Run: https://run`,
    ]);
  });
});
