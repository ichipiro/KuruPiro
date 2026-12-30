import { describe, it, expect, vi, afterEach } from 'vitest';
import worker from '@/index';
import { ServiceFactory } from '@/infrastructure/di/ServiceFactory';
import type { Env } from '@/types';

/**
 * 時刻表検索APIの入力制限を、実際のWorkerエントリ(index.ts)を通して確かめる
 */
describe('時刻表検索APIの入力制限（Workerエントリ）', () => {
  const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext;
  const env = {
    GTFS_STATIC_URL: 'https://example.com/static',
    GTFS_REALTIME_URL: 'https://example.com/realtime',
  } as unknown as Env;

  const stubUseCases = () => {
    const batch = vi.fn().mockResolvedValue([[], []]);
    const trips = vi.fn().mockResolvedValue({ type: 'single', buses: [] });
    vi.spyOn(ServiceFactory.prototype, 'getBatchTripsUseCase').mockReturnValue({
      execute: batch,
    } as never);
    vi.spyOn(ServiceFactory.prototype, 'getGetTripsUseCase').mockReturnValue({
      execute: trips,
    } as never);
    vi.spyOn(ServiceFactory.prototype, 'getGetRealtimeFreshnessUseCase').mockReturnValue({
      execute: vi.fn().mockResolvedValue(null),
    } as never);
    return { batch, trips };
  };

  const post = (body: string, withContentLength = true) =>
    worker.fetch!(
      new Request('http://localhost/api/trips/batch', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(withContentLength ? { 'Content-Length': String(new TextEncoder().encode(body).length) } : {}),
        },
        body,
      }) as never,
      env,
      ctx
    );

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('サイネージのバッチリクエストは200を返す', async () => {
    const { batch } = stubUseCases();
    const res = await post(
      JSON.stringify([
        { origin: '22030_2', destination: '51240_,10_', limit: 20 },
        { origin: '24140_1', destination: '51240_,10_', limit: 20 },
      ])
    );

    expect(res.status).toBe(200);
    expect(batch).toHaveBeenCalledOnce();
  });

  it('Webのトップページのリクエストは200を返す', async () => {
    const { trips } = stubUseCases();
    const res = await worker.fetch!(
      new Request('http://localhost/api/trips?origin=22030_2,24140_1&destination=51240_') as never,
      env,
      ctx
    );

    expect(res.status).toBe(200);
    expect(trips).toHaveBeenCalledOnce();
  });

  const largeBody = JSON.stringify([{ origin: '22030_2', destination: '51240_', pad: 'x'.repeat(9000) }]);

  it('大きなボディは検索せずに413を返す', async () => {
    const { batch } = stubUseCases();
    const res = await post(largeBody);

    expect(res.status).toBe(413);
    expect(batch).not.toHaveBeenCalled();
  });

  it('Content-Length の無い大きなボディも検索せずに4xxで返す', async () => {
    const { batch } = stubUseCases();
    const res = await post(largeBody, false);

    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(res.status).toBeLessThan(500);
    expect(batch).not.toHaveBeenCalled();
  });

  it('上限を超えるクエリ数は検索せずに400を返す', async () => {
    const { batch } = stubUseCases();
    const res = await post(JSON.stringify(Array(5).fill({ origin: '22030_2', destination: '51240_' })));

    expect(res.status).toBe(400);
    expect(batch).not.toHaveBeenCalled();
  });

  it('形式に合わない停留所IDは検索せずに400を返す', async () => {
    const { trips } = stubUseCases();
    const res = await worker.fetch!(
      new Request(`http://localhost/api/trips?origin=${'9'.repeat(40)}&destination=51240_`) as never,
      env,
      ctx
    );

    expect(res.status).toBe(400);
    expect(trips).not.toHaveBeenCalled();
  });
});
