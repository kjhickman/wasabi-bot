import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join, resolve } from 'node:path';
import { parseEnv } from 'node:util';

const REPO = resolve(import.meta.dirname, '..');
const VERIFY_DIR = join(REPO, '.verify');
const CURRENT = join(VERIFY_DIR, 'current.json');
const DEFAULT_PORT = 5199;
const DISCORD = 'https://discord.com/api/v10';
const SLOW_REQUEST_MS = 2_000;
const DISCORD_EPOCH_MS = 1_420_070_400_000n;
const STALE_CHANNEL_MS = 6 * 60 * 60_000;
const VOICE_LOCK_STALE_MS = 20 * 60_000;
const VOICE_LOCK_WAIT_MS = 15 * 60_000;
const LOCK_AUTHOR = {
  GIT_AUTHOR_NAME: 'verify-wasabi-bot',
  GIT_AUTHOR_EMAIL: 'verify-wasabi-bot@localhost',
  GIT_COMMITTER_NAME: 'verify-wasabi-bot',
  GIT_COMMITTER_EMAIL: 'verify-wasabi-bot@localhost',
};
const EXPECTED_COMMANDS = [
  'Mock',
  'caption',
  'choose',
  'conch',
  'edit',
  'flip',
  'help',
  'imagine',
  'qr',
  'radio',
  'roll',
];

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const now = () => new Date().toISOString();

function usage() {
  console.log(`Usage: verify.mjs <command> [options]

  launch [--port 5199]        start npm run dev for verification and wait until the Gateway is connected
  doctor                      read-only health check of the instance and the driver bot
  drive --label L "TEXT"      post "@Wasabi TEXT" as the driver bot, wait for Wasabi's reply, save evidence
        [--file PATH] [--count 1] [--timeout 180]
        [--expect TEXT]       fail unless Wasabi's reply contains TEXT
        [--silent]            post TEXT without the mention and pass only if Wasabi stays silent (20s)
        [--reaction]          also wait for Wasabi's emoji reaction on the message; with --count 0,
                              wait for its chat span to end and pass only if it sent no reply
  listen [--label L]          put the driver bot in the test voice channel and keep it there
  unlisten [--label L]        take the driver bot out of voice
  mark                        print a Discord snowflake for "now"; pass it to await or traces --since
  await --label L --since S   wait for a bot reply to a human's action and save evidence
        [--channel ID] [--contains TEXT] [--timeout 300] [--count 1]
  sql --label L "SELECT ..."  read-only query of the Gateway Durable Object's SQLite, saved as evidence
  voice --label L [--user ID] save Wasabi's and the driver's voice states and this run's radio containers
        [--expect in|out]     wait up to 15s for Wasabi to be in (or out of) the test voice channel
  smoke                       run the CI journey list (doctor, chat, a chat tool, radio) and write smoke.json
  traces --label L --since S  save spans and logs captured by the dev server since a mark
  stop                        take the driver out of voice, stop the Gateway, kill the dev server, stop its containers
  channel open --name N       create (or reuse) text channel N in VERIFY_CATEGORY_ID and print its id;
                              also deletes channels there older than 6h
  channel close --name N      delete text channel N from VERIFY_CATEGORY_ID

Config: .dev.vars (Wasabi's bot) and .env.verify (DRIVER_DISCORD_BOT_TOKEN, VERIFY_GUILD_ID,
VERIFY_CHANNEL_ID, VERIFY_VOICE_CHANNEL_ID, VERIFY_CATEGORY_ID, VERIFY_VOICE_LOCK_REF).
Environment variables override .env.verify. With VERIFY_VOICE_LOCK_REF set, listen takes that
git ref on origin as a lock until unlisten, so runs sharing a voice channel take turns.

Evidence lives in .verify/runs/<run-id>/ and survives stop.`);
}

const SWITCHES = new Set(['silent', 'reaction']);

function args(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const name = argv[i].startsWith('--') ? argv[i].slice(2) : undefined;
    if (name === undefined) positional.push(argv[i]);
    else if (SWITCHES.has(name) || argv[i + 1] === undefined || argv[i + 1].startsWith('--'))
      flags[name] = true;
    else flags[name] = argv[++i];
  }
  return { positional, flags };
}

function secrets() {
  const vars = parseEnv(readFileSync(join(REPO, '.dev.vars'), 'utf8'));
  for (const key of ['DISCORD_BOT_TOKEN', 'OPENAI_API_KEY']) {
    if (!vars[key] || vars[key].startsWith('your_')) throw new Error(`.dev.vars is missing ${key}`);
  }
  if (!vars.GATEWAY_CONTROL_TOKEN) throw new Error('.dev.vars is missing GATEWAY_CONTROL_TOKEN');
  return vars;
}

function config(key) {
  if (process.env[key]) return process.env[key];
  const file = join(REPO, '.env.verify');
  return existsSync(file) ? parseEnv(readFileSync(file, 'utf8'))[key] : undefined;
}

function driverToken() {
  const token = config('DRIVER_DISCORD_BOT_TOKEN');
  if (!token) throw new Error('No DRIVER_DISCORD_BOT_TOKEN in the environment or .env.verify.');
  return token;
}

function remember(instance) {
  writeFileSync(CURRENT, JSON.stringify(instance, null, 2));
}

function current() {
  if (!existsSync(CURRENT))
    throw new Error('No instance launched by verify.mjs. Run launch first.');
  return JSON.parse(readFileSync(CURRENT, 'utf8'));
}

function runDir(instance) {
  return join(VERIFY_DIR, 'runs', instance.runId);
}

function save(instance, label, file, data) {
  const dir = join(runDir(instance), label);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, file);
  writeFileSync(path, typeof data === 'string' ? data : JSON.stringify(data, null, 2));
  return path;
}

async function discord(route, init = {}, token = secrets().DISCORD_BOT_TOKEN) {
  for (let attempt = 0; ; attempt++) {
    const started = Date.now();
    const response = await fetch(`${DISCORD}${route}`, {
      ...init,
      headers: { Authorization: `Bot ${token}`, ...init.headers },
    });
    const body = await response.json().catch(() => null);
    const tookMs = Date.now() - started;
    if (tookMs > SLOW_REQUEST_MS)
      console.log(
        `Discord ${init.method ?? 'GET'} ${route} took ${tookMs}ms (${response.status}).`,
      );
    if (response.status === 429 && attempt < 3 && !(init.body instanceof FormData)) {
      const waitMs = Math.ceil((body?.retry_after ?? 1) * 1_000) + 250;
      console.log(
        `Discord rate-limited ${init.method ?? 'GET'} ${route} (${response.headers.get('x-ratelimit-scope') ?? 'unknown'} scope, bucket ${response.headers.get('x-ratelimit-bucket') ?? 'unknown'}): waiting ${waitMs}ms.`,
      );
      await sleep(waitMs);
      continue;
    }
    return { status: response.status, ok: response.ok, body };
  }
}

async function gatewayControl(port, action, method = 'GET') {
  const response = await fetch(`http://localhost:${port}/gateway/${action}`, {
    method,
    headers: { Authorization: `Bearer ${secrets().GATEWAY_CONTROL_TOKEN}` },
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error(`/gateway/${action}: HTTP ${response.status}`);
  return response.json();
}

async function explorer(port, path, body) {
  const started = Date.now();
  const response = await fetch(`http://localhost:${port}/cdn-cgi/local/explorer/api${path}`, {
    method: body ? 'POST' : 'GET',
    headers: { 'Content-Type': 'application/json' },
    body: body && JSON.stringify(body),
    signal: AbortSignal.timeout(10_000),
  });
  const json = await response.json();
  const tookMs = Date.now() - started;
  if (tookMs > SLOW_REQUEST_MS) console.log(`Explorer ${path} took ${tookMs}ms.`);
  if (!json.success) throw new Error(`explorer ${path}: ${JSON.stringify(json.errors)}`);
  return json.result;
}

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function processGroup(pgid) {
  const lines = execFileSync('ps', ['-axo', 'pid=,pgid=,command='], { encoding: 'utf8' }).split(
    '\n',
  );
  return lines
    .map((line) => line.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/))
    .filter((match) => match && Number(match[2]) === pgid)
    .map((match) => ({ pid: Number(match[1]), command: match[3].slice(0, 160) }));
}

function portOwners(port) {
  try {
    return execFileSync('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-t'], {
      encoding: 'utf8',
    })
      .split('\n')
      .filter(Boolean)
      .map(Number);
  } catch {
    return [];
  }
}

function otherDevServers(exceptPgid) {
  const lines = execFileSync('ps', ['-axo', 'pid=,pgid=,command='], { encoding: 'utf8' }).split(
    '\n',
  );
  return lines.filter(
    (line) =>
      line.includes(`${REPO}/node_modules/.bin/vp dev`) &&
      Number(line.trim().split(/\s+/)[1]) !== exceptPgid,
  );
}

function containers({ all = false } = {}) {
  try {
    const list = all ? ['ps', '--all'] : ['ps'];
    return execFileSync('docker', [...list, '--format', '{{.ID}} {{.Image}} {{.Names}}'], {
      encoding: 'utf8',
    })
      .split('\n')
      .filter(Boolean);
  } catch {
    return null;
  }
}

function snowflake(ms = Date.now()) {
  return String((BigInt(ms) - DISCORD_EPOCH_MS) << 22n);
}

function snowflakeMs(id) {
  return Number((BigInt(id) >> 22n) + DISCORD_EPOCH_MS);
}

const guildChannels = new Map();

function channelsOf(guildId) {
  if (!guildChannels.has(guildId))
    guildChannels.set(guildId, discord(`/guilds/${guildId}/channels`));
  return guildChannels.get(guildId);
}

async function testPlace(flags = {}) {
  let guildId = flags.guild ?? config('VERIFY_GUILD_ID');
  if (!guildId) {
    const guilds = await discord('/users/@me/guilds');
    if (!guilds.ok) throw new Error(`Discord /users/@me/guilds: HTTP ${guilds.status}`);
    if (guilds.body.length === 1) guildId = guilds.body[0].id;
  }
  if (!guildId)
    throw new Error('The Dev bot is in several guilds; pass --guild or set VERIFY_GUILD_ID.');
  const channels = await channelsOf(guildId);
  const text = channels.body.filter((channel) => channel.type === 0);
  const channelId =
    flags.channel ??
    config('VERIFY_CHANNEL_ID') ??
    (text.find((channel) => channel.name === 'general') ?? text[0])?.id;
  const voice = channels.body
    .filter((channel) => channel.type === 2)
    .map(({ id, name }) => ({ id, name }));
  const voiceChannelId = config('VERIFY_VOICE_CHANNEL_ID') ?? voice[0]?.id;
  return {
    guildId,
    channelId,
    channelName: text.find((c) => c.id === channelId)?.name,
    voice,
    voiceChannelId,
  };
}

async function channel(positional, flags) {
  const action = positional[1];
  const name = String(flags.name ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-');
  if (!['open', 'close'].includes(action) || !name)
    throw new Error('channel needs open or close, and --name.');
  const guildId = config('VERIFY_GUILD_ID');
  const categoryId = flags.category ?? config('VERIFY_CATEGORY_ID');
  if (!guildId || !categoryId)
    throw new Error('channel needs VERIFY_GUILD_ID and VERIFY_CATEGORY_ID (or --category).');
  const token = driverToken();
  const listed = await discord(`/guilds/${guildId}/channels`, {}, token);
  if (!listed.ok) throw new Error(`Listing channels: HTTP ${listed.status}`);
  const inCategory = listed.body.filter(
    (candidate) => candidate.type === 0 && candidate.parent_id === categoryId,
  );
  const existing = inCategory.find((candidate) => candidate.name === name);
  const remove = async (target, why) => {
    const deleted = await discord(`/channels/${target.id}`, { method: 'DELETE' }, token);
    if (!deleted.ok) throw new Error(`Deleting #${target.name}: HTTP ${deleted.status}`);
    console.error(`Deleted #${target.name} (${target.id}): ${why}`);
  };
  if (action === 'close') {
    if (existing) await remove(existing, 'closed');
    else console.error(`#${name} is already gone.`);
    return;
  }
  for (const stale of inCategory) {
    if (stale !== existing && Date.now() - snowflakeMs(stale.id) > STALE_CHANNEL_MS)
      await remove(stale, 'older than 6h, left by a run that never closed it');
  }
  let opened = existing;
  if (!opened) {
    const created = await discord(
      `/guilds/${guildId}/channels`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, type: 0, parent_id: categoryId }),
      },
      token,
    );
    if (!created.ok)
      throw new Error(`Creating #${name}: HTTP ${created.status} ${JSON.stringify(created.body)}`);
    opened = created.body;
  }
  console.error(`#${opened.name} is open in guild ${guildId}.`);
  console.log(opened.id);
}

function git(gitArgs, input) {
  return execFileSync('git', gitArgs, {
    cwd: REPO,
    encoding: 'utf8',
    input,
    env: { ...process.env, ...LOCK_AUTHOR },
    stdio: ['pipe', 'pipe', 'pipe'],
  }).trim();
}

function pushed(refspecs) {
  try {
    git(['push', '-q', 'origin', ...refspecs]);
    return true;
  } catch {
    return false;
  }
}

function voiceLockHolder(ref) {
  const line = git(['ls-remote', 'origin', ref]);
  if (!line) return null;
  const sha = line.split(/\s/)[0];
  git(['fetch', '-q', 'origin', ref]);
  const [takenAt, holder] = git(['log', '-1', '--format=%ct%n%s', sha]).split('\n');
  return { sha, takenAt: Number(takenAt) * 1_000, holder };
}

async function takeVoiceLock(holder) {
  const ref = config('VERIFY_VOICE_LOCK_REF');
  if (!ref) return undefined;
  const tree = git(['mktree'], '');
  const deadline = Date.now() + VOICE_LOCK_WAIT_MS;
  let releasedBeforeWeLooked = 0;
  for (;;) {
    const commit = git(['commit-tree', tree, '-m', holder]);
    if (pushed([`${commit}:${ref}`])) return { ref, commit };
    const held = voiceLockHolder(ref);
    if (!held) {
      if (++releasedBeforeWeLooked >= 3)
        throw new Error(`Could not push the voice lock ${ref} to origin.`);
      continue;
    }
    releasedBeforeWeLooked = 0;
    const heldFor = Date.now() - held.takenAt;
    if (
      heldFor > VOICE_LOCK_STALE_MS &&
      pushed([`--force-with-lease=${ref}:${held.sha}`, `${commit}:${ref}`])
    ) {
      console.log(
        `Took over the voice lock from ${held.holder}, abandoned ${Math.round(heldFor / 60_000)} min ago.`,
      );
      return { ref, commit };
    }
    if (Date.now() > deadline)
      throw new Error(`The voice lock ${ref} is still held by ${held.holder}.`);
    console.log(
      `Waiting for the voice lock, held by ${held.holder} for ${Math.round(heldFor / 1_000)}s.`,
    );
    await sleep(10_000);
  }
}

function releaseVoiceLock(lock) {
  if (!lock) return;
  if (!pushed([`--force-with-lease=${lock.ref}:${lock.commit}`, `:${lock.ref}`]))
    console.log(`The voice lock ${lock.ref} was already released or taken over.`);
}

async function launch(flags) {
  const port = Number(flags.port ?? DEFAULT_PORT);
  secrets();
  if (existsSync(CURRENT)) {
    const previous = current();
    if (pidAlive(previous.pid))
      throw new Error(`An instance from run ${previous.runId} is still up. Run stop first.`);
    rmSync(CURRENT);
  }
  const others = otherDevServers(-1);
  if (others.length) {
    throw new Error(
      `Another dev server for this repo is running and shares the Dev bot token, so both would answer every event:\n${others.join('\n')}\nAsk the user to stop it; never kill it yourself.`,
    );
  }
  if (portOwners(port).length)
    throw new Error(`Port ${port} is already in use. Pass --port with a free port.`);
  const dockerBefore = containers();
  if (dockerBefore === null)
    throw new Error('Docker is not running. Start Docker Desktop or Colima.');

  const runId = new Date().toISOString().replace(/[:.]/g, '-');
  const dir = join(VERIFY_DIR, 'runs', runId);
  mkdirSync(dir, { recursive: true });
  const logPath = join(dir, 'dev.log');
  const out = openSync(logPath, 'a');
  const child = spawn('npm', ['run', 'dev', '--', '--port', String(port), '--strictPort'], {
    cwd: REPO,
    detached: true,
    stdio: ['ignore', out, out],
  });
  child.unref();
  const instance = {
    runId,
    pid: child.pid,
    pgid: child.pid,
    port,
    startedAt: now(),
    dockerBefore,
    logPath,
  };
  remember(instance);
  writeFileSync(join(dir, 'instance.json'), JSON.stringify(instance, null, 2));
  console.log(`Launched run ${runId} (pgid ${child.pid}, port ${port}). Log: ${logPath}`);

  const deadline = Date.now() + 240_000;
  while (Date.now() < deadline) {
    await sleep(2_000);
    const log = readFileSync(logPath, 'utf8');
    if (!pidAlive(child.pid))
      throw new Error(
        `Dev server exited. Last log lines:\n${log.split('\n').slice(-30).join('\n')}`,
      );
    if (log.includes('Gateway did not start'))
      throw new Error(`Gateway did not start:\n${log.split('\n').slice(-15).join('\n')}`);
    if (!log.includes('Gateway started.')) continue;
    const status = await gatewayControl(port, 'status').catch(() => null);
    if (status?.error) throw new Error(`Gateway error: ${status.error}`);
    if (status?.connected && status.lastEvent) {
      console.log(`Ready: ${JSON.stringify(status)}`);
      return;
    }
  }
  throw new Error('Gateway did not connect within 240s. Run doctor, read dev.log, then stop.');
}

async function doctor() {
  const instance = current();
  const checks = [];
  const check = (name, ok, detail) => checks.push({ name, ok, detail });

  check('dev server process is alive', pidAlive(instance.pid), `pid ${instance.pid}`);
  const group = processGroup(instance.pgid);
  const owners = portOwners(instance.port);
  check(
    'port is owned by our process group',
    owners.length > 0 && owners.every((pid) => group.some((member) => member.pid === pid)),
    `port ${instance.port} owners ${owners.join(',') || 'none'}`,
  );
  const others = otherDevServers(instance.pgid);
  check('no other dev server for this repo', others.length === 0, others.join(' | ') || 'none');

  const status = await gatewayControl(instance.port, 'status').catch((error) => ({
    unreachable: error.message,
  }));
  check('gateway mode is dev', status.mode === 'dev', status.unreachable ?? `mode ${status.mode}`);
  check(
    'gateway is connected',
    status.connected === true,
    `connected ${status.connected}, lastEvent ${status.lastEvent}`,
  );
  check(
    'gateway has no error',
    !status.error && !status.unreachable,
    status.error ?? status.unreachable ?? 'none',
  );
  check('commands synced', status.commandsError === null, status.commandsError ?? 'none');

  const me = await discord('/users/@me');
  check(
    'bot token is valid',
    me.ok,
    me.ok ? `${me.body.username} (${me.body.id})` : `HTTP ${me.status}`,
  );
  const onlyChannelId = secrets().ONLY_CHANNEL_ID;
  if (!onlyChannelId) {
    const expected = JSON.stringify([...EXPECTED_COMMANDS].sort());
    let names = [];
    for (let attempt = 0; me.ok && attempt < 10; attempt++) {
      const registered = await discord(`/applications/${me.body.id}/commands`);
      names = registered.ok ? registered.body.map((command) => command.name).sort() : [];
      if (JSON.stringify(names) === expected) break;
      await sleep(2_000);
    }
    check(
      'registered commands match the code',
      JSON.stringify(names) === expected,
      names.join(','),
    );
  }
  const place = me.ok ? await testPlace() : {};
  if (onlyChannelId)
    check(
      "Wasabi answers in the test channel (.dev.vars' ONLY_CHANNEL_ID)",
      onlyChannelId === place.channelId,
      `ONLY_CHANNEL_ID ${onlyChannelId}, test channel ${place.channelId}`,
    );

  const driver = await discord('/users/@me', {}, driverToken()).catch(() => ({ ok: false }));
  check(
    'driver token is valid',
    driver.ok,
    driver.ok ? `${driver.body.username} (${driver.body.id})` : `HTTP ${driver.status}`,
  );
  const driverGuilds = driver.ok ? await discord('/users/@me/guilds', {}, driverToken()) : {};
  check(
    'driver is in the test guild',
    Boolean(driverGuilds.body?.some?.((guild) => guild.id === place.guildId)),
    `guild ${place.guildId}`,
  );

  const report = { at: now(), runId: instance.runId, port: instance.port, status, place, checks };
  save(instance, 'doctor', `${Date.now()}.json`, report);
  for (const { name, ok, detail } of checks)
    console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}: ${detail}`);
  console.log(
    `test place: guild ${place.guildId}, #${place.channelName} ${place.channelId}, voice ${JSON.stringify(place.voice)}`,
  );
  const failed = checks.filter(({ ok }) => !ok).map(({ name }) => name);
  if (failed.length) throw new Error(`doctor failed: ${failed.join('; ')}`);
}

async function awaitReply(flags) {
  const instance = current();
  if (!flags.label || !flags.since) throw new Error('await needs --label and --since (from mark).');
  const timeoutMs = Number(flags.timeout ?? 300) * 1_000;
  const count = Number(flags.count ?? 1);
  const place = await testPlace(flags);
  const me = (await discord('/users/@me')).body;
  console.log(
    `Waiting up to ${timeoutMs / 1_000}s for ${count} bot message(s) in #${place.channelName} after ${flags.since}...`,
  );
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const page = await discord(
      `/channels/${place.channelId}/messages?after=${flags.since}&limit=50`,
    );
    if (!page.ok) throw new Error(`Reading channel messages: HTTP ${page.status}`);
    const messages = page.body.toReversed();
    const replies = messages.filter(
      (message) =>
        message.author.id === me.id &&
        (!flags.contains || message.content.includes(flags.contains)),
    );
    if (replies.length >= count) {
      save(instance, flags.label, 'messages.json', {
        channel: place,
        since: flags.since,
        messages,
      });
      const transcript = transcriptOf(messages);
      save(instance, flags.label, 'transcript.txt', `${transcript}\n`);
      await saveTraces(instance, flags.label, flags.since);
      console.log(transcript);
      console.log(`Evidence: ${join(runDir(instance), flags.label)}`);
      return;
    }
    await sleep(2_000);
  }
  await saveTraces(instance, flags.label, flags.since);
  throw new Error(
    `No bot reply within ${timeoutMs / 1_000}s. Traces saved to ${join(runDir(instance), flags.label)}.`,
  );
}

function transcriptOf(messages) {
  return messages
    .map((message) => {
      const via = message.interaction_metadata
        ? ` [/${message.interaction_metadata.name ?? 'command'} by ${message.interaction_metadata.user?.username}]`
        : message.message_reference
          ? ` [reply to ${message.message_reference.message_id}]`
          : '';
      const files = message.attachments?.length
        ? ` [files: ${message.attachments.map((file) => `${file.filename} ${file.content_type}`).join(', ')}]`
        : '';
      const reactions = message.reactions?.length
        ? ` [reactions: ${message.reactions.map((reaction) => `${reaction.emoji.name}${reaction.me ? ' by Wasabi' : ''}`).join(', ')}]`
        : '';
      return `${message.timestamp} ${message.id} ${message.author.username}${message.author.bot ? ' (bot)' : ''}${via}: ${message.content}${files}${reactions}`;
    })
    .join('\n');
}

async function postAsDriver(channelId, content, file) {
  let init;
  if (file) {
    const form = new FormData();
    const name = file.split('/').pop();
    form.set('payload_json', JSON.stringify({ content, attachments: [{ id: 0, filename: name }] }));
    form.set('files[0]', new Blob([readFileSync(resolve(file))]), name);
    init = { method: 'POST', body: form };
  } else {
    init = {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content }),
    };
  }
  const sent = await discord(`/channels/${channelId}/messages`, init, driverToken());
  if (!sent.ok)
    throw new Error(`The driver could not post: HTTP ${sent.status} ${JSON.stringify(sent.body)}`);
  console.log(`Driver said (${sent.body.id}): ${sent.body.content}`);
  return sent.body;
}

async function drive(positional, flags) {
  const instance = current();
  const text = positional.slice(1).join(' ');
  if (!flags.label || !text) throw new Error('drive needs --label and the text to say.');
  if (flags.silent === true) return checkSilence(await postUnmentioned(text, flags), flags);
  const timeoutMs = Number(flags.timeout ?? 180) * 1_000;
  const count = Number(flags.count ?? 1);
  const place = await testPlace(flags);
  const wasabi = (await discord('/users/@me')).body;
  const since = snowflake(Date.now() - 1_000);
  const sent = await postAsDriver(place.channelId, `<@${wasabi.id}> ${text}`, flags.file);

  const readReplies = async () => {
    const page = await discord(`/channels/${place.channelId}/messages?after=${since}&limit=50`);
    if (!page.ok) throw new Error(`Reading channel messages: HTTP ${page.status}`);
    const messages = page.body.toReversed();
    const replies = messages.filter(
      (message) =>
        message.author.id === wasabi.id && message.message_reference?.message_id === sent.id,
    );
    const trigger = messages.find((message) => message.id === sent.id);
    const reactions = (trigger?.reactions ?? [])
      .filter((reaction) => reaction.me)
      .map((reaction) => reaction.emoji.name);
    return { messages, replies, reactions };
  };
  const awaitsReaction = flags.reaction === true;
  const awaitsChatEnd = awaitsReaction && count === 0;

  const deadline = Date.now() + timeoutMs;
  let read = { messages: [], replies: [], reactions: [] };
  let chatEnded = false;
  while (Date.now() < deadline) {
    await sleep(2_000);
    read = await readReplies();
    if (read.replies.length < count || (awaitsReaction && !read.reactions.length)) continue;
    if (!awaitsChatEnd) break;
    chatEnded = await chatSpanEnded(instance, since, sent.id);
    if (chatEnded) {
      read = await readReplies();
      break;
    }
  }
  await saveTraces(instance, flags.label, since);
  if (awaitsReaction) read = await readReplies();
  const { messages, replies, reactions } = read;
  const transcript = transcriptOf(messages);
  save(instance, flags.label, 'messages.json', { channel: place, since, trigger: sent, messages });
  save(instance, flags.label, 'transcript.txt', `${transcript}\n`);
  console.log(transcript);
  console.log(`Evidence: ${join(runDir(instance), flags.label)}`);
  if (replies.length < count) {
    throw new Error(`Wasabi did not reply to ${sent.id} within ${timeoutMs / 1_000}s.`);
  }
  if (awaitsReaction) {
    if (!reactions.length) throw new Error(`Wasabi did not react to ${sent.id}.`);
    console.log(`Wasabi reacted to ${sent.id} with ${reactions.join(' ')}.`);
    if (awaitsChatEnd && !chatEnded) {
      throw new Error(
        `Wasabi's chat span for ${sent.id} did not end within ${timeoutMs / 1_000}s, so a reply may still come.`,
      );
    }
    if (count === 0 && replies.length) {
      throw new Error(`Wasabi replied to ${sent.id} although its reaction was the whole answer.`);
    }
  }
  if (flags.expect && !replies.some((reply) => reply.content.includes(flags.expect))) {
    throw new Error(`Wasabi's reply does not contain ${JSON.stringify(flags.expect)}.`);
  }
}

async function postUnmentioned(text, flags) {
  const place = await testPlace(flags);
  const since = snowflake(Date.now() - 1_000);
  const sent = await postAsDriver(place.channelId, text, flags.file);
  return {
    channelId: place.channelId,
    id: sent.id,
    since,
    postedAt: Date.now(),
    label: flags.label,
  };
}

async function checkSilence(post, flags) {
  const instance = current();
  const windowMs = Number(flags.timeout ?? 20) * 1_000;
  const [place, wasabi, driver] = await Promise.all([
    testPlace({ ...flags, channel: post.channelId }),
    discord('/users/@me').then(({ body }) => body),
    discord('/users/@me', {}, driverToken()).then(({ body }) => body),
  ]);
  await sleep(Math.max(0, post.postedAt + windowMs - Date.now()));
  const page = await discord(`/channels/${post.channelId}/messages?after=${post.since}&limit=100`);
  if (!page.ok) throw new Error(`Reading channel messages: HTTP ${page.status}`);
  const messages = page.body.toReversed();
  const later = messages.filter((message) => BigInt(message.id) > BigInt(post.id));
  const spoke = later.filter(
    (message) =>
      message.author.id === wasabi.id &&
      (!message.message_reference || message.message_reference.message_id === post.id),
  );
  const mentions = later
    .filter(
      (message) =>
        message.author.id === driver.id && message.mentions?.some((user) => user.id === wasabi.id),
    )
    .map((message) => message.id);
  const answer = later.find(
    (message) =>
      message.author.id === wasabi.id && mentions.includes(message.message_reference?.message_id),
  );

  const transcript = transcriptOf(messages);
  save(instance, post.label, 'messages.json', {
    channel: place,
    since: post.since,
    trigger: messages.find((message) => message.id === post.id),
    messages,
  });
  save(instance, post.label, 'transcript.txt', `${transcript}\n`);
  await saveTraces(instance, post.label, post.since, false);
  console.log(transcript);
  console.log(`Evidence: ${join(runDir(instance), post.label)}`);
  if (spoke.length) {
    throw new Error(`Wasabi spoke after a message that did not mention it: ${spoke[0].id}.`);
  }
  if (mentions.length && !answer) {
    throw new Error(
      `Wasabi answered none of the ${mentions.length} mention(s) after ${post.id}, so its silence proves nothing.`,
    );
  }
  const liveness = answer
    ? { mention: answer.message_reference.message_id, reply: answer.id }
    : null;
  console.log(
    liveness
      ? `Wasabi was listening: it answered mention ${liveness.mention} with ${liveness.reply}.`
      : `Liveness unproven: nothing mentioned Wasabi after ${post.id}.`,
  );
  console.log(`Wasabi stayed silent for ${windowMs / 1_000}s, as expected.`);
  return { liveness };
}

async function voiceStateOf(guildId, userId) {
  const state = await discord(`/guilds/${guildId}/voice-states/${userId}`);
  return state.ok ? state.body.channel_id : null;
}

async function listen(flags) {
  const instance = current();
  if (instance.listenerPid && pidAlive(instance.listenerPid))
    throw new Error(`The driver is already in voice (pid ${instance.listenerPid}).`);
  const place = await testPlace(flags);
  const channelId = flags.channel ?? place.voiceChannelId;
  if (!channelId)
    throw new Error('No voice channel: set VERIFY_VOICE_CHANNEL_ID or pass --channel.');
  const driver = (await discord('/users/@me', {}, driverToken())).body;
  const voiceLock = await takeVoiceLock(
    `${process.env.GITHUB_RUN_ID ? `run ${process.env.GITHUB_RUN_ID}` : hostname()} ${instance.runId}`,
  );
  const out = openSync(join(runDir(instance), 'listener.log'), 'a');
  const child = spawn(
    process.execPath,
    [import.meta.filename, 'hold-voice', '--guild', place.guildId, '--channel', channelId],
    { cwd: REPO, detached: true, stdio: ['ignore', out, out] },
  );
  child.unref();
  remember({ ...instance, listenerPid: child.pid, driverId: driver.id, voiceLock });
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    await sleep(1_000);
    if (!pidAlive(child.pid))
      throw new Error('The driver left. Read listener.log in the run folder, then unlisten.');
    if ((await voiceStateOf(place.guildId, driver.id)) === channelId) {
      const path = save(instance, flags.label ?? 'listener', `listen-${Date.now()}.json`, {
        at: now(),
        driver: driver.id,
        channelId,
      });
      console.log(`Driver ${driver.username} is in voice channel ${channelId}. Evidence: ${path}`);
      return;
    }
  }
  throw new Error(
    'The driver did not show up in voice within 30s. Read listener.log, then unlisten.',
  );
}

async function unlisten(flags) {
  const instance = current();
  const place = await testPlace(flags);
  if (instance.listenerPid && pidAlive(instance.listenerPid))
    process.kill(instance.listenerPid, 'SIGTERM');
  let channelId = null;
  for (let i = 0; i < 15; i++) {
    channelId = instance.driverId ? await voiceStateOf(place.guildId, instance.driverId) : null;
    if (!channelId) break;
    await sleep(1_000);
  }
  if (instance.listenerPid && pidAlive(instance.listenerPid))
    process.kill(instance.listenerPid, 'SIGKILL');
  releaseVoiceLock(instance.voiceLock);
  remember({ ...instance, listenerPid: undefined, voiceLock: undefined });
  const path = save(instance, flags.label ?? 'listener', `unlisten-${Date.now()}.json`, {
    at: now(),
    driverStillIn: channelId,
  });
  console.log(channelId ? `The driver is still in ${channelId}.` : 'The driver left voice.');
  console.log(`Evidence: ${path}`);
}

function holdVoice(flags) {
  const token = driverToken();
  const voiceUpdate = (channelId) =>
    JSON.stringify({
      op: 4,
      d: { guild_id: flags.guild, channel_id: channelId, self_mute: true, self_deaf: false },
    });
  const socket = new WebSocket('wss://gateway.discord.gg/?v=10&encoding=json');
  let sequence = null;
  let self;
  socket.addEventListener('message', ({ data }) => {
    const packet = JSON.parse(data);
    if (packet.s !== null && packet.s !== undefined) sequence = packet.s;
    if (packet.op === 10) {
      setInterval(
        () => socket.send(JSON.stringify({ op: 1, d: sequence })),
        packet.d.heartbeat_interval,
      );
      socket.send(
        JSON.stringify({
          op: 2,
          d: {
            token,
            intents: (1 << 0) | (1 << 7),
            properties: { os: process.platform, browser: 'wasabi-verify', device: 'wasabi-verify' },
          },
        }),
      );
    }
    if (packet.op === 1) socket.send(JSON.stringify({ op: 1, d: sequence }));
    if (packet.op === 0 && packet.t === 'READY') {
      self = packet.d.user.id;
      console.log(`${now()} ready as ${packet.d.user.username}; joining ${flags.channel}`);
      socket.send(voiceUpdate(flags.channel));
    }
    if (packet.op === 0 && packet.t === 'VOICE_STATE_UPDATE' && packet.d.user_id === self) {
      console.log(`${now()} voice state: in ${packet.d.channel_id}`);
    }
    if (packet.op === 7 || packet.op === 9) {
      console.log(`${now()} Discord asked the driver to reconnect (op ${packet.op}); exiting`);
      process.exit(1);
    }
  });
  socket.addEventListener('close', ({ code, reason }) => {
    console.log(`${now()} gateway closed ${code} ${reason}`);
    process.exit(1);
  });
  process.on('SIGTERM', () => {
    console.log(`${now()} leaving voice`);
    socket.send(voiceUpdate(null));
    setTimeout(() => process.exit(0), 1_000);
  });
}

async function chatSpanEnded(instance, since, messageId) {
  const spans = await explorer(instance.port, '/local/observability/query', {
    sql: `SELECT json(attributes) FROM spans WHERE start_ms >= ${snowflakeMs(since)} AND name = 'chat'`,
  });
  return spans.rows.some(([attributes]) => JSON.parse(attributes).messageId === messageId);
}

async function saveTraces(instance, label, since, waitForAnswer = true) {
  const fromMs = snowflakeMs(since);
  const query = () =>
    explorer(instance.port, '/local/observability/query', {
      sql: `SELECT start_ms, name, outcome, duration_ms, error, json(attributes) AS attributes FROM spans WHERE start_ms >= ${fromMs} AND name NOT IN ('fetch', 'jsrpc') ORDER BY start_ms`,
    });
  const answered = /^(chat|interaction |autocomplete )/;
  let spans = await query();
  for (
    let i = 0;
    waitForAnswer && i < 15 && !spans.rows.some((row) => answered.test(row[1]));
    i++
  ) {
    await sleep(1_000);
    spans = await query();
  }
  const logs = await explorer(instance.port, '/local/observability/query', {
    sql: `SELECT ts_ms, level, message FROM logs WHERE ts_ms >= ${fromMs} AND message NOT LIKE '"jsrpc"' AND message NOT LIKE '"GET %' AND message NOT LIKE '"POST %' ORDER BY ts_ms`,
  });
  save(instance, label, 'spans.json', spans);
  save(instance, label, 'logs.json', logs);
  console.log(`App spans since mark (all spans in spans.json):`);
  const runtimeSpan = /^(jsRpc|durable_object_|alarm$)/;
  for (const row of spans.rows.filter((row) => !runtimeSpan.test(row[1]))) {
    console.log(`  ${row[1]} outcome=${row[2]} ${row[3]}ms ${row[5]}`);
  }
}

async function sql(positional, flags) {
  const instance = current();
  const query = positional[1];
  if (!flags.label || !query) throw new Error('sql needs --label and a query.');
  if (!/^\s*(select|with)\b/i.test(query))
    throw new Error('sql is read-only: SELECT or WITH only.');
  const result = await explorer(
    instance.port,
    '/workers/durable_objects/namespaces/discord-bot-DiscordGateway/query',
    {
      durable_object_name: 'gateway-enam',
      queries: [{ sql: query }],
    },
  );
  const path = save(instance, flags.label, `sql-${Date.now()}.json`, { query, result: result[0] });
  console.log(JSON.stringify(result[0].columns));
  for (const row of result[0].rows) console.log(JSON.stringify(row));
  console.log(`Evidence: ${path}`);
}

async function voice(flags) {
  const instance = current();
  if (!flags.label) throw new Error('voice needs --label.');
  const place = await testPlace(flags);
  const botVoiceState = () => discord(`/guilds/${place.guildId}/voice-states/@me`);
  const reached = (state) =>
    flags.expect === 'in'
      ? state.ok && state.body.channel_id === place.voiceChannelId
      : !(state.ok && state.body.channel_id);
  let bot = await botVoiceState();
  for (let i = 0; flags.expect && i < 30 && !reached(bot); i++) {
    await sleep(500);
    bot = await botVoiceState();
  }
  const driverId = instance.driverId ?? (await discord('/users/@me', {}, driverToken())).body.id;
  const driverChannel = await voiceStateOf(place.guildId, driverId);
  const user = flags.user
    ? await discord(`/guilds/${place.guildId}/voice-states/${flags.user}`)
    : undefined;
  const radioContainers = (containers() ?? []).filter(
    (line) => !instance.dockerBefore.includes(line),
  );
  const report = {
    at: now(),
    bot: bot.ok
      ? { channel_id: bot.body.channel_id, self_deaf: bot.body.self_deaf }
      : { status: bot.status },
    driver: { id: driverId, channel_id: driverChannel },
    user: user && (user.ok ? { channel_id: user.body.channel_id } : { status: user.status }),
    voiceChannels: place.voice,
    containersStartedThisRun: radioContainers,
  };
  const path = save(instance, flags.label, `voice-${Date.now()}.json`, report);
  console.log(JSON.stringify(report, null, 2));
  console.log(`Evidence: ${path}`);
  const inVoice = report.bot.channel_id === place.voiceChannelId;
  if (flags.expect === 'in' && !inVoice)
    throw new Error(`Wasabi is not in voice channel ${place.voiceChannelId}.`);
  if (flags.expect === 'out' && report.bot.channel_id)
    throw new Error(`Wasabi is still in voice channel ${report.bot.channel_id}.`);
}

function smokeLanes() {
  let silentPost;
  return [
    [
      'chat',
      [
        [
          'chat-mention',
          () =>
            drive(['drive', 'what is 2+2? answer with just the number'], {
              label: 'chat-mention',
              expect: '4',
            }),
        ],
        [
          'chat-tool-flip',
          () =>
            drive(['drive', 'flip a coin for me'], {
              label: 'chat-tool-flip',
              expect: '-# used /flip',
            }),
        ],
      ],
    ],
    [
      'silence',
      [
        [
          'chat-ignored-post',
          async () => {
            silentPost = await postUnmentioned('hello everyone, just chatting', {
              label: 'chat-ignored',
            });
          },
        ],
      ],
    ],
    [
      'radio',
      [
        ['radio-listen', () => listen({ label: 'radio' })],
        [
          'radio-play',
          () =>
            drive(['drive', 'play some jazz on the radio'], {
              label: 'radio-play',
              expect: '-# used /radio play',
            }),
        ],
        ['radio-in-voice', () => voice({ label: 'radio-play', expect: 'in' })],
        [
          'radio-stop',
          () =>
            drive(['drive', 'please stop the radio'], {
              label: 'radio-stop',
              expect: '-# used /radio stop',
            }),
        ],
        ['radio-left-voice', () => voice({ label: 'radio-stop', expect: 'out' })],
        ['radio-unlisten', () => unlisten({ label: 'radio' })],
      ],
    ],
    [
      'silence',
      [
        [
          'chat-ignored',
          () => {
            if (!silentPost)
              throw new Error('chat-ignored-post failed, so there is no silent message to check.');
            return checkSilence(silentPost, {});
          },
        ],
      ],
    ],
  ];
}

async function saveFailureEvidence(name) {
  const instance = current();
  const label = `${name}-failure`;
  console.log(`\n=== ${name} failed: saving every span, log, and container log since launch`);
  await saveTraces(instance, label, snowflake(Date.parse(instance.startedAt)), false);
  const started = (containers({ all: true }) ?? []).filter(
    (line) => !instance.dockerBefore.includes(line),
  );
  for (const line of started) {
    const [id] = line.split(' ');
    const output = spawnSync('docker', ['logs', '--timestamps', id], { encoding: 'utf8' });
    const path = save(
      instance,
      label,
      `container-${id}.log`,
      `${line}\n${output.stdout ?? ''}${output.stderr ?? ''}`,
    );
    console.log(`Container log: ${path}`);
  }
}

async function runLane(lane, steps, results) {
  for (const [name, run] of steps) {
    console.log(`\n=== ${lane}: ${name}`);
    const started = Date.now();
    try {
      const recorded = await run();
      results.push({ lane, name, ok: true, ms: Date.now() - started, ...recorded });
    } catch (error) {
      results.push({ lane, name, ok: false, ms: Date.now() - started, error: error.message });
      await saveFailureEvidence(name).catch((saveError) =>
        console.log(`Couldn't save failure evidence: ${saveError.message}`),
      );
      for (const [skipped] of steps.slice(steps.findIndex(([step]) => step === name) + 1))
        results.push({ lane, name: skipped, ok: null });
      return;
    }
  }
}

async function smoke() {
  const instance = current();
  const started = Date.now();
  const results = [];
  const lanes = smokeLanes();
  await runLane('setup', [['doctor', () => doctor()]], results);
  if (results[0].ok) {
    for (const [lane, steps] of lanes) await runLane(lane, steps, results);
  } else {
    for (const [lane, steps] of lanes)
      for (const [name] of steps) results.push({ lane, name, ok: null });
  }
  const summary = { ms: Date.now() - started, results };
  writeFileSync(join(runDir(instance), 'smoke.json'), JSON.stringify(summary, null, 2));
  console.log(`\n=== smoke (${Math.round(summary.ms / 1_000)}s)`);
  for (const { lane, name, ok, ms, error } of results)
    console.log(
      `${ok ? 'pass' : ok === false ? 'FAIL' : 'skip'} ${lane}/${name}${ms ? ` ${ms}ms` : ''}${error ? `: ${error}` : ''}`,
    );
  const failed = results
    .filter(({ ok }) => ok === false)
    .map(({ lane, name }) => `${lane}/${name}`);
  if (failed.length) throw new Error(`smoke failed: ${failed.join(', ')}`);
}

async function stop() {
  const instance = current();
  const report = { at: now() };
  if ((instance.listenerPid && pidAlive(instance.listenerPid)) || instance.voiceLock) {
    await unlisten({ label: 'listener' }).catch((error) => {
      report.unlistenError = error.message;
    });
  }
  report.gatewayStop = await gatewayControl(instance.port, 'stop', 'POST').catch((error) => ({
    unreachable: error.message,
  }));
  try {
    process.kill(-instance.pgid, 'SIGTERM');
  } catch {}
  for (let i = 0; i < 20 && processGroup(instance.pgid).length; i++) await sleep(500);
  const survivors = processGroup(instance.pgid);
  if (survivors.length) {
    try {
      process.kill(-instance.pgid, 'SIGKILL');
    } catch {}
  }
  report.killedSurvivors = survivors;
  const started = (containers() ?? []).filter((line) => !instance.dockerBefore.includes(line));
  for (const line of started) execFileSync('docker', ['rm', '-f', line.split(' ')[0]]);
  report.removedContainers = started;
  report.portFree = portOwners(instance.port).length === 0;
  writeFileSync(join(runDir(instance), 'teardown.json'), JSON.stringify(report, null, 2));
  rmSync(CURRENT);
  console.log(JSON.stringify(report, null, 2));
  console.log(`Evidence kept in ${runDir(instance)}`);
}

const { positional, flags } = args(process.argv.slice(2));
const commands = {
  launch: () => launch(flags),
  doctor: () => doctor(),
  drive: () => drive(positional, flags),
  listen: () => listen(flags),
  unlisten: () => unlisten(flags),
  'hold-voice': () => holdVoice(flags),
  mark: () => console.log(snowflake()),
  await: () => awaitReply(flags),
  sql: () => sql(positional, flags),
  voice: () => voice(flags),
  traces: () => {
    const instance = current();
    if (!flags.label || !flags.since) throw new Error('traces needs --label and --since.');
    return saveTraces(instance, flags.label, flags.since);
  },
  smoke: () => smoke(),
  stop: () => stop(),
  channel: () => channel(positional, flags),
};
const command = commands[positional[0]];
if (!command) {
  usage();
  process.exitCode = positional[0] ? 1 : 0;
} else {
  await Promise.resolve(command()).catch((error) => {
    console.error(`verify.mjs ${positional[0]}: ${error.message}`);
    process.exitCode = 1;
  });
}
