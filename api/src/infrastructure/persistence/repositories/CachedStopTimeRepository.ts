import type { IStopTimeRepository } from '@/domain/repositories';
import type { StopTime } from '@/domain/entities/StopTime';
import { StopId, TripId } from '@/domain/value-objects/identifiers';
import type { LookupGuard } from '@/infrastructure/persistence/queries/CachedFindTripsQuery';

/**
 * isolateメモリ上の停車順序キャッシュの保持時間（ミリ秒）: 1時間
 *
 * 停車順序はGTFS静的データの取り込み（D1切り替え）でしか変わらない。
 * 停留所名のメモリキャッシュ（CachedStopNameRepository）と同じ保持時間にそろえる。
 */
const MEMORY_TTL_MS = 60 * 60 * 1000;

/**
 * メモリキャッシュのエントリ数上限（トリップ×停留所の組の数）
 *
 * 1つの経由地付き検索で使うのは「便の数 × (出発地・経由地・目的地の数)」で、
 * 数百件程度。超過時は挿入が古いものから捨てる。
 */
const MEMORY_MAX_ENTRIES = 5000;

/** `${tripId}\u0000${stopId}` → { 失効時刻, 停車順序（停車しないなら null） } */
const sequenceCache = new Map<string, { expiresAt: number; sequence: number | null }>();

/**
 * メモリキャッシュを空にする（テスト用）
 *
 * モジュールレベルの状態はテストケースをまたいで残るため、
 * beforeEachで呼んで独立性を保つ。
 */
export function clearStopSequenceMemoryCache(): void {
  sequenceCache.clear();
}

function cacheKey(tripId: string, stopId: string): string {
  return `${tripId}\u0000${stopId}`;
}

function memoryGet(key: string): { sequence: number | null } | null {
  const entry = sequenceCache.get(key);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    sequenceCache.delete(key);
    return null;
  }
  return entry;
}

function memorySet(key: string, sequence: number | null): void {
  if (!sequenceCache.has(key) && sequenceCache.size >= MEMORY_MAX_ENTRIES) {
    const oldest = sequenceCache.keys().next().value;
    if (oldest !== undefined) {
      sequenceCache.delete(oldest);
    }
  }
  sequenceCache.set(key, { expiresAt: Date.now() + MEMORY_TTL_MS, sequence });
}

/**
 * 経由地フィルタ用の停車順序をisolateメモリでキャッシュするデコレーター
 *
 * 経由地付きの検索は、時刻表がメモリやKVに当たっても、便ごとの停車順序を
 * 毎回D1へ問い合わせていた。停車順序はトリップと停留所の組で決まり、
 * 改正まで変わらないので、組ごとに（停車しないことも含めて）覚えておき、
 * メモリに無い組だけをD1へ問い合わせる。
 *
 * それ以外のメソッドはそのまま委譲する。
 */
export class CachedStopTimeRepository implements IStopTimeRepository {
  /**
   * @param lookupGuard キャッシュ外の検索の回数確認。停車順序をD1へ問い合わせるとき、
   *   時刻表の検索と同じ仕組みで1件として数える
   */
  constructor(
    private readonly inner: IStopTimeRepository,
    private readonly lookupGuard?: LookupGuard
  ) {}

  findByTripId(tripId: TripId): Promise<StopTime[]> {
    return this.inner.findByTripId(tripId);
  }

  findByTripIds(tripIds: TripId[]): Promise<Map<string, StopTime[]>> {
    return this.inner.findByTripIds(tripIds);
  }

  findByStopId(stopId: StopId): Promise<StopTime[]> {
    return this.inner.findByStopId(stopId);
  }

  findByTripAndStop(tripId: TripId, stopId: StopId): Promise<StopTime | undefined> {
    return this.inner.findByTripAndStop(tripId, stopId);
  }

  async findStopSequences(
    tripIds: TripId[],
    stopIds: StopId[]
  ): Promise<Map<string, Map<string, number>>> {
    const uniqueTripIds = [...new Set(tripIds.map((id) => id.value))];
    const uniqueStopIds = [...new Set(stopIds.map((id) => id.value))];

    const result = new Map<string, Map<string, number>>();
    const missingTrips = new Set<string>();
    const missingStops = new Set<string>();

    for (const tripId of uniqueTripIds) {
      for (const stopId of uniqueStopIds) {
        const cached = memoryGet(cacheKey(tripId, stopId));
        if (!cached) {
          missingTrips.add(tripId);
          missingStops.add(stopId);
        } else if (cached.sequence !== null) {
          setSequence(result, tripId, stopId, cached.sequence);
        }
      }
    }

    if (missingTrips.size === 0) {
      return result;
    }

    if (this.lookupGuard) {
      await this.lookupGuard.precheck();
      await this.lookupGuard.consume();
    }

    // メモリに無い組を含むトリップ×停留所だけを問い合わせ、答えの無い組は「停車しない」として覚える
    const fetched = await this.inner.findStopSequences(
      [...missingTrips].map((id) => TripId.fromString(id)),
      [...missingStops].map((id) => StopId.fromString(id))
    );
    for (const tripId of missingTrips) {
      const byStop = fetched.get(tripId);
      for (const stopId of missingStops) {
        const sequence = byStop?.get(stopId);
        memorySet(cacheKey(tripId, stopId), sequence ?? null);
        if (sequence !== undefined) {
          setSequence(result, tripId, stopId, sequence);
        }
      }
    }

    return result;
  }
}

function setSequence(
  result: Map<string, Map<string, number>>,
  tripId: string,
  stopId: string,
  sequence: number
): void {
  let byStop = result.get(tripId);
  if (!byStop) {
    byStop = new Map();
    result.set(tripId, byStop);
  }
  byStop.set(stopId, sequence);
}
