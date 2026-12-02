import { DurableObject } from 'cloudflare:workers';
import worker, { DiscordGateway } from '../../src/index.ts';
import type { Env } from '../../src/env.ts';
import { gateway as gatewayStub } from '../../src/gateway/stub.ts';

export class FakeRadio extends DurableObject {}

export class TestGateway extends DiscordGateway {
  crash(): void {
    this.ctx.abort('Test Gateway restart');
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
