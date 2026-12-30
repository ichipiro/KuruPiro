import { IRealtimeRepository } from '@/domain/repositories';
import { TripUpdate } from '@/domain/entities/TripUpdate';
import { TripId } from '@/domain/value-objects/identifiers';
import type { Env } from '@/types';
import type { CachedRealtimeData, TripUpdateRaw } from '@/infrastructure/external/durable-objects/types';
import { mapRawToTripUpdate } from './mapRawToTripUpdate';

/** スナップショットのR2キー（realtimeCache.ts のポーラーが書く先と一致させること） */
const SNAPSHOT_KEY = 'realtime/trip-updates.json';

/** この時間以内に同期済みならR2にも触れない（ポーラーの更新周期と同じ） */
const FRESH_MS = 15_000;

/** R2読み取りの上限時間。超えたら手元のキャッシュで応答する */
const R2_TIMEOUT_MS = 2_500;

/**
 * 進行中の同期をこれ以上は待たず、共有もしない時間
 *
 * 正常な同期は取得と本文の読み出しにそれぞれ R2_TIMEOUT_MS を掛けるので、
 * 長くても約 2 × R2_TIMEOUT_MS で決着する。それを過ぎても残っている進行中の
 * 同期は決着しないものとみなし、待つ側は自分のタイマーで打ち切り、
 * 次の同期は新しく始める。
 */
const SYNC_ABANDON_MS = 2 * R2_TIMEOUT_MS + 500;

/** これより古いスナップショットは提供しない（誤解を招く遅延情報を出さない上限） */
const MAX_STALE_MS = 5 * 60_000;

/** スナップショットがこの齢を超えていたらポーラー(DO)のalarm復活を裏で促す */
const WATCHDOG_AGE_MS = 45_000;

interface SnapshotCacheState {
  /** R2オブジェクトのETag（条件付き読み取りで転送をスキップするため） */
  etag: string;
  /** ポーラーがフィードを取得した時刻 */
  fetchedAt: number;
  /** このisolateがR2と同期した時刻 */
  syncedAt: number;
  rawByTripId: Map<string, TripUpdateRaw>;
  /** エンティティ変換の遅延メモ（要求されたトリップだけ変換する） */
  entities: Map<string, TripUpdate>;
}

/**
 * isolate単位のスナップショットキャッシュ
 *
 * Worker isolateはユーザートラフィックで温まり続けるため、
 * ここでの保持はDOと違い実際に機能する。
 */
let isolateCache: SnapshotCacheState | null = null;
interface SyncInFlight {
  promise: Promise<void>;
  /** 同期を始めた時刻（SYNC_ABANDON_MS を過ぎたものは共有しない） */
  startedAt: number;
}

/** 同期の単一飛行（同時リクエストが同じR2読み取りを共有する） */
let syncInFlight: SyncInFlight | null = null;

/**
 * テスト用: isolateキャッシュを破棄する
 * @internal
 */
export function resetSnapshotCache(): void {
  isolateCache = null;
  syncInFlight = null;
}

/**
 * R2スナップショットからリアルタイム情報を読むリポジトリ
 *
 * ## 設計の背景
 * 旧実装はリクエストごとにDOへ問い合わせていたが、無料プランのDOは
 * トラフィック下でも約20秒ごとにisolateがリサイクルされ、コールドブートが
 * 時々数秒固まる（実測: タイムアウト全件がブートと完全相関、約10%の
 * リクエストがwallTime約5秒）。本リポジトリはDO(ポーラー)が15秒ごとに
 * R2へ書くスナップショットを読むだけにし、読み取り経路からDOを排除する。
 *
 * - 15秒以内に同期済み: R2にも触れず即応答
 * - それ以外: R2をETag条件付きで読む（変わっていなければ本文転送なし）
 * - R2が遅い/失敗: 手元のキャッシュ（5分まで）で応答し、鮮度より可用性を優先
 * - スナップショットが5分超に古い: R2読み取りの成否によらずリアルタイムなし
 *   として扱う（ポーラー無音死でR2に残った最終スナップショットを無期限提供しない）
 * - スナップショットが45秒超に古い: ポーラーのalarm復活を waitUntil で促す
 *   （読み取り経路がDOを呼ばなくなったことで生じる「alarm無音死」への保険）
 */
export class SnapshotRealtimeRepository implements IRealtimeRepository {
  private doStub: DurableObjectStub;

  /**
   * このリクエストで最初に確定した提供判定のピン留め
   *
   * 本インスタンスはServiceFactory経由でリクエストごとに生成される。
   * 応答ボディの組み立て後に鮮度ヘッダ用の getLastUpdatedAt() が走るため、
   * その間にFRESH_MS/MAX_STALE_MS境界を跨いで再同期・再判定すると
   * ヘッダとボディが乖離する。最初の判定を保持し、鮮度報告はこれを使う
   * （データ提供の経路には影響しない）。
   * undefined = 未判定 / null = リアルタイムなしで確定
   */
  private servedSnapshot: SnapshotCacheState | null | undefined;

  constructor(
    private readonly env: Env,
    private readonly executionCtx?: ExecutionContext
  ) {
    const id = env.REALTIME_CACHE.idFromName('realtime-cache');
    this.doStub = env.REALTIME_CACHE.get(id);
  }

  async getAllTripUpdates(): Promise<TripUpdate[]> {
    const cache = await this.ensureData();
    if (!cache) return [];
    return [...cache.rawByTripId.keys()].map((tripId) => this.entityOf(cache, tripId)!);
  }

  async getTripUpdate(tripId: TripId): Promise<TripUpdate | undefined> {
    const cache = await this.ensureData();
    if (!cache) return undefined;
    return this.entityOf(cache, tripId.value);
  }

  async getLastUpdatedAt(): Promise<number | null> {
    // 応答の組み立てに使った提供判定をそのまま報告する（ヘッダとボディの整合）。
    // 再同期・再判定をしないので、R2障害時に読み取りを上乗せすることもない。
    // 未判定（このリクエストでまだ提供していない）場合のみ通常経路で確定させる
    if (this.servedSnapshot === undefined) {
      await this.ensureData();
    }
    return this.servedSnapshot?.fetchedAt ?? null;
  }

  async getTripUpdatesForTrips(tripIds: TripId[]): Promise<Map<string, TripUpdate>> {
    const result = new Map<string, TripUpdate>();
    const cache = await this.ensureData();
    if (!cache) return result;
    for (const tripId of tripIds) {
      const entity = this.entityOf(cache, tripId.value);
      if (entity) {
        result.set(tripId.value, entity);
      }
    }
    return result;
  }

  /**
   * リアルタイムデータを強制更新（ポーラーに即時取得させ、手元キャッシュを破棄）
   */
  async forceUpdate(): Promise<void> {
    await this.doStub.fetch('https://fake-host/update');
    resetSnapshotCache();
    // 明示的な無効化なので、提供判定のピン留めも取り直す
    this.servedSnapshot = undefined;
  }

  /**
   * 要求されたトリップだけエンティティに変換する（遅延変換）
   *
   * スナップショット全体は約250便・4,000超の停留所更新を含み、全件変換は
   * コールドisolateのCPUを無駄に使うため、使う分だけ変換してメモ化する。
   */
  private entityOf(cache: SnapshotCacheState, tripId: string): TripUpdate | undefined {
    const memoized = cache.entities.get(tripId);
    if (memoized) return memoized;
    const raw = cache.rawByTripId.get(tripId);
    if (!raw) return undefined;
    const entity = mapRawToTripUpdate(raw);
    cache.entities.set(tripId, entity);
    return entity;
  }

  private async ensureData(): Promise<SnapshotCacheState | null> {
    try {
      const resolved = await this.resolveSnapshot();
      // 最初の提供判定をリクエスト内でピン留めする
      // （nullの「リアルタイムなし」判定も保持するため ??= は使えない）
      if (this.servedSnapshot === undefined) {
        this.servedSnapshot = resolved;
      }
      return resolved;
    } catch (error) {
      // 失敗＝このリクエストはリアルタイムなしで応答する、という判定として固定し、
      // 同一リクエスト内の鮮度取得がR2読み取りを再試行しないようにする
      if (this.servedSnapshot === undefined) {
        this.servedSnapshot = null;
      }
      throw error;
    }
  }

  private async resolveSnapshot(): Promise<SnapshotCacheState | null> {
    const cache = isolateCache;
    if (cache && Date.now() - cache.syncedAt < FRESH_MS) {
      this.scheduleWatchdog(cache);
      return this.unlessStale(cache);
    }

    try {
      await this.sync();
    } catch (error) {
      // R2が遅い/失敗しても、新しめのキャッシュがあればそれで応答する
      const fallback = isolateCache;
      if (fallback && Date.now() - fallback.fetchedAt < MAX_STALE_MS) {
        console.warn('[SnapshotRealtime] R2 read failed, serving cached snapshot:', error);
        this.scheduleWatchdog(fallback);
        return fallback;
      }
      throw error;
    }

    const synced = isolateCache;
    if (synced) {
      this.scheduleWatchdog(synced);
    }
    return this.unlessStale(synced);
  }

  /**
   * MAX_STALE_MSを超えたスナップショットはリアルタイムなし扱いにする
   *
   * ポーラーが無音死するとR2の最終スナップショットは同期自体には成功し続ける。
   * 成功経路にも鮮度上限をかけ、呼び出し側を時刻表のみの表示へ自然に退化させる
   * （キャッシュ自体は破棄せず、watchdogによる復活要求は呼び出し元が済ませている）。
   */
  private unlessStale(cache: SnapshotCacheState | null): SnapshotCacheState | null {
    if (!cache) return null;
    return Date.now() - cache.fetchedAt >= MAX_STALE_MS ? null : cache;
  }

  /**
   * R2と同期する（単一飛行）
   *
   * 進行中の同期は同じisolateの別リクエストと共有するが、待つ側は
   * 自分のリクエストの中で作ったタイマーで待ち時間を区切る。同期を始めた
   * リクエストが途中で打ち切られて決着しないままになっても、待つ側は
   * タイムアウトとして既存の退避（手元のキャッシュ / 時刻表のみ）に入り、
   * SYNC_ABANDON_MS を過ぎた同期は捨てて新しく読み直す。
   */
  private sync(): Promise<void> {
    const now = Date.now();
    let entry = syncInFlight;
    if (!entry || now - entry.startedAt >= SYNC_ABANDON_MS) {
      const created: SyncInFlight = { promise: this.readSnapshot(), startedAt: now };
      entry = created;
      syncInFlight = created;
      const settled = created.promise
        .catch(() => undefined)
        .finally(() => {
          // 捨てた古い同期があとで決着しても、新しい同期の登録は消さない
          if (syncInFlight === created) {
            syncInFlight = null;
          }
        });
      // 応答後・切断後も同期を最後まで走らせ、片付けを済ませる
      this.executionCtx?.waitUntil(settled);
    }
    const remaining = SYNC_ABANDON_MS - (now - entry.startedAt);
    return this.withTimeout(entry.promise, remaining, 'R2 sync wait');
  }

  private async readSnapshot(): Promise<void> {
    const known = isolateCache;
    const get = known
      ? this.env.REALTIME_BUCKET.get(SNAPSHOT_KEY, {
          onlyIf: { etagDoesNotMatch: known.etag },
        })
      : this.env.REALTIME_BUCKET.get(SNAPSHOT_KEY);

    const object = await this.withTimeout(get, R2_TIMEOUT_MS, 'R2 read');

    if (object === null) {
      // スナップショット未作成（初回デプロイ直後など）。
      // ポーラーの起動を促し、今回はリアルタイムなしで進む
      this.pingPoller();
      return;
    }

    // 条件付き読み取りでETag一致（= 変わっていない）の場合、bodyなしで返る
    // （R2の実装差異に備え、bodyが無い・null・undefinedのいずれも未変更として扱う）
    if (!('body' in object) || !object.body) {
      if (known) {
        known.syncedAt = Date.now();
      }
      return;
    }

    const data = (await this.withTimeout(object.json(), R2_TIMEOUT_MS, 'R2 read')) as CachedRealtimeData;
    isolateCache = {
      // httpEtagは引用符付き（`"abc..."`）で、onlyIfに渡すとR2が
      // 「Conditional ETag should not be wrapped in quotes」で拒否する。
      // 条件付き読み取りには引用符なしの etag を使うこと
      etag: object.etag,
      fetchedAt: data.fetchedAt,
      syncedAt: Date.now(),
      rawByTripId: new Map(data.tripUpdates.map((raw) => [raw.tripId, raw])),
      entities: new Map(),
    };
  }

  private withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
  }

  /**
   * スナップショットが古くなっていたら、ポーラーのalarm復活を裏で促す
   */
  private scheduleWatchdog(cache: SnapshotCacheState): void {
    if (Date.now() - cache.fetchedAt <= WATCHDOG_AGE_MS) {
      return;
    }
    this.pingPoller();
  }

  private pingPoller(): void {
    const ping = this.doStub
      .fetch('https://fake-host/ensure-alarm')
      .then((response) => response.arrayBuffer())
      .then(() => undefined)
      .catch(() => undefined);
    if (this.executionCtx) {
      this.executionCtx.waitUntil(ping);
    }
  }
}
