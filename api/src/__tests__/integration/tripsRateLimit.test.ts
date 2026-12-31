import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import worker from '@/index';
import { clearTimetableMemoryCache } from '@/infrastructure/persistence/queries/CachedFindTripsQuery';
import { clearKnownStopIdsCache } from '@/infrastructure/persistence/queries/KnownStopIds';
import { resetTimetableLookupLimiterState } from '@/infrastructure/ratelimit/TimetableLookupLimiter';
import { ServiceFactory } from '@/infrastructure/di/ServiceFactory';
import { FindTripsQuery } from '@/infrastructure/persistence/queries/FindTripsQuery';
import type { Env } from '@/types';

/**
 * 時刻表のキャッシュ外検索の回数制限を、実際のWorkerエントリ(index.ts)を通して確かめる
 */
describe('時刻表のキャッシュ外検索の回数制限（Workerエントリ）', () => {
  const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext;
  const cachedTimetable = [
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

  let d1Lookups: ReturnType<typeof vi.fn>;

  const makeEnv = (
    mode: string | undefined,
    success: boolean,
    { kvHit = false, counter }: { kvHit?: boolean; counter?: string } = {}
  ) => {
    const limit = vi.fn(async () => ({ success }));
    const kvGet = vi.fn(async () => (kvHit ? cachedTimetable : null));
    const env = {
      GTFS_STATIC_URL: 'https://example.com/static',
      GTFS_REALTIME_URL: 'https://example.com/realtime',
      DB: {} as D1Database,
      GTFS_CACHE: { get: kvGet, put: vi.fn(async () => {}) } as unknown as KVNamespace,
      CACHE_WRITE_DISABLED: 'true',
      RATE_LIMIT_MODE: mode,
      RATE_LIMIT_COUNTER: counter,
      TIMETABLE_RATE_LIMITER: { limit } as RateLimit,
    } as unknown as Env;
    return { env, limit, kvGet };
  };

  const getTrips = (env: Env, ip?: string) =>
    worker.fetch!(
      new Request('http://localhost/api/trips?origin=22030_2&destination=51240_', {
        headers: ip ? { 'CF-Connecting-IP': ip } : {},
      }) as never,
      env,
      ctx
    );

  beforeEach(() => {
    clearTimetableMemoryCache();
    clearKnownStopIdsCache();
    resetTimetableLookupLimiterState();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(FindTripsQuery.prototype, 'findByStopsAndDate').mockImplementation(
      (async () => []) as never
    );
    d1Lookups = vi.mocked(FindTripsQuery.prototype.findByStopsAndDate) as never;
    // リアルタイムは対象外（時刻表のみで返す）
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

  it('enforce で上限を超えたD1への問い合わせは429を返し、以後はKVも読まない', async () => {
    const { env, limit, kvGet } = makeEnv('enforce', false);

    const res = await getTrips(env, '203.0.113.7');

    expect(res.status).toBe(429);
    expect(res.headers.get('Retry-After')).toBe('60');
    expect(limit).toHaveBeenCalledWith({ key: 'v4:203.0.113.7' });
    expect(d1Lookups).not.toHaveBeenCalled();

    const kvReads = kvGet.mock.calls.length;
    expect((await getTrips(env, '203.0.113.7')).status).toBe(429);
    expect(kvGet.mock.calls.length).toBe(kvReads);
  });

  it('既定（log）では上限を超えても200を返す', async () => {
    const { env, limit } = makeEnv(undefined, false);

    const res = await getTrips(env, '203.0.113.7');

    expect(res.status).toBe(200);
    expect(limit).toHaveBeenCalledOnce();
    expect(d1Lookups).toHaveBeenCalledOnce();
  });

  it('接続元が分からない・Workers の送信元アドレスのリクエストは、それぞれ1つのキーで数える', async () => {
    const { env, limit } = makeEnv('enforce', false);

    expect((await getTrips(env)).status).toBe(429);
    expect((await getTrips(env, '2a06:98c0:3600::103')).status).toBe(429);
    expect(limit).toHaveBeenNthCalledWith(1, { key: 'shared:unknown' });
    expect(limit).toHaveBeenNthCalledWith(2, { key: 'shared:cloudflare' });
  });

  it('isolateメモリやKVに当たる検索は、D1への問い合わせのバインディングでは数えない', async () => {
    const { env, limit } = makeEnv('enforce', false, { kvHit: true });

    expect((await getTrips(env, '203.0.113.7')).status).toBe(200);
    expect((await getTrips(env, '203.0.113.7')).status).toBe(200);
    expect((await getTrips(env, '203.0.113.7')).status).toBe(200);

    expect(limit).not.toHaveBeenCalled();
  });

  it('RATE_LIMIT_COUNTER=memory ならバインディングを使わない', async () => {
    const { env, limit } = makeEnv('enforce', false, { counter: 'memory' });

    expect((await getTrips(env, '203.0.113.7')).status).toBe(200);
    expect(limit).not.toHaveBeenCalled();
  });
});
