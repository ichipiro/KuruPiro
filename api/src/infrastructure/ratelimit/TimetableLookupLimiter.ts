/**
 * 時刻表のキャッシュ外検索（KV・D1を読む検索）の回数制限
 *
 * isolateメモリに当たる通常の利用（サイネージのポーリング、既定の組の検索）は
 * 数えない。数えるのは、メモリに無い組を検索してKV・D1へ進むリクエストだけで、
 * 1リクエストにつき最大1回数える。
 *
 * 動作は RATE_LIMIT_MODE で切り替える。
 * - "log"（既定）: 数えて記録するだけで、止めない
 * - "enforce": 上限を超えたリクエストを429で止める
 * - "off": 数えない
 *
 * 利用者を区別できないとき（CF-Connecting-IP が無い、またはCloudflare内部の
 * アドレスになっている）は数えずに通す。全利用者を1つの枠で数えて
 * 正規の利用者を止めないため。制限の仕組み自体が失敗したときも通す。
 */

export type RateLimitMode = 'off' | 'log' | 'enforce';

/** 上限を超えたリクエスト（enforce 時のみ投げる。onError で429にする） */
export class TooManyRequestsError extends Error {
  readonly statusCode = 429 as const;

  constructor() {
    super('Too Many Requests');
    this.name = 'TooManyRequestsError';
  }
}

/**
 * 利用者の区別の仕方
 * - client: CF-Connecting-IP から利用者のアドレスが取れた
 * - cloudflare: CF-Connecting-IP がCloudflare内部（Workers の送信元）のアドレス
 * - missing: CF-Connecting-IP が無い
 */
export type ClientKeySource = 'client' | 'cloudflare' | 'missing';

export interface ClientKey {
  source: ClientKeySource;
  /** source が client のときだけ持つ。ログには出さない */
  key?: string;
}

/**
 * Workers がほかのゾーンへ送るサブリクエストの送信元アドレス帯（2a06:98c0::/29）
 *
 * この帯のアドレスはCloudflare経由の全利用者で共通になりうるので、
 * 利用者の区別には使わない。
 */
function isCloudflareWorkerAddress(ip: string): boolean {
  const [first, second] = ip.toLowerCase().split(':');
  if (first !== '2a06' || second === undefined) return false;
  const value = Number.parseInt(second, 16);
  return value >= 0x98c0 && value <= 0x98c7;
}

/** リクエストヘッダから利用者を区別するキーを決める */
export function resolveClientKey(headers: Headers): ClientKey {
  const ip = headers.get('CF-Connecting-IP')?.trim();
  if (!ip) return { source: 'missing' };
  if (isCloudflareWorkerAddress(ip)) return { source: 'cloudflare' };
  return { source: 'client', key: ip };
}

export function parseRateLimitMode(raw: string | undefined): RateLimitMode {
  const value = raw?.trim().toLowerCase();
  if (value === 'off' || value === 'enforce') return value;
  return 'log';
}

/** キーごとの回数を数え、上限内なら true を返す */
export interface LookupCounter {
  readonly kind: 'binding' | 'memory';
  hit(key: string): Promise<boolean>;
}

/** Workers の Rate Limiting バインディングで数える（Cloudflare の拠点ごとの近似値） */
export class BindingLookupCounter implements LookupCounter {
  readonly kind = 'binding' as const;

  constructor(private readonly binding: RateLimit) {}

  async hit(key: string): Promise<boolean> {
    const outcome = await this.binding.limit({ key });
    return outcome.success;
  }
}

/** 1分あたりの上限（isolateメモリで数える場合） */
export const MEMORY_LIMIT_PER_WINDOW = 30;
const MEMORY_WINDOW_MS = 60 * 1000;
/** 1つの窓で覚えるキーの数の上限。超えた分は数えずに通す */
const MEMORY_MAX_KEYS = 5000;

let memoryWindowStart = 0;
const memoryCounts = new Map<string, number>();

/**
 * isolateメモリの固定窓で数える
 *
 * 外部への呼び出しも枠の消費も無い。isolate ごとの値なので、
 * 同じ利用者のリクエストが複数のisolateに分かれると実際より少なく数える。
 */
export class MemoryLookupCounter implements LookupCounter {
  readonly kind = 'memory' as const;

  constructor(private readonly limit = MEMORY_LIMIT_PER_WINDOW) {}

  async hit(key: string): Promise<boolean> {
    const now = Date.now();
    if (now - memoryWindowStart >= MEMORY_WINDOW_MS) {
      memoryWindowStart = now;
      memoryCounts.clear();
    }
    const current = memoryCounts.get(key);
    if (current === undefined && memoryCounts.size >= MEMORY_MAX_KEYS) {
      return true;
    }
    const next = (current ?? 0) + 1;
    memoryCounts.set(key, next);
    return next <= this.limit;
  }
}

// ========================================
// 記録（Workers Logs 向けの集計）
// ========================================

/** 集計をログに出す最短間隔（ミリ秒） */
const SUMMARY_INTERVAL_MS = 60 * 1000;
/** 集計で覚えるキーの数の上限 */
const SUMMARY_MAX_KEYS = 1000;

interface Summary {
  startedAt: number;
  checked: number;
  unkeyedMissing: number;
  unkeyedCloudflare: number;
  overLimit: number;
  blocked: number;
  errors: number;
  requestsByKey: Map<string, number>;
}

let summary: Summary | null = null;

function newSummary(now: number): Summary {
  return {
    startedAt: now,
    checked: 0,
    unkeyedMissing: 0,
    unkeyedCloudflare: 0,
    overLimit: 0,
    blocked: 0,
    errors: 0,
    requestsByKey: new Map(),
  };
}

/**
 * 状態を破棄する（テスト用）
 * @internal
 */
export function resetTimetableLookupLimiterState(): void {
  summary = null;
  memoryWindowStart = 0;
  memoryCounts.clear();
}

/**
 * 前回の出力から一定時間たっていれば、集計を1行のログに出す
 *
 * 個々のアドレスは出さず、区別できた利用者の数と、最も多かった利用者の件数だけを出す。
 * console.log は Sentry へは送られず、Workers Logs にだけ残る。
 */
function flushSummaryIfDue(mode: RateLimitMode, counter: LookupCounter['kind'], now: number): void {
  if (!summary || now - summary.startedAt < SUMMARY_INTERVAL_MS) return;
  let topKeyRequests = 0;
  for (const count of summary.requestsByKey.values()) {
    if (count > topKeyRequests) topKeyRequests = count;
  }
  console.log({
    message: '[RateLimit] timetable lookup summary',
    mode,
    counter,
    windowSeconds: Math.round((now - summary.startedAt) / 1000),
    checked: summary.checked,
    keyed: summary.checked - summary.unkeyedMissing - summary.unkeyedCloudflare,
    unkeyedMissing: summary.unkeyedMissing,
    unkeyedCloudflare: summary.unkeyedCloudflare,
    distinctKeys: summary.requestsByKey.size,
    topKeyRequests,
    overLimit: summary.overLimit,
    blocked: summary.blocked,
    errors: summary.errors,
  });
  summary = newSummary(now);
}

/**
 * リクエスト単位のガード
 *
 * キャッシュ外の検索に進む直前に check() を呼ぶ。1リクエストで何組検索しても
 * 数えるのは最初の1回だけで、結果（通す・止める）は同じリクエストの残りの組にも使う。
 */
export class TimetableLookupGuard {
  private decision: Promise<void> | null = null;

  constructor(
    private readonly mode: RateLimitMode,
    private readonly client: ClientKey,
    private readonly counter: LookupCounter
  ) {}

  check(): Promise<void> {
    if (this.mode === 'off') return Promise.resolve();
    this.decision ??= this.decide();
    return this.decision;
  }

  private async decide(): Promise<void> {
    const now = Date.now();
    flushSummaryIfDue(this.mode, this.counter.kind, now);
    summary ??= newSummary(now);
    const current = summary;
    current.checked += 1;

    if (this.client.source !== 'client' || !this.client.key) {
      if (this.client.source === 'cloudflare') current.unkeyedCloudflare += 1;
      else current.unkeyedMissing += 1;
      return;
    }

    const key = this.client.key;
    const seen = current.requestsByKey.get(key);
    if (seen !== undefined || current.requestsByKey.size < SUMMARY_MAX_KEYS) {
      current.requestsByKey.set(key, (seen ?? 0) + 1);
    }

    let withinLimit: boolean;
    try {
      withinLimit = await this.counter.hit(key);
    } catch {
      // 制限の仕組みが失敗したときは止めない
      current.errors += 1;
      return;
    }
    if (withinLimit) return;

    current.overLimit += 1;
    if (this.mode === 'enforce') {
      current.blocked += 1;
      throw new TooManyRequestsError();
    }
  }
}

/** 環境に合わせてガードを作る（バインディングがあればそれで、無ければisolateメモリで数える） */
export function createTimetableLookupGuard(
  modeRaw: string | undefined,
  binding: RateLimit | undefined,
  client: ClientKey
): TimetableLookupGuard {
  const counter: LookupCounter = binding
    ? new BindingLookupCounter(binding)
    : new MemoryLookupCounter();
  return new TimetableLookupGuard(parseRateLimitMode(modeRaw), client, counter);
}
