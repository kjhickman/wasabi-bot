import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vite-plus/test';
import {
  freeSlots,
  maxBuildersFrom,
  pickSlot,
  promotions,
  type OpenPull,
  type QueuedIssue,
  type Slot,
} from '../.github/factory/slots.ts';

const now = Date.parse('2026-12-03T12:00:00Z');
const minutes = (n: number) => n * 60_000;

function held(ref: string, heldFor: number): Slot {
  return { ref, holder: { sha: ref.slice(-1).repeat(40), takenAt: now - heldFor, label: ref } };
}

const free = (ref: string): Slot => ({ ref, holder: null });

describe('the number of Builder slots', () => {
  it('reads FACTORY_MAX_BUILDERS', () => {
    expect(maxBuildersFrom('1')).toBe(1);
    expect(maxBuildersFrom('5')).toBe(5);
  });

  it.each([undefined, '', '0', '-2', '2.5', 'three', ' 2'])('falls back to 3 for %j', (value) => {
    expect(maxBuildersFrom(value)).toBe(3);
  });
});

describe('picking a Builder slot', () => {
  it('takes the first free slot', () => {
    const slots = [held('s1', minutes(5)), free('s2'), free('s3')];
    expect(pickSlot(slots, now)).toEqual({ kind: 'free', ref: 's2' });
  });

  it('prefers a free slot to a stale one', () => {
    const slots = [held('s1', minutes(200)), free('s2')];
    expect(pickSlot(slots, now)).toEqual({ kind: 'free', ref: 's2' });
  });

  it('takes over a slot held longer than 150 minutes', () => {
    const stale = held('s2', minutes(151));
    expect(pickSlot([held('s1', minutes(5)), stale], now)).toEqual({
      kind: 'stale',
      ref: 's2',
      holder: stale.holder,
    });
  });

  it('waits while every slot has been held for at most 150 minutes', () => {
    const slots = [held('s1', minutes(149)), held('s2', minutes(150))];
    expect(pickSlot(slots, now)).toEqual({ kind: 'full' });
  });

  it('counts stale slots as free when promoting', () => {
    const slots = [free('s1'), held('s2', minutes(151)), held('s3', minutes(30))];
    expect(freeSlots(slots, now)).toBe(2);
  });
});

describe('promoting queued issues', () => {
  const owner = 'kjhickman';
  const issue = (number: number, author = owner): QueuedIssue => ({ number, author });
  const pull = (branch: string, author = 'wasabi-factory[bot]', fork = false): OpenPull => ({
    branch,
    author,
    fork,
  });

  it('starts the oldest queued issues, one per free slot', () => {
    const issues = [issue(31), issue(17), issue(24)];
    expect(promotions(2, { owner, issues, pulls: [] })).toEqual([
      { issue: 17, label: 'factory:ready' },
      { issue: 24, label: 'factory:ready' },
    ]);
  });

  it('starts nothing without a free slot', () => {
    expect(promotions(0, { owner, issues: [issue(17)], pulls: [] })).toEqual([]);
  });

  it("reworks an issue whose factory PR is open, so the Builder answers on that PR's branch", () => {
    const issues = [issue(17), issue(24)];
    const pulls = [pull('factory/issue-24')];
    expect(promotions(3, { owner, issues, pulls })).toEqual([
      { issue: 17, label: 'factory:ready' },
      { issue: 24, label: 'factory:rework' },
    ]);
  });

  it.each([
    ['someone else opened it', pull('factory/issue-17', 'kjhickman')],
    ['it comes from a fork', pull('factory/issue-17', 'wasabi-factory[bot]', true)],
    ["its branch isn't the issue's", pull('factory/issue-170')],
  ])('builds an issue afresh when its open PR is not a factory PR because %s', (_, open) => {
    expect(promotions(1, { owner, issues: [issue(17)], pulls: [open] })).toEqual([
      { issue: 17, label: 'factory:ready' },
    ]);
  });

  it("never starts an issue the repo owner didn't open", () => {
    const issues = [issue(12, 'someone'), issue(17)];
    expect(promotions(2, { owner, issues, pulls: [] })).toEqual([
      { issue: 17, label: 'factory:ready' },
    ]);
  });
});

const script = resolve('.github/factory/slots.ts');
const isolatedGit = { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };

function origin() {
  const root = mkdtempSync(join(tmpdir(), 'factory-slots-'));
  const bare = join(root, 'origin.git');
  const work = join(root, 'work');
  const git = (cwd: string, args: string[]) =>
    execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, ...isolatedGit } });
  git(root, ['init', '-q', '--bare', bare]);
  git(root, ['init', '-q', work]);
  git(work, ['remote', 'add', 'origin', bare]);
  let runs = 0;
  return {
    refOnOrigin: (ref: string) =>
      git(bare, ['for-each-ref', '--format=%(objectname)', ref]).trim() || null,
    slots(args: string[], env: Record<string, string> = {}) {
      const output = join(root, `output-${++runs}`);
      const result = spawnSync(process.execPath, [script, ...args], {
        cwd: work,
        encoding: 'utf8',
        env: {
          ...process.env,
          ...isolatedGit,
          FACTORY_SLOT_PREFIX: 'refs/factory/test-slot-',
          FACTORY_MAX_BUILDERS: '1',
          GITHUB_OUTPUT: output,
          ...env,
        },
      });
      expect(result.stderr).toBe('');
      expect(result.status).toBe(0);
      const outputs = existsSync(output) ? readFileSync(output, 'utf8') : '';
      return {
        log: result.stdout,
        outputs: Object.fromEntries(
          outputs
            .split('\n')
            .filter(Boolean)
            .map((line) => line.split('=') as [string, string]),
        ),
      };
    },
  };
}

const slot1 = 'refs/factory/test-slot-1';
const take = (holder: string) => ['take', '--holder', holder, '--wait-ms', '0'];

function backdated(heldFor: number) {
  const seconds = Math.floor((Date.now() - heldFor) / 1_000);
  return { GIT_COMMITTER_DATE: `${seconds} +0000` };
}

describe('Builder slots on origin', () => {
  it('takes a free slot and hands its ref and commit to the next job', () => {
    const repo = origin();
    const { outputs } = repo.slots(take('issue-17 run 1/1'));
    expect(outputs['slot']).toBe(slot1);
    expect(outputs['commit']).toMatch(/^[0-9a-f]{40}$/);
    expect(repo.refOnOrigin(slot1)).toBe(outputs['commit']);
  });

  it('gives up with an empty slot when every slot stays held', () => {
    const repo = origin();
    const first = repo.slots(take('issue-17 run 1/1')).outputs;
    const second = repo.slots(take('issue-24 run 2/1'));
    expect(second.outputs).toEqual({ slot: '', commit: '' });
    expect(second.log).toContain('issue-17 run 1/1');
    expect(repo.refOnOrigin(slot1)).toBe(first['commit']);
  });

  it('gives each Builder its own slot until FACTORY_MAX_BUILDERS are taken', () => {
    const repo = origin();
    const two = { FACTORY_MAX_BUILDERS: '2' };
    const first = repo.slots(take('issue-17 run 1/1'), two).outputs;
    const second = repo.slots(take('issue-24 run 2/1'), two).outputs;
    const third = repo.slots(take('issue-31 run 3/1'), two);
    expect([first['slot'], second['slot']]).toEqual([slot1, 'refs/factory/test-slot-2']);
    expect(third.outputs['slot']).toBe('');
    expect(third.log).toContain('issue-17 run 1/1');
    expect(third.log).toContain('issue-24 run 2/1');
  });

  it('frees the slot on release so the next Builder takes it', () => {
    const repo = origin();
    const first = repo.slots(take('issue-17 run 1/1')).outputs;
    repo.slots(['release', '--ref', slot1, '--commit', first['commit'] ?? '']);
    expect(repo.refOnOrigin(slot1)).toBeNull();
    const second = repo.slots(take('issue-24 run 2/1')).outputs;
    expect(second['slot']).toBe(slot1);
  });

  it('releases a slot that is already free without failing', () => {
    const repo = origin();
    const first = repo.slots(take('issue-17 run 1/1')).outputs;
    const release = ['release', '--ref', slot1, '--commit', first['commit'] ?? ''];
    repo.slots(release);
    expect(repo.slots(release).log).toContain('already released');
  });

  it('takes over a slot held longer than 150 minutes, and its old holder releases nothing', () => {
    const repo = origin();
    const abandoned = repo.slots(take('issue-17 run 1/1'), backdated(minutes(151))).outputs;
    const next = repo.slots(take('issue-24 run 2/1'));
    expect(next.outputs['slot']).toBe(slot1);
    expect(next.log).toContain('Took over');
    repo.slots(['release', '--ref', slot1, '--commit', abandoned['commit'] ?? '']);
    expect(repo.refOnOrigin(slot1)).toBe(next.outputs['commit']);
  });

  it('waits for a slot held for less than 150 minutes', () => {
    const repo = origin();
    repo.slots(take('issue-17 run 1/1'), backdated(minutes(140)));
    expect(repo.slots(take('issue-24 run 2/1')).outputs['slot']).toBe('');
  });
});
