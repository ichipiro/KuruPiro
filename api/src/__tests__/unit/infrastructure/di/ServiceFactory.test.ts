import { describe, it, expect, vi, afterEach } from 'vitest';
import { ServiceFactory } from '@/infrastructure/di/ServiceFactory';
import { D1KnownStopIds } from '@/infrastructure/persistence/queries/KnownStopIds';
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
});
