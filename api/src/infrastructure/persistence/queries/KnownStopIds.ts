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
   * 一覧がまだ無いとき・古すぎるときは true を返す（判定できない場合は検索を止めない）。
   */
  hasPair(originStopId: StopId, destinationStopId: StopId): Promise<boolean>;
}

/**
 * 停留所ID一覧を読み直す間隔（ミリ秒）: 1時間
 *
 * 停留所は静的データの取り込み（D1切り替え）でしか変わらない。
 * 停留所名のメモリキャッシュ（CachedStopNameRepository）と同じ保持時間にそろえる。
 */
const LIST_TTL_MS = 60 * 60 * 1000;

/**
 * 判定に使ってよい一覧の古さの上限（ミリ秒）: 24時間
 *
 * 読み直しが失敗し続けると古い一覧が残り続け、ダイヤ改正で追加された
 * 停留所の組が空の結果になったままになる。これより古い一覧では判定せずに通す
 * （読み直しは続け、成功すれば判定を再開する）。
 */
const MAX_LIST_AGE_MS = 24 * 60 * 60 * 1000;

/**
 * 読み込みを始めてから、次の読み込みを始めないでおく時間（ミリ秒）
 *
 * 読み込みは応答を待たせないよう裏で行うので、同じisolateに続けて来た
 * リクエストが同じ読み込みを重ねて始めないための間隔。
 * 失敗したときも、この間は読み直さない（D1が使えない間に毎回試みない）。
 */
const REFRESH_INTERVAL_MS = 60 * 1000;

/** 判定で弾いた件数をログに出す最短間隔（ミリ秒） */
const REJECTION_LOG_INTERVAL_MS = 60 * 1000;

interface KnownStopsState {
  loadedAt: number;
  ids: Set<string>;
  /** `51240_` のような前方一致用の接頭辞（各IDの `_` までの部分） */
  prefixes: Set<string>;
}

/**
 * isolate単位の状態
 *
 * 確定したデータと時刻だけを持つ。進行中の読み込み（Promise）は
 * リクエストをまたいで共有しない。
 */
let state: KnownStopsState | null = null;
let refreshStartedAt: number | null = null;
let rejectedSinceLastLog = 0;
let lastRejectionLogAt: number | null = null;

/**
 * 状態を破棄する（テスト用）
 * @internal
 */
export function clearKnownStopIdsCache(): void {
  state = null;
  refreshStartedAt = null;
  rejectedSinceLastLog = 0;
  lastRejectionLogAt = null;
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

/** 弾いた件数を間隔を空けてまとめて記録する（停留所IDは出さない） */
function recordRejection(): void {
  rejectedSinceLastLog += 1;
  const now = Date.now();
  if (lastRejectionLogAt !== null && now - lastRejectionLogAt < REJECTION_LOG_INTERVAL_MS) {
    return;
  }
  console.log(
    `[KnownStopIds] returned empty results for ${rejectedSinceLastLog} unknown stop pair(s)` +
      (lastRejectionLogAt === null ? '' : ` in the last ${Math.round((now - lastRejectionLogAt) / 1000)}s`)
  );
  rejectedSinceLastLog = 0;
  lastRejectionLogAt = now;
}

/**
 * D1の停留所表から停留所ID一覧を読み、isolateメモリに保持する実装
 *
 * 判定のためにD1の応答を待つことはしない。一覧が無いときは判定せずに通し、
 * 古くなった一覧はそのまま使いながら、読み込みを裏（waitUntil）で行う。
 * 24時間より古い一覧では判定しない（読み直しが失敗し続けた場合の保険）。
 * D1が遅い・応答しないときでも、KVに載っている組み合わせの応答は遅くならない。
 */
export class D1KnownStopIds implements KnownStopsChecker {
  constructor(
    private readonly d1: D1Database,
    private readonly ctx?: ExecutionContext
  ) {}

  async hasPair(originStopId: StopId, destinationStopId: StopId): Promise<boolean> {
    const known = state;
    const age = known ? Date.now() - known.loadedAt : Infinity;
    if (age >= LIST_TTL_MS) {
      this.refreshInBackground();
    }
    if (!known || age >= MAX_LIST_AGE_MS) return true;
    const dest = destinationStopId.value;
    const exists =
      known.ids.has(originStopId.value) &&
      (dest.endsWith('_') ? known.prefixes.has(dest) : known.ids.has(dest));
    if (!exists) {
      recordRejection();
    }
    return exists;
  }

  private refreshInBackground(): void {
    const now = Date.now();
    if (refreshStartedAt !== null && now - refreshStartedAt < REFRESH_INTERVAL_MS) {
      return;
    }
    refreshStartedAt = now;
    const refresh = this.load();
    if (this.ctx) {
      this.ctx.waitUntil(refresh);
    }
  }

  /** 一覧を読み込む。失敗しても例外は投げず、手元の一覧（あれば）を使い続ける */
  private async load(): Promise<void> {
    try {
      const rows = await getDBClient(this.d1).select({ stopId: stops.stopId }).from(stops);
      // 停留所表が空のときは判定できないので、一覧として採用しない
      if (rows.length > 0) {
        state = buildState(rows.map((row) => row.stopId));
      }
    } catch (error) {
      console.warn('[KnownStopIds] failed to load stop ids, skipping the check:', error);
    }
  }
}
