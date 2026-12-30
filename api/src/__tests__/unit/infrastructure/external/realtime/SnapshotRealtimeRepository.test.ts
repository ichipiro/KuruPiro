import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  SnapshotRealtimeRepository,
  resetSnapshotCache,
} from '@/infrastructure/external/realtime/SnapshotRealtimeRepository';
import { TripId } from '@/domain/value-objects/identifiers';
import type { CachedRealtimeData } from '@/infrastructure/external/durable-objects/types';
import type { Env } from '@/types';

describe('SnapshotRealtimeRepository', () => {
  const feed: CachedRealtimeData = {
    fetchedAt: 1759000000000,
    tripUpdates: [
      {
        tripId: 'trip1',
        stopTimeUpdates: [
          { stopSequence: 3, stopId: 'stop_a', arrivalDelay: 60, arrivalTime: 1759000100 },
        ],
      },
      { tripId: 'trip2', stopTimeUpdates: [] },
    ],
  };

  let r2Get: ReturnType<typeof vi.fn>;
  let doFetch: ReturnType<typeof vi.fn>;
  let env: Env;
  let waitUntilPromises: Promise<unknown>[];
  let ctx: ExecutionContext;

  /** R2スタブ: onlyIf.etagDoesNotMatch を本物同様に解釈する */
  const makeR2 = (data: CachedRealtimeData | null, etag = 'etag-1') => {
    r2Get = vi.fn(async (_key: string, options?: { onlyIf?: { etagDoesNotMatch?: string } }) => {
      const condition = options?.onlyIf?.etagDoesNotMatch;
      // 本物のR2は引用符付きETag（httpEtag）を条件に渡すと例外を投げる
      // （2026-10-30 本番障害の再現: 温まったisolateの同期が全滅した）
      if (condition?.startsWith('"')) {
        throw new Error(`Conditional ETag should not be wrapped in quotes (${condition}).`);
      }
      if (data === null) return null;
      if (condition === etag) {
        // 条件不成立（= 変わっていない）: bodyなしのR2Object相当
        return { etag, httpEtag: `"${etag}"` };
      }
      return {
        etag,
        httpEtag: `"${etag}"`,
        body: {},
        json: async () => data,
      };
    });
    return { get: r2Get, put: vi.fn() };
  };

  const makeEnv = (data: CachedRealtimeData | null, etag?: string) =>
    ({
      REALTIME_BUCKET: makeR2(data, etag),
      REALTIME_CACHE: {
        idFromName: vi.fn().mockReturnValue('id'),
        get: vi.fn().mockReturnValue({
          fetch: (doFetch = vi.fn(async () => new Response('{}'))),
        }),
      },
    }) as unknown as Env;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(feed.fetchedAt);
    resetSnapshotCache();
    env = makeEnv(feed);
    waitUntilPromises = [];
    ctx = {
      waitUntil: (p: Promise<unknown>) => waitUntilPromises.push(p),
      passThroughOnException: vi.fn(),
    } as unknown as ExecutionContext;
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('should read the snapshot from R2 and map requested trips lazily', async () => {
    const repo = new SnapshotRealtimeRepository(env, ctx);

    const updates = await repo.getTripUpdatesForTrips([
      TripId.fromString('trip1'),
      TripId.fromString('unknown'),
    ]);

    expect([...updates.keys()]).toEqual(['trip1']);
    expect(updates.get('trip1')?.findStopTimeUpdate(3)?.getRepresentativeDelay().seconds).toBe(60);
    expect(r2Get).toHaveBeenCalledTimes(1);
    // DOには一切触れない（読み取り経路からDO排除）
    expect(doFetch).not.toHaveBeenCalled();
  });

  it('should not touch R2 again while the cache is fresh', async () => {
    await new SnapshotRealtimeRepository(env, ctx).getAllTripUpdates();

    const repo = new SnapshotRealtimeRepository(env, ctx);
    await repo.getTripUpdatesForTrips([TripId.fromString('trip1')]);
    await repo.getLastUpdatedAt();

    expect(r2Get).toHaveBeenCalledTimes(1);
  });

  it('should use a conditional read after freshness expires and keep the cache on etag match', async () => {
    await new SnapshotRealtimeRepository(env, ctx).getAllTripUpdates();

    vi.setSystemTime(feed.fetchedAt + 16_000);
    const updates = await new SnapshotRealtimeRepository(env, ctx).getAllTripUpdates();

    expect(updates).toHaveLength(2);
    expect(r2Get).toHaveBeenCalledTimes(2);
    // 2回目はETag条件付き
    expect(r2Get.mock.calls[1][1]?.onlyIf?.etagDoesNotMatch).toBe('etag-1');
    // 一致（未変更）なので再パースなし。同期時刻だけ進み、次はfresh扱い
    await new SnapshotRealtimeRepository(env, ctx).getAllTripUpdates();
    expect(r2Get).toHaveBeenCalledTimes(2);
  });

  it('should treat an R2Object with undefined body as unchanged (implementation variance)', async () => {
    await new SnapshotRealtimeRepository(env, ctx).getAllTripUpdates();

    vi.setSystemTime(feed.fetchedAt + 16_000);
    // bodyプロパティは存在するがundefined、という形で返る実装差異を再現
    (env.REALTIME_BUCKET.get as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({
      httpEtag: 'etag-1',
      body: undefined,
    });

    const updates = await new SnapshotRealtimeRepository(env, ctx).getAllTripUpdates();
    expect(updates).toHaveLength(2); // キャッシュ維持・クラッシュしない
  });

  it('should pick up a new snapshot version', async () => {
    await new SnapshotRealtimeRepository(env, ctx).getAllTripUpdates();

    const newerFeed: CachedRealtimeData = {
      fetchedAt: feed.fetchedAt + 15_000,
      tripUpdates: [{ tripId: 'trip3', stopTimeUpdates: [] }],
    };
    env = makeEnv(newerFeed, 'etag-2');
    vi.setSystemTime(feed.fetchedAt + 16_000);

    const updates = await new SnapshotRealtimeRepository(env, ctx).getAllTripUpdates();
    expect(updates.map((u) => u.tripId.value)).toEqual(['trip3']);
  });

  it('should serve the cached snapshot when R2 is slow or failing', async () => {
    await new SnapshotRealtimeRepository(env, ctx).getAllTripUpdates();

    vi.setSystemTime(feed.fetchedAt + 16_000);
    (env.REALTIME_BUCKET.get as unknown as ReturnType<typeof vi.fn>).mockRejectedValue(
      new Error('R2 down')
    );

    const updates = await new SnapshotRealtimeRepository(env, ctx).getTripUpdatesForTrips([
      TripId.fromString('trip1'),
    ]);

    expect(updates.get('trip1')).toBeDefined();
  });

  it('should throw when there is no snapshot and no cache (degrades upstream)', async () => {
    env = makeEnv(feed);
    (env.REALTIME_BUCKET.get as unknown as ReturnType<typeof vi.fn>).mockRejectedValue(
      new Error('R2 down')
    );

    await expect(new SnapshotRealtimeRepository(env, ctx).getAllTripUpdates()).rejects.toThrow();
  });

  it('should return empty when the snapshot object does not exist yet and ping the poller', async () => {
    env = makeEnv(null);

    const updates = await new SnapshotRealtimeRepository(env, ctx).getAllTripUpdates();

    expect(updates).toEqual([]);
    // ポーラーの起動を促す（初回デプロイ直後のブートストラップ）
    expect(doFetch).toHaveBeenCalledWith('https://fake-host/ensure-alarm');
  });

  it('should ping the poller when the snapshot is stale (alarm watchdog)', async () => {
    // fetchedAtが古いスナップショットを配信している状態
    const staleFeed: CachedRealtimeData = { ...feed, fetchedAt: feed.fetchedAt - 60_000 };
    env = makeEnv(staleFeed);

    await new SnapshotRealtimeRepository(env, ctx).getAllTripUpdates();

    expect(doFetch).toHaveBeenCalledWith('https://fake-host/ensure-alarm');
    expect(waitUntilPromises.length).toBeGreaterThan(0);
  });

  it('should share a single in-flight R2 read among concurrent requests', async () => {
    const [a, b] = await Promise.all([
      new SnapshotRealtimeRepository(env, ctx).getAllTripUpdates(),
      new SnapshotRealtimeRepository(env, ctx).getTripUpdatesForTrips([TripId.fromString('trip2')]),
    ]);

    expect(a).toHaveLength(2);
    expect(b.get('trip2')).toBeDefined();
    expect(r2Get).toHaveBeenCalledTimes(1);
  });

  describe('in-flight sync that never settles', () => {
    /** 決着したかどうかを、タイマーを進めずに覗く */
    const isSettled = async (promise: Promise<unknown>) => {
      let settled = false;
      promise.then(
        () => (settled = true),
        () => (settled = true)
      );
      await Promise.resolve();
      await Promise.resolve();
      return settled;
    };

    /**
     * 同期を始めたリクエストが途中で打ち切られた状態を作る
     *
     * R2読み取りは決着せず、そのリクエストの中で作られたタイマーも発火しない
     * （打ち切られたリクエストのタスクは進まない）。
     */
    const startAbandonedSync = () => {
      r2Get.mockImplementationOnce(() => new Promise(() => {}));
      const timers = vi.spyOn(globalThis, 'setTimeout').mockImplementation((() => 0) as never);
      const abandoned = new SnapshotRealtimeRepository(env, ctx).getAllTripUpdates();
      timers.mockRestore();
      abandoned.catch(() => undefined);
      return abandoned;
    };

    it('should let a waiting request time out on its own and fall back to the cached snapshot', async () => {
      await new SnapshotRealtimeRepository(env, ctx).getAllTripUpdates();
      vi.setSystemTime(feed.fetchedAt + 16_000);
      startAbandonedSync();

      const waiting = new SnapshotRealtimeRepository(env, ctx).getTripUpdatesForTrips([
        TripId.fromString('trip1'),
      ]);
      await vi.advanceTimersByTimeAsync(10_000);

      expect(await isSettled(waiting)).toBe(true);
      expect((await waiting).get('trip1')).toBeDefined();
    });

    it('should let a waiting request reject (degrade to timetable only) when there is no cache', async () => {
      startAbandonedSync();

      const waiting = new SnapshotRealtimeRepository(env, ctx).getAllTripUpdates();
      waiting.catch(() => undefined);
      await vi.advanceTimersByTimeAsync(10_000);

      expect(await isSettled(waiting)).toBe(true);
      await expect(waiting).rejects.toThrow(/timed out/);
    });

    it('should start a new R2 read once the stuck sync is older than the abandon threshold', async () => {
      startAbandonedSync();
      expect(r2Get).toHaveBeenCalledTimes(1);

      vi.setSystemTime(feed.fetchedAt + 6_000);
      const updates = await new SnapshotRealtimeRepository(env, ctx).getAllTripUpdates();

      expect(r2Get).toHaveBeenCalledTimes(2);
      expect(updates).toHaveLength(2);
    });

    it('should not clear the newer in-flight sync when the abandoned one settles late', async () => {
      let resolveOld!: (value: null) => void;
      r2Get.mockImplementationOnce(() => new Promise((resolve) => (resolveOld = resolve)));
      const timers = vi.spyOn(globalThis, 'setTimeout').mockImplementation((() => 0) as never);
      new SnapshotRealtimeRepository(env, ctx).getAllTripUpdates().catch(() => undefined);
      timers.mockRestore();

      vi.setSystemTime(feed.fetchedAt + 6_000);
      let resolveNew!: (value: unknown) => void;
      r2Get.mockImplementationOnce(() => new Promise((resolve) => (resolveNew = resolve)));
      const second = new SnapshotRealtimeRepository(env, ctx).getAllTripUpdates();
      expect(r2Get).toHaveBeenCalledTimes(2);

      // 古い同期があとで決着しても、新しい同期は共有され続ける
      resolveOld(null);
      await Promise.resolve();
      await Promise.resolve();
      const third = new SnapshotRealtimeRepository(env, ctx).getAllTripUpdates();
      expect(r2Get).toHaveBeenCalledTimes(2);

      resolveNew({ etag: 'etag-1', httpEtag: '"etag-1"', body: {}, json: async () => feed });
      expect(await second).toHaveLength(2);
      expect(await third).toHaveLength(2);
    });

    it('should register the sync with waitUntil of the request that started it', async () => {
      await new SnapshotRealtimeRepository(env, ctx).getAllTripUpdates();

      expect(waitUntilPromises).toHaveLength(1);
      await expect(waitUntilPromises[0]).resolves.toBeUndefined();
    });
  });

  it('should invalidate the cache on forceUpdate', async () => {
    const repo = new SnapshotRealtimeRepository(env, ctx);
    await repo.getAllTripUpdates();

    await repo.forceUpdate();
    await repo.getAllTripUpdates();

    expect(doFetch).toHaveBeenCalledWith('https://fake-host/update');
    expect(r2Get).toHaveBeenCalledTimes(2);
  });

  describe('staleness cap (MAX_STALE_MS)', () => {
    const MAX_STALE_MS = 5 * 60_000;

    it('should treat a snapshot at or beyond the cap as no realtime even when R2 read succeeds', async () => {
      // ポーラー無音死の再現: R2読み取り自体は成功するがfetchedAtが5分前のまま
      const deadFeed: CachedRealtimeData = { ...feed, fetchedAt: feed.fetchedAt - MAX_STALE_MS };
      env = makeEnv(deadFeed);
      const repo = new SnapshotRealtimeRepository(env, ctx);

      expect(await repo.getAllTripUpdates()).toEqual([]);
      expect(await repo.getTripUpdate(TripId.fromString('trip1'))).toBeUndefined();
      expect((await repo.getTripUpdatesForTrips([TripId.fromString('trip1')])).size).toBe(0);
      expect(await repo.getLastUpdatedAt()).toBeNull();
      // 提供は止めても、ポーラー復活の試み（watchdog）は維持する
      expect(doFetch).toHaveBeenCalledWith('https://fake-host/ensure-alarm');
    });

    it('should keep serving a snapshot that is just under the cap (4分59秒)', async () => {
      const agingFeed: CachedRealtimeData = {
        ...feed,
        fetchedAt: feed.fetchedAt - (MAX_STALE_MS - 1_000),
      };
      env = makeEnv(agingFeed);
      const repo = new SnapshotRealtimeRepository(env, ctx);

      expect(await repo.getAllTripUpdates()).toHaveLength(2);
      expect(await repo.getTripUpdate(TripId.fromString('trip1'))).toBeDefined();
      expect(await repo.getLastUpdatedAt()).toBe(agingFeed.fetchedAt);
    });

    it('should stop serving when the R2 snapshot stops advancing, including the fresh fast path', async () => {
      // t0: 正常に同期・提供
      await new SnapshotRealtimeRepository(env, ctx).getAllTripUpdates();

      // ポーラー無音死: R2オブジェクトは更新されない（ETag一致、fetchedAtは据え置き）
      vi.setSystemTime(feed.fetchedAt + MAX_STALE_MS);
      expect(await new SnapshotRealtimeRepository(env, ctx).getAllTripUpdates()).toEqual([]);
      expect(r2Get).toHaveBeenCalledTimes(2);

      // 直後（同期から15秒以内）のfresh早期return経路でも提供しない
      vi.setSystemTime(feed.fetchedAt + MAX_STALE_MS + 1_000);
      const repo = new SnapshotRealtimeRepository(env, ctx);
      expect(await repo.getAllTripUpdates()).toEqual([]);
      expect(await repo.getLastUpdatedAt()).toBeNull();
      expect(r2Get).toHaveBeenCalledTimes(2); // R2には触れていない = fresh経路の確認
      expect(doFetch).toHaveBeenCalledWith('https://fake-host/ensure-alarm');
    });

    it('should still throw when R2 fails and the cached snapshot is beyond the cap (fallback unchanged)', async () => {
      await new SnapshotRealtimeRepository(env, ctx).getAllTripUpdates();

      vi.setSystemTime(feed.fetchedAt + MAX_STALE_MS);
      (env.REALTIME_BUCKET.get as unknown as ReturnType<typeof vi.fn>).mockRejectedValue(
        new Error('R2 down')
      );

      await expect(new SnapshotRealtimeRepository(env, ctx).getAllTripUpdates()).rejects.toThrow();
    });

    it('should return the actual fetchedAt from getLastUpdatedAt while serving', async () => {
      const repo = new SnapshotRealtimeRepository(env, ctx);
      expect(await repo.getLastUpdatedAt()).toBe(feed.fetchedAt);
    });
  });

  describe('request-scoped freshness pinning', () => {
    const MAX_STALE_MS = 5 * 60_000;

    it('should report the freshness of the snapshot used for the body even after crossing the cap', async () => {
      const repo = new SnapshotRealtimeRepository(env, ctx);

      // 4分59秒時点でボディを組み立て（提供あり）
      vi.setSystemTime(feed.fetchedAt + MAX_STALE_MS - 1_000);
      expect(await repo.getAllTripUpdates()).toHaveLength(2);

      // ヘッダ付与時には5分を跨いでいても、提供したボディと同じ鮮度を報告する
      vi.setSystemTime(feed.fetchedAt + MAX_STALE_MS + 1_000);
      expect(await repo.getLastUpdatedAt()).toBe(feed.fetchedAt);
    });

    it('should keep reporting no realtime when the body was built without it, even if a fresh snapshot appears', async () => {
      // stale判定でボディを組み立て（提供なし）
      const deadFeed: CachedRealtimeData = { ...feed, fetchedAt: feed.fetchedAt - MAX_STALE_MS };
      env = makeEnv(deadFeed);
      const repo = new SnapshotRealtimeRepository(env, ctx);
      expect(await repo.getAllTripUpdates()).toEqual([]);

      // ポーラー復活: 新鮮なスナップショットがR2に現れる
      const revivedFeed: CachedRealtimeData = { ...feed, fetchedAt: feed.fetchedAt + 16_000 };
      (env.REALTIME_BUCKET.get as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({
        etag: 'etag-2',
        httpEtag: '"etag-2"',
        body: {},
        json: async () => revivedFeed,
      });
      vi.setSystemTime(feed.fetchedAt + 16_000);

      // 同一リクエスト内の鮮度報告はボディの判定（提供なし）と一致させる
      expect(await repo.getLastUpdatedAt()).toBeNull();
      // 別リクエスト（新インスタンス）は新しい鮮度を報告する
      expect(await new SnapshotRealtimeRepository(env, ctx).getLastUpdatedAt()).toBe(
        revivedFeed.fetchedAt
      );
    });

    it('should not report a newer snapshot picked up after the body was built (FRESH_MS boundary)', async () => {
      const repo = new SnapshotRealtimeRepository(env, ctx);
      expect(await repo.getAllTripUpdates()).toHaveLength(2);

      // 15秒周期の次のスナップショットがR2に現れ、FRESH_MSも切れている
      const newerFeed: CachedRealtimeData = { ...feed, fetchedAt: feed.fetchedAt + 15_000 };
      (env.REALTIME_BUCKET.get as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({
        etag: 'etag-2',
        httpEtag: '"etag-2"',
        body: {},
        json: async () => newerFeed,
      });
      vi.setSystemTime(feed.fetchedAt + 16_000);

      // ボディを組み立てたスナップショットの鮮度のまま（新しい方を先取りしない）
      expect(await repo.getLastUpdatedAt()).toBe(feed.fetchedAt);
    });

    it('should not retry the R2 read for freshness after the sync already failed in this request', async () => {
      (env.REALTIME_BUCKET.get as unknown as ReturnType<typeof vi.fn>).mockRejectedValue(
        new Error('R2 down')
      );
      const repo = new SnapshotRealtimeRepository(env, ctx);

      await expect(repo.getAllTripUpdates()).rejects.toThrow();
      expect(r2Get).toHaveBeenCalledTimes(1);

      // 鮮度取得はnullで即答し、R2読み取り（2.5秒タイムアウト）を上乗せしない
      expect(await repo.getLastUpdatedAt()).toBeNull();
      expect(r2Get).toHaveBeenCalledTimes(1);
    });
  });
});
