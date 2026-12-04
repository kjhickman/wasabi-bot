import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateX25519Identity, identityToRecipient } from 'age-encryption';
import { describe, expect, it } from 'vite-plus/test';
import {
  pack,
  redact,
  seal,
  selectArtifacts,
  unpack,
  type Query,
  type RawArtifact,
  type TranscriptBundle,
} from '../.github/factory/transcript.ts';

const alnum = (seed: string, length: number) =>
  seed.repeat(Math.ceil(length / seed.length)).slice(0, length);
const oauthToken = ['sk', 'ant', 'oat01', alnum('Qw3rTy9', 95)].join('-');
const installationToken = `ghs_${alnum('Zx81', 36)}`;
const newInstallationToken = `ghs_AbCd1_${alnum('k7Lm', 36)}.eyJ${alnum('hbGciOi', 60)}.${alnum('S1g-_x', 43)}`;
const fineGrainedPat = `github_pat_${alnum('11ABC', 22)}_${alnum('pQ9', 59)}`;
const discordToken = `MTA${alnum('xY4', 23)}.GaBcDe.${alnum('h7_-Kq', 38)}`;
const openaiKey = `sk-proj-${alnum('Fo0Ba4', 120)}`;
const ageKey = `AGE-SECRET-KEY-1${alnum('QPZRY9X8GF2TVDW0S3JN54KHCE6MUA7L', 58)}`;
const pem = [
  '-----BEGIN RSA PRIVATE KEY-----',
  alnum('MIIEow+IBAAKCAQ/', 64),
  alnum('Ab12/+cd', 64),
  '-----END RSA PRIVATE KEY-----',
  '',
].join('\n');

function inJson(content: string) {
  return JSON.stringify([{ type: 'user', content }], null, 2);
}

function redactedContent(content: string) {
  const { text, redactions } = redact(inJson(content), []);
  const [message] = JSON.parse(text) as { content: string }[];
  return { content: message?.content, redactions };
}

describe('redact', () => {
  it('replaces every form of a known secret with its name and counts them', () => {
    const secrets = [
      { name: 'CLAUDE_CODE_OAUTH_TOKEN', value: oauthToken },
      { name: 'WASABI_AGENT_PRIVATE_KEY', value: pem },
      { name: 'GITHUB_TOKEN', value: 'opaque-installation-value-1234' },
      { name: 'SHORT', value: 'tiny123' },
    ];
    const text = JSON.stringify({
      env: `CLAUDE_CODE_OAUTH_TOKEN=${oauthToken}`,
      key: pem,
      encoded: Buffer.from(oauthToken).toString('base64'),
      extraheader: `AUTHORIZATION: basic ${Buffer.from('x-access-token:opaque-installation-value-1234').toString('base64')}`,
      short: 'flag tiny123 stays',
    });

    const { text: redacted, redactions } = redact(text, secrets);

    expect(JSON.parse(redacted)).toEqual({
      env: 'CLAUDE_CODE_OAUTH_TOKEN=[REDACTED:CLAUDE_CODE_OAUTH_TOKEN]',
      key: '[REDACTED:WASABI_AGENT_PRIVATE_KEY]',
      encoded: '[REDACTED:CLAUDE_CODE_OAUTH_TOKEN]',
      extraheader: 'AUTHORIZATION: basic [REDACTED:GITHUB_TOKEN]',
      short: 'flag tiny123 stays',
    });
    expect(redactions).toEqual({
      CLAUDE_CODE_OAUTH_TOKEN: 2,
      WASABI_AGENT_PRIVATE_KEY: 1,
      GITHUB_TOKEN: 1,
    });
  });

  it.each([
    {
      rule: 'github-token',
      content: `origin\thttps://x-access-token:${newInstallationToken}@github.com/kjhickman/wasabi-bot.git (fetch)\norigin\thttps://x-access-token:${newInstallationToken}@github.com/kjhickman/wasabi-bot.git (push)\n`,
      expected:
        'origin\thttps://x-access-token:[REDACTED:github-token]@github.com/kjhickman/wasabi-bot.git (fetch)\norigin\thttps://x-access-token:[REDACTED:github-token]@github.com/kjhickman/wasabi-bot.git (push)\n',
      count: 2,
    },
    {
      rule: 'github-token',
      content: `GH_TOKEN=${installationToken}\nGH_PAT=${fineGrainedPat}\n`,
      expected: 'GH_TOKEN=[REDACTED:github-token]\nGH_PAT=[REDACTED:github-token]\n',
      count: 2,
    },
    {
      rule: 'url-credential',
      content: 'git clone https://oauth2:Ab3dEf6hIj9kLm2nOp5q@gitlab.example.com/team/app.git',
      expected:
        'git clone https://oauth2:[REDACTED:url-credential]@gitlab.example.com/team/app.git',
      count: 1,
    },
    {
      rule: 'authorization',
      content: 'curl -H "Authorization: Bearer opaque.Value_123456789" https://api.example.com',
      expected: 'curl -H "Authorization: Bearer [REDACTED:authorization]" https://api.example.com',
      count: 1,
    },
    {
      rule: 'authorization',
      content: '{"headers":{"authorization":"token 0123456789abcdef0123456789abcdef"}}',
      expected: '{"headers":{"authorization":"token [REDACTED:authorization]"}}',
      count: 1,
    },
    {
      rule: 'discord-bot-token',
      content: `DISCORD_BOT_TOKEN=${discordToken}\n`,
      expected: 'DISCORD_BOT_TOKEN=[REDACTED:discord-bot-token]\n',
      count: 1,
    },
    {
      rule: 'api-key',
      content: `OPENAI_API_KEY=${openaiKey}\nCLAUDE_CODE_OAUTH_TOKEN=${oauthToken}`,
      expected: 'OPENAI_API_KEY=[REDACTED:api-key]\nCLAUDE_CODE_OAUTH_TOKEN=[REDACTED:api-key]',
      count: 2,
    },
    {
      rule: 'private-key',
      content: `cat key.pem\n${pem}done`,
      expected: 'cat key.pem\n[REDACTED:private-key]\ndone',
      count: 1,
    },
    {
      rule: 'age-secret-key',
      content: `# created: 2026-12-03\n${ageKey}\n`,
      expected: '# created: 2026-12-03\n[REDACTED:age-secret-key]\n',
      count: 1,
    },
  ])('redacts a $rule inside JSON text', ({ rule, content, expected, count }) => {
    expect(redactedContent(content)).toEqual({ content: expected, redactions: { [rule]: count } });
  });

  it('redacts a private key quoted twice, as in a JSON file shown by a tool', () => {
    const content = JSON.stringify({ private_key: pem });

    expect(redactedContent(content)).toEqual({
      content: '{"private_key":"[REDACTED:private-key]\\n"}',
      redactions: { 'private-key': 1 },
    });
  });

  it('never splits a JSON escape to redact a secret', () => {
    const content = 'line\nightly-deploy-key-123';
    const secrets = [{ name: 'DEPLOY_KEY', value: 'nightly-deploy-key-123' }];

    const { text, redactions } = redact(inJson(content), secrets);

    expect(JSON.parse(text)).toEqual([{ type: 'user', content }]);
    expect(redactions).toEqual({});
  });

  it('leaves shell variables, placeholders and ordinary words alone', () => {
    const content = [
      'git push "https://x-access-token:$GH_TOKEN@github.com/$GITHUB_REPOSITORY.git"',
      'insteadOf "https://x-access-token:x@github.com/kjhickman/wasabi-bot.git"',
      'curl -H "Authorization: Bearer $TOKEN"',
      'see task-notification-handler-for-subagents and risk-assessment-summary-long',
    ].join('\n');

    expect(redactedContent(content)).toEqual({ content, redactions: {} });
  });
});

function tempDir() {
  return mkdtempSync(join(tmpdir(), 'factory-transcript-'));
}

async function keyPair() {
  const identity = await generateX25519Identity();
  return { identity, recipient: await identityToRecipient(identity) };
}

const env = {
  GITHUB_REPOSITORY: 'kjhickman/wasabi-bot',
  GITHUB_WORKFLOW: 'Factory build',
  GITHUB_RUN_ID: '15749366929',
  GITHUB_RUN_ATTEMPT: '2',
  GITHUB_SHA: '27e29df7a747e6377c22f11d5115748d8d82960d',
  GITHUB_SERVER_URL: 'https://github.com',
};
const now = new Date('2026-12-03T12:00:00Z');

describe('pack and unpack', () => {
  it('round-trips a redacted, encrypted session with its subagents', async () => {
    const dir = tempDir();
    const { identity, recipient } = await keyPair();
    const slug = '-home-runner-work-wasabi-bot-wasabi-bot';
    const session = '0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0';
    const project = join(dir, 'claude', 'projects', slug);
    mkdirSync(join(project, session, 'subagents'), { recursive: true });
    writeFileSync(
      join(project, `${session}.jsonl`),
      `${JSON.stringify({ type: 'user', message: `PLAINTEXT-MARKER token ${oauthToken}` })}\n`,
    );
    writeFileSync(
      join(project, session, 'subagents', 'agent-a.jsonl'),
      `${JSON.stringify({ type: 'user', message: `git remote -v\norigin\thttps://x-access-token:${newInstallationToken}@github.com/kjhickman/wasabi-bot.git (fetch)` })}\n`,
    );
    const executionFile = join(dir, 'execution.json');
    writeFileSync(
      executionFile,
      JSON.stringify(
        [
          { type: 'system', subtype: 'init', session_id: session },
          {
            type: 'result',
            subtype: 'success',
            is_error: false,
            num_turns: 42,
            duration_ms: 976439,
            total_cost_usd: 11.53,
            structured_output: { outcome: 'ready', summary: `used ${oauthToken}` },
          },
        ],
        null,
        2,
      ),
    );
    const out = join(dir, 'transcript.age');

    await pack({
      label: 'build-issue-19',
      executionFile,
      context: JSON.stringify({ issue: 19, mode: 'build', note: oauthToken }),
      claudeDir: join(dir, 'claude'),
      out,
      recipients: [recipient],
      secrets: [{ name: 'CLAUDE_CODE_OAUTH_TOKEN', value: oauthToken }],
      env,
      now,
    });

    const sealed = readFileSync(out);
    expect(sealed.subarray(0, 21).toString()).toBe('age-encryption.org/v1');
    expect(sealed.includes(oauthToken)).toBe(false);
    expect(sealed.includes('PLAINTEXT-MARKER')).toBe(false);

    const unpacked = join(dir, 'unpacked');
    const manifest = await unpack(out, unpacked, [identity]);

    const sessionFile = `claude/projects/${slug}/${session}.jsonl`;
    const subagentFile = `claude/projects/${slug}/${session}/subagents/agent-a.jsonl`;
    expect(manifest).toEqual({
      version: 1,
      label: 'build-issue-19',
      repository: 'kjhickman/wasabi-bot',
      workflow: 'Factory build',
      runId: '15749366929',
      runAttempt: '2',
      runUrl: 'https://github.com/kjhickman/wasabi-bot/actions/runs/15749366929',
      sha: '27e29df7a747e6377c22f11d5115748d8d82960d',
      sessionIds: [session],
      context: { issue: 19, mode: 'build', note: '[REDACTED:CLAUDE_CODE_OAUTH_TOKEN]' },
      result: {
        subtype: 'success',
        isError: false,
        numTurns: 42,
        durationMs: 976439,
        totalCostUsd: 11.53,
        structuredOutput: { outcome: 'ready', summary: 'used [REDACTED:CLAUDE_CODE_OAUTH_TOKEN]' },
      },
      files: [sessionFile, subagentFile, 'execution.json'],
      redactions: { CLAUDE_CODE_OAUTH_TOKEN: 3, 'github-token': 1 },
      packedAt: '2026-12-03T12:00:00.000Z',
    });
    expect(JSON.parse(readFileSync(join(unpacked, 'manifest.json'), 'utf8'))).toEqual(manifest);
    expect(JSON.parse(readFileSync(join(unpacked, sessionFile), 'utf8'))).toEqual({
      type: 'user',
      message: 'PLAINTEXT-MARKER token [REDACTED:CLAUDE_CODE_OAUTH_TOKEN]',
    });
    expect(JSON.parse(readFileSync(join(unpacked, subagentFile), 'utf8'))).toEqual({
      type: 'user',
      message:
        'git remote -v\norigin\thttps://x-access-token:[REDACTED:github-token]@github.com/kjhickman/wasabi-bot.git (fetch)',
    });
  });

  it('still packs a run whose Claude step left no execution file, context or session', async () => {
    const dir = tempDir();
    const { identity, recipient } = await keyPair();
    const out = join(dir, 'transcript.age');

    await pack({
      label: 'review-pr-20',
      executionFile: '',
      context: '',
      claudeDir: join(dir, 'missing'),
      out,
      recipients: [recipient],
      secrets: [],
      env: {},
      now,
    });

    expect(await unpack(out, join(dir, 'unpacked'), [identity])).toMatchObject({
      label: 'review-pr-20',
      runUrl: '',
      sessionIds: [],
      context: null,
      result: null,
      files: [],
      redactions: {},
    });
  });

  it.each(['../escape.txt', 'claude/../../escape.txt', '/tmp/factory-transcript-absolute.txt'])(
    'refuses to unpack %s outside the output folder',
    async (path) => {
      const dir = tempDir();
      const { identity, recipient } = await keyPair();
      const bundle: TranscriptBundle = {
        manifest: {
          version: 1,
          label: 'build-issue-19',
          repository: '',
          workflow: '',
          runId: '',
          runAttempt: '',
          runUrl: '',
          sha: '',
          sessionIds: [],
          context: null,
          result: null,
          files: [path],
          redactions: {},
          packedAt: now.toISOString(),
        },
        files: { [path]: 'planted' },
      };
      const out = join(dir, 'evil.age');
      writeFileSync(out, await seal(bundle, [recipient]));
      const target = join(dir, 'nested', 'unpacked');

      await expect(unpack(out, target, [identity])).rejects.toThrow(/outside the output folder/);
      expect(existsSync(join(dir, 'escape.txt'))).toBe(false);
      expect(existsSync(join(dir, 'nested', 'escape.txt'))).toBe(false);
      expect(existsSync(target)).toBe(false);
    },
  );
});

describe('selectArtifacts', () => {
  const artifact = (id: number, name: string, expired = false): RawArtifact => ({
    id,
    name,
    expired,
  });
  const artifacts = [
    artifact(1, 'factory-transcript-build-issue-19-300-1'),
    artifact(2, 'factory-transcript-review-pr-20-310-1'),
    artifact(3, 'factory-transcript-build-issue-19-290-2'),
    artifact(4, 'factory-transcript-build-issue-19-290-1'),
    artifact(5, 'factory-transcript-review-pr-20-280-1', true),
    artifact(6, 'factory-transcript-build-issue-190-320-1'),
    artifact(7, 'factory-transcript-review-pr-21-330-1'),
    artifact(8, 'factory-build-issue-19'),
    artifact(9, 'factory-review-pr-20-1'),
    artifact(10, 'factory-transcript-risk-pr-20-315-1'),
    artifact(11, 'factory-transcript-risk-pr-200-316-1'),
    artifact(12, 'factory-transcript-triage-issue-19-305-1'),
    artifact(13, 'factory-transcript-triage-issue-190-306-1'),
  ];
  const ids = (query: Query) => selectArtifacts(artifacts, query).map(({ id }) => id);

  it("selects an issue's builds and triages and every agent run on its PRs, oldest run first", () => {
    expect(ids({ kind: 'issue', issue: 19, prs: [20] })).toEqual([4, 3, 1, 12, 2, 10]);
  });

  it("selects a PR's agent runs and the builds and triages of the issue it comes from", () => {
    expect(ids({ kind: 'pr', pr: 20, issue: 19 })).toEqual([4, 3, 1, 12, 2, 10]);
    expect(ids({ kind: 'pr', pr: 21, issue: null })).toEqual([7]);
  });

  it('selects every attempt of one workflow run', () => {
    expect(ids({ kind: 'run', runId: '290' })).toEqual([4, 3]);
    expect(selectArtifacts(artifacts, { kind: 'run', runId: '310' })).toEqual([
      {
        id: 2,
        name: 'factory-transcript-review-pr-20-310-1',
        label: 'review-pr-20',
        runId: '310',
        attempt: '1',
      },
    ]);
  });
});
