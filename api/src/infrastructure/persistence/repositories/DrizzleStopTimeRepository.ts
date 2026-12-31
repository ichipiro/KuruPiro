import { eq, and, asc, inArray } from 'drizzle-orm';
import { IStopTimeRepository } from '@/domain/repositories';
import { StopTime } from '@/domain/entities/StopTime';
import { TripId, StopId } from '@/domain/value-objects/identifiers';
import { getDBClient } from '@/db/client';
import { stopTimes } from '@/db/schema';
import { StopTimeMapper } from '../mappers';

/** D1が1つのクエリで受け付けるバインド変数の上限 */
const MAX_BOUND_PARAMETERS = 100;

/**
 * Drizzle ORMを使用したStopTimeリポジトリの実装
 */
export class DrizzleStopTimeRepository implements IStopTimeRepository {
  constructor(private readonly d1: D1Database) {}

  /**
   * トリップIDで停車時刻を検索（順序順）
   */
  async findByTripId(tripId: TripId): Promise<StopTime[]> {
    const db = getDBClient(this.d1);

    const results = await db
      .select()
      .from(stopTimes)
      .where(eq(stopTimes.tripId, tripId.value))
      .orderBy(asc(stopTimes.stopSequence));

    return results.map((record) => StopTimeMapper.toDomain(record));
  }

  /**
   * 複数のトリップIDの停車時刻をまとめて検索（順序順）
   */
  async findByTripIds(tripIds: TripId[]): Promise<Map<string, StopTime[]>> {
    const byTripId = new Map<string, StopTime[]>();

    const uniqueIds = [...new Set(tripIds.map((id) => id.value))];
    if (uniqueIds.length === 0) {
      return byTripId;
    }

    const db = getDBClient(this.d1);

    const results = await db
      .select()
      .from(stopTimes)
      .where(inArray(stopTimes.tripId, uniqueIds))
      .orderBy(asc(stopTimes.tripId), asc(stopTimes.stopSequence));

    for (const record of results) {
      const stopTime = StopTimeMapper.toDomain(record);
      const existing = byTripId.get(record.tripId);
      if (existing) {
        existing.push(stopTime);
      } else {
        byTripId.set(record.tripId, [stopTime]);
      }
    }

    return byTripId;
  }

  /**
   * 指定したトリップ・停留所の停車順序をまとめて検索
   *
   * (trip_id, stop_id, stop_sequence) のインデックスだけで答えられる列に絞り、
   * 停車時刻の全行を読まない。D1のバインド変数の上限（100個）を超えないよう、
   * トリップIDを分けて問い合わせる。
   */
  async findStopSequences(
    tripIds: TripId[],
    stopIds: StopId[]
  ): Promise<Map<string, Map<string, number>>> {
    const sequences = new Map<string, Map<string, number>>();
    const uniqueTripIds = [...new Set(tripIds.map((id) => id.value))];
    const uniqueStopIds = [...new Set(stopIds.map((id) => id.value))];
    if (uniqueTripIds.length === 0 || uniqueStopIds.length === 0) {
      return sequences;
    }

    const db = getDBClient(this.d1);
    const chunkSize = Math.max(1, MAX_BOUND_PARAMETERS - uniqueStopIds.length);

    for (let i = 0; i < uniqueTripIds.length; i += chunkSize) {
      const rows = await db
        .select({
          tripId: stopTimes.tripId,
          stopId: stopTimes.stopId,
          stopSequence: stopTimes.stopSequence,
        })
        .from(stopTimes)
        .where(
          and(
            inArray(stopTimes.tripId, uniqueTripIds.slice(i, i + chunkSize)),
            inArray(stopTimes.stopId, uniqueStopIds)
          )
        );

      for (const row of rows) {
        let byStop = sequences.get(row.tripId);
        if (!byStop) {
          byStop = new Map();
          sequences.set(row.tripId, byStop);
        }
        const existing = byStop.get(row.stopId);
        if (existing === undefined || row.stopSequence > existing) {
          byStop.set(row.stopId, row.stopSequence);
        }
      }
    }

    return sequences;
  }

  /**
   * 停留所IDで停車時刻を検索
   */
  async findByStopId(stopId: StopId): Promise<StopTime[]> {
    const db = getDBClient(this.d1);

    const results = await db
      .select()
      .from(stopTimes)
      .where(eq(stopTimes.stopId, stopId.value));

    return results.map((record) => StopTimeMapper.toDomain(record));
  }

  /**
   * トリップIDと停留所IDで停車時刻を検索
   */
  async findByTripAndStop(
    tripId: TripId,
    stopId: StopId
  ): Promise<StopTime | undefined> {
    const db = getDBClient(this.d1);

    const result = await db
      .select()
      .from(stopTimes)
      .where(
        and(
          eq(stopTimes.tripId, tripId.value),
          eq(stopTimes.stopId, stopId.value)
        )
      )
      .limit(1);

    if (result.length === 0) {
      return undefined;
    }

    return StopTimeMapper.toDomain(result[0]);
  }
}
