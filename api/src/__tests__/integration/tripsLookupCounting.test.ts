import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import worker from '@/index';
import { clearTimetableMemoryCache } from '@/infrastructure/persistence/queries/CachedFindTripsQuery';
import { FindTripsQuery } from '@/infrastructure/persistence/queries/FindTripsQuery';
import { clearKnownStopIdsCache } from '@/infrastructure/persistence/queries/KnownStopIds';
import { clearStopSequenceMemoryCache } from '@/infrastructure/persistence/repositories/CachedStopTimeRepository';
import { DrizzleStopTimeRepository } from '@/infrastructure/persistence/repositories/DrizzleStopTimeRepository';
import {
  resetTimetableLookupLimiterState,
  PER_KEY_LIMIT_PER_MINUTE,
  PER_PREFIX_LIMIT_PER_MINUTE,
  KV_PER_KEY_LIMIT_PER_MINUTE,
  ISOLATE_LIMIT_PER_MINUTE,
  ISOLATE_KV_LIMIT_PER_MINUTE,
  DUPLICATE_PER_KEY_LIMIT_PER_MINUTE,
  KV_DUPLICATE_PER_KEY_LIMIT_PER_MINUTE,
} from '@/infrastructure/ratelimit/TimetableLookupLimiter';
import { ServiceFactory } from '@/infrastructure/di/ServiceFactory';
import type { Env } from '@/types';

/**
 * キャッシュ外検索の数え方を、Workerエントリ(index.ts)と既定のメモリのカウンタで確かめる
 */
describe('キャッシュ外検索の数え方（Workerエントリ・メモリのカウンタ）', () => {
  const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext;
  let kvGet: ReturnType<typeof vi.fn>;
  let d1Lookups: ReturnType<typeof vi.fn>;
  let sequenceLookups: ReturnType<typeof vi.fn>;
  let seq = 0;

  const makeEnv = (overrides: Partial<Record<keyof Env, string>> = {}) =>
    ({
      GTFS_STATIC_URL: 'https://example.com/static',
      GTFS_REALTIME_URL: 'https://example.com/realtime',
      DB: {} as D1Database,
      GTFS_CACHE: { get: kvGet, put: vi.fn(async () => {}) } as unknown as KVNamespace,
      CACHE_WRITE_DISABLED: 'true',
      ...overrides,
    }) as unknown as Env;

  /** 毎回キャッシュに無い4クエリ×4目的地（16組）のバッチ */
  const freshBatch = (env: Env, ip: string, queries = 4, destinations = 4) => {
    seq += 1;
    const body = JSON.stringify(
      Array.from({ length: queries }, (_, q) => ({
        origin: `${10000 + q}_${seq}`,
        destination: Array.from({ length: destinations }, (_, d) => `${20000 + d}_${seq}`).join(','),
      }))
    );
    return worker.fetch!(
      new Request('http://localhost/api/trips/batch', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'CF-Connecting-IP': ip },
        body,
      }) as never,
      env,
      ctx
    );
  };

  /** トップページと同じ組の GET */
  const webDefault = (env: Env, ip: string) =>
    worker.fetch!(
      new Request('http://localhost/api/trips?origin=22030_2,24140_1&destination=51240_', {
        headers: { 'CF-Connecting-IP': ip },
      }) as never,
      env,
      ctx
    );

  const cachedTrips = [
    {
      tripId: 'trip1',
      arrivalTime: '23:59:00',
      stopSequence: 5,
      routeShortName: '1',
      destinationStopId: '51240_1',
      destinationLabel: '横川駅',
      serviceId: 'weekday',
    },
  ];

  const statuses = async (n: number, send: (i: number) => Response | Promise<Response>) => {
    const out: number[] = [];
    for (let i = 0; i < n; i++) out.push((await send(i)).status);
    return out;
  };

  beforeEach(() => {
    clearTimetableMemoryCache();
    clearKnownStopIdsCache();
    clearStopSequenceMemoryCache();
    resetTimetableLookupLimiterState();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    kvGet = vi.fn(async () => null);
    d1Lookups = vi.fn(async () => []);
    sequenceLookups = vi.fn(async () => new Map());
    vi.spyOn(FindTripsQuery.prototype, 'findByStopsAndDate').mockImplementation(d1Lookups as never);
    vi.spyOn(DrizzleStopTimeRepository.prototype, 'findStopSequences').mockImplementation(
      sequenceLookups as never
    );
    vi.spyOn(ServiceFactory.prototype, 'getRealtimeRepository').mockReturnValue({
      getTripUpdatesForTrips: async () => new Map(),
    } as never);
    vi.spyOn(ServiceFactory.prototype, 'getGetRealtimeFreshnessUseCase').mockReturnValue({
      execute: vi.fn().mockResolvedValue(null),
    } as never);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('組を多く含むリクエストも、D1へ進んだ組の数で上限に届く', async () => {
    const env = makeEnv({ RATE_LIMIT_MODE: 'enforce' });

    const result = await statuses(10, () => freshBatch(env, '198.51.100.7'));

    expect(result).toContain(429);
    expect(d1Lookups.mock.calls.length).toBeLessThanOrEqual(PER_KEY_LIMIT_PER_MINUTE);
  });

  it('Workers の送信元アドレスからのリクエストは、まとめて数えて上限に届く', async () => {
    const env = makeEnv({ RATE_LIMIT_MODE: 'enforce' });

    const result = await statuses(10, () => freshBatch(env, '2a06:98c0:3600::103'));

    expect(result).toContain(429);
    expect(d1Lookups.mock.calls.length).toBeLessThanOrEqual(PER_KEY_LIMIT_PER_MINUTE);
  });

  it('接続元アドレスが無いリクエストも、まとめて数えて上限に届く', async () => {
    const env = makeEnv({ RATE_LIMIT_MODE: 'enforce' });
    const send = () => {
      seq += 1;
      return worker.fetch!(
        new Request(`http://localhost/api/trips?origin=1_${seq},2_${seq}&destination=3_${seq},4_${seq},5_${seq},6_${seq}`) as never,
        env,
        ctx
      );
    };

    const result = await statuses(10, send);

    expect(result).toContain(429);
    expect(d1Lookups.mock.calls.length).toBeLessThanOrEqual(PER_KEY_LIMIT_PER_MINUTE);
  });

  it('IPv6 は同じ /64 の中のアドレスを1つの利用者として数える', async () => {
    const env = makeEnv({ RATE_LIMIT_MODE: 'enforce' });

    const result = await statuses(50, (i) => freshBatch(env, `2001:db8:1:2::${(i + 1).toString(16)}`));

    expect(result).toContain(429);
    expect(d1Lookups.mock.calls.length).toBeLessThanOrEqual(PER_KEY_LIMIT_PER_MINUTE);
  });

  it('上限を超えた後は、KVも読まずに止める', async () => {
    const env = makeEnv({ RATE_LIMIT_MODE: 'enforce' });
    await statuses(5, () => freshBatch(env, '198.51.100.7'));
    const kvReadsBefore = kvGet.mock.calls.length;

    expect((await freshBatch(env, '198.51.100.7')).status).toBe(429);
    expect(kvGet.mock.calls.length).toBe(kvReadsBefore);
  });

  it('IPv6 は同じ /48 の中で /64 を替えても、/48 の上限に届く', async () => {
    const env = makeEnv({ RATE_LIMIT_MODE: 'enforce' });

    const result = await statuses(300, (i) => freshBatch(env, `2001:db8:1:${(i + 1).toString(16)}::1`));

    expect(result).toContain(429);
    expect(d1Lookups.mock.calls.length).toBeLessThanOrEqual(PER_PREFIX_LIMIT_PER_MINUTE);
    // 別の /48 の利用者は止めない
    expect((await freshBatch(env, '2001:db8:2:1::1', 1, 1)).status).toBe(200);
  });

  it('覚えるキーの数を超えた後に来た利用者も止めない', async () => {
    const env = makeEnv({ RATE_LIMIT_MODE: 'enforce' });
    await statuses(5000, (i) => freshBatch(env, `10.${i >> 16}.${(i >> 8) & 0xff}.${i & 0xff}`, 1, 1));

    const later = await statuses(25, (i) => freshBatch(env, `10.200.0.${i + 1}`, 1, 1));
    expect(later.every((s) => s === 200)).toBe(true);

    kvGet.mockImplementation(async () => cachedTrips);
    expect((await freshBatch(env, '203.0.113.50', 1, 1)).status).toBe(200);
    expect((await webDefault(env, '203.0.113.50')).status).toBe(200);
  }, 60_000);

  it('KVを読む検索も数え、KVに当たる組ばかりでも上限に届く', async () => {
    kvGet.mockImplementation(async () => cachedTrips);
    const env = makeEnv({ RATE_LIMIT_MODE: 'enforce', RATE_LIMIT_ISOLATE_MODE: 'enforce' });

    const result = await statuses(300, () => freshBatch(env, '198.51.100.7'));

    expect(result).toContain(429);
    expect(kvGet.mock.calls.length).toBeLessThanOrEqual(KV_PER_KEY_LIMIT_PER_MINUTE);
    expect(d1Lookups).not.toHaveBeenCalled();
  });

  it('isolate ごとのD1の上限に届いても、KVに載っている組は返す', async () => {
    kvGet.mockImplementation(async (key: string) =>
      key.includes('22030_2') || key.includes('24140_1') ? cachedTrips : null
    );
    const env = makeEnv({ RATE_LIMIT_ISOLATE_MODE: 'enforce' });
    const filled = await statuses(10, (i) => freshBatch(env, `198.51.100.${i + 1}`));
    expect(filled).toContain(429);

    clearTimetableMemoryCache();
    expect((await webDefault(env, '203.0.113.60')).status).toBe(200);
  });

  it('isolate ごとのKVの読み取りが目安を超えても、KVに載っている組は返す', async () => {
    kvGet.mockImplementation(async () => cachedTrips);
    const env = makeEnv({ RATE_LIMIT_ISOLATE_MODE: 'enforce' });
    for (const ip of ['198.51.100.1', '198.51.100.2', '198.51.100.3']) {
      await statuses(7, () => freshBatch(env, ip));
    }
    expect(kvGet.mock.calls.length).toBeGreaterThan(ISOLATE_KV_LIMIT_PER_MINUTE);

    expect((await webDefault(env, '203.0.113.70')).status).toBe(200);
  });

  describe('メモリに載る前に、同じアドレスから同じ組へのリクエストが重なる場合', () => {
    const delayed = <T>(value: T) =>
      new Promise<T>((resolve) => setTimeout(() => resolve(value), 30));
    const burst = async (env: Env, n: number, ip = '192.0.2.10') =>
      (await Promise.all(Array.from({ length: n }, () => webDefault(env, ip)))).map((r) => r.status);

    beforeEach(() => {
      d1Lookups.mockImplementation(() => delayed([]));
    });

    it('KVに組が無い場合、30件が同時に来ても止めず、その後も止めたままにしない', async () => {
      kvGet.mockImplementation(() => delayed(null));
      const env = makeEnv({ RATE_LIMIT_MODE: 'enforce', RATE_LIMIT_ISOLATE_MODE: 'enforce' });

      const result = await burst(env, 30);

      expect(result.every((s) => s === 200)).toBe(true);
      clearTimetableMemoryCache();
      expect((await webDefault(env, '192.0.2.10')).status).toBe(200);
    });

    it('KVに組がある場合、80件が同時に来ても止めず、その後も止めたままにしない', async () => {
      kvGet.mockImplementation(() => delayed(cachedTrips));
      const env = makeEnv({ RATE_LIMIT_MODE: 'enforce', RATE_LIMIT_ISOLATE_MODE: 'enforce' });

      const result = await burst(env, 80);

      expect(result.every((s) => s === 200)).toBe(true);
      clearTimetableMemoryCache();
      expect((await webDefault(env, '192.0.2.10')).status).toBe(200);
    });

    it('KVに組が無い場合も、D1への問い合わせの重複の上限を超えた分は止める', async () => {
      kvGet.mockImplementation(() => delayed(null));
      const env = makeEnv({ RATE_LIMIT_MODE: 'enforce' });

      const result = await burst(env, DUPLICATE_PER_KEY_LIMIT_PER_MINUTE);

      expect(result).toContain(429);
      expect(d1Lookups.mock.calls.length).toBeLessThanOrEqual(2 + DUPLICATE_PER_KEY_LIMIT_PER_MINUTE);
    });

    it('重複の上限を超える数が同時に来たら、超えた分は止める（別の組は止めない）', async () => {
      kvGet.mockImplementation(() => delayed(cachedTrips));
      const env = makeEnv({ RATE_LIMIT_MODE: 'enforce' });

      const result = await burst(env, KV_DUPLICATE_PER_KEY_LIMIT_PER_MINUTE);

      expect(result).toContain(429);
      // 組ごとの最初の1件と、重複の上限の分までしかKVを読まない
      expect(kvGet.mock.calls.length).toBeLessThanOrEqual(2 + KV_DUPLICATE_PER_KEY_LIMIT_PER_MINUTE);
      const other = await worker.fetch!(
        new Request('http://localhost/api/trips?origin=22030_2&destination=10_', {
          headers: { 'CF-Connecting-IP': '192.0.2.10' },
        }) as never,
        env,
        ctx
      );
      expect(other.status).toBe(200);
    });
  });

  it('isolate ごとのD1の上限は、利用者のキーに依らずD1への問い合わせを抑える', async () => {
    const env = makeEnv({ RATE_LIMIT_ISOLATE_MODE: 'enforce' });

    const result = await statuses(10, (i) => freshBatch(env, `198.51.100.${i + 1}`));

    expect(result).toContain(429);
    expect(d1Lookups.mock.calls.length).toBeLessThanOrEqual(ISOLATE_LIMIT_PER_MINUTE);
  });

  it('経由地の停車順序の問い合わせも、同じ仕組みで数える', async () => {
    kvGet.mockImplementation(async () => [
      {
        tripId: 'trip1',
        arrivalTime: '23:59:00',
        stopSequence: 5,
        routeShortName: '1',
        destinationStopId: '51240_1',
        destinationLabel: '横川駅',
        serviceId: 'weekday',
      },
    ]);
    const env = makeEnv({ RATE_LIMIT_MODE: 'enforce' });
    const send = (i: number) =>
      worker.fetch!(
        new Request(`http://localhost/api/trips?origin=22030_2&destination=51240_&via=${30000 + i}_1`, {
          headers: { 'CF-Connecting-IP': '198.51.100.7' },
        }) as never,
        env,
        ctx
      );

    const result = await statuses(PER_KEY_LIMIT_PER_MINUTE + 5, send);

    expect(result).toContain(429);
    expect(sequenceLookups.mock.calls.length).toBeLessThanOrEqual(PER_KEY_LIMIT_PER_MINUTE);
  });

  it('既定（log）では、同じ形のリクエストでも応答は変わらない', async () => {
    const env = makeEnv();

    const result = [
      ...(await statuses(5, () => freshBatch(env, '198.51.100.7'))),
      ...(await statuses(5, () => freshBatch(env, '2a06:98c0:3600::103'))),
      ...(await statuses(5, (i) => freshBatch(env, `2001:db8:1:2::${i + 1}`))),
      ...(await statuses(60, (i) => freshBatch(env, `2001:db8:3:${(i + 1).toString(16)}::1`))),
    ];

    expect(result.every((s) => s === 200)).toBe(true);
    expect(d1Lookups).toHaveBeenCalledTimes(75 * 16);
  });

  it.each([
    ['KVが空', false],
    ['KVに既定の組がある', true],
  ])('現行のクライアントの形（Web・サイネージ・開発中の画面）は、同じアドレスから続けて使っても止まらない（%s）', async (_label, kvHasPairs) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-12-31T00:00:00Z'));
      // KVの書き込みは止めた状態。KVが空なら毎回D1へ、組があればKVから読む
      d1Lookups.mockImplementation(async () => []);
      if (kvHasPairs) kvGet.mockImplementation(async () => cachedTrips);
      const env = makeEnv({ RATE_LIMIT_MODE: 'enforce', RATE_LIMIT_ISOLATE_MODE: 'enforce' });
      const ip = '198.51.100.7';
      const web = () =>
        worker.fetch!(
          new Request('http://localhost/api/trips?origin=22030_2,24140_1&destination=51240_', {
            headers: { 'CF-Connecting-IP': ip },
          }) as never,
          env,
          ctx
        );
      const signage = () =>
        worker.fetch!(
          new Request('http://localhost/api/trips/batch', {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'CF-Connecting-IP': ip },
            body: JSON.stringify([
              { origin: '22030_2', destination: '51240_,10_', limit: 20 },
              { origin: '24140_1', destination: '51240_,10_', limit: 20 },
            ]),
          }) as never,
          env,
          ctx
        );
      const developing = () =>
        worker.fetch!(
          new Request('http://localhost/api/trips?origin=22030_2,24140_1&destination=10_,50020_,3220_,105_', {
            headers: { 'CF-Connecting-IP': ip },
          }) as never,
          env,
          ctx
        );

      const result: number[] = [];
      const lookupsPerMinute: number[] = [];
      const kvReadsPerMinute: number[] = [];
      // 15秒ごとに2時間（メモリの保持時間を何度もまたぐ）
      for (let step = 0; step < 8 * 60 * 2; step++) {
        const before = d1Lookups.mock.calls.length;
        const kvBefore = kvGet.mock.calls.length;
        for (let user = 0; user < 3; user++) result.push((await web()).status);
        result.push((await signage()).status);
        result.push((await developing()).status);
        const minute = Math.floor(step / 4);
        lookupsPerMinute[minute] = (lookupsPerMinute[minute] ?? 0) + d1Lookups.mock.calls.length - before;
        kvReadsPerMinute[minute] = (kvReadsPerMinute[minute] ?? 0) + kvGet.mock.calls.length - kvBefore;
        vi.advanceTimersByTime(15 * 1000);
      }

      expect(result.every((s) => s === 200)).toBe(true);
      // 使われる組は2出発地×5目的地の10組だけで、メモリが切れたときにだけD1へ進む
      expect(Math.max(...lookupsPerMinute)).toBeLessThanOrEqual(10);
      expect(Math.max(...lookupsPerMinute)).toBeLessThan(PER_KEY_LIMIT_PER_MINUTE);
      // KVを読むのもメモリが切れたときだけで、10組を超えない
      expect(Math.max(...kvReadsPerMinute)).toBeLessThanOrEqual(10);
      expect(Math.max(...kvReadsPerMinute)).toBeLessThan(KV_PER_KEY_LIMIT_PER_MINUTE);
    } finally {
      vi.useRealTimers();
    }
  });
});
