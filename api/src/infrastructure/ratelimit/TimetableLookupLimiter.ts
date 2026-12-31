/**
 * 時刻表のキャッシュ外検索（D1への問い合わせ）の回数制限
 *
 * 数える単位は「D1へ問い合わせる検索1件」。isolateメモリやKVに当たった検索は数えない。
 * 1リクエストに複数の組があれば、D1へ進んだ組の数だけ数える。
 *
 * 2種類の上限を持つ。
 * - 利用者ごとの上限（キーは接続元アドレスから決める。下記）
 * - 利用者に依らない全体の上限（isolate ごとの分・日の件数）
 *
 * 動作はそれぞれの設定で切り替える。どちらも既定は "log"（数えて記録するだけで止めない）。
 * - RATE_LIMIT_MODE: 利用者ごとの上限。"log" / "enforce" / "off"
 * - RATE_LIMIT_GLOBAL_MODE: 全体の上限。"log" / "enforce" / "off"
 *
 * 制限の仕組み自体が失敗したときは止めない。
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

// ========================================
// 利用者のキー
// ========================================

/**
 * キーの種類
 * - ipv4: IPv4 アドレス（IPv4 射影の IPv6 アドレスを含む）
 * - ipv6: IPv6 アドレスの先頭64ビット（/64）
 * - shared-cloudflare: Cloudflare の Workers が送信元のアドレス。全体で1つのキーにまとめる
 * - shared-unknown: 接続元アドレスが取れない・読めない。全体で1つのキーにまとめる
 */
export type ClientKeySource = 'ipv4' | 'ipv6' | 'shared-cloudflare' | 'shared-unknown';

export interface ClientKey {
  source: ClientKeySource;
  /** 数えるときのキー。ログには出さない */
  key: string;
}

const SHARED_CLOUDFLARE_KEY: ClientKey = { source: 'shared-cloudflare', key: 'shared:cloudflare' };
const SHARED_UNKNOWN_KEY: ClientKey = { source: 'shared-unknown', key: 'shared:unknown' };

function parseIPv4(text: string): number[] | null {
  const parts = text.split('.');
  if (parts.length !== 4) return null;
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const value = Number(part);
    if (value > 255) return null;
    octets.push(value);
  }
  return octets;
}

/** IPv6 アドレスを8つの16ビット値に展開する（省略形・末尾の IPv4 表記・ゾーンIDに対応） */
function parseIPv6(text: string): number[] | null {
  const address = text.split('%')[0];
  const halves = address.split('::');
  if (halves.length > 2) return null;

  const parseGroups = (part: string): number[] | null => {
    if (part === '') return [];
    const groups: number[] = [];
    const items = part.split(':');
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (i === items.length - 1 && item.includes('.')) {
        const v4 = parseIPv4(item);
        if (!v4) return null;
        groups.push((v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]);
      } else if (/^[0-9a-fA-F]{1,4}$/.test(item)) {
        groups.push(Number.parseInt(item, 16));
      } else {
        return null;
      }
    }
    return groups;
  };

  const head = parseGroups(halves[0]);
  if (!head) return null;
  if (halves.length === 1) {
    return head.length === 8 ? head : null;
  }
  const tail = parseGroups(halves[1]);
  if (!tail) return null;
  const missing = 8 - head.length - tail.length;
  if (missing < 1) return null;
  return [...head, ...new Array<number>(missing).fill(0), ...tail];
}

/**
 * 接続元アドレスから数えるキーを決める
 *
 * - IPv4 はアドレスそのもの
 * - IPv6 は先頭64ビット（/64）。同じ回線の利用者は普通このプレフィックスを共有する
 * - IPv4 射影アドレス（::ffff:a.b.c.d）は IPv4 として扱う
 * - Workers の送信元アドレス帯（2a06:98c0::/29）は、多くの送信元で共通になるので1つのキーにまとめる
 * - 読めないアドレスは1つのキーにまとめる
 */
export function clientKeyFromAddress(raw: string | null | undefined): ClientKey {
  const text = raw?.trim();
  if (!text) return SHARED_UNKNOWN_KEY;

  if (!text.includes(':')) {
    const v4 = parseIPv4(text);
    return v4 ? { source: 'ipv4', key: `v4:${v4.join('.')}` } : SHARED_UNKNOWN_KEY;
  }

  const groups = parseIPv6(text);
  if (!groups) return SHARED_UNKNOWN_KEY;

  const isV4Mapped = groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff;
  if (isV4Mapped) {
    const v4 = [groups[6] >> 8, groups[6] & 0xff, groups[7] >> 8, groups[7] & 0xff];
    return { source: 'ipv4', key: `v4:${v4.join('.')}` };
  }

  if (groups[0] === 0x2a06 && groups[1] >= 0x98c0 && groups[1] <= 0x98c7) {
    return SHARED_CLOUDFLARE_KEY;
  }

  return {
    source: 'ipv6',
    key: `v6:${groups
      .slice(0, 4)
      .map((g) => g.toString(16))
      .join(':')}::/64`,
  };
}

/** リクエストヘッダから利用者のキーを決める */
export function resolveClientKey(headers: Headers): ClientKey {
  return clientKeyFromAddress(headers.get('CF-Connecting-IP'));
}

export function parseRateLimitMode(raw: string | undefined): RateLimitMode {
  const value = raw?.trim().toLowerCase();
  if (value === 'off' || value === 'enforce') return value;
  return 'log';
}

// ========================================
// 利用者ごとのカウンタ
// ========================================

/** キーごとの件数を1増やし、上限内なら true を返す */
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

/** 利用者ごとの上限: 1分あたりのD1への問い合わせ件数（isolateメモリで数える場合） */
export const PER_KEY_LIMIT_PER_MINUTE = 20;
const WINDOW_MS = 60 * 1000;
/** 1つの窓で個別に覚えるキーの数の上限。超えた分は1つのキーにまとめて数える */
const MEMORY_MAX_KEYS = 5000;
const OVERFLOW_KEY = 'shared:overflow';

let memoryWindowStart = 0;
const memoryCounts = new Map<string, number>();

/**
 * isolateメモリの1分固定窓で数える
 *
 * 外部への呼び出しも枠の消費も無い。isolate ごとの値なので、
 * 同じ利用者のリクエストが複数のisolateに分かれると実際より少なく数える。
 */
export class MemoryLookupCounter implements LookupCounter {
  readonly kind = 'memory' as const;

  constructor(private readonly limit = PER_KEY_LIMIT_PER_MINUTE) {}

  async hit(key: string): Promise<boolean> {
    const now = Date.now();
    if (now - memoryWindowStart >= WINDOW_MS) {
      memoryWindowStart = now;
      memoryCounts.clear();
    }
    const effectiveKey =
      memoryCounts.has(key) || memoryCounts.size < MEMORY_MAX_KEYS ? key : OVERFLOW_KEY;
    const next = (memoryCounts.get(effectiveKey) ?? 0) + 1;
    memoryCounts.set(effectiveKey, next);
    return next <= this.limit;
  }
}

/**
 * 上限を超えたキーと、その窓の終わり
 *
 * KVを読む前にこれを見て、上限を超えている間はKVも読まずに止める（enforce 時）。
 */
const blockedUntil = new Map<string, number>();

function isKeyBlocked(key: string, now: number): boolean {
  const until = blockedUntil.get(key);
  if (until === undefined) return false;
  if (until <= now) {
    blockedUntil.delete(key);
    return false;
  }
  return true;
}

function markKeyBlocked(key: string, now: number): void {
  if (!blockedUntil.has(key) && blockedUntil.size >= MEMORY_MAX_KEYS) {
    for (const [k, until] of blockedUntil) {
      if (until <= now) blockedUntil.delete(k);
    }
    if (blockedUntil.size >= MEMORY_MAX_KEYS) return;
  }
  blockedUntil.set(key, now + WINDOW_MS);
}

// ========================================
// 全体の上限（利用者に依らない）
// ========================================

/** 全体の上限: isolate ごとの1分あたりのD1への問い合わせ件数 */
export const GLOBAL_LIMIT_PER_MINUTE = 60;
/** 全体の上限: isolate ごとの1日（UTC）あたりのD1への問い合わせ件数 */
export const GLOBAL_LIMIT_PER_DAY = 2000;

let globalMinuteStart = 0;
let globalMinuteCount = 0;
let globalDay = '';
let globalDayCount = 0;

function rollGlobalWindows(now: number): void {
  if (now - globalMinuteStart >= WINDOW_MS) {
    globalMinuteStart = now;
    globalMinuteCount = 0;
  }
  const day = new Date(now).toISOString().slice(0, 10);
  if (day !== globalDay) {
    globalDay = day;
    globalDayCount = 0;
  }
}

function isGlobalExhausted(now: number): boolean {
  rollGlobalWindows(now);
  return globalMinuteCount >= GLOBAL_LIMIT_PER_MINUTE || globalDayCount >= GLOBAL_LIMIT_PER_DAY;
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
  requests: number;
  lookups: number;
  bySource: Record<ClientKeySource, number>;
  keys: Set<string>;
  /** 1分ごとのキー別件数（上限の窓と同じ長さで最大を取る） */
  minuteStart: number;
  minuteCounts: Map<string, number>;
  topKeyPerMinute: number;
  overLimit: number;
  overLimitKeys: Set<string>;
  blocked: number;
  blockedBeforeLookup: number;
  globalTopPerMinute: number;
  globalOverLimit: number;
  globalBlocked: number;
  errors: number;
}

let summary: Summary | null = null;

function newSummary(now: number): Summary {
  return {
    startedAt: now,
    requests: 0,
    lookups: 0,
    bySource: { ipv4: 0, ipv6: 0, 'shared-cloudflare': 0, 'shared-unknown': 0 },
    keys: new Set(),
    minuteStart: now,
    minuteCounts: new Map(),
    topKeyPerMinute: 0,
    overLimit: 0,
    overLimitKeys: new Set(),
    blocked: 0,
    blockedBeforeLookup: 0,
    globalTopPerMinute: 0,
    globalOverLimit: 0,
    globalBlocked: 0,
    errors: 0,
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
  blockedUntil.clear();
  globalMinuteStart = 0;
  globalMinuteCount = 0;
  globalDay = '';
  globalDayCount = 0;
}

function addBounded(set: Set<string>, key: string): void {
  if (set.has(key) || set.size < SUMMARY_MAX_KEYS) set.add(key);
}

/** 1分ごとのキー別件数を数え、その最大を更新する */
function recordMinuteCount(current: Summary, key: string, now: number): void {
  if (now - current.minuteStart >= WINDOW_MS) {
    current.minuteStart = now;
    current.minuteCounts.clear();
  }
  const seen = current.minuteCounts.get(key);
  if (seen === undefined && current.minuteCounts.size >= SUMMARY_MAX_KEYS) return;
  const next = (seen ?? 0) + 1;
  current.minuteCounts.set(key, next);
  if (next > current.topKeyPerMinute) current.topKeyPerMinute = next;
}

/**
 * 前回の出力から一定時間たっていれば、集計を1行のログに出す
 *
 * 個々のアドレスやキーは出さず、件数と数だけを出す。
 * console.log は Sentry へは送られず、Workers Logs にだけ残る。
 */
function flushSummaryIfDue(
  mode: RateLimitMode,
  globalMode: RateLimitMode,
  counter: LookupCounter['kind'],
  now: number
): void {
  if (!summary || now - summary.startedAt < SUMMARY_INTERVAL_MS) return;
  console.log({
    message: '[RateLimit] timetable lookup summary',
    mode,
    globalMode,
    counter,
    windowSeconds: Math.round((now - summary.startedAt) / 1000),
    requests: summary.requests,
    lookups: summary.lookups,
    lookupsIpv4: summary.bySource.ipv4,
    lookupsIpv6: summary.bySource.ipv6,
    lookupsSharedCloudflare: summary.bySource['shared-cloudflare'],
    lookupsSharedUnknown: summary.bySource['shared-unknown'],
    distinctKeys: summary.keys.size,
    topKeyPerMinute: summary.topKeyPerMinute,
    perKeyLimitPerMinute: counter === 'memory' ? PER_KEY_LIMIT_PER_MINUTE : undefined,
    overLimit: summary.overLimit,
    overLimitKeys: summary.overLimitKeys.size,
    blocked: summary.blocked,
    blockedBeforeLookup: summary.blockedBeforeLookup,
    globalTopPerMinute: summary.globalTopPerMinute,
    globalLookupsToday: globalDayCount,
    globalOverLimit: summary.globalOverLimit,
    globalBlocked: summary.globalBlocked,
    errors: summary.errors,
  });
  summary = newSummary(now);
}

// ========================================
// リクエスト単位のガード
// ========================================

/**
 * リクエスト単位のガード
 *
 * - precheck(): キャッシュ外の検索に入る前（KVを読む前）に呼ぶ。上限を超えている
 *   キー・全体を、KVも読まずに止める（enforce 時）。数えはしない
 * - consume(): D1へ問い合わせる直前に呼ぶ。1件数え、上限を超えたら止める（enforce 時）
 */
export class TimetableLookupGuard {
  private counted = false;

  constructor(
    private readonly mode: RateLimitMode,
    private readonly globalMode: RateLimitMode,
    private readonly client: ClientKey,
    private readonly counter: LookupCounter
  ) {}

  private get disabled(): boolean {
    return this.mode === 'off' && this.globalMode === 'off';
  }

  private begin(now: number): Summary {
    flushSummaryIfDue(this.mode, this.globalMode, this.counter.kind, now);
    summary ??= newSummary(now);
    return summary;
  }

  async precheck(): Promise<void> {
    if (this.disabled) return;
    const now = Date.now();
    const keyBlocked = this.mode === 'enforce' && isKeyBlocked(this.client.key, now);
    const globalBlocked = this.globalMode === 'enforce' && isGlobalExhausted(now);
    if (!keyBlocked && !globalBlocked) return;
    const current = this.begin(now);
    current.blockedBeforeLookup += 1;
    if (keyBlocked) current.blocked += 1;
    else current.globalBlocked += 1;
    throw new TooManyRequestsError();
  }

  async consume(): Promise<void> {
    if (this.disabled) return;
    const now = Date.now();
    const current = this.begin(now);
    if (!this.counted) {
      this.counted = true;
      current.requests += 1;
    }
    current.lookups += 1;
    current.bySource[this.client.source] += 1;
    addBounded(current.keys, this.client.key);
    recordMinuteCount(current, this.client.key, now);

    if (this.mode !== 'off') {
      let withinLimit = true;
      try {
        withinLimit = await this.counter.hit(this.client.key);
      } catch {
        // 制限の仕組みが失敗したときは止めない
        current.errors += 1;
      }
      if (!withinLimit) {
        current.overLimit += 1;
        addBounded(current.overLimitKeys, this.client.key);
        markKeyBlocked(this.client.key, Date.now());
        if (this.mode === 'enforce') {
          current.blocked += 1;
          throw new TooManyRequestsError();
        }
      }
    }

    if (this.globalMode !== 'off') {
      const exhausted = isGlobalExhausted(now);
      if (exhausted) {
        current.globalOverLimit += 1;
        if (this.globalMode === 'enforce') {
          current.globalBlocked += 1;
          throw new TooManyRequestsError();
        }
      }
      globalMinuteCount += 1;
      globalDayCount += 1;
      if (globalMinuteCount > current.globalTopPerMinute) {
        current.globalTopPerMinute = globalMinuteCount;
      }
    }
  }
}

export interface LookupGuardOptions {
  mode?: string;
  globalMode?: string;
  /** "memory" ならバインディングがあっても isolate メモリで数える（プレビュー用） */
  counter?: string;
  binding?: RateLimit;
}

/** 環境に合わせてガードを作る（バインディングがあればそれで、無ければisolateメモリで数える） */
export function createTimetableLookupGuard(
  options: LookupGuardOptions,
  client: ClientKey
): TimetableLookupGuard {
  const useBinding = options.binding && options.counter?.trim().toLowerCase() !== 'memory';
  const counter: LookupCounter = useBinding
    ? new BindingLookupCounter(options.binding as RateLimit)
    : new MemoryLookupCounter();
  return new TimetableLookupGuard(
    parseRateLimitMode(options.mode),
    parseRateLimitMode(options.globalMode),
    client,
    counter
  );
}
