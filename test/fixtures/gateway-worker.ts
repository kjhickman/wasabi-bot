import worker, { DiscordGateway } from '../../src/index.ts';
import type { Env } from '../../src/env.ts';
import { gateway as gatewayStub } from '../../src/gateway/stub.ts';

export class TestGateway extends DiscordGateway {
  protected override readonly identifyCooldownMs = 1_000;
  protected override readonly retryBaseMs = 100;
  protected override readonly stagingTimeLimitMs = 1_500;

  crash(): void {
    this.ctx.abort('Test Gateway restart');
  }

  saveLifecycleWithoutStopAt(started: boolean): void {
    this.ctx.storage.kv.put('lifecycle', {
      started,
      session: null,
      retryAt: 0,
      failures: 0,
      identifyAfter: 0,
      error: null,
    });
  }

  storedLifecycle() {
    return this.ctx.storage.kv.get('lifecycle');
  }

  zombie(): void {
    this.connection!.close(3010);
  }

  alarmTime() {
    return this.ctx.storage.getAlarm();
  }

  fireAlarm() {
    return this.ctx.storage.setAlarm(Date.now());
  }

  async failAlarm() {
    await this.ctx.storage.deleteAlarm();
    this.ctx.storage.sql.exec('DROP TABLE seen');
    await this.alarm();
  }
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext) {
    const path = new URL(request.url).pathname;
    const gateway = gatewayStub(env) as unknown as DurableObjectStub<TestGateway>;
    if (path === '/_test/reconcile') {
      await worker.scheduled({} as ScheduledController, env);
      return new Response(null, { status: 204 });
    }
    if (path === '/_test/alarm') return Response.json(await gateway.alarmTime());
    if (path === '/_test/fire-alarm') {
      await gateway.fireAlarm();
      return new Response(null, { status: 204 });
    }
    if (path === '/_test/fail-alarm') {
      await gateway.failAlarm();
      return new Response(null, { status: 204 });
    }
    if (path === '/_test/lifecycle-without-stop-at') {
      const started = new URL(request.url).searchParams.get('started') === 'true';
      await gateway.saveLifecycleWithoutStopAt(started);
      return new Response(null, { status: 204 });
    }
    if (path === '/_test/stored-lifecycle') return Response.json(await gateway.storedLifecycle());
    if (path === '/_test/zombie') {
      await gateway.zombie();
      return new Response(null, { status: 204 });
    }
    if (path === '/_test/crash') {
      try {
        await gateway.crash();
      } catch {
        return new Response(null, { status: 204 });
      }
    }
    return worker.fetch(request, env, ctx);
  },
};
