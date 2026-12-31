import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  CachedStopTimeRepository,
  clearStopSequenceMemoryCache,
} from '@/infrastructure/persistence/repositories/CachedStopTimeRepository';
import { StopId, TripId } from '@/domain/value-objects/identifiers';
import type { IStopTimeRepository } from '@/domain/repositories';
import { ServiceFactory } from '@/infrastructure/di/ServiceFactory';
import type { Env } from '@/types';

const trips = (...ids: string[]) => ids.map((id) => TripId.fromString(id));
const stops = (...ids: string[]) => ids.map((id) => StopId.fromString(id));

/** trip → stop → sequence の表から、問い合わせに答える内側のリポジトリを作る */
function innerWith(table: Record<string, Record<string, number>>) {
  const findStopSequences = vi.fn(async (tripIds: TripId[], stopIds: StopId[]) => {
    const result = new Map<string, Map<string, number>>();
    for (const trip of tripIds) {
      for (const stop of stopIds) {
        const seq = table[trip.value]?.[stop.value];
        if (seq !== undefined) {
          if (!result.has(trip.value)) result.set(trip.value, new Map());
          result.get(trip.value)!.set(stop.value, seq);
        }
      }
    }
    return result;
  });
  const inner = {
    findByTripId: vi.fn().mockResolvedValue([]),
    findByTripIds: vi.fn().mockResolvedValue(new Map()),
    findByStopId: vi.fn().mockResolvedValue([]),
    findByTripAndStop: vi.fn().mockResolvedValue(undefined),
    findStopSequences,
  } as unknown as IStopTimeRepository;
  return { inner, findStopSequences };
}

const TABLE = {
  trip1: { origin: 1, via: 3, dest: 5 },
  trip2: { origin: 2, dest: 6 },
};

const toObject = (m: Map<string, Map<string, number>>) =>
  Object.fromEntries([...m].map(([trip, byStop]) => [trip, Object.fromEntries(byStop)]));

describe('CachedStopTimeRepository.findStopSequences', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-31T00:00:00Z'));
    clearStopSequenceMemoryCache();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('初回は内側に問い合わせ、同じ組の2回目はメモリから返す（停車しない組も覚える）', async () => {
    const { inner, findStopSequences } = innerWith(TABLE);
    const repo = new CachedStopTimeRepository(inner);

    const first = await repo.findStopSequences(trips('trip1', 'trip2'), stops('origin', 'via', 'dest'));
    const second = await new CachedStopTimeRepository(inner).findStopSequences(
      trips('trip1', 'trip2'),
      stops('origin', 'via', 'dest')
    );

    const expected = { trip1: { origin: 1, via: 3, dest: 5 }, trip2: { origin: 2, dest: 6 } };
    expect(toObject(first)).toEqual(expected);
    expect(toObject(second)).toEqual(expected);
    expect(findStopSequences).toHaveBeenCalledOnce();
  });

  it('経由地だけが変わったときは、新しい停留所の分だけを問い合わせる', async () => {
    const { inner, findStopSequences } = innerWith(TABLE);
    const repo = new CachedStopTimeRepository(inner);
    await repo.findStopSequences(trips('trip1', 'trip2'), stops('origin', 'via', 'dest'));

    const result = await repo.findStopSequences(trips('trip1', 'trip2'), stops('origin', 'other', 'dest'));

    expect(findStopSequences).toHaveBeenCalledTimes(2);
    const [tripIds, stopIds] = findStopSequences.mock.calls[1];
    expect(tripIds.map((id) => id.value)).toEqual(['trip1', 'trip2']);
    expect(stopIds.map((id) => id.value)).toEqual(['other']);
    expect(toObject(result)).toEqual({ trip1: { origin: 1, dest: 5 }, trip2: { origin: 2, dest: 6 } });
  });

  it('1時間で失効し、問い合わせ直す', async () => {
    const { inner, findStopSequences } = innerWith(TABLE);
    const repo = new CachedStopTimeRepository(inner);
    await repo.findStopSequences(trips('trip1'), stops('origin'));

    vi.advanceTimersByTime(60 * 60 * 1000 - 1);
    await repo.findStopSequences(trips('trip1'), stops('origin'));
    expect(findStopSequences).toHaveBeenCalledOnce();

    vi.advanceTimersByTime(1);
    await repo.findStopSequences(trips('trip1'), stops('origin'));
    expect(findStopSequences).toHaveBeenCalledTimes(2);
  });

  it('エントリ数の上限を超えたら古いものから捨てる', async () => {
    const { inner, findStopSequences } = innerWith({});
    const repo = new CachedStopTimeRepository(inner);
    const manyTrips = Array.from({ length: 5000 }, (_, i) => `t${i}`);
    await repo.findStopSequences(trips(...manyTrips), stops('origin'));
    await repo.findStopSequences(trips('t_new'), stops('origin'));
    expect(findStopSequences).toHaveBeenCalledTimes(2);

    // 最も古い組は捨てられ、最近の組は残る
    await repo.findStopSequences(trips('t4999'), stops('origin'));
    expect(findStopSequences).toHaveBeenCalledTimes(2);
    await repo.findStopSequences(trips('t0'), stops('origin'));
    expect(findStopSequences).toHaveBeenCalledTimes(3);
  });

  it('内側の失敗は呼び出し側へ伝え、覚えない', async () => {
    const { inner, findStopSequences } = innerWith(TABLE);
    findStopSequences.mockRejectedValueOnce(new Error('D1_ERROR'));
    const repo = new CachedStopTimeRepository(inner);

    await expect(repo.findStopSequences(trips('trip1'), stops('origin'))).rejects.toThrow('D1_ERROR');
    expect(toObject(await repo.findStopSequences(trips('trip1'), stops('origin')))).toEqual({
      trip1: { origin: 1 },
    });
    expect(findStopSequences).toHaveBeenCalledTimes(2);
  });

  it('空の入力では問い合わせない', async () => {
    const { inner, findStopSequences } = innerWith(TABLE);
    const repo = new CachedStopTimeRepository(inner);
    expect((await repo.findStopSequences([], stops('origin'))).size).toBe(0);
    expect((await repo.findStopSequences(trips('trip1'), [])).size).toBe(0);
    expect(findStopSequences).not.toHaveBeenCalled();
  });

  it('ほかのメソッドは内側にそのまま委譲する', async () => {
    const { inner } = innerWith(TABLE);
    const repo = new CachedStopTimeRepository(inner);
    await repo.findByTripId(TripId.fromString('trip1'));
    await repo.findByTripIds(trips('trip1'));
    await repo.findByStopId(StopId.fromString('origin'));
    await repo.findByTripAndStop(TripId.fromString('trip1'), StopId.fromString('origin'));
    expect(inner.findByTripId).toHaveBeenCalledOnce();
    expect(inner.findByTripIds).toHaveBeenCalledOnce();
    expect(inner.findByStopId).toHaveBeenCalledOnce();
    expect(inner.findByTripAndStop).toHaveBeenCalledOnce();
  });
});

describe('ServiceFactory の組み立て', () => {
  it('経由地フィルタの停車順序をメモリキャッシュ経由で引く', () => {
    const env = { DB: {} as D1Database } as unknown as Env;
    expect(new ServiceFactory(env).getStopTimeRepository()).toBeInstanceOf(CachedStopTimeRepository);
  });
});
