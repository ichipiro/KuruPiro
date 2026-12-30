import type { StopId } from '@/domain/value-objects/identifiers';
import { getDBClient } from '@/db/client';
import { stops } from '@/db/schema';

/**
 * 停留所IDが静的データに存在するかを判定する
 *
 * 時刻表検索の前段で使い、存在しない停留所の組み合わせでは
 * KV・D1に問い合わせずに空の結果を返す。
 */
export interface KnownStopsChecker {
  /**
   * 出発地・目的地がどちらも存在するか
   *
   * 目的地が `_` で終わる場合は前方一致（その接頭辞で始まる停留所が1つでもあるか）。
   * 一覧を取得できないときは true を返す（判定できない場合は検索を止めない）。
   */
  hasPair(originStopId: StopId, destinationStopId: StopId): Promise<boolean>;
}

/**
 * 停留所ID一覧の保持時間（ミリ秒）: 1時間
 *
 * 停留所は静的データの取り込み（D1切り替え）でしか変わらない。
 * 停留所名のメモリキャッシュ（CachedStopNameRepository）と同じ保持時間にそろえる。
 */
const LIST_TTL_MS = 60 * 60 * 1000;

/**
 * 一覧の取得に失敗したとき、再取得を控える時間（ミリ秒）
 *
 * D1が使えない間に毎リクエスト取得を試みないようにする。
 * この間は判定をせず、従来どおりKV・D1の経路に進む。
 */
const RETRY_AFTER_FAILURE_MS = 60 * 1000;

interface KnownStopsState {
  loadedAt: number;
  ids: Set<string>;
  /** `51240_` のような前方一致用の接頭辞（各IDの `_` までの部分） */
  prefixes: Set<string>;
}

/** isolate単位の停留所ID一覧（確定したデータだけを保持する） */
let state: KnownStopsState | null = null;
let lastFailureAt: number | null = null;

/**
 * 一覧を破棄する（テスト用）
 * @internal
 */
export function clearKnownStopIdsCache(): void {
  state = null;
  lastFailureAt = null;
}

function buildState(ids: string[]): KnownStopsState {
  const prefixes = new Set<string>();
  for (const id of ids) {
    for (let i = id.indexOf('_'); i !== -1; i = id.indexOf('_', i + 1)) {
      prefixes.add(id.slice(0, i + 1));
    }
  }
  return { loadedAt: Date.now(), ids: new Set(ids), prefixes };
}

/**
 * D1の停留所表から停留所ID一覧を読み、isolateメモリに保持する実装
 */
export class D1KnownStopIds implements KnownStopsChecker {
  /**
   * このリクエスト内での読み込み（組み合わせごとの並列検索で重複して読まないため）
   *
   * インスタンスはServiceFactory経由でリクエストごとに作られるので、
   * 進行中の読み込みをリクエストをまたいで共有することはない。
   */
  private loading: Promise<KnownStopsState | null> | null = null;

  constructor(private readonly d1: D1Database) {}

  async hasPair(originStopId: StopId, destinationStopId: StopId): Promise<boolean> {
    this.loading ??= this.load();
    const known = await this.loading;
    if (!known) return true;
    if (!known.ids.has(originStopId.value)) return false;
    const dest = destinationStopId.value;
    return dest.endsWith('_') ? known.prefixes.has(dest) : known.ids.has(dest);
  }

  private async load(): Promise<KnownStopsState | null> {
    const now = Date.now();
    if (state && now - state.loadedAt < LIST_TTL_MS) {
      return state;
    }
    if (lastFailureAt !== null && now - lastFailureAt < RETRY_AFTER_FAILURE_MS) {
      // 直近で取得に失敗している。古い一覧があればそれで判定する
      return state;
    }
    try {
      const rows = await getDBClient(this.d1).select({ stopId: stops.stopId }).from(stops);
      if (rows.length === 0) {
        // 停留所表が空のときは判定できないので、検索を止めない
        lastFailureAt = now;
        return state;
      }
      state = buildState(rows.map((row) => row.stopId));
      lastFailureAt = null;
      return state;
    } catch (error) {
      console.warn('[KnownStopIds] failed to load stop ids, skipping the check:', error);
      lastFailureAt = now;
      return state;
    }
  }
}
