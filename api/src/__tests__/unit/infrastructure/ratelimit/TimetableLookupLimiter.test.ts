import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  TimetableLookupGuard,
  MemoryLookupCounter,
  BindingLookupCounter,
  TooManyRequestsError,
  clientKeyFromAddress,
  resolveClientKey,
  parseRateLimitMode,
  createTimetableLookupGuard,
  resetTimetableLookupLimiterState,
  PER_KEY_LIMIT_PER_MINUTE,
  GLOBAL_LIMIT_PER_MINUTE,
  GLOBAL_LIMIT_PER_DAY,
} from '@/infrastructure/ratelimit/TimetableLookupLimiter';
import type { LookupCounter, ClientKey, RateLimitMode } from '@/infrastructure/ratelimit/TimetableLookupLimiter';

const CLIENT: ClientKey = { source: 'ipv4', key: 'v4:203.0.113.7' };
const OTHER: ClientKey = { source: 'ipv4', key: 'v4:198.51.100.2' };

function counter(results: Array<boolean | Error>): LookupCounter & { hit: ReturnType<typeof vi.fn> } {
  const hit = vi.fn(async () => {
    const next = results.shift() ?? true;
    if (next instanceof Error) throw next;
    return next;
  });
  return { kind: 'memory', hit };
}

const guard = (
  mode: RateLimitMode,
  client: ClientKey = CLIENT,
  c: LookupCounter = counter([]),
  globalMode: RateLimitMode = 'off'
) => new TimetableLookupGuard(mode, globalMode, client, c);

describe('clientKeyFromAddress', () => {
  it('IPv4 はアドレスそのものをキーにする', () => {
    expect(clientKeyFromAddress('203.0.113.7')).toEqual({ source: 'ipv4', key: 'v4:203.0.113.7' });
  });

  it('IPv6 は /64 に丸める（省略形・大文字・先頭ゼロは同じキーになる）', () => {
    const expected = { source: 'ipv6', key: 'v6:2001:db8:1:2::/64' };
    expect(clientKeyFromAddress('2001:db8:1:2::1')).toEqual(expected);
    expect(clientKeyFromAddress('2001:0DB8:0001:0002:ffff:ffff:ffff:ffff')).toEqual(expected);
    expect(clientKeyFromAddress('2001:db8:1:2:0:0:0:c8')).toEqual(expected);
    expect(clientKeyFromAddress('2001:db8:1:2::1%eth0')).toEqual(expected);
    expect(clientKeyFromAddress('2001:db8:1:3::1').key).not.toBe(expected.key);
    expect(clientKeyFromAddress('2001:db8::1')).toEqual({ source: 'ipv6', key: 'v6:2001:db8:0:0::/64' });
    expect(clientKeyFromAddress('::1')).toEqual({ source: 'ipv6', key: 'v6:0:0:0:0::/64' });
  });

  it('IPv4 射影アドレスは IPv4 として扱う', () => {
    const expected = { source: 'ipv4', key: 'v4:203.0.113.7' };
    expect(clientKeyFromAddress('::ffff:203.0.113.7')).toEqual(expected);
    expect(clientKeyFromAddress('::ffff:cb00:7107')).toEqual(expected);
    expect(clientKeyFromAddress('0:0:0:0:0:ffff:203.0.113.7')).toEqual(expected);
  });

  it('Workers の送信元アドレス帯（2a06:98c0::/29）は1つのキーにまとめる', () => {
    const shared = { source: 'shared-cloudflare', key: 'shared:cloudflare' };
    expect(clientKeyFromAddress('2a06:98c0:3600::103')).toEqual(shared);
    expect(clientKeyFromAddress('2A06:98C7:1:2::5')).toEqual(shared);
    expect(clientKeyFromAddress('2a06:98c0:3600:0:0:0:0:103')).toEqual(shared);
    expect(clientKeyFromAddress('2a06:98c8::1').source).toBe('ipv6');
  });

  it('無い・読めないアドレスは1つのキーにまとめる', () => {
    const shared = { source: 'shared-unknown', key: 'shared:unknown' };
    for (const raw of [undefined, null, '', ' ', 'not-an-ip', '256.1.1.1', '1.2.3', '1::2::3', '12345::1', '1:2:3:4:5:6:7:8:9', '::ffff:1.2.3.999']) {
      expect(clientKeyFromAddress(raw)).toEqual(shared);
    }
  });

  it('resolveClientKey は CF-Connecting-IP を使う', () => {
    expect(resolveClientKey(new Headers({ 'CF-Connecting-IP': '203.0.113.7' }))).toEqual(CLIENT);
    expect(resolveClientKey(new Headers()).source).toBe('shared-unknown');
  });
});

describe('parseRateLimitMode', () => {
  it('既定と不正値は log（数えるだけ）', () => {
    expect(parseRateLimitMode(undefined)).toBe('log');
    expect(parseRateLimitMode('block')).toBe('log');
  });

  it('enforce と off を受け付ける', () => {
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

  it('D1への問い合わせ1件ごとに数える', async () => {
    const c = counter([]);
    const g = guard('log', CLIENT, c);
    await g.consume();
    await g.consume();
    await g.consume();
    expect(c.hit).toHaveBeenCalledTimes(3);
    expect(c.hit).toHaveBeenCalledWith('v4:203.0.113.7');
  });

  it('log では上限を超えても止めない', async () => {
    await expect(guard('log', CLIENT, counter([false])).consume()).resolves.toBeUndefined();
  });

  it('enforce では上限を超えたら TooManyRequestsError を投げる', async () => {
    await expect(guard('enforce', CLIENT, counter([false])).consume()).rejects.toBeInstanceOf(
      TooManyRequestsError
    );
  });

  it('enforce で上限を超えたキーは、窓の間は precheck で止める（ほかのキーは止めない）', async () => {
    await guard('enforce', CLIENT, counter([false])).consume().catch(() => {});
    await expect(guard('enforce').precheck()).rejects.toBeInstanceOf(TooManyRequestsError);
    await expect(guard('enforce', OTHER).precheck()).resolves.toBeUndefined();

    vi.advanceTimersByTime(60 * 1000);
    await expect(guard('enforce').precheck()).resolves.toBeUndefined();
  });

  it('log では precheck で止めない', async () => {
    await guard('log', CLIENT, counter([false])).consume();
    await expect(guard('log').precheck()).resolves.toBeUndefined();
  });

  it('まとめたキーも同じように数える', async () => {
    const c = counter([]);
    await guard('enforce', { source: 'shared-cloudflare', key: 'shared:cloudflare' }, c).consume();
    await guard('enforce', { source: 'shared-unknown', key: 'shared:unknown' }, c).consume();
    expect(c.hit.mock.calls).toEqual([['shared:cloudflare'], ['shared:unknown']]);
  });

  it('制限の仕組みが失敗したときは通す', async () => {
    await expect(guard('enforce', CLIENT, counter([new Error('x')])).consume()).resolves.toBeUndefined();
  });

  it('off では数えない', async () => {
    const c = counter([false]);
    await guard('off', CLIENT, c).consume();
    await guard('off', CLIENT, c).precheck();
    expect(c.hit).not.toHaveBeenCalled();
  });

  describe('全体の上限', () => {
    it('1分の上限を超えたら、利用者のキーに依らず止める（enforce）', async () => {
      for (let i = 0; i < GLOBAL_LIMIT_PER_MINUTE; i++) {
        await guard('off', { source: 'ipv4', key: `v4:10.0.0.${i % 250}` }, counter([]), 'enforce').consume();
      }
      await expect(guard('off', OTHER, counter([]), 'enforce').consume()).rejects.toBeInstanceOf(
        TooManyRequestsError
      );
      await expect(guard('off', OTHER, counter([]), 'enforce').precheck()).rejects.toBeInstanceOf(
        TooManyRequestsError
      );

      vi.advanceTimersByTime(60 * 1000);
      await expect(guard('off', OTHER, counter([]), 'enforce').consume()).resolves.toBeUndefined();
    });

    it('1日（UTC）の上限を超えたら止め、日付が替われば戻る', async () => {
      for (let i = 0; i < GLOBAL_LIMIT_PER_DAY; i++) {
        if (i > 0 && i % GLOBAL_LIMIT_PER_MINUTE === 0) vi.advanceTimersByTime(60 * 1000);
        await guard('off', CLIENT, counter([]), 'enforce').consume();
      }
      vi.advanceTimersByTime(60 * 1000);
      await expect(guard('off', CLIENT, counter([]), 'enforce').consume()).rejects.toBeInstanceOf(
        TooManyRequestsError
      );

      vi.setSystemTime(new Date('2027-01-01T00:00:00Z'));
      await expect(guard('off', CLIENT, counter([]), 'enforce').consume()).resolves.toBeUndefined();
    });

    it('log では上限を超えても止めない', async () => {
      for (let i = 0; i < GLOBAL_LIMIT_PER_MINUTE + 5; i++) {
        await expect(guard('off', CLIENT, counter([]), 'log').consume()).resolves.toBeUndefined();
      }
    });
  });

  it('集計を1分ごとに出し、キーの取れ方・上限を超えたキーの数・1分あたりの最大が分かる。キーは出さない', async () => {
    const log = vi.mocked(console.log);
    const g1 = guard('log', CLIENT, counter([true, false, false]), 'log');
    await g1.consume();
    await g1.consume();
    await g1.consume();
    await guard('log', OTHER, counter([false]), 'log').consume();
    await guard('log', { source: 'ipv6', key: 'v6:2001:db8:1:2::/64' }, counter([]), 'log').consume();
    await guard('log', { source: 'shared-cloudflare', key: 'shared:cloudflare' }, counter([]), 'log').consume();
    await guard('log', { source: 'shared-unknown', key: 'shared:unknown' }, counter([new Error('x')]), 'log').consume();
    expect(log).not.toHaveBeenCalled();

    vi.advanceTimersByTime(30 * 1000);
    await guard('log', CLIENT, counter([]), 'log').consume();
    vi.advanceTimersByTime(30 * 1000);
    await guard('log', CLIENT, counter([]), 'log').consume();

    expect(log).toHaveBeenCalledOnce();
    expect(log.mock.calls[0][0]).toMatchObject({
      mode: 'log',
      globalMode: 'log',
      counter: 'memory',
      windowSeconds: 60,
      requests: 6,
      lookups: 8,
      lookupsIpv4: 5,
      lookupsIpv6: 1,
      lookupsSharedCloudflare: 1,
      lookupsSharedUnknown: 1,
      distinctKeys: 5,
      topKeyPerMinute: 4,
      perKeyLimitPerMinute: PER_KEY_LIMIT_PER_MINUTE,
      overLimit: 3,
      overLimitKeys: 2,
      blocked: 0,
      globalTopPerMinute: 8,
      globalLookupsToday: 8,
      errors: 1,
    });
    const text = JSON.stringify(log.mock.calls);
    expect(text).not.toMatch(/203\.0\.113|198\.51\.100|2001:db8|shared:/);
  });

  it('検索がまばらで集計の窓が延びても、最大は1分の窓の件数で出す', async () => {
    const log = vi.mocked(console.log);
    for (let i = 0; i < 3; i++) await guard('log').consume();
    vi.advanceTimersByTime(10 * 60 * 1000);
    await guard('log').consume();
    expect(log.mock.calls[0][0]).toMatchObject({ windowSeconds: 600, lookups: 3, topKeyPerMinute: 3 });
  });

  it('enforce で止めた件数を blocked・blockedBeforeLookup に数える', async () => {
    const log = vi.mocked(console.log);
    await guard('enforce', CLIENT, counter([false])).consume().catch(() => {});
    await guard('enforce').precheck().catch(() => {});
    vi.advanceTimersByTime(60 * 1000);
    await guard('enforce', OTHER).consume();
    expect(log.mock.calls[0][0]).toMatchObject({ mode: 'enforce', overLimit: 1, blocked: 2, blockedBeforeLookup: 1 });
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

  it('既定の上限は PER_KEY_LIMIT_PER_MINUTE', async () => {
    const c = new MemoryLookupCounter();
    for (let i = 0; i < PER_KEY_LIMIT_PER_MINUTE; i++) {
      expect(await c.hit('a')).toBe(true);
    }
    expect(await c.hit('a')).toBe(false);
  });

  it('覚えるキーの数を超えた分は、まとめて数える', async () => {
    const c = new MemoryLookupCounter(2);
    for (let i = 0; i < 5000; i++) await c.hit(`k${i}`);
    expect(await c.hit('new1')).toBe(true);
    expect(await c.hit('new2')).toBe(true);
    expect(await c.hit('new3')).toBe(false);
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
    const g = createTimetableLookupGuard({ mode: 'enforce', binding: { limit } as RateLimit }, CLIENT);
    await expect(g.consume()).rejects.toBeInstanceOf(TooManyRequestsError);
    expect(limit).toHaveBeenCalledWith({ key: 'v4:203.0.113.7' });
  });

  it('counter=memory ならバインディングを使わない', async () => {
    const limit = vi.fn(async () => ({ success: false }));
    const g = createTimetableLookupGuard(
      { mode: 'enforce', counter: 'memory', binding: { limit } as RateLimit },
      CLIENT
    );
    await expect(g.consume()).resolves.toBeUndefined();
    expect(limit).not.toHaveBeenCalled();
  });

  it('BindingLookupCounter は結果の success を返す', async () => {
    const c = new BindingLookupCounter({ limit: async () => ({ success: true }) } as RateLimit);
    expect(await c.hit('k')).toBe(true);
    expect(c.kind).toBe('binding');
  });

  it('未設定なら利用者ごと・全体とも log として動く', async () => {
    const g = createTimetableLookupGuard({}, CLIENT);
    for (let i = 0; i <= Math.max(PER_KEY_LIMIT_PER_MINUTE, GLOBAL_LIMIT_PER_MINUTE); i++) {
      await expect(g.consume()).resolves.toBeUndefined();
    }
  });
});
