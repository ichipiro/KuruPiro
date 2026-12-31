import { describe, it, expect, vi, afterEach } from 'vitest';
import { ServiceFactory } from '@/infrastructure/di/ServiceFactory';
import { D1KnownStopIds, clearKnownStopIdsCache } from '@/infrastructure/persistence/queries/KnownStopIds';
import { clearTimetableMemoryCache } from '@/infrastructure/persistence/queries/CachedFindTripsQuery';
import { StopId } from '@/domain/value-objects/identifiers';
import type { Env } from '@/types';

describe('ServiceFactory', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('時刻表検索に停留所の存在確認を組み込む（存在しない組ではKVを読まない）', async () => {
    clearTimetableMemoryCache();
    const hasPair = vi.spyOn(D1KnownStopIds.prototype, 'hasPair').mockResolvedValue(false);
    const kv = { get: vi.fn(), put: vi.fn() } as unknown as KVNamespace;
    const env = { DB: {} as D1Database, GTFS_CACHE: kv } as unknown as Env;

    const query = new ServiceFactory(env).getFindTripsQuery();
    const result = await query.findByStopsAndDate(
      StopId.fromString('99999_1'),
      StopId.fromString('51240_'),
      '20261231',
      3
    );

    expect(result).toEqual([]);
    expect(hasPair).toHaveBeenCalledOnce();
    expect(kv.get).not.toHaveBeenCalled();
  });

  it('停留所一覧の読み込みを、実行コンテキストの waitUntil に渡す', async () => {
    clearTimetableMemoryCache();
    clearKnownStopIdsCache();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const cached = [
      {
        tripId: 'trip1',
        arrivalTime: '10:30:00',
        stopSequence: 5,
        routeShortName: '1',
        destinationStopId: '51240_1',
        destinationLabel: '横川駅',
        serviceId: 'weekday',
      },
    ];
    const kv = { get: vi.fn(async () => cached), put: vi.fn() } as unknown as KVNamespace;
    const env = { DB: {} as D1Database, GTFS_CACHE: kv } as unknown as Env;
    const waitUntil = vi.fn();
    const ctx = { waitUntil, passThroughOnException: vi.fn() } as unknown as ExecutionContext;

    const result = await new ServiceFactory(env, ctx)
      .getFindTripsQuery()
      .findByStopsAndDate(StopId.fromString('22030_2'), StopId.fromString('51240_'), '20261231', 3);

    expect(result).toHaveLength(1);
    // 一覧が無いisolateでは読み込みを裏で始める。ctx が渡っていないと waitUntil に乗らない
    expect(waitUntil).toHaveBeenCalledOnce();
    await Promise.all(waitUntil.mock.calls.map(([p]) => p));
    clearKnownStopIdsCache();
  });
});
