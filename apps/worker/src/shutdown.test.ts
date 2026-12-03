import { describe, expect, it } from 'vitest';
import { createShutdown } from './shutdown';

const recordClose = (order: string[], name: string) => () => {
  order.push(name);
  return Promise.resolve();
};

describe('createShutdown (NFR-014)', () => {
  it('closes in reverse registration order and only once', async () => {
    const order: string[] = [];
    const s = createShutdown(1_000);
    s.register({ name: 'db', close: recordClose(order, 'db') });
    s.register({ name: 'queues', close: recordClose(order, 'queues') });
    const [a, b] = await Promise.all([s.shutdown(), s.shutdown()]);
    expect(order).toEqual(['queues', 'db']);
    expect(a).toBe(b);
    expect(a.closed).toEqual(['queues', 'db']);
  });

  it('continues after a failing closer and reports it', async () => {
    const s = createShutdown(1_000);
    s.register({ name: 'ok', close: () => Promise.resolve() });
    s.register({ name: 'bad', close: () => Promise.reject(new Error('x')) });
    const r = await s.shutdown();
    expect(r.failed).toEqual(['bad']);
    expect(r.closed).toEqual(['ok']);
  });

  it('times out instead of hanging forever', async () => {
    const s = createShutdown(50);
    s.register({ name: 'stuck', close: () => new Promise<void>(() => undefined) });
    const r = await s.shutdown();
    expect(r.timedOut).toBe(true);
  });
});
