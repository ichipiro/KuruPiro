import { describe, it, expect, vi, afterEach } from 'vitest';
import worker from '@/index';
import { ServiceFactory } from '@/infrastructure/di/ServiceFactory';
import type { Env } from '@/types';

/**
 * 実際のWorkerエントリ(index.ts)に対するルーティングのテスト
 *
 * コントローラー単体のテストでは、どのルートがどの条件で登録されているかを
 * 検証できないため、本番と同じ app.fetch を通して確かめる。
 */
describe('ルーティング（Workerエントリ）', () => {
  const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext;

  const makeEnv = (overrides: Partial<Env> = {}): Env =>
    ({
      GTFS_STATIC_URL: 'https://example.com/static',
      GTFS_REALTIME_URL: 'https://example.com/realtime',
      ...overrides,
    }) as unknown as Env;

  const request = (env: Env, path: string, method = 'GET') =>
    worker.fetch!(new Request(`http://localhost${path}`, { method }) as never, env, ctx);

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const debugRoutes: Array<[string, string]> = [
    ['POST', '/api/debug/update-realtime'],
    ['GET', '/api/debug/cache-info'],
    ['GET', '/api/debug/realtime/trip_1'],
    ['GET', '/api/debug/sentry-test'],
  ];

  describe.each([
    ['未設定', undefined],
    ['false', 'false'],
  ])('DEBUG_MODE が%sのとき', (_label, debugMode) => {
    it.each(debugRoutes)('%s %s は404を返し、ユースケースを呼ばない', async (method, path) => {
      const forceUpdate = vi.spyOn(ServiceFactory.prototype, 'getForceUpdateRealtimeUseCase');
      const cacheInfo = vi.spyOn(ServiceFactory.prototype, 'getGetCacheInfoUseCase');
      const detail = vi.spyOn(ServiceFactory.prototype, 'getGetRealtimeTripDetailUseCase');

      const res = await request(makeEnv({ DEBUG_MODE: debugMode }), path, method);

      expect(res.status).toBe(404);
      expect(forceUpdate).not.toHaveBeenCalled();
      expect(cacheInfo).not.toHaveBeenCalled();
      expect(detail).not.toHaveBeenCalled();
    });
  });

  describe('DEBUG_MODE が true のとき', () => {
    it('デバッグ用エンドポイントに到達できる', async () => {
      vi.spyOn(ServiceFactory.prototype, 'getGetCacheInfoUseCase').mockReturnValue({
        execute: vi.fn().mockResolvedValue({ tripCount: 0 }),
      } as never);

      const res = await request(makeEnv({ DEBUG_MODE: 'true' }), '/api/debug/cache-info');

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ tripCount: 0 });
    });
  });

  it('GET /api/stops/:stop_id は提供しない', async () => {
    const res = await request(makeEnv(), '/api/stops/22030_2');

    expect(res.status).toBe(404);
  });

  it('時刻表検索のルートは引き続き登録されている', async () => {
    vi.spyOn(ServiceFactory.prototype, 'getGetTripsUseCase').mockReturnValue({
      execute: vi.fn().mockResolvedValue({ type: 'single', buses: [] }),
    } as never);
    vi.spyOn(ServiceFactory.prototype, 'getGetRealtimeFreshnessUseCase').mockReturnValue({
      execute: vi.fn().mockResolvedValue(null),
    } as never);

    const res = await request(makeEnv(), '/api/trips?origin=22030_2,24140_1&destination=51240_');

    expect(res.status).toBe(200);
  });
});
