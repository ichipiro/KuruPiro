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
  PER_PREFIX_LIMIT_PER_MINUTE,
  KV_PER_KEY_LIMIT_PER_MINUTE,
  KV_PER_PREFIX_LIMIT_PER_MINUTE,
  ISOLATE_LIMIT_PER_MINUTE,
  ISOLATE_LIMIT_PER_DAY,
  ISOLATE_KV_LIMIT_PER_MINUTE,
  DUPLICATE_PER_KEY_LIMIT_PER_MINUTE,
  KV_DUPLICATE_PER_KEY_LIMIT_PER_MINUTE,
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
  isolateMode: RateLimitMode = 'off'
) => new TimetableLookupGuard(mode, isolateMode, client, c);

describe('clientKeyFromAddress', () => {
  it('IPv4 はアドレスそのものをキーにする', () => {
    expect(clientKeyFromAddress('203.0.113.7')).toEqual({ source: 'ipv4', key: 'v4:203.0.113.7' });
  });

  it('IPv6 は /64 に丸め、/48 のキーも持つ（省略形・大文字・先頭ゼロは同じキーになる）', () => {
    const expected = { source: 'ipv6', key: 'v6:2001:db8:1:2::/64', prefixKey: 'v6:2001:db8:1::/48' };
    expect(clientKeyFromAddress('2001:db8:1:2::1')).toEqual(expected);
    expect(clientKeyFromAddress('2001:0DB8:0001:0002:ffff:ffff:ffff:ffff')).toEqual(expected);
    expect(clientKeyFromAddress('2001:db8:1:2:0:0:0:c8')).toEqual(expected);
    expect(clientKeyFromAddress('2001:db8:1:2::1%eth0')).toEqual(expected);
    expect(clientKeyFromAddress('2001:db8:1:3::1').key).not.toBe(expected.key);
    expect(clientKeyFromAddress('2001:db8:1:3::1').prefixKey).toBe(expected.prefixKey);
    expect(clientKeyFromAddress('2001:db8:2:2::1').prefixKey).not.toBe(expected.prefixKey);
    expect(clientKeyFromAddress('2001:db8::1')).toEqual({
      source: 'ipv6',
      key: 'v6:2001:db8:0:0::/64',
      prefixKey: 'v6:2001:db8:0::/48',
    });
    expect(clientKeyFromAddress('::1')).toEqual({ source: 'ipv6', key: 'v6:0:0:0:0::/64', prefixKey: 'v6:0:0:0::/48' });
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

  describe('isolate ごとのD1の上限', () => {
    it('1分の上限を超えたら、利用者のキーに依らずD1への問い合わせを止める（enforce）。KVを読む前には止めない', async () => {
      for (let i = 0; i < ISOLATE_LIMIT_PER_MINUTE; i++) {
        await guard('off', { source: 'ipv4', key: `v4:10.0.0.${i % 250}` }, counter([]), 'enforce').consume();
      }
      await expect(guard('off', OTHER, counter([]), 'enforce').consume()).rejects.toBeInstanceOf(
        TooManyRequestsError
      );
      await expect(guard('off', OTHER, counter([]), 'enforce').precheck()).resolves.toBeUndefined();
      await expect(guard('off', OTHER, counter([]), 'enforce').consumeCacheRead()).resolves.toBeUndefined();

      vi.advanceTimersByTime(60 * 1000);
      await expect(guard('off', OTHER, counter([]), 'enforce').consume()).resolves.toBeUndefined();
    });

    it('1日（UTC）の上限を超えたら止め、日付が替われば戻る', async () => {
      for (let i = 0; i < ISOLATE_LIMIT_PER_DAY; i++) {
        if (i > 0 && i % ISOLATE_LIMIT_PER_MINUTE === 0) vi.advanceTimersByTime(60 * 1000);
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
      for (let i = 0; i < ISOLATE_LIMIT_PER_MINUTE + 5; i++) {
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
      isolateMode: 'log',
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
      isolateTopPerMinute: 8,
      isolateLookupsToday: 8,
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

describe('TimetableLookupGuard: IPv6 /48 とKVの読み取り', () => {
  const v6 = (third: number, fourth: number): ClientKey =>
    clientKeyFromAddress(`2001:db8:${third.toString(16)}:${fourth.toString(16)}::1`);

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

  it('同じ /48 の別々の /64 からのD1への問い合わせは、/48 の上限で止める（enforce）', async () => {
    for (let i = 0; i < PER_PREFIX_LIMIT_PER_MINUTE; i++) {
      await guard('enforce', v6(1, i + 1), new MemoryLookupCounter()).consume();
    }
    await expect(
      guard('enforce', v6(1, 0xffff), new MemoryLookupCounter()).consume()
    ).rejects.toBeInstanceOf(TooManyRequestsError);
    // 別の /48 は止めない
    await expect(guard('enforce', v6(2, 1), new MemoryLookupCounter()).consume()).resolves.toBeUndefined();

    vi.advanceTimersByTime(60 * 1000);
    await expect(guard('enforce', v6(1, 0xffff), new MemoryLookupCounter()).consume()).resolves.toBeUndefined();
  });

  it('/48 の上限を超えても、同じ /48 の /64 をKVを読む前に止めたままにはしない', async () => {
    for (let i = 0; i < PER_PREFIX_LIMIT_PER_MINUTE + 5; i++) {
      await guard('enforce', v6(1, i + 1), new MemoryLookupCounter()).consume().catch(() => {});
    }
    await expect(guard('enforce', v6(1, 1)).precheck()).resolves.toBeUndefined();
    await expect(guard('enforce', v6(1, 1)).consumeCacheRead()).resolves.toBeUndefined();
  });

  it('覚えるキーの数を超えた後に来た利用者は、enforce でも止めず、止めたままにもしない', async () => {
    for (let i = 0; i < 5000; i++) {
      await guard('enforce', { source: 'ipv4', key: `v4:k${i}` }, new MemoryLookupCounter()).consume();
    }
    for (let i = 0; i < PER_KEY_LIMIT_PER_MINUTE + 5; i++) {
      await expect(
        guard('enforce', { source: 'ipv4', key: `v4:late${i}` }, new MemoryLookupCounter()).consume()
      ).resolves.toBeUndefined();
    }
    await expect(guard('enforce', OTHER, new MemoryLookupCounter()).consume()).resolves.toBeUndefined();
    await expect(guard('enforce', OTHER).consumeCacheRead()).resolves.toBeUndefined();
  });

  it('KVを読む検索をキーごとに数え、上限を超えたら止める（enforce）。D1の件数には入れない', async () => {
    const c = counter([]);
    for (let i = 0; i < KV_PER_KEY_LIMIT_PER_MINUTE; i++) {
      await guard('enforce', CLIENT, c).consumeCacheRead();
    }
    expect(c.hit).not.toHaveBeenCalled();
    await expect(guard('enforce', CLIENT, c).consumeCacheRead()).rejects.toBeInstanceOf(TooManyRequestsError);
    await expect(guard('enforce', OTHER, c).consumeCacheRead()).resolves.toBeUndefined();
    // KVの上限を超えても、D1のキーごとの上限で止めたままにはしない
    await expect(guard('enforce', CLIENT, c).precheck()).resolves.toBeUndefined();

    vi.advanceTimersByTime(60 * 1000);
    await expect(guard('enforce', CLIENT, c).consumeCacheRead()).resolves.toBeUndefined();
  });

  it('KVを読む検索も、同じ /48 の別々の /64 は /48 の上限で止める（enforce）', async () => {
    for (let i = 0; i < KV_PER_PREFIX_LIMIT_PER_MINUTE; i++) {
      await guard('enforce', v6(1, i + 1)).consumeCacheRead();
    }
    await expect(guard('enforce', v6(1, 0xffff)).consumeCacheRead()).rejects.toBeInstanceOf(TooManyRequestsError);
    await expect(guard('enforce', v6(2, 1)).consumeCacheRead()).resolves.toBeUndefined();
  });

  it('KVを読む検索の isolate ごとの件数は、enforce でも記録するだけで止めない', async () => {
    const log = vi.mocked(console.log);
    for (let i = 0; i < ISOLATE_KV_LIMIT_PER_MINUTE + 5; i++) {
      await expect(
        guard('off', { source: 'ipv4', key: `v4:10.0.${i >> 8}.${i & 0xff}` }, counter([]), 'enforce').consumeCacheRead()
      ).resolves.toBeUndefined();
    }
    vi.advanceTimersByTime(60 * 1000);
    await guard('off', OTHER, counter([]), 'enforce').consume();
    expect(log.mock.calls[0][0]).toMatchObject({
      isolateKvTopPerMinute: ISOLATE_KV_LIMIT_PER_MINUTE + 5,
      isolateKvOverLimit: 5,
      isolateBlocked: 0,
    });
  });

  it('log では KV・/48 の上限を超えても止めない', async () => {
    for (let i = 0; i < Math.max(KV_PER_PREFIX_LIMIT_PER_MINUTE, ISOLATE_KV_LIMIT_PER_MINUTE) + 5; i++) {
      await expect(guard('log', v6(1, (i % 200) + 1), counter([]), 'log').consumeCacheRead()).resolves.toBeUndefined();
    }
    for (let i = 0; i < PER_PREFIX_LIMIT_PER_MINUTE + 5; i++) {
      await expect(guard('log', v6(3, i + 1), new MemoryLookupCounter(), 'off').consume()).resolves.toBeUndefined();
    }
  });

  it('集計に、KVを読んだ検索のキーの種類ごとの件数と、各上限を超えた件数を出す。キーは出さない', async () => {
    const log = vi.mocked(console.log);
    await guard('log', CLIENT, counter([]), 'log').consumeCacheRead();
    await guard('log', CLIENT, counter([]), 'log').consumeCacheRead();
    await guard('log', v6(1, 1), counter([]), 'log').consumeCacheRead();
    await guard('log', { source: 'shared-cloudflare', key: 'shared:cloudflare' }, counter([]), 'log').consumeCacheRead();
    await guard('log', { source: 'shared-unknown', key: 'shared:unknown' }, counter([]), 'log').consumeCacheRead();
    const g = guard('log', v6(1, 1), new MemoryLookupCounter(), 'log');
    await g.consumeCacheRead();
    await g.consume();
    vi.advanceTimersByTime(60 * 1000);
    await guard('log', OTHER, counter([]), 'log').consume();

    expect(log).toHaveBeenCalledOnce();
    expect(log.mock.calls[0][0]).toMatchObject({
      isolateMode: 'log',
      requests: 6,
      kvLookups: 6,
      kvLookupsIpv4: 2,
      kvLookupsIpv6: 2,
      kvLookupsSharedCloudflare: 1,
      kvLookupsSharedUnknown: 1,
      lookups: 1,
      lookupsIpv6: 1,
      kvOverLimit: 0,
      kvPrefixOverLimit: 0,
      prefixOverLimit: 0,
      untrackedLookups: 0,
      isolateKvTopPerMinute: 6,
      isolateKvOverLimit: 0,
    });
    expect(JSON.stringify(log.mock.calls)).not.toMatch(/203\.0\.113|198\.51\.100|2001:db8|shared:/);
  });

  it('集計に、上限を超えた件数と覚えきれなかった件数を出す', async () => {
    const log = vi.mocked(console.log);
    for (let i = 0; i < KV_PER_KEY_LIMIT_PER_MINUTE + 2; i++) {
      await guard('log', CLIENT, counter([]), 'log').consumeCacheRead();
    }
    for (let i = 0; i < PER_PREFIX_LIMIT_PER_MINUTE + 3; i++) {
      await guard('log', v6(1, i + 1), new MemoryLookupCounter(), 'off').consume();
    }
    for (let i = 0; i < 5000; i++) {
      await guard('log', { source: 'ipv4', key: `v4:k${i}` }, new MemoryLookupCounter(), 'off').consume();
    }
    vi.advanceTimersByTime(60 * 1000);
    await guard('log', OTHER, counter([]), 'log').consume();
    expect(log.mock.calls[0][0]).toMatchObject({
      kvOverLimit: 2,
      prefixOverLimit: 3,
      untrackedLookups: PER_PREFIX_LIMIT_PER_MINUTE + 3,
      isolateKvOverLimit: 0,
    });
  });
});

describe('TimetableLookupGuard: 同じキー×同じ組の重複', () => {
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

  it('KVを読む検索: 同じ組の2件目以降はキーごとの上限に入れず、重複の上限で止める。キーは止めたままにしない', async () => {
    const g = () => guard('enforce', CLIENT, new MemoryLookupCounter());
    for (let i = 0; i < KV_DUPLICATE_PER_KEY_LIMIT_PER_MINUTE + 1; i++) {
      await g().consumeCacheRead('pair-a');
    }
    await expect(g().consumeCacheRead('pair-a')).rejects.toBeInstanceOf(TooManyRequestsError);
    // 別の組・ほかのキーは止めない
    await expect(g().consumeCacheRead('pair-b')).resolves.toBeUndefined();
    await expect(guard('enforce', OTHER).consumeCacheRead('pair-a')).resolves.toBeUndefined();
    await expect(g().precheck()).resolves.toBeUndefined();

    vi.advanceTimersByTime(60 * 1000);
    await expect(g().consumeCacheRead('pair-a')).resolves.toBeUndefined();
  });

  it('D1への問い合わせ: 同じ組の2件目以降はキーごとの上限に入れず、重複の上限で止める。キーは止めたままにしない', async () => {
    const g = () => guard('enforce', CLIENT, new MemoryLookupCounter());
    for (let i = 0; i < DUPLICATE_PER_KEY_LIMIT_PER_MINUTE + 1; i++) {
      await g().consume('pair-a');
    }
    await expect(g().consume('pair-a')).rejects.toBeInstanceOf(TooManyRequestsError);
    await expect(g().precheck()).resolves.toBeUndefined();
    await expect(g().consume('pair-b')).resolves.toBeUndefined();
  });

  it('上限で止めた組は重複として扱わず、次も通常の上限で数える', async () => {
    for (let i = 0; i < KV_PER_KEY_LIMIT_PER_MINUTE; i++) {
      await guard('enforce').consumeCacheRead(`pair-${i}`);
    }
    await expect(guard('enforce').consumeCacheRead('pair-x')).rejects.toBeInstanceOf(TooManyRequestsError);
    await expect(guard('enforce').consumeCacheRead('pair-x')).rejects.toBeInstanceOf(TooManyRequestsError);
  });

  it('D1への問い合わせの重複は、isolate ごとの上限に入れない', async () => {
    for (let i = 0; i < ISOLATE_LIMIT_PER_MINUTE + 10; i++) {
      await expect(guard('off', CLIENT, counter([]), 'enforce').consume('pair-a')).resolves.toBeUndefined();
    }
  });

  it('組を渡さない問い合わせは、毎回通常の上限で数える', async () => {
    for (let i = 0; i < PER_KEY_LIMIT_PER_MINUTE; i++) {
      await guard('enforce', CLIENT, new MemoryLookupCounter()).consume();
    }
    await expect(guard('enforce', CLIENT, new MemoryLookupCounter()).consume()).rejects.toBeInstanceOf(
      TooManyRequestsError
    );
  });

  it('集計に、KVのキーごとの最大と、重複の件数・重複の上限を超えた件数を出す', async () => {
    const log = vi.mocked(console.log);
    await guard('log').consumeCacheRead('pair-a');
    await guard('log').consumeCacheRead('pair-b');
    for (let i = 0; i < KV_DUPLICATE_PER_KEY_LIMIT_PER_MINUTE + 3; i++) {
      await guard('log').consumeCacheRead('pair-a');
    }
    for (let i = 0; i < DUPLICATE_PER_KEY_LIMIT_PER_MINUTE + 2; i++) {
      await guard('log', CLIENT, new MemoryLookupCounter()).consume('pair-a');
    }
    vi.advanceTimersByTime(60 * 1000);
    await guard('log', OTHER).consume();
    expect(log.mock.calls[0][0]).toMatchObject({
      kvLookups: KV_DUPLICATE_PER_KEY_LIMIT_PER_MINUTE + 5,
      kvTopKeyPerMinute: 2,
      kvDuplicates: KV_DUPLICATE_PER_KEY_LIMIT_PER_MINUTE + 3,
      kvDuplicateOverLimit: 3,
      lookups: DUPLICATE_PER_KEY_LIMIT_PER_MINUTE + 2,
      topKeyPerMinute: 1,
      duplicateLookups: DUPLICATE_PER_KEY_LIMIT_PER_MINUTE + 1,
      duplicateOverLimit: 1,
      overLimit: 0,
    });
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

  it('覚えるキーの数を超えて新しく来たキーは、ほかのキーとまとめて止めない', async () => {
    const c = new MemoryLookupCounter(2);
    for (let i = 0; i < 5000; i++) await c.hit(`k${i}`);
    for (let i = 0; i < 10; i++) {
      expect(await c.hit(`new${i}`)).toBe(true);
    }
    // 覚えているキーは引き続き数える
    expect(await c.hit('k0')).toBe(true);
    expect(await c.hit('k0')).toBe(false);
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

  it('未設定なら利用者ごと・isolate ごとも log として動く', async () => {
    const g = createTimetableLookupGuard({}, CLIENT);
    for (let i = 0; i <= Math.max(PER_KEY_LIMIT_PER_MINUTE, ISOLATE_LIMIT_PER_MINUTE); i++) {
      await expect(g.consume()).resolves.toBeUndefined();
    }
    for (let i = 0; i <= Math.max(KV_PER_KEY_LIMIT_PER_MINUTE, ISOLATE_KV_LIMIT_PER_MINUTE); i++) {
      await expect(g.consumeCacheRead()).resolves.toBeUndefined();
    }
  });

  it('isolate の上限は isolateMode で切り替える', async () => {
    for (let i = 0; i < ISOLATE_LIMIT_PER_MINUTE; i++) {
      await createTimetableLookupGuard({ mode: 'off', isolateMode: 'enforce' }, CLIENT).consume();
    }
    await expect(
      createTimetableLookupGuard({ mode: 'off', isolateMode: 'enforce' }, CLIENT).consume()
    ).rejects.toBeInstanceOf(TooManyRequestsError);
  });
});
