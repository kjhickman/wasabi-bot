import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { parseArgs } from 'node:util';
import { gunzipSync, gzipSync } from 'node:zlib';
import { Decrypter, Encrypter } from 'age-encryption';

export type Secret = { name: string; value: string };
export type Redactions = Record<string, number>;
export type TranscriptResult = {
  subtype: string;
  isError: boolean;
  numTurns: number;
  durationMs: number;
  totalCostUsd: number;
  structuredOutput: unknown;
};
export type TranscriptManifest = {
  version: 1;
  label: string;
  repository: string;
  workflow: string;
  runId: string;
  runAttempt: string;
  runUrl: string;
  sha: string;
  sessionIds: string[];
  context: unknown;
  result: TranscriptResult | null;
  files: string[];
  redactions: Redactions;
  packedAt: string;
};
export type TranscriptBundle = { manifest: TranscriptManifest; files: Record<string, string> };

const MIN_SECRET_LENGTH = 8;
const EXECUTION_FILE = 'execution.json';
const PROJECTS = 'claude/projects';

type Rule = { name: string; pattern: RegExp };

const tokenStart = String.raw`(?<=^|[^A-Za-z0-9_]|\\[nrtbf])`;
const notPlaceholder = String.raw`(?!\$|\[REDACTED:)`;
const notEscaped = String.raw`(?<!(?:^|[^\\])(?:\\\\)*\\)`;

const shapes: Rule[] = [
  {
    name: 'private-key',
    pattern:
      /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----(?:[A-Za-z0-9+/=:,\s]|\\+[nrt])*(?:-----END [A-Z0-9 ]*PRIVATE KEY-----)?/g,
  },
  {
    name: 'github-token',
    pattern: new RegExp(
      String.raw`${tokenStart}(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]{20,}(?:\.[A-Za-z0-9_-]+)*`,
      'g',
    ),
  },
  {
    name: 'discord-bot-token',
    pattern: new RegExp(
      String.raw`${tokenStart}[MNO][A-Za-z0-9_-]{23,27}\.[A-Za-z0-9_-]{6,7}\.[A-Za-z0-9_-]{25,}`,
      'g',
    ),
  },
  { name: 'api-key', pattern: new RegExp(String.raw`${tokenStart}sk-[A-Za-z0-9_-]{20,}`, 'g') },
  { name: 'age-secret-key', pattern: /AGE-SECRET-KEY-(?:PQ-)?1[0-9A-Z]{20,}/g },
  {
    name: 'url-credential',
    pattern: new RegExp(
      String.raw`(?<=://[^\s:@/"\\]+:)${notPlaceholder}[^\s@/"\\]{${MIN_SECRET_LENGTH},}(?=@)`,
      'g',
    ),
  },
  {
    name: 'authorization',
    pattern: new RegExp(
      String.raw`(?<=authorization(?:\\?")?\s*:\s*(?:\\?")?(?:basic|bearer|bot|token)\s+)${notPlaceholder}[^\s"\\]{${MIN_SECRET_LENGTH},}`,
      'gi',
    ),
  },
];

function base64(text: string) {
  return Buffer.from(text).toString('base64');
}

function escapeRegExp(text: string) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);
}

function secretRules(secrets: Secret[]): Rule[] {
  return secrets
    .filter(({ value }) => value.length >= MIN_SECRET_LENGTH)
    .flatMap(({ name, value }) =>
      [
        ...new Set([
          value,
          JSON.stringify(value).slice(1, -1),
          base64(value),
          base64(`x-access-token:${value}`),
        ]),
      ].map((variant) => ({ name, variant })),
    )
    .sort((a, b) => b.variant.length - a.variant.length)
    .map(({ name, variant }) => ({
      name,
      pattern: new RegExp(notEscaped + escapeRegExp(variant), 'g'),
    }));
}

function tally(into: Redactions, from: Redactions) {
  for (const [name, count] of Object.entries(from)) into[name] = (into[name] ?? 0) + count;
}

export function redact(text: string, secrets: Secret[]): { text: string; redactions: Redactions } {
  const redactions: Redactions = {};
  let redacted = text;
  for (const { name, pattern } of [...secretRules(secrets), ...shapes]) {
    redacted = redacted.replace(pattern, () => {
      redactions[name] = (redactions[name] ?? 0) + 1;
      return `[REDACTED:${name}]`;
    });
  }
  return { text: redacted, redactions };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function contextFrom(text: string | undefined): unknown {
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function resultFrom(execution: string | undefined): TranscriptResult | null {
  let messages: unknown;
  try {
    messages = JSON.parse(execution ?? '');
  } catch {
    return null;
  }
  if (!Array.isArray(messages)) return null;
  const result: unknown = messages.findLast(
    (message) => isRecord(message) && message['type'] === 'result',
  );
  if (!isRecord(result)) return null;
  return {
    subtype: String(result['subtype'] ?? ''),
    isError: result['is_error'] === true,
    numTurns: Number(result['num_turns'] ?? 0),
    durationMs: Number(result['duration_ms'] ?? 0),
    totalCostUsd: Number(result['total_cost_usd'] ?? 0),
    structuredOutput: result['structured_output'] ?? null,
  };
}

function readTree(root: string): Record<string, string> {
  if (!existsSync(root)) return {};
  return Object.fromEntries(
    readdirSync(root, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => {
        const path = join(entry.parentPath, entry.name);
        return [relative(root, path).split(sep).join('/'), readFileSync(path, 'utf8')];
      }),
  );
}

function readExecution(path: string | undefined): Record<string, string> {
  return path && existsSync(path) ? { [EXECUTION_FILE]: readFileSync(path, 'utf8') } : {};
}

export type PackOptions = {
  label: string;
  executionFile: string | undefined;
  context: string | undefined;
  claudeDir: string;
  out: string;
  recipients: string[];
  secrets: Secret[];
  env: Record<string, string | undefined>;
  now: Date;
};

export async function seal(bundle: TranscriptBundle, recipients: string[]): Promise<Uint8Array> {
  const encrypter = new Encrypter();
  for (const recipient of recipients) encrypter.addRecipient(recipient);
  return encrypter.encrypt(gzipSync(JSON.stringify(bundle)));
}

export async function pack(options: PackOptions) {
  const { env } = options;
  const redactions: Redactions = {};
  const scrub = (text: string) => {
    const redacted = redact(text, options.secrets);
    tally(redactions, redacted.redactions);
    return redacted.text;
  };
  const projects = readTree(join(options.claudeDir, 'projects'));
  const raw: Record<string, string> = {
    ...readExecution(options.executionFile),
    ...Object.fromEntries(
      Object.entries(projects).map(([path, text]) => [`${PROJECTS}/${path}`, text]),
    ),
  };
  const files = Object.fromEntries(Object.entries(raw).map(([path, text]) => [path, scrub(text)]));
  const repository = env['GITHUB_REPOSITORY'] ?? '';
  const runId = env['GITHUB_RUN_ID'] ?? '';
  const server = env['GITHUB_SERVER_URL'];
  const manifest: TranscriptManifest = {
    version: 1,
    label: options.label,
    repository,
    workflow: env['GITHUB_WORKFLOW'] ?? '',
    runId,
    runAttempt: env['GITHUB_RUN_ATTEMPT'] ?? '',
    runUrl: server && repository && runId ? `${server}/${repository}/actions/runs/${runId}` : '',
    sha: env['GITHUB_SHA'] ?? '',
    sessionIds: Object.keys(projects)
      .flatMap((path) => /^[^/]+\/([^/]+)\.jsonl$/.exec(path)?.[1] ?? [])
      .sort(),
    context: JSON.parse(scrub(JSON.stringify(contextFrom(options.context)))),
    result: resultFrom(files[EXECUTION_FILE]),
    files: Object.keys(files).sort(),
    redactions,
    packedAt: options.now.toISOString(),
  };
  const sealed = await seal({ manifest, files }, options.recipients);
  mkdirSync(dirname(options.out), { recursive: true });
  writeFileSync(options.out, sealed);
  return { manifest, bytes: sealed.byteLength };
}

function bundleFrom(value: unknown): TranscriptBundle {
  const { manifest, files } = isRecord(value) ? value : {};
  const wellFormed =
    isRecord(manifest) &&
    manifest['version'] === 1 &&
    isRecord(files) &&
    Object.values(files).every((text) => typeof text === 'string');
  if (!wellFormed) throw new Error("That file isn't a factory transcript bundle.");
  return value as TranscriptBundle;
}

function contained(path: string) {
  if (path === '' || isAbsolute(path) || path.split(/[/\\]/).includes('..')) {
    throw new Error(
      `Refusing to unpack ${JSON.stringify(path)}: it would land outside the output folder.`,
    );
  }
  return path;
}

export async function unpack(
  file: string,
  out: string,
  identities: string[],
): Promise<TranscriptManifest> {
  const decrypter = new Decrypter();
  for (const identity of identities) decrypter.addIdentity(identity);
  const plain = gunzipSync(await decrypter.decrypt(readFileSync(file)));
  const bundle = bundleFrom(JSON.parse(plain.toString('utf8')));
  const writes = Object.entries(bundle.files).map(([path, text]) => ({
    target: join(out, contained(path)),
    text,
  }));
  for (const { target, text } of writes) {
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, text);
  }
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, 'manifest.json'), `${JSON.stringify(bundle.manifest, null, 2)}\n`);
  return bundle.manifest;
}

export type RawArtifact = { id: number; name: string; expired: boolean };
export type TranscriptArtifact = {
  id: number;
  name: string;
  label: string;
  runId: string;
  attempt: string;
};
export type Query =
  | { kind: 'issue'; issue: number; prs: number[] }
  | { kind: 'pr'; pr: number; issue: number | null }
  | { kind: 'run'; runId: string };

function numberOf(label: string, kind: 'pr' | 'issue') {
  const n = new RegExp(`^[a-z]+-${kind}-(\\d+)$`).exec(label)?.[1];
  return n === undefined ? null : Number(n);
}

function wanted(query: Query, { label, runId }: TranscriptArtifact) {
  const pr = numberOf(label, 'pr');
  const issue = numberOf(label, 'issue');
  switch (query.kind) {
    case 'issue':
      return issue === query.issue || (pr !== null && query.prs.includes(pr));
    case 'pr':
      return pr === query.pr || (query.issue !== null && issue === query.issue);
    case 'run':
      return runId === query.runId;
  }
}

export function selectArtifacts(artifacts: RawArtifact[], query: Query): TranscriptArtifact[] {
  return artifacts
    .flatMap(({ id, name, expired }): TranscriptArtifact[] => {
      const match = /^factory-transcript-(.+)-(\d+)-(\d+)$/.exec(name);
      if (expired || !match) return [];
      const [, label = '', runId = '', attempt = ''] = match;
      return [{ id, name, label, runId, attempt }];
    })
    .filter((artifact) => wanted(query, artifact))
    .sort((a, b) => Number(a.runId) - Number(b.runId) || Number(a.attempt) - Number(b.attempt));
}

function gh(args: string[], what: string): string {
  try {
    return execFileSync('gh', args, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 256 * 1024 * 1024,
    });
  } catch (error) {
    const stderr = String((error as { stderr?: unknown }).stderr ?? '').trim();
    throw new Error(`gh couldn't ${what}${stderr ? `:\n${stderr}` : '.'}`);
  }
}

function prsFrom(repo: string, branch: string): number[] {
  const list = ['pr', 'list', '--repo', repo, '--head', branch, '--state', 'all', '--limit', '100'];
  const prs = JSON.parse(gh([...list, '--json', 'number'], `list the PRs from ${branch}`));
  return (prs as { number: number }[]).map(({ number }) => number);
}

const queries = {
  issue: (repo, n) => ({
    kind: 'issue',
    issue: Number(n),
    prs: prsFrom(repo, `factory/issue-${n}`),
  }),
  pr: (repo, n) => {
    const branch = gh(
      ['pr', 'view', n, '--repo', repo, '--json', 'headRefName', '--jq', '.headRefName'],
      `read PR #${n}`,
    ).trim();
    const issue = /^factory\/issue-(\d+)$/.exec(branch)?.[1];
    return { kind: 'pr', pr: Number(n), issue: issue === undefined ? null : Number(issue) };
  },
  run: (_repo, n) => ({ kind: 'run', runId: n }),
} satisfies Record<Query['kind'], (repo: string, n: string) => Query>;

function isKind(kind: string): kind is keyof typeof queries {
  return Object.hasOwn(queries, kind);
}

function keyLines(text: string) {
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.startsWith('#'));
}

function identities() {
  const path =
    process.env['FACTORY_TRANSCRIPT_KEY'] ||
    join(homedir(), '.config', 'wasabi-factory', 'transcripts.key');
  if (!existsSync(path)) {
    throw new Error(`No transcript key at ${path}. Set FACTORY_TRANSCRIPT_KEY to its path.`);
  }
  return keyLines(readFileSync(path, 'utf8'));
}

function recipients() {
  const path = join(import.meta.dirname, 'transcript-recipients.txt');
  const lines = keyLines(readFileSync(path, 'utf8'));
  if (lines.length === 0) throw new Error(`${path} lists no recipients.`);
  return lines;
}

function secretsFrom(json: string | undefined): Secret[] {
  if (!json) return [];
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    value = undefined;
  }
  if (!isRecord(value)) {
    throw new Error('FACTORY_SECRETS must be a JSON object of secret names to values.');
  }
  return Object.entries(value).flatMap(([name, secret]) =>
    typeof secret === 'string' ? [{ name, value: secret }] : [],
  );
}

function describeRedactions(redactions: Redactions) {
  const entries = Object.entries(redactions);
  if (entries.length === 0) return 'none';
  return entries.map(([name, count]) => `${name} ${count}`).join(', ');
}

function runLine(dir: string, { label, result, redactions }: TranscriptManifest) {
  const total = Object.values(redactions).reduce((sum, count) => sum + count, 0);
  if (!result) return `${dir}  ${label}  no result  ${total} redactions`;
  const output = isRecord(result.structuredOutput) ? result.structuredOutput : {};
  const outcome = String(output['outcome'] ?? output['verdict'] ?? result.subtype);
  const cost = `$${result.totalCostUsd.toFixed(2)}`;
  return `${dir}  ${label}  ${outcome}  ${result.numTurns} turns  ${cost}  ${total} redactions`;
}

async function packCommand(args: string[]) {
  const { values } = parseArgs({
    args,
    options: {
      label: { type: 'string' },
      'execution-file': { type: 'string' },
      context: { type: 'string' },
      out: { type: 'string' },
    },
  });
  const { label, out } = values;
  if (!label || !out) throw new Error(usage);
  const { manifest, bytes } = await pack({
    label,
    executionFile: values['execution-file'],
    context: values.context,
    claudeDir: process.env['CLAUDE_CONFIG_DIR'] || join(homedir(), '.claude'),
    out,
    recipients: recipients(),
    secrets: secretsFrom(process.env['FACTORY_SECRETS']),
    env: process.env,
    now: new Date(),
  });
  const sessions = `${manifest.sessionIds.length} sessions`;
  const result = manifest.result ? `result ${manifest.result.subtype}` : 'no result';
  console.log(
    `Packed ${label} into ${out}: ${manifest.files.length} files, ${bytes} bytes, ${sessions}, ${result}. Redactions: ${describeRedactions(manifest.redactions)}.`,
  );
}

async function unpackCommand(args: string[]) {
  const { values, positionals } = parseArgs({
    args,
    options: { out: { type: 'string' } },
    allowPositionals: true,
  });
  const [file] = positionals;
  if (!file || !values.out || positionals.length !== 1) throw new Error(usage);
  console.log(runLine(values.out, await unpack(file, values.out, identities())));
}

async function fetchCommand(args: string[]) {
  const { values, positionals } = parseArgs({
    args,
    options: { out: { type: 'string' } },
    allowPositionals: true,
  });
  const [kind = '', n = ''] = positionals;
  if (positionals.length !== 2 || !isKind(kind) || !/^\d+$/.test(n)) throw new Error(usage);
  const repo =
    process.env['GITHUB_REPOSITORY'] ||
    gh(
      ['repo', 'view', '--json', 'nameWithOwner', '--jq', '.nameWithOwner'],
      'find the repository',
    ).trim();
  const query = queries[kind](repo, n);
  const pages = JSON.parse(
    gh(
      ['api', '--paginate', '--slurp', `repos/${repo}/actions/artifacts?per_page=100`],
      'list artifacts',
    ),
  ) as { artifacts: RawArtifact[] }[];
  const selected = selectArtifacts(
    pages.flatMap((page) => page.artifacts),
    query,
  );
  if (selected.length === 0) {
    console.log(`No unexpired factory transcripts for ${kind} ${n}.`);
    return;
  }
  const cache = process.env['XDG_CACHE_HOME'] || join(homedir(), '.cache');
  const out = values.out ?? join(cache, 'wasabi-factory', 'transcripts', `${kind}-${n}`);
  const keys = identities();
  for (const { name, label, runId, attempt } of selected) {
    const download = mkdtempSync(join(tmpdir(), 'factory-transcript-'));
    try {
      gh(
        ['run', 'download', runId, '-n', name, '-D', download, '--repo', repo],
        `download ${name}`,
      );
      const sealed = readdirSync(download).find((file) => file.endsWith('.age'));
      if (!sealed) throw new Error(`${name} holds no .age file.`);
      const dir = join(out, `${label}-${runId}-${attempt}`);
      console.log(runLine(dir, await unpack(join(download, sealed), dir, keys)));
    } finally {
      rmSync(download, { recursive: true, force: true });
    }
  }
}

const usage = [
  'Usage:',
  '  node .github/factory/transcript.ts pack --label <label> --execution-file <path> --context <json> --out <file.age>',
  '  node .github/factory/transcript.ts unpack <file.age> --out <dir>',
  '  node .github/factory/transcript.ts fetch <issue|pr|run> <n> [--out <dir>]',
].join('\n');

const commands = new Map<string, (args: string[]) => Promise<void>>([
  ['pack', packCommand],
  ['unpack', unpackCommand],
  ['fetch', fetchCommand],
]);

async function main([name = '', ...rest]: string[]) {
  const command = commands.get(name);
  if (!command) throw new Error(usage);
  await command(rest);
}

if (import.meta.main) {
  main(process.argv.slice(2)).catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
