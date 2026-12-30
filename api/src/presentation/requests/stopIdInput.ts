import { StopId } from '@/domain/value-objects/identifiers';
import { BadRequestError } from '@/presentation/errors';

/**
 * 停留所IDとして受け付ける形式（正規化後）
 *
 * 停留所IDは「グループ番号_乗り場番号」形式の英数字とアンダースコアで、
 * 前方一致用の `51240_` もこの形に含まれる。長さは実データ（最長9文字）に
 * 余裕を持たせた上限。
 */
const STOP_ID_PATTERN = /^[0-9A-Za-z_]{1,32}$/;

/**
 * リクエストの停留所IDを1つ解釈する
 *
 * 形式の検証は、空白を `_` に置き換える正規化（StopId.fromString）の後に行う。
 * 元のフィードのIDは空白区切り（例: `10 2`）なので、その形で送るクライアントも通す。
 */
export function parseStopId(raw: string, name: string): StopId {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    throw new BadRequestError(`${name} must be a non-empty stop id`);
  }
  const stopId = StopId.fromString(trimmed);
  if (!STOP_ID_PATTERN.test(stopId.value)) {
    throw new BadRequestError(`${name} contains an invalid stop id`);
  }
  return stopId;
}

/**
 * カンマ区切りの停留所ID一覧を解釈する
 */
export function parseStopIdList(value: string, name: string, max: number): StopId[] {
  const ids = value
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  if (ids.length === 0) {
    throw new BadRequestError(`${name} must contain at least one stop id`);
  }
  if (ids.length > max) {
    throw new BadRequestError(`${name} accepts at most ${max} stop ids`);
  }
  return ids.map((id) => parseStopId(id, name));
}

/**
 * 省略可能なカンマ区切りの停留所ID一覧（via）を解釈する
 */
export function parseOptionalStopIdList(
  value: string | undefined,
  name: string,
  max: number
): StopId[] | undefined {
  if (!value || value.trim().length === 0) return undefined;
  const ids = value
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  if (ids.length > max) {
    throw new BadRequestError(`${name} accepts at most ${max} stop ids`);
  }
  return ids.length > 0 ? ids.map((id) => parseStopId(id, name)) : undefined;
}
