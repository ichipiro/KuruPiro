import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { StopId } from '@/domain/value-objects/identifiers';
import { GTFSTime } from '@/domain/value-objects/time';
import type { IFindTripsQuery } from '@/domain/queries';

const selectRows = vi.fn<() => Promise<Array<{ stopId: string }>>>();

vi.mock('@/db/client', () => ({
  getDBClient: () => ({
    select: () => ({ from: () => selectRows() }),
  }),
}));

const { D1KnownStopIds, clearKnownStopIdsCache } = await import(
  '@/infrastructure/persistence/queries/KnownStopIds'
);
const { CachedFindTripsQuery, clearTimetableMemoryCache } = await import(
  '@/infrastructure/persistence/queries/CachedFindTripsQuery'
);

const id = (value: string) => StopId.fromString(value);

const ROWS = [
  { stopId: '22030_2' },
  { stopId: '24140_1' },
  { stopId: '51240_1' },
  { stopId: '51240_2' },
  { stopId: '10_2' },
  { stopId: '1000_1' },
];

/** 決着したかどうかを、タイマーを進めずに覗く */
async function isSettled(promise: Promise<unknown>): Promise<boolean> {
  let settled = false;
  promise.then(
    () => (settled = true),
    () => (settled = true)
  );
  for (let i = 0; i < 5; i++) await Promise.resolve();
  return settled;
}

describe('D1KnownStopIds', () => {
  const d1 = {} as D1Database;
  let waitUntilPromises: Promise<unknown>[];
  let ctx: ExecutionContext;

  /** 裏で走らせた読み込みを終わらせる */
  const flushBackground = () => Promise.all(waitUntilPromises);

  /** 一覧を読み込み済みの状態にする */
  const warmUp = async () => {
    await new D1KnownStopIds(d1, ctx).hasPair(id('22030_2'), id('51240_'));
    await flushBackground();
  };

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-31T00:00:00Z'));
    clearKnownStopIdsCache();
    selectRows.mockReset();
    selectRows.mockResolvedValue(ROWS);
    waitUntilPromises = [];
    ctx = {
      waitUntil: (p: Promise<unknown>) => waitUntilPromises.push(p),
      passThroughOnException: vi.fn(),
    } as unknown as ExecutionContext;
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('実在する出発地と目的地（完全一致・前方一致）の組を通す', async () => {
    await warmUp();
    const known = new D1KnownStopIds(d1, ctx);

    expect(await known.hasPair(id('22030_2'), id('51240_'))).toBe(true);
    expect(await known.hasPair(id('24140_1'), id('10_'))).toBe(true);
    expect(await known.hasPair(id('22030_2'), id('51240_2'))).toBe(true);
  });

  it('存在しない出発地・目的地を含む組は通さない', async () => {
    await warmUp();
    const known = new D1KnownStopIds(d1, ctx);

    expect(await known.hasPair(id('99999_1'), id('51240_'))).toBe(false);
    expect(await known.hasPair(id('22030_2'), id('51240_9'))).toBe(false);
    expect(await known.hasPair(id('22030_2'), id('99999_'))).toBe(false);
    // 前方一致は `_` まで含めて照合する（'10_' は '1000_1' に当たらない）
    expect(await known.hasPair(id('22030_2'), id('100_'))).toBe(false);
    // 出発地は前方一致にしない
    expect(await known.hasPair(id('22030_'), id('51240_'))).toBe(false);
  });

  it('一覧が無いときは待たずに通し、読み込みを waitUntil に回す', async () => {
    const result = await new D1KnownStopIds(d1, ctx).hasPair(id('99999_1'), id('51240_'));

    expect(result).toBe(true);
    expect(selectRows).toHaveBeenCalledTimes(1);
    expect(waitUntilPromises).toHaveLength(1);

    // 読み込みが終われば、次のリクエストから判定する
    await flushBackground();
    expect(await new D1KnownStopIds(d1, ctx).hasPair(id('99999_1'), id('51240_'))).toBe(false);
  });

  it('D1が応答しなくても、判定は待たずにすぐ返る', async () => {
    selectRows.mockImplementation(() => new Promise(() => {}));

    const pending = new D1KnownStopIds(d1, ctx).hasPair(id('22030_2'), id('51240_'));

    expect(await isSettled(pending)).toBe(true);
    expect(await pending).toBe(true);
  });

  it('読み込み中に来たリクエストは、読み込みを重ねて始めない', async () => {
    selectRows.mockImplementation(() => new Promise(() => {}));

    await new D1KnownStopIds(d1, ctx).hasPair(id('22030_2'), id('51240_'));
    await new D1KnownStopIds(d1, ctx).hasPair(id('24140_1'), id('10_'));
    await new D1KnownStopIds(d1, ctx).hasPair(id('24140_1'), id('51240_'));

    expect(selectRows).toHaveBeenCalledTimes(1);
  });

  it('一覧は1時間使い、古くなったら古い一覧で判定しながら読み直す', async () => {
    await warmUp();
    expect(selectRows).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(30 * 60 * 1000);
    await new D1KnownStopIds(d1, ctx).hasPair(id('22030_2'), id('51240_'));
    expect(selectRows).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(30 * 60 * 1000);
    selectRows.mockImplementation(() => new Promise(() => {}));
    // 読み直しが終わらなくても、古い一覧で判定を続ける
    expect(await new D1KnownStopIds(d1, ctx).hasPair(id('99999_1'), id('51240_'))).toBe(false);
    expect(selectRows).toHaveBeenCalledTimes(2);
  });

  it('読み直しが失敗し続けて一覧が24時間より古くなったら、判定せずに通す', async () => {
    await warmUp();
    selectRows.mockRejectedValue(new Error('D1 unavailable'));
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    // 24時間未満は古い一覧で判定を続ける
    vi.advanceTimersByTime(24 * 60 * 60 * 1000 - 1);
    expect(await new D1KnownStopIds(d1, ctx).hasPair(id('99999_1'), id('51240_'))).toBe(false);
    await flushBackground();

    // 24時間を過ぎたら判定しない（一覧に無い新しい停留所の組も通す）
    vi.advanceTimersByTime(1);
    expect(await new D1KnownStopIds(d1, ctx).hasPair(id('99999_1'), id('51240_'))).toBe(true);

    // 読み直しは続け、成功すれば判定を再開する
    vi.advanceTimersByTime(60 * 1000);
    selectRows.mockResolvedValue(ROWS);
    await new D1KnownStopIds(d1, ctx).hasPair(id('22030_2'), id('51240_'));
    await flushBackground();
    expect(await new D1KnownStopIds(d1, ctx).hasPair(id('99999_1'), id('51240_'))).toBe(false);
  });

  it('読み込みに失敗したときは判定せずに通し、1分間は読み直さない', async () => {
    selectRows.mockRejectedValue(new Error('D1 unavailable'));
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    expect(await new D1KnownStopIds(d1, ctx).hasPair(id('99999_1'), id('51240_'))).toBe(true);
    await flushBackground();
    expect(await new D1KnownStopIds(d1, ctx).hasPair(id('99999_1'), id('51240_'))).toBe(true);
    expect(selectRows).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(60 * 1000);
    selectRows.mockResolvedValue(ROWS);
    await new D1KnownStopIds(d1, ctx).hasPair(id('99999_1'), id('51240_'));
    await flushBackground();
    expect(selectRows).toHaveBeenCalledTimes(2);
    expect(await new D1KnownStopIds(d1, ctx).hasPair(id('99999_1'), id('51240_'))).toBe(false);
  });

  it('停留所表が空のときは一覧として採用せず、判定せずに通す', async () => {
    selectRows.mockResolvedValue([]);

    await new D1KnownStopIds(d1, ctx).hasPair(id('99999_1'), id('51240_'));
    await flushBackground();

    expect(await new D1KnownStopIds(d1, ctx).hasPair(id('99999_1'), id('51240_'))).toBe(true);
  });

  it('弾いた件数を、停留所IDを含めずに間隔を空けて記録する', async () => {
    await warmUp();
    const log = vi.mocked(console.log);
    const known = new D1KnownStopIds(d1, ctx);

    await known.hasPair(id('99999_1'), id('51240_'));
    await known.hasPair(id('99998_1'), id('51240_'));
    await known.hasPair(id('99997_1'), id('51240_'));
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0][0]).toContain('1 unknown stop pair');

    vi.advanceTimersByTime(60 * 1000);
    await known.hasPair(id('99996_1'), id('51240_'));
    expect(log).toHaveBeenCalledTimes(2);
    expect(log.mock.calls[1][0]).toContain('3 unknown stop pair');
    expect(log.mock.calls.flat().join(' ')).not.toContain('9999');
  });

  it('D1が応答しないときも、KVに載っている組は待たずに返る（CachedFindTripsQuery経由）', async () => {
    clearTimetableMemoryCache();
    selectRows.mockImplementation(() => new Promise(() => {}));
    const inner: IFindTripsQuery = { findByStopsAndDate: vi.fn(() => new Promise<never>(() => {})) };
    const kv = {
      get: vi.fn(async () => [
        {
          tripId: 'trip1',
          arrivalTime: '10:30:00',
          stopSequence: 5,
          routeShortName: '1',
          destinationStopId: '51240_1',
          destinationLabel: '横川駅',
          serviceId: 'weekday',
        },
      ]),
      put: vi.fn(),
    } as unknown as KVNamespace;
    const query = new CachedFindTripsQuery(inner, kv, ctx, false, new D1KnownStopIds(d1, ctx));

    const pending = query.findByStopsAndDate(id('22030_2'), id('51240_'), '20261231', 3);

    expect(await isSettled(pending)).toBe(true);
    const result = await pending;
    expect(result).toHaveLength(1);
    expect(result[0].arrivalTime).toEqual(GTFSTime.fromString('10:30:00'));
    expect(inner.findByStopsAndDate).not.toHaveBeenCalled();
  });
});
