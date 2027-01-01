/**
 * 時刻表のキャッシュ外検索の回数制限
 *
 * isolateメモリに無い検索を、次の2つの段階で数える。
 * - KVを読む検索（メモリに無かった組1件につき1）
 * - D1へ問い合わせる検索（KVにも無かった組1件につき1）
 * 1リクエストに複数の組があれば、それぞれの段階へ進んだ組の数だけ数える。
 * isolateメモリに当たった検索は数えない。
 * 同じキーから同じ組への検索は、1つの窓の中では最初の1件だけを通常の上限で数え、
 * 2件目以降（メモリに載る前に重なったリクエストなど）は重複として別の上限で数える。
 *
 * 上限は2種類ある。
 * - 利用者ごとの上限（キーは接続元アドレスから決める。下記。IPv6 は /64 と /48 の2段）
 * - isolate ごとの上限（利用者に依らず、その isolate で数えた件数）。
 *   isolate ごとの値なので、アカウント全体の量を抑えるものではない
 *
 * 動作はそれぞれの設定で切り替える。どちらも既定は "log"（数えて記録するだけで止めない）。
 * - RATE_LIMIT_MODE: 利用者ごとの上限。"log" / "enforce" / "off"
 * - RATE_LIMIT_ISOLATE_MODE: isolate ごとの上限。"log" / "enforce" / "off"。
 *   止める判断に使うのはD1への問い合わせの上限だけで、KVの読み取りは数えて記録するだけ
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
 * - ipv6: IPv6 アドレスの先頭64ビット（/64）。あわせて先頭48ビット（/48）でも数える
 * - shared-cloudflare: Cloudflare の Workers が送信元のアドレス。全体で1つのキーにまとめる
 * - shared-unknown: 接続元アドレスが取れない・読めない。全体で1つのキーにまとめる
 */
export type ClientKeySource = 'ipv4' | 'ipv6' | 'shared-cloudflare' | 'shared-unknown';

export interface ClientKey {
  source: ClientKeySource;
  /** 数えるときのキー。ログには出さない */
  key: string;
  /** IPv6 のみ: 先頭48ビット（/48）のキー。/64 より緩い上限で重ねて数える。ログには出さない */
  prefixKey?: string;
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
 * - IPv6 は先頭64ビット（/64）。同じ回線の利用者は普通このプレフィックスを共有する。
 *   先頭48ビット（/48）も別に持ち、緩い上限で重ねて数える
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

  const hex = groups.map((g) => g.toString(16));
  return {
    source: 'ipv6',
    key: `v6:${hex.slice(0, 4).join(':')}::/64`,
    prefixKey: `v6:${hex.slice(0, 3).join(':')}::/48`,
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
// 1分固定窓のカウンタ（isolateメモリ）
// ========================================

const WINDOW_MS = 60 * 1000;
/** 1つの窓で個別に覚えるキーの数の上限 */
const MEMORY_MAX_KEYS = 5000;

/**
 * キーごとの件数を isolate メモリの1分固定窓で数える
 *
 * 1つの窓で覚えるキーの数には上限がある。上限に達した後の新しいキーは、
 * ほかのキーと合算しない（関係の無い利用者を止めないため）。
 */
class MemoryWindowCounter {
  private windowStart = 0;
  private readonly counts = new Map<string, number>();

  /** 1件数え、この窓での件数を返す（キーを覚えられないときは null） */
  hit(key: string, now: number): number | null {
    if (now - this.windowStart >= WINDOW_MS) {
      this.windowStart = now;
      this.counts.clear();
    }
    const seen = this.counts.get(key);
    if (seen === undefined && this.counts.size >= MEMORY_MAX_KEYS) return null;
    const next = (seen ?? 0) + 1;
    this.counts.set(key, next);
    return next;
  }

  reset(): void {
    this.windowStart = 0;
    this.counts.clear();
  }
}

/** キーを覚えられなかった件数（集計用） */
let untrackedSinceFlush = 0;

/** 1件数え、この窓での件数を返す（キーを覚えられないときは null） */
function countHit(counter: MemoryWindowCounter, key: string, now: number): number | null {
  const count = counter.hit(key, now);
  if (count === null) untrackedSinceFlush += 1;
  return count;
}

/** 上限内なら true */
function withinLimit(counter: MemoryWindowCounter, key: string, limit: number, now: number) {
  const count = countHit(counter, key, now);
  return count === null || count <= limit;
}

// ========================================
// 同じキー×同じ組の重複
// ========================================

/** 1つの窓で覚える「キー×組」の数の上限 */
const SEEN_MAX_ENTRIES = 10000;

/**
 * 1つの窓の中で、通常の上限を通ったキー×組を覚える
 *
 * 上限で止めた検索は覚えない（次も通常の上限で数える）。
 * 覚えきれないときは「初めて」として扱い、通常の上限で数える。
 */
class SeenPairs {
  private windowStart = 0;
  private readonly seen = new Set<string>();

  /** 同じ窓ですでに通っていれば true */
  has(key: string, pair: string, now: number): boolean {
    if (now - this.windowStart >= WINDOW_MS) {
      this.windowStart = now;
      this.seen.clear();
    }
    return this.seen.has(`${key}\n${pair}`);
  }

  add(key: string, pair: string): void {
    if (this.seen.size < SEEN_MAX_ENTRIES) this.seen.add(`${key}\n${pair}`);
  }

  delete(key: string, pair: string): void {
    this.seen.delete(`${key}\n${pair}`);
  }

  reset(): void {
    this.windowStart = 0;
    this.seen.clear();
  }
}

const kvSeenPairs = new SeenPairs();
const lookupSeenPairs = new SeenPairs();

// ========================================
// 利用者ごとの上限
// ========================================

/** D1への問い合わせ: キー（IPv4・IPv6 /64・まとめたキー）ごとの1分あたりの件数 */
export const PER_KEY_LIMIT_PER_MINUTE = 20;
/** D1への問い合わせ: IPv6 /48 ごとの1分あたりの件数 */
export const PER_PREFIX_LIMIT_PER_MINUTE = 40;
/** KVの読み取り: キーごとの1分あたりの件数 */
export const KV_PER_KEY_LIMIT_PER_MINUTE = 120;
/** KVの読み取り: IPv6 /48 ごとの1分あたりの件数 */
export const KV_PER_PREFIX_LIMIT_PER_MINUTE = 240;
/**
 * 同じキー×同じ組の2件目以降（重複）: キーごとの1分あたりの件数（D1への問い合わせ）。
 * 超えてもその検索だけ止め、キーを止めたままにはしない
 */
export const DUPLICATE_PER_KEY_LIMIT_PER_MINUTE = 100;
/** 同上（KVの読み取り） */
export const KV_DUPLICATE_PER_KEY_LIMIT_PER_MINUTE = 200;

/** キーごとの件数を1増やし、上限内なら true を返す（D1への問い合わせのキーごとの上限） */
export interface LookupCounter {
  readonly kind: 'binding' | 'memory';
  hit(key: string): Promise<boolean>;
}

/**
 * Workers の Rate Limiting バインディングで数える（Cloudflare の拠点ごとの近似値）
 *
 * 使うのはD1への問い合わせのキーごとの上限だけ。/48 とKVの読み取りの上限は、
 * バインディングの有無に関わらず isolate メモリで数える。
 */
export class BindingLookupCounter implements LookupCounter {
  readonly kind = 'binding' as const;

  constructor(private readonly binding: RateLimit) {}

  async hit(key: string): Promise<boolean> {
    const outcome = await this.binding.limit({ key });
    return outcome.success;
  }
}

const perKeyCounter = new MemoryWindowCounter();
const perPrefixCounter = new MemoryWindowCounter();
const kvPerKeyCounter = new MemoryWindowCounter();
const kvPerPrefixCounter = new MemoryWindowCounter();
const kvDuplicateCounter = new MemoryWindowCounter();
const duplicateCounter = new MemoryWindowCounter();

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
    return withinLimit(perKeyCounter, key, this.limit, Date.now());
  }
}

/**
 * D1への問い合わせのキーごとの上限を超えたキーと、その窓の終わり
 *
 * KVを読む前にこれを見て、超えている間はKVも読まずに止める（enforce 時）。
 * 入れるのは、そのキー自身の件数が上限を超えたときだけ。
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
// isolate ごとの上限（利用者に依らない）
// ========================================

/**
 * D1への問い合わせ: isolate ごとの1分あたりの件数
 *
 * isolate ごとに数え、isolate が作り直されると0に戻る。アカウント全体の量は
 * 「動いている isolate の数 × この値」になりうるので、D1の日次の枠を守る保証にはならない。
 */
export const ISOLATE_LIMIT_PER_MINUTE = 60;
/** D1への問い合わせ: isolate ごとの1日（UTC）あたりの件数（同上、アカウント全体の量は抑えない） */
export const ISOLATE_LIMIT_PER_DAY = 2000;
/**
 * KVの読み取り: isolate ごとの1分あたりの件数の目安（同上、アカウント全体の量は抑えない）。
 * 数えて記録するだけで、止める判断には使わない
 */
export const ISOLATE_KV_LIMIT_PER_MINUTE = 300;

let isolateMinuteStart = 0;
let isolateMinuteCount = 0;
let isolateDay = '';
let isolateDayCount = 0;
let isolateKvMinuteStart = 0;
let isolateKvMinuteCount = 0;

function rollIsolateWindows(now: number): void {
  if (now - isolateMinuteStart >= WINDOW_MS) {
    isolateMinuteStart = now;
    isolateMinuteCount = 0;
  }
  const day = new Date(now).toISOString().slice(0, 10);
  if (day !== isolateDay) {
    isolateDay = day;
    isolateDayCount = 0;
  }
  if (now - isolateKvMinuteStart >= WINDOW_MS) {
    isolateKvMinuteStart = now;
    isolateKvMinuteCount = 0;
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
  requests: number;
  kvLookups: number;
  kvBySource: Record<ClientKeySource, number>;
  lookups: number;
  bySource: Record<ClientKeySource, number>;
  keys: Set<string>;
  /** 1分ごとのキー別件数（上限の窓と同じ長さで最大を取る） */
  minuteStart: number;
  minuteCounts: Map<string, number>;
  topKeyPerMinute: number;
  overLimit: number;
  overLimitKeys: Set<string>;
  prefixOverLimit: number;
  duplicateLookups: number;
  duplicateOverLimit: number;
  kvTopKeyPerMinute: number;
  kvDuplicates: number;
  kvDuplicateOverLimit: number;
  kvOverLimit: number;
  kvPrefixOverLimit: number;
  blocked: number;
  blockedBeforeLookup: number;
  isolateTopPerMinute: number;
  isolateOverLimit: number;
  isolateKvTopPerMinute: number;
  isolateKvOverLimit: number;
  isolateBlocked: number;
  errors: number;
}

let summary: Summary | null = null;

const emptyBySource = (): Record<ClientKeySource, number> => ({
  ipv4: 0,
  ipv6: 0,
  'shared-cloudflare': 0,
  'shared-unknown': 0,
});

function newSummary(now: number): Summary {
  return {
    startedAt: now,
    requests: 0,
    kvLookups: 0,
    kvBySource: emptyBySource(),
    lookups: 0,
    bySource: emptyBySource(),
    keys: new Set(),
    minuteStart: now,
    minuteCounts: new Map(),
    topKeyPerMinute: 0,
    overLimit: 0,
    overLimitKeys: new Set(),
    prefixOverLimit: 0,
    duplicateLookups: 0,
    duplicateOverLimit: 0,
    kvTopKeyPerMinute: 0,
    kvDuplicates: 0,
    kvDuplicateOverLimit: 0,
    kvOverLimit: 0,
    kvPrefixOverLimit: 0,
    blocked: 0,
    blockedBeforeLookup: 0,
    isolateTopPerMinute: 0,
    isolateOverLimit: 0,
    isolateKvTopPerMinute: 0,
    isolateKvOverLimit: 0,
    isolateBlocked: 0,
    errors: 0,
  };
}

/**
 * 状態を破棄する（テスト用）
 * @internal
 */
export function resetTimetableLookupLimiterState(): void {
  summary = null;
  untrackedSinceFlush = 0;
  perKeyCounter.reset();
  perPrefixCounter.reset();
  kvPerKeyCounter.reset();
  kvPerPrefixCounter.reset();
  kvDuplicateCounter.reset();
  duplicateCounter.reset();
  kvSeenPairs.reset();
  lookupSeenPairs.reset();
  blockedUntil.clear();
  isolateMinuteStart = 0;
  isolateMinuteCount = 0;
  isolateDay = '';
  isolateDayCount = 0;
  isolateKvMinuteStart = 0;
  isolateKvMinuteCount = 0;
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
 * isolate ごとの値なので、アカウント全体の件数は全 isolate の行を合計して見る。
 */
function flushSummaryIfDue(
  mode: RateLimitMode,
  isolateMode: RateLimitMode,
  counter: LookupCounter['kind'],
  now: number
): void {
  if (!summary || now - summary.startedAt < SUMMARY_INTERVAL_MS) return;
  console.log({
    message: '[RateLimit] timetable lookup summary',
    mode,
    isolateMode,
    counter,
    windowSeconds: Math.round((now - summary.startedAt) / 1000),
    requests: summary.requests,
    kvLookups: summary.kvLookups,
    kvLookupsIpv4: summary.kvBySource.ipv4,
    kvLookupsIpv6: summary.kvBySource.ipv6,
    kvLookupsSharedCloudflare: summary.kvBySource['shared-cloudflare'],
    kvLookupsSharedUnknown: summary.kvBySource['shared-unknown'],
    kvTopKeyPerMinute: summary.kvTopKeyPerMinute,
    kvDuplicates: summary.kvDuplicates,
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
    prefixOverLimit: summary.prefixOverLimit,
    duplicateLookups: summary.duplicateLookups,
    duplicateOverLimit: summary.duplicateOverLimit,
    kvOverLimit: summary.kvOverLimit,
    kvPrefixOverLimit: summary.kvPrefixOverLimit,
    kvDuplicateOverLimit: summary.kvDuplicateOverLimit,
    untrackedLookups: untrackedSinceFlush,
    blocked: summary.blocked,
    blockedBeforeLookup: summary.blockedBeforeLookup,
    isolateTopPerMinute: summary.isolateTopPerMinute,
    isolateLookupsToday: isolateDayCount,
    isolateOverLimit: summary.isolateOverLimit,
    isolateKvTopPerMinute: summary.isolateKvTopPerMinute,
    isolateKvOverLimit: summary.isolateKvOverLimit,
    isolateBlocked: summary.isolateBlocked,
    errors: summary.errors,
  });
  summary = newSummary(now);
  untrackedSinceFlush = 0;
}

// ========================================
// リクエスト単位のガード
// ========================================

/**
 * リクエスト単位のガード
 *
 * - precheck(): キャッシュ外の検索に入る前に呼ぶ。D1への問い合わせのキーごとの上限を
 *   超えているキーを止める（enforce 時）。数えはしない
 * - consumeCacheRead(pair): KVを読む直前に呼ぶ。precheck に加えて、KVの読み取りを1件数え、
 *   キーごと・/48・重複の上限を超えたら止める（enforce 時）。isolate ごとの件数は記録するだけ
 * - consume(pair): D1へ問い合わせる直前に呼ぶ。1件数え、上限を超えたら止める（enforce 時）。
 *   isolate ごとのD1の上限はここでだけ見る（KVやメモリに当たる組は止めない）
 * pair は組を表す文字列。同じキー×同じ組の2件目以降は重複として別の上限で数え、
 * キーごと・/48・isolate ごとの上限には入れない。省略した場合は毎回初めてとして数える
 */
export class TimetableLookupGuard {
  private counted = false;

  constructor(
    private readonly mode: RateLimitMode,
    private readonly isolateMode: RateLimitMode,
    private readonly client: ClientKey,
    private readonly counter: LookupCounter
  ) {}

  private get disabled(): boolean {
    return this.mode === 'off' && this.isolateMode === 'off';
  }

  private begin(now: number): Summary {
    flushSummaryIfDue(this.mode, this.isolateMode, this.counter.kind, now);
    summary ??= newSummary(now);
    if (!this.counted) {
      this.counted = true;
      summary.requests += 1;
    }
    return summary;
  }

  async precheck(): Promise<void> {
    if (this.disabled) return;
    const now = Date.now();
    if (this.mode !== 'enforce' || !isKeyBlocked(this.client.key, now)) return;
    const current = this.begin(now);
    current.blockedBeforeLookup += 1;
    current.blocked += 1;
    throw new TooManyRequestsError();
  }

  async consumeCacheRead(pair?: string): Promise<void> {
    await this.precheck();
    if (this.disabled) return;
    const now = Date.now();
    const current = this.begin(now);
    current.kvLookups += 1;
    current.kvBySource[this.client.source] += 1;

    if (this.mode !== 'off') {
      let over = false;
      const duplicate = pair !== undefined && kvSeenPairs.has(this.client.key, pair, now);
      if (duplicate) {
        current.kvDuplicates += 1;
        if (!withinLimit(kvDuplicateCounter, this.client.key, KV_DUPLICATE_PER_KEY_LIMIT_PER_MINUTE, now)) {
          current.kvDuplicateOverLimit += 1;
          over = true;
        }
      } else {
        const count = countHit(kvPerKeyCounter, this.client.key, now);
        if (count !== null && count > current.kvTopKeyPerMinute) current.kvTopKeyPerMinute = count;
        if (count !== null && count > KV_PER_KEY_LIMIT_PER_MINUTE) {
          current.kvOverLimit += 1;
          over = true;
        }
        const prefixKey = this.client.prefixKey;
        if (
          prefixKey &&
          !withinLimit(kvPerPrefixCounter, prefixKey, KV_PER_PREFIX_LIMIT_PER_MINUTE, now)
        ) {
          current.kvPrefixOverLimit += 1;
          over = true;
        }
      }
      if (over && this.mode === 'enforce') {
        current.blockedBeforeLookup += 1;
        current.blocked += 1;
        throw new TooManyRequestsError();
      }
      if (pair !== undefined && !duplicate) kvSeenPairs.add(this.client.key, pair);
    }

    // isolate ごとのKVの読み取りは記録するだけ（止めると、KVから返せる組まで止まるため）
    if (this.isolateMode !== 'off') {
      rollIsolateWindows(now);
      isolateKvMinuteCount += 1;
      if (isolateKvMinuteCount > ISOLATE_KV_LIMIT_PER_MINUTE) current.isolateKvOverLimit += 1;
      if (isolateKvMinuteCount > current.isolateKvTopPerMinute) {
        current.isolateKvTopPerMinute = isolateKvMinuteCount;
      }
    }
  }

  async consume(pair?: string): Promise<void> {
    if (this.disabled) return;
    const now = Date.now();
    const current = this.begin(now);
    current.lookups += 1;
    current.bySource[this.client.source] += 1;
    addBounded(current.keys, this.client.key);

    if (pair !== undefined && lookupSeenPairs.has(this.client.key, pair, now)) {
      // 重複は別の上限で数える（isolate ごとの上限には入れない）。
      // 超えてもこの問い合わせだけ止め、キーを止めたままにはしない
      current.duplicateLookups += 1;
      if (
        this.mode !== 'off' &&
        !withinLimit(duplicateCounter, this.client.key, DUPLICATE_PER_KEY_LIMIT_PER_MINUTE, now)
      ) {
        current.duplicateOverLimit += 1;
        if (this.mode === 'enforce') {
          current.blocked += 1;
          throw new TooManyRequestsError();
        }
      }
      return;
    }

    recordMinuteCount(current, this.client.key, now);
    // 応答を待つ間に同じ組が重なっても重複として扱えるよう、先に覚えておく（止めたら消す）
    if (pair !== undefined) lookupSeenPairs.add(this.client.key, pair);
    const refuse = (): never => {
      if (pair !== undefined) lookupSeenPairs.delete(this.client.key, pair);
      throw new TooManyRequestsError();
    };

    if (this.mode !== 'off') {
      let keyWithinLimit = true;
      try {
        keyWithinLimit = await this.counter.hit(this.client.key);
      } catch {
        // 制限の仕組みが失敗したときは止めない
        current.errors += 1;
      }
      let over = false;
      if (!keyWithinLimit) {
        current.overLimit += 1;
        addBounded(current.overLimitKeys, this.client.key);
        markKeyBlocked(this.client.key, Date.now());
        over = true;
      }
      // /48 の上限を超えても、同じ /48 の別の /64 は止めたままにしない（この問い合わせだけ止める）
      const prefixKey = this.client.prefixKey;
      if (prefixKey && !withinLimit(perPrefixCounter, prefixKey, PER_PREFIX_LIMIT_PER_MINUTE, now)) {
        current.prefixOverLimit += 1;
        over = true;
      }
      if (over && this.mode === 'enforce') {
        current.blocked += 1;
        refuse();
      }
    }

    if (this.isolateMode !== 'off') {
      rollIsolateWindows(now);
      const exhausted =
        isolateMinuteCount >= ISOLATE_LIMIT_PER_MINUTE || isolateDayCount >= ISOLATE_LIMIT_PER_DAY;
      if (exhausted) {
        current.isolateOverLimit += 1;
        if (this.isolateMode === 'enforce') {
          current.isolateBlocked += 1;
          refuse();
        }
      }
      isolateMinuteCount += 1;
      isolateDayCount += 1;
      if (isolateMinuteCount > current.isolateTopPerMinute) {
        current.isolateTopPerMinute = isolateMinuteCount;
      }
    }
  }
}

export interface LookupGuardOptions {
  mode?: string;
  isolateMode?: string;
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
    parseRateLimitMode(options.isolateMode),
    client,
    counter
  );
}
