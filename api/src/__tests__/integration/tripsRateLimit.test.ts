import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import worker from '@/index';
import { clearTimetableMemoryCache } from '@/infrastructure/persistence/queries/CachedFindTripsQuery';
import { clearKnownStopIdsCache } from '@/infrastructure/persistence/queries/KnownStopIds';
import { resetTimetableLookupLimiterState } from '@/infrastructure/ratelimit/TimetableLookupLimiter';
import { ServiceFactory } from '@/infrastructure/di/ServiceFactory';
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

  const makeEnv = (mode: string | undefined, success: boolean) => {
    const limit = vi.fn(async () => ({ success }));
    const kvGet = vi.fn(async () => cachedTimetable);
    const env = {
      GTFS_STATIC_URL: 'https://example.com/static',
      GTFS_REALTIME_URL: 'https://example.com/realtime',
      DB: {} as D1Database,
      GTFS_CACHE: { get: kvGet, put: vi.fn() } as unknown as KVNamespace,
      RATE_LIMIT_MODE: mode,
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

  it('enforce で上限を超えたキャッシュ外の検索は429を返し、KVを読まない', async () => {
    const { env, limit, kvGet } = makeEnv('enforce', false);

    const res = await getTrips(env, '203.0.113.7');

    expect(res.status).toBe(429);
    expect(res.headers.get('Retry-After')).toBe('60');
    expect(limit).toHaveBeenCalledWith({ key: '203.0.113.7' });
    expect(kvGet).not.toHaveBeenCalled();
  });

  it('既定（log）では上限を超えても200を返す', async () => {
    const { env, limit } = makeEnv(undefined, false);

    const res = await getTrips(env, '203.0.113.7');

    expect(res.status).toBe(200);
    expect(limit).toHaveBeenCalledOnce();
  });

  it('enforce でも、利用者を区別できないリクエストは数えずに通す', async () => {
    const { env, limit } = makeEnv('enforce', false);

    expect((await getTrips(env)).status).toBe(200);
    expect((await getTrips(env, '2a06:98c0:3600::103')).status).toBe(200);
    expect(limit).not.toHaveBeenCalled();
  });

  it('isolateメモリに当たる検索は数えない', async () => {
    const { env, limit } = makeEnv('enforce', true);

    expect((await getTrips(env, '203.0.113.7')).status).toBe(200);
    expect((await getTrips(env, '203.0.113.7')).status).toBe(200);
    expect((await getTrips(env, '203.0.113.7')).status).toBe(200);

    expect(limit).toHaveBeenCalledOnce();
  });
});
