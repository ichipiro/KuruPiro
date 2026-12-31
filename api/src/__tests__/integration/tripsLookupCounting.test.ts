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
  GLOBAL_LIMIT_PER_MINUTE,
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
  const freshBatch = (env: Env, ip: string) => {
    seq += 1;
    const body = JSON.stringify(
      [0, 1, 2, 3].map((q) => ({
        origin: `${10000 + q}_${seq}`,
        destination: [0, 1, 2, 3].map((d) => `${20000 + d}_${seq}`).join(','),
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

  it('KVに当たった組は数えない', async () => {
    kvGet.mockImplementation(async () => [
      {
        tripId: 'trip1',
        arrivalTime: '23:59:00',
        stopSequence: 5,
        routeShortName: '1',
        destinationStopId: '20000_1',
        destinationLabel: '終点',
        serviceId: 'weekday',
      },
    ]);
    const env = makeEnv({ RATE_LIMIT_MODE: 'enforce', RATE_LIMIT_GLOBAL_MODE: 'enforce' });

    // 1分の上限を超える数のリクエストでも、KVに当たる限り止めない
    const result = await statuses(35, () => freshBatch(env, '198.51.100.7'));

    expect(result.every((s) => s === 200)).toBe(true);
    expect(d1Lookups).not.toHaveBeenCalled();
  });

  it('全体の上限は、利用者のキーに依らずD1への問い合わせを抑える', async () => {
    const env = makeEnv({ RATE_LIMIT_GLOBAL_MODE: 'enforce' });

    const result = await statuses(10, (i) => freshBatch(env, `198.51.100.${i + 1}`));

    expect(result).toContain(429);
    expect(d1Lookups.mock.calls.length).toBeLessThanOrEqual(GLOBAL_LIMIT_PER_MINUTE);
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
    ];

    expect(result.every((s) => s === 200)).toBe(true);
    expect(d1Lookups).toHaveBeenCalledTimes(15 * 16);
  });

  it('現行のクライアントの形（Web・サイネージ・開発中の画面）は、同じアドレスから続けて使っても止まらない', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-12-31T00:00:00Z'));
      // KVに何も無い（Workerの書き込みも止めた）状態で、D1は便を返す
      d1Lookups.mockImplementation(async () => []);
      const env = makeEnv({ RATE_LIMIT_MODE: 'enforce', RATE_LIMIT_GLOBAL_MODE: 'enforce' });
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
      // 15秒ごとに2時間（メモリの保持時間を何度もまたぐ）
      for (let step = 0; step < 8 * 60 * 2; step++) {
        const before = d1Lookups.mock.calls.length;
        for (let user = 0; user < 3; user++) result.push((await web()).status);
        result.push((await signage()).status);
        result.push((await developing()).status);
        const minute = Math.floor(step / 4);
        lookupsPerMinute[minute] = (lookupsPerMinute[minute] ?? 0) + d1Lookups.mock.calls.length - before;
        vi.advanceTimersByTime(15 * 1000);
      }

      expect(result.every((s) => s === 200)).toBe(true);
      // 使われる組は2出発地×5目的地の10組だけで、メモリが切れたときにだけD1へ進む
      expect(Math.max(...lookupsPerMinute)).toBeLessThanOrEqual(10);
      expect(Math.max(...lookupsPerMinute)).toBeLessThan(PER_KEY_LIMIT_PER_MINUTE);
    } finally {
      vi.useRealTimers();
    }
  });
});
