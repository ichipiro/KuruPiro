import { describe, it, expect, vi, beforeEach } from 'vitest';
import { TripId, StopId } from '@/domain/value-objects/identifiers';

type Row = { tripId: string; stopId: string; stopSequence: number };
const where = vi.fn<(condition: unknown) => Promise<Row[]>>();
const selected = vi.fn();

vi.mock('@/db/client', () => ({
  getDBClient: () => ({
    select: (columns: unknown) => {
      selected(columns);
      return { from: () => ({ where }) };
    },
  }),
}));

const { DrizzleStopTimeRepository } = await import(
  '@/infrastructure/persistence/repositories/DrizzleStopTimeRepository'
);

describe('DrizzleStopTimeRepository.findStopSequences', () => {
  beforeEach(() => {
    where.mockReset();
    selected.mockReset();
  });

  it('停車順序の列だけを読み、同じ停留所に複数回停車する便は最後の順序を返す', async () => {
    where.mockResolvedValue([
      { tripId: 'trip1', stopId: 'loop', stopSequence: 2 },
      { tripId: 'trip1', stopId: 'loop', stopSequence: 9 },
      { tripId: 'trip1', stopId: 'loop', stopSequence: 4 },
      { tripId: 'trip2', stopId: 'origin', stopSequence: 1 },
    ]);
    const repo = new DrizzleStopTimeRepository({} as D1Database);

    const result = await repo.findStopSequences(
      [TripId.fromString('trip1'), TripId.fromString('trip2')],
      [StopId.fromString('loop'), StopId.fromString('origin')]
    );

    expect(Object.keys(selected.mock.calls[0][0] as object).sort()).toEqual([
      'stopId',
      'stopSequence',
      'tripId',
    ]);
    expect(result.get('trip1')?.get('loop')).toBe(9);
    expect(result.get('trip2')?.get('origin')).toBe(1);
  });

  it('バインド変数が100個を超えないよう、トリップを分けて問い合わせる', async () => {
    where.mockResolvedValue([]);
    const repo = new DrizzleStopTimeRepository({} as D1Database);
    const tripIds = Array.from({ length: 200 }, (_, i) => TripId.fromString(`trip${i}`));
    const stopIds = ['a', 'b', 'c', 'd'].map((id) => StopId.fromString(id));

    await repo.findStopSequences(tripIds, stopIds);

    // 1回あたりトリップ96件 + 停留所4件 = 100個
    expect(where).toHaveBeenCalledTimes(3);
  });

  it('空の入力では問い合わせない', async () => {
    const repo = new DrizzleStopTimeRepository({} as D1Database);
    expect((await repo.findStopSequences([], [StopId.fromString('a')])).size).toBe(0);
    expect(where).not.toHaveBeenCalled();
  });
});
