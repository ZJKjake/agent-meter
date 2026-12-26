import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';

const fake = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock('node:https', () => ({ request: fake.request }));
import { CursorPersonalUsageCollector } from '../src/infrastructure/collectors/cursorPersonalUsageCollector';

let request: EventEmitter & { end: ReturnType<typeof vi.fn>; destroy: ReturnType<typeof vi.fn> };
let response: EventEmitter & { statusCode: number };
let deliver: (response: unknown) => void;
const collector = () => new CursorPersonalUsageCollector({ isEnabled: () => true,
  isCursorInstalled: () => true, readToken: async () => ({ kind: 'found', token: 'synthetic-test-token' }) });
const settle = async () => { for (let i = 0; i < 5; i++) { await Promise.resolve(); } };
beforeEach(() => {
  vi.useFakeTimers(); vi.clearAllMocks();
  request = Object.assign(new EventEmitter(), { end: vi.fn(), destroy: vi.fn() });
  request.destroy.mockImplementation((error) => { request.emit('error', error); });
  response = Object.assign(new EventEmitter(), { statusCode: 200 });
  fake.request.mockImplementation((_url, _options, callback) => { deliver = callback; return request; });
});
afterEach(() => vi.useRealTimers());

describe('Cursor network failure isolation', () => {
  it('expires a request that never finishes DNS or connects, then allows another refresh', async () => {
    const c = collector(); const pending = c.collect(); await settle();
    await vi.advanceTimersByTimeAsync(8000);
    expect(await pending).toMatchObject({ state: 'unavailable', records: [] });
    expect(request.destroy).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
    const retried = c.collect(); await settle(); deliver(response);
    response.emit('data', Buffer.from(JSON.stringify({ enabled: true, planUsage: { apiPercentUsed: 12 } })));
    response.emit('end');
    expect(await retried).toMatchObject({ state: 'available', records: [{ used: 12 }] });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not let a partial response keep extending the request lifetime', async () => {
    const pending = collector().collect(); await settle(); deliver(response);
    for (let i = 0; i < 8; i++) { response.emit('data', Buffer.from(' ')); await vi.advanceTimersByTimeAsync(1000); }
    expect(await pending).toMatchObject({ state: 'unavailable' });
    expect(request.destroy).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['error', 'aborted'])('handles a response %s without an uncaught host exception', async (event) => {
    const pending = collector().collect(); await settle(); deliver(response);
    expect(() => response.emit(event, new Error('synthetic connection reset'))).not.toThrow();
    expect(await pending).toMatchObject({ state: 'unavailable', records: [] });
    expect(vi.getTimerCount()).toBe(0);
  });
});

it('cancels the request signal and discards a late successful response after opt-out', async () => {
  const c = collector();
  const pending = c.collect();
  await settle();
  const signal = fake.request.mock.calls[0][1].signal;
  expect(signal.aborted).toBe(false);
  c.cancel();
  expect(signal.aborted).toBe(true);
  deliver(response);
  response.emit('data', Buffer.from(JSON.stringify({ enabled: true, planUsage: { apiPercentUsed: 73 } })));
  response.emit('end');
  expect(await pending).toMatchObject({ state: 'setup-required', records: [] });
  expect(vi.getTimerCount()).toBe(0);
});
