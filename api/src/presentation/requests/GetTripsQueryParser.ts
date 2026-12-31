import type { Context } from 'hono';
import { JSTDateTime } from '@/domain/value-objects/time';
import { BadRequestError } from '@/presentation/errors';
import { parseStopIdList, parseOptionalStopIdList } from '@/presentation/requests/stopIdInput';
import type { GetTripsQuery } from '@/application/use-cases/GetTripsUseCase';

/**
 * origin・destinationに指定できる停留所IDの最大数
 *
 * 検索はorigin×destinationの直積で走るため、実利用
 * （トップページは出発地2 × 目的地1、開発中の画面は出発地2 × 目的地4）に
 * 合わせた値で打ち切る。最大 2 × 4 = 8組。
 */
const MAX_ORIGIN_IDS = 2;
const MAX_DESTINATION_IDS = 4;

/** viaに指定できる停留所IDの最大数 */
const MAX_VIA_IDS = 3;

function parseLimit(limitParam: string | undefined, defaultValue = 5): number {
  const parsed = Number.parseInt(limitParam ?? String(defaultValue), 10);
  // parseInt失敗(NaN)を素通しするとslice(0, NaN)が常に空配列になり、
  // 便があるのに「運行なし」に見えるため、不正値はデフォルトに落とす
  if (!Number.isFinite(parsed)) {
    return defaultValue;
  }
  return Math.max(1, Math.min(20, parsed));
}

export function parse(c: Context): GetTripsQuery {
  const originParam = c.req.query('origin');
  const destinationParam = c.req.query('destination');

  if (!originParam || !destinationParam) {
    throw new BadRequestError('origin and destination are required');
  }

  return {
    originIds: parseStopIdList(originParam, 'origin', MAX_ORIGIN_IDS),
    destinationIds: parseStopIdList(destinationParam, 'destination', MAX_DESTINATION_IDS),
    viaIds: parseOptionalStopIdList(c.req.query('via'), 'via', MAX_VIA_IDS),
    limit: parseLimit(c.req.query('limit')),
    currentDateTime: JSTDateTime.now(),
  };
}
