import { DurableObject } from 'cloudflare:workers';
import { payloadOf } from './messages.ts';

const DISCORD_EPOCH_MS = 1_420_070_400_000n;

interface Options {
  discoveryStatus: number;
  remaining: number;
  holdReady: boolean;
  holdDiscovery: boolean;
  openDelay: number;
  decisionDelay: number;
  responseDelay: number;
  resumeStatus: number;
  commandsStatus: number;
  voiceChannel: string | null;
}

async function messagePayload(request: Request) {
  if (request.headers.get('Content-Type') === 'application/json') {
    return { body: await request.json<unknown>(), files: [] };
  }
  const form = await request.formData();
  const files = await Promise.all(
    [...form.entries()]
      .filter(([name]) => name.startsWith('files['))
      .map(async ([name, file]) => ({
        name,
        filename: (file as File).name,
        type: (file as File).type,
        bytes: [...new Uint8Array(await (file as File).arrayBuffer())],
      })),
  );
  return { body: payloadOf(form) as unknown, files };
}

export class FakeDiscord extends DurableObject {
  private readonly sockets = new Set<WebSocket>();
  private readonly discoveryWaiters: (() => void)[] = [];

  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const options = this.ctx.storage.kv.get<Options>('options') ?? {
      discoveryStatus: 200,
      remaining: 1000,
      holdReady: false,
      holdDiscovery: false,
      openDelay: 0,
      decisionDelay: 0,
      responseDelay: 0,
      resumeStatus: 101,
      commandsStatus: 200,
      voiceChannel: null,
    };
    if (url.pathname === '/configure') {
      this.ctx.storage.kv.put('options', {
        ...options,
        ...(await request.json<Partial<Options>>()),
      });
      return new Response(null, { status: 204 });
    }
    if (url.pathname === '/state') {
      return Response.json({
        packets: this.ctx.storage.kv.get('packets') ?? [],
        urls: this.ctx.storage.kv.get('urls') ?? [],
        callbacks: this.ctx.storage.kv.get('callbacks') ?? [],
        replies: this.ctx.storage.kv.get('replies') ?? [],
        edits: this.ctx.storage.kv.get('edits') ?? [],
        decisions: this.ctx.storage.kv.get('decisions') ?? 0,
        discoveries: this.ctx.storage.kv.get('discoveries') ?? 0,
        callbackTimes: this.ctx.storage.kv.get('callbackTimes') ?? [],
        closeCodes: this.ctx.storage.kv.get('closeCodes') ?? [],
        commandSyncs: this.ctx.storage.kv.get('commandSyncs') ?? [],
        historyReads: this.ctx.storage.kv.get<number>('historyReads') ?? 0,
        responseInputs: this.ctx.storage.kv.get<unknown[][]>('responseInputs') ?? [],
        voiceStateLookups: this.ctx.storage.kv.get('voiceStateLookups') ?? [],
        connections: [...this.sockets].filter((socket) => socket.readyState === WebSocket.OPEN)
          .length,
      });
    }
    if (url.pathname === '/release') {
      this.discoveryWaiters.splice(0).forEach((resolve) => resolve());
      return new Response(null, { status: 204 });
    }
    if (url.pathname === '/emit') {
      const packet = await request.text();
      for (const socket of this.sockets)
        if (socket.readyState === WebSocket.OPEN) socket.send(packet);
      return new Response(null, { status: 204 });
    }
    if (url.pathname === '/disconnect') {
      const { code } = await request.json<{ code: number }>();
      for (const socket of this.sockets) socket.close(code, 'Test disconnection');
      return new Response(null, { status: 204 });
    }
    if (url.pathname === '/api/v10/gateway/bot') {
      this.ctx.storage.kv.put(
        'discoveries',
        (this.ctx.storage.kv.get<number>('discoveries') ?? 0) + 1,
      );
      if (options.holdDiscovery)
        await new Promise<void>((resolve) => this.discoveryWaiters.push(resolve));
      if (options.discoveryStatus !== 200)
        return new Response('Rejected', { status: options.discoveryStatus });
      return Response.json({
        url: 'wss://gateway.discord.gg',
        shards: 1,
        session_start_limit: {
          total: 1000,
          remaining: options.remaining,
          reset_after: 600_000,
          max_concurrency: 1,
        },
      });
    }
    if (url.pathname === '/api/v10/applications/@me') return Response.json({ id: '900' });
    if (url.pathname === '/api/v10/applications/900/commands' && request.method === 'PUT') {
      const syncs = this.ctx.storage.kv.get<unknown[]>('commandSyncs') ?? [];
      syncs.push(await request.json());
      this.ctx.storage.kv.put('commandSyncs', syncs);
      if (options.commandsStatus !== 200) {
        return new Response('Invalid Form Body', { status: options.commandsStatus });
      }
      return Response.json([]);
    }
    if (url.pathname.endsWith('/callback')) {
      const callbacks = this.ctx.storage.kv.get<unknown[]>('callbacks') ?? [];
      callbacks.push(await request.json());
      this.ctx.storage.kv.put('callbacks', callbacks);
      const times = this.ctx.storage.kv.get<number[]>('callbackTimes') ?? [];
      times.push(Date.now());
      this.ctx.storage.kv.put('callbackTimes', times);
      return new Response(null, { status: 204 });
    }
    if (url.hostname === 'cdn.discordapp.com') {
      return new Response(new Uint8Array([137, 80, 78, 71]), {
        headers: { 'Content-Type': 'image/png' },
      });
    }
    if (url.pathname.endsWith('/messages/%40original')) {
      const { body, files } = await messagePayload(request);
      const edits = this.ctx.storage.kv.get<unknown[]>('edits') ?? [];
      edits.push({ method: request.method, path: url.pathname, body, files, at: Date.now() });
      this.ctx.storage.kv.put('edits', edits);
      return Response.json({ id: 'original' });
    }
    if (url.pathname.includes('/voice-states/')) {
      const lookups = this.ctx.storage.kv.get<string[]>('voiceStateLookups') ?? [];
      lookups.push(url.pathname);
      this.ctx.storage.kv.put('voiceStateLookups', lookups);
      if (!options.voiceChannel) return new Response('Unknown Voice State', { status: 404 });
      return Response.json({ channel_id: options.voiceChannel });
    }
    if (url.pathname.endsWith('/typing')) return new Response(null, { status: 204 });
    if (url.pathname.endsWith('/messages')) {
      if (request.method === 'GET') {
        this.ctx.storage.kv.put(
          'historyReads',
          (this.ctx.storage.kv.get<number>('historyReads') ?? 0) + 1,
        );
        return Response.json([]);
      }
      const replies = this.ctx.storage.kv.get<unknown[]>('replies') ?? [];
      const payload = (await messagePayload(request)).body as { content: string };
      replies.push(payload);
      this.ctx.storage.kv.put('replies', replies);
      return Response.json({
        id: (((BigInt(Date.now()) - DISCORD_EPOCH_MS) << 22n) + BigInt(replies.length)).toString(),
        channel_id: url.pathname.split('/').at(-2),
        author: { id: '100', username: 'wasabibot', global_name: null },
        content: payload.content,
        mentions: [],
        attachments: [],
      });
    }
    if (url.pathname === '/v1/responses') {
      const body = await request.json<{ input: unknown[] }>();
      const inputs = this.ctx.storage.kv.get<unknown[][]>('responseInputs') ?? [];
      this.ctx.storage.kv.put('responseInputs', [...inputs, body.input]);
      if (options.responseDelay)
        await new Promise((resolve) => setTimeout(resolve, options.responseDelay));
      return Response.json({
        object: 'response',
        output: [{ type: 'message', content: [{ type: 'output_text', text: 'Hey!' }] }],
      });
    }
    if (url.pathname === '/v1/decisions') {
      this.ctx.storage.kv.put('decisions', (this.ctx.storage.kv.get<number>('decisions') ?? 0) + 1);
      if (options.decisionDelay)
        await new Promise((resolve) => setTimeout(resolve, options.decisionDelay));
      return Response.json({ answers: [{ type: 'choice', choice: 'yes' }] });
    }
    if (request.headers.get('Upgrade') !== 'websocket') {
      return new Response('Unexpected outbound request', { status: 502 });
    }
    if (options.openDelay) await new Promise((resolve) => setTimeout(resolve, options.openDelay));
    const urls = this.ctx.storage.kv.get<string[]>('urls') ?? [];
    urls.push(request.url);
    this.ctx.storage.kv.put('urls', urls);
    if (url.hostname === 'resume.discord.gg' && options.resumeStatus !== 101) {
      return new Response('Resume endpoint unavailable', { status: options.resumeStatus });
    }
    const [client, server] = Object.values(new WebSocketPair()) as [WebSocket, WebSocket];
    server.accept();
    this.sockets.add(server);
    let sessionId: string | undefined;
    server.addEventListener('close', (event) => {
      this.sockets.delete(server);
      const codes = this.ctx.storage.kv.get<number[]>('closeCodes') ?? [];
      codes.push(event.code);
      this.ctx.storage.kv.put('closeCodes', codes);
      if (sessionId && (event.code === 1000 || event.code === 1001)) {
        this.ctx.storage.kv.put(`session:${sessionId}`, false);
      }
    });
    server.addEventListener('message', (event) => {
      const packet = JSON.parse(event.data as string);
      const packets = this.ctx.storage.kv.get<unknown[]>('packets') ?? [];
      packets.push({ ...packet, receivedAt: Date.now() });
      this.ctx.storage.kv.put('packets', packets);
      if (packet.op === 2 && !options.holdReady) {
        const identifies = (this.ctx.storage.kv.get<number>('identifies') ?? 0) + 1;
        this.ctx.storage.kv.put('identifies', identifies);
        sessionId = `fake-session-${identifies}`;
        this.ctx.storage.kv.put(`session:${sessionId}`, true);
        server.send(
          JSON.stringify({
            op: 0,
            t: 'READY',
            s: 1,
            d: {
              session_id: sessionId,
              resume_gateway_url: 'wss://resume.discord.gg',
              user: { id: '100', username: 'wasabibot', global_name: null },
            },
          }),
        );
        server.send(JSON.stringify({ op: 11 }));
      }
      if (packet.op === 6) {
        sessionId = packet.d.session_id;
        if (this.ctx.storage.kv.get(`session:${sessionId}`)) {
          server.send(JSON.stringify({ op: 0, t: 'RESUMED', s: packet.d.seq + 1, d: {} }));
        } else {
          server.send(JSON.stringify({ op: 9, d: false }));
        }
      }
      if (packet.op === 1) server.send(JSON.stringify({ op: 11 }));
    });
    server.send(JSON.stringify({ op: 10, d: { heartbeat_interval: 45_000 } }));
    return new Response(null, { status: 101, webSocket: client });
  }
}

export default {
  fetch(request: Request, env: { DISCORD: DurableObjectNamespace<FakeDiscord> }) {
    return env.DISCORD.getByName('discord').fetch(request);
  },
};
