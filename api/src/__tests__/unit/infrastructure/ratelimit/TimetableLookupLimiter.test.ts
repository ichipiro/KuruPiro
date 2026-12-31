import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  TimetableLookupGuard,
  MemoryLookupCounter,
  BindingLookupCounter,
  TooManyRequestsError,
  resolveClientKey,
  parseRateLimitMode,
  createTimetableLookupGuard,
  resetTimetableLookupLimiterState,
  MEMORY_LIMIT_PER_WINDOW,
} from '@/infrastructure/ratelimit/TimetableLookupLimiter';
import type { LookupCounter, ClientKey } from '@/infrastructure/ratelimit/TimetableLookupLimiter';

const CLIENT: ClientKey = { source: 'client', key: '203.0.113.7' };

function counter(results: Array<boolean | Error>): LookupCounter & { hit: ReturnType<typeof vi.fn> } {
  const hit = vi.fn(async () => {
    const next = results.shift() ?? true;
    if (next instanceof Error) throw next;
    return next;
  });
  return { kind: 'memory', hit };
}

describe('resolveClientKey', () => {
  it('CF-Connecting-IP から利用者のキーを取る', () => {
    expect(resolveClientKey(new Headers({ 'CF-Connecting-IP': '203.0.113.7' }))).toEqual(CLIENT);
    expect(resolveClientKey(new Headers({ 'CF-Connecting-IP': '2001:db8::1' }))).toEqual({
      source: 'client',
      key: '2001:db8::1',
    });
  });

  it('ヘッダが無いときは区別できない扱いにする', () => {
    expect(resolveClientKey(new Headers())).toEqual({ source: 'missing' });
    expect(resolveClientKey(new Headers({ 'CF-Connecting-IP': ' ' }))).toEqual({ source: 'missing' });
  });

  it('Workers の送信元アドレス帯（2a06:98c0::/29）は利用者の区別に使わない', () => {
    expect(resolveClientKey(new Headers({ 'CF-Connecting-IP': '2a06:98c0:3600::103' }))).toEqual({
      source: 'cloudflare',
    });
    expect(resolveClientKey(new Headers({ 'CF-Connecting-IP': '2A06:98C7::1' }))).toEqual({
      source: 'cloudflare',
    });
    expect(resolveClientKey(new Headers({ 'CF-Connecting-IP': '2a06:98c8::1' })).source).toBe('client');
  });
});

describe('parseRateLimitMode', () => {
  it('既定と不正値は log（数えるだけ）', () => {
    expect(parseRateLimitMode(undefined)).toBe('log');
    expect(parseRateLimitMode('')).toBe('log');
    expect(parseRateLimitMode('block')).toBe('log');
    expect(parseRateLimitMode('log')).toBe('log');
  });

  it('enforce と off を受け付ける', () => {
    expect(parseRateLimitMode('enforce')).toBe('enforce');
    expect(parseRateLimitMode(' ENFORCE ')).toBe('enforce');
    expect(parseRateLimitMode('off')).toBe('off');
  });
});

describe('TimetableLookupGuard', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-31T00:00:00Z'));
    resetTimetableLookupLimiterState();
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('log では上限を超えても止めない', async () => {
    const c = counter([false]);
    await expect(new TimetableLookupGuard('log', CLIENT, c).check()).resolves.toBeUndefined();
    expect(c.hit).toHaveBeenCalledWith('203.0.113.7');
  });

  it('enforce では上限を超えたら TooManyRequestsError を投げる', async () => {
    const c = counter([false]);
    await expect(new TimetableLookupGuard('enforce', CLIENT, c).check()).rejects.toBeInstanceOf(
      TooManyRequestsError
    );
  });

  it('enforce でも上限内なら通す', async () => {
    const c = counter([true]);
    await expect(new TimetableLookupGuard('enforce', CLIENT, c).check()).resolves.toBeUndefined();
  });

  it('1リクエストで何度呼んでも数えるのは1回で、結果も同じ', async () => {
    const c = counter([false, true]);
    const guard = new TimetableLookupGuard('enforce', CLIENT, c);
    await expect(guard.check()).rejects.toBeInstanceOf(TooManyRequestsError);
    await expect(guard.check()).rejects.toBeInstanceOf(TooManyRequestsError);
    expect(c.hit).toHaveBeenCalledOnce();
  });

  it('利用者を区別できないときは数えずに通す', async () => {
    const c = counter([false]);
    await new TimetableLookupGuard('enforce', { source: 'missing' }, c).check();
    await new TimetableLookupGuard('enforce', { source: 'cloudflare' }, c).check();
    expect(c.hit).not.toHaveBeenCalled();
  });

  it('制限の仕組みが失敗したときは通す', async () => {
    const c = counter([new Error('binding unavailable')]);
    await expect(new TimetableLookupGuard('enforce', CLIENT, c).check()).resolves.toBeUndefined();
  });

  it('off では数えない', async () => {
    const c = counter([false]);
    await new TimetableLookupGuard('off', CLIENT, c).check();
    expect(c.hit).not.toHaveBeenCalled();
  });

  it('集計を1分ごとに出し、止めていた件数とキーの取れ方が分かる。アドレスは出さない', async () => {
    const log = vi.mocked(console.log);
    await new TimetableLookupGuard('log', CLIENT, counter([true])).check();
    await new TimetableLookupGuard('log', CLIENT, counter([false])).check();
    await new TimetableLookupGuard('log', { source: 'client', key: '198.51.100.2' }, counter([true])).check();
    await new TimetableLookupGuard('log', { source: 'missing' }, counter([])).check();
    await new TimetableLookupGuard('log', { source: 'cloudflare' }, counter([])).check();
    await new TimetableLookupGuard('log', CLIENT, counter([new Error('x')])).check();
    expect(log).not.toHaveBeenCalled();

    vi.advanceTimersByTime(60 * 1000);
    await new TimetableLookupGuard('log', CLIENT, counter([true])).check();

    expect(log).toHaveBeenCalledOnce();
    const entry = log.mock.calls[0][0] as Record<string, unknown>;
    expect(entry).toMatchObject({
      mode: 'log',
      counter: 'memory',
      windowSeconds: 60,
      checked: 6,
      keyed: 4,
      unkeyedMissing: 1,
      unkeyedCloudflare: 1,
      distinctKeys: 2,
      topKeyRequests: 3,
      overLimit: 1,
      blocked: 0,
      errors: 1,
    });
    const text = JSON.stringify(log.mock.calls);
    expect(text).not.toContain('203.0.113');
    expect(text).not.toContain('198.51.100');
  });

  it('enforce で止めた件数を blocked に数える', async () => {
    const log = vi.mocked(console.log);
    await new TimetableLookupGuard('enforce', CLIENT, counter([false])).check().catch(() => {});
    vi.advanceTimersByTime(60 * 1000);
    await new TimetableLookupGuard('enforce', CLIENT, counter([true])).check();
    expect(log.mock.calls[0][0]).toMatchObject({ mode: 'enforce', overLimit: 1, blocked: 1 });
  });
});

describe('MemoryLookupCounter', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-31T00:00:00Z'));
    resetTimetableLookupLimiterState();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('1分の窓でキーごとに上限まで通し、窓が替われば数え直す', async () => {
    const c = new MemoryLookupCounter(2);
    expect(await c.hit('a')).toBe(true);
    expect(await c.hit('a')).toBe(true);
    expect(await c.hit('a')).toBe(false);
    expect(await c.hit('b')).toBe(true);

    vi.advanceTimersByTime(60 * 1000);
    expect(await c.hit('a')).toBe(true);
  });

  it('既定の上限は1分あたり30回', async () => {
    const c = new MemoryLookupCounter();
    for (let i = 0; i < MEMORY_LIMIT_PER_WINDOW; i++) {
      expect(await c.hit('a')).toBe(true);
    }
    expect(await c.hit('a')).toBe(false);
  });
});

describe('createTimetableLookupGuard', () => {
  beforeEach(() => {
    resetTimetableLookupLimiterState();
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('バインディングがあればそれで数える', async () => {
    const limit = vi.fn(async () => ({ success: false }));
    const guard = createTimetableLookupGuard('enforce', { limit } as RateLimit, CLIENT);
    await expect(guard.check()).rejects.toBeInstanceOf(TooManyRequestsError);
    expect(limit).toHaveBeenCalledWith({ key: '203.0.113.7' });
  });

  it('BindingLookupCounter は結果の success を返す', async () => {
    const c = new BindingLookupCounter({ limit: async () => ({ success: true }) } as RateLimit);
    expect(await c.hit('k')).toBe(true);
    expect(c.kind).toBe('binding');
  });

  it('未設定なら log として動く', async () => {
    const guard = createTimetableLookupGuard(undefined, undefined, CLIENT);
    for (let i = 0; i <= MEMORY_LIMIT_PER_WINDOW; i++) {
      await expect(guard.check()).resolves.toBeUndefined();
    }
  });
});
