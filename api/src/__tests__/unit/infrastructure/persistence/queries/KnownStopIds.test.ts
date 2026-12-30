import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { StopId } from '@/domain/value-objects/identifiers';

const selectRows = vi.fn<() => Promise<Array<{ stopId: string }>>>();

vi.mock('@/db/client', () => ({
  getDBClient: () => ({
    select: () => ({ from: () => selectRows() }),
  }),
}));

const { D1KnownStopIds, clearKnownStopIdsCache } = await import(
  '@/infrastructure/persistence/queries/KnownStopIds'
);

const id = (value: string) => StopId.fromString(value);

describe('D1KnownStopIds', () => {
  const d1 = {} as D1Database;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-31T00:00:00Z'));
    clearKnownStopIdsCache();
    selectRows.mockReset();
    selectRows.mockResolvedValue([
      { stopId: '22030_2' },
      { stopId: '24140_1' },
      { stopId: '51240_1' },
      { stopId: '51240_2' },
      { stopId: '10_2' },
      { stopId: '1000_1' },
    ]);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('実在する出発地と目的地（完全一致・前方一致）の組を通す', async () => {
    const known = new D1KnownStopIds(d1);

    expect(await known.hasPair(id('22030_2'), id('51240_'))).toBe(true);
    expect(await known.hasPair(id('24140_1'), id('10_'))).toBe(true);
    expect(await known.hasPair(id('22030_2'), id('51240_2'))).toBe(true);
  });

  it('存在しない出発地・目的地を含む組は通さない', async () => {
    const known = new D1KnownStopIds(d1);

    expect(await known.hasPair(id('99999_1'), id('51240_'))).toBe(false);
    expect(await known.hasPair(id('22030_2'), id('51240_9'))).toBe(false);
    expect(await known.hasPair(id('22030_2'), id('99999_'))).toBe(false);
    // 前方一致は `_` まで含めて照合する（'10_' は '1000_1' に当たらない）
    expect(await known.hasPair(id('22030_2'), id('100_'))).toBe(false);
    // 出発地は前方一致にしない
    expect(await known.hasPair(id('22030_'), id('51240_'))).toBe(false);
  });

  it('一覧は1時間isolateメモリに保持し、その間はD1を読まない', async () => {
    await new D1KnownStopIds(d1).hasPair(id('22030_2'), id('51240_'));
    await new D1KnownStopIds(d1).hasPair(id('99999_1'), id('51240_'));
    expect(selectRows).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(60 * 60 * 1000);
    await new D1KnownStopIds(d1).hasPair(id('22030_2'), id('51240_'));
    expect(selectRows).toHaveBeenCalledTimes(2);
  });

  it('同じリクエスト内の並列の判定では、一覧を1回だけ読む', async () => {
    const known = new D1KnownStopIds(d1);

    const results = await Promise.all([
      known.hasPair(id('22030_2'), id('51240_')),
      known.hasPair(id('22030_2'), id('10_')),
      known.hasPair(id('24140_1'), id('51240_')),
      known.hasPair(id('24140_1'), id('10_')),
    ]);

    expect(results).toEqual([true, true, true, true]);
    expect(selectRows).toHaveBeenCalledTimes(1);
  });

  it('一覧を取得できないときは判定せずに通し、1分間は再取得しない', async () => {
    selectRows.mockRejectedValue(new Error('D1 unavailable'));
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const known = new D1KnownStopIds(d1);

    expect(await known.hasPair(id('99999_1'), id('51240_'))).toBe(true);
    expect(await new D1KnownStopIds(d1).hasPair(id('99999_1'), id('51240_'))).toBe(true);
    expect(selectRows).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(60 * 1000);
    selectRows.mockResolvedValue([{ stopId: '22030_2' }, { stopId: '51240_1' }]);
    expect(await new D1KnownStopIds(d1).hasPair(id('99999_1'), id('51240_'))).toBe(false);
    expect(selectRows).toHaveBeenCalledTimes(2);
  });

  it('停留所表が空のときは判定せずに通す', async () => {
    selectRows.mockResolvedValue([]);

    expect(await new D1KnownStopIds(d1).hasPair(id('99999_1'), id('51240_'))).toBe(true);
  });
});
