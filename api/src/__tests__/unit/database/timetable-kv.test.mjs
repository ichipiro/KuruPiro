import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  listRegisteredPairs,
  DEFAULT_PAIRS,
  MAX_PAIRS,
} from '../../../../database/scripts/timetable-kv.mjs';

/** KVのキー一覧APIを模したfetch（1ページで返す） */
function stubKeyList(names) {
  const fetchMock = vi.fn(async (url) => {
    const limit = Number(new URL(url).searchParams.get('limit'));
    return new Response(
      JSON.stringify({ success: true, result: names.slice(0, limit).map((name) => ({ name })), result_info: {} }),
      { status: 200 }
    );
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

const credentials = { accountId: 'a', namespaceId: 'n', apiToken: 't' };

describe('listRegisteredPairs', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('記録が無くても既定の組を返す', async () => {
    stubKeyList([]);

    expect(await listRegisteredPairs(credentials)).toEqual(DEFAULT_PAIRS);
  });

  it('既定の組を先頭に置き、記録された組を重複なく続ける', async () => {
    stubKeyList(['pairs:v1:1000_1:2000_', 'pairs:v1:22030_2:51240_', 'pairs:v1:3000_1:10_', 'bad-key']);

    expect(await listRegisteredPairs(credentials)).toEqual([
      ...DEFAULT_PAIRS,
      ['1000_1', '2000_'],
      ['3000_1', '10_'],
    ]);
  });

  it('辞書順で前に並ぶ記録が上限を超えても、既定の組は必ず含み、上限で打ち切って警告する', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const many = Array.from({ length: 200 }, (_, i) => `pairs:v1:1${String(i).padStart(4, '0')}_1:2_`);
    stubKeyList(many);

    const pairs = await listRegisteredPairs(credentials);

    expect(pairs).toHaveLength(MAX_PAIRS);
    expect(pairs.slice(0, DEFAULT_PAIRS.length)).toEqual(DEFAULT_PAIRS);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('::warning::'));
  });

  it('上限は1日2回の配信でもKVの書き込み枠（1,000回）に収まる', () => {
    // 1組あたり8サービス日分を書く
    expect(MAX_PAIRS * 8 * 2).toBeLessThanOrEqual(1000);
  });
});
