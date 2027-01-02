/**
 * Cloudflare Workers の環境変数型定義
 */
export interface Env {
  DB: D1Database;
  GTFS_CACHE: KVNamespace;
  GTFS_STATIC_URL: string;
  GTFS_REALTIME_URL: string;
  REALTIME_UPDATE_INTERVAL?: string;
  REALTIME_CACHE: DurableObjectNamespace;
  REALTIME_BUCKET: R2Bucket;
  /** "false"でDOのポーリングを止める（プレビューWorkerでポーラーが重複しないように） */
  REALTIME_POLLER_ENABLED?: string;
  /** "true"で共有ストア(KV)への書き込みを止める（プレビューWorkerが本番KVの時刻表キャッシュやpairs記録を汚染しないように） */
  CACHE_WRITE_DISABLED?: string;
  ANALYTICS: AnalyticsEngineDataset;
  DEBUG_MODE?: string;
  /** Sentryの送信先DSN（公開書き込み専用キー）。未設定ならSDKは無効のまま */
  SENTRY_DSN?: string;
  /** Sentry上で環境を区別するラベル（production / preview） */
  SENTRY_ENVIRONMENT?: string;
  /** トレースのサンプルレート（0〜1の数値文字列）。不正値・未設定時はコード側の既定値 */
  SENTRY_TRACES_SAMPLE_RATE?: string;
  /**
   * 時刻表のキャッシュ外検索の、利用者ごとの回数制限の動作。"log"（既定）は数えて記録するだけ、
   * "enforce" は上限を超えたリクエストを429で止める、"off" は数えない
   */
  RATE_LIMIT_MODE?: string;
  /**
   * 利用者に依らない、isolate ごとの回数制限の動作（値は RATE_LIMIT_MODE と同じ。既定 "log"）。
   * "enforce" で止めるのは、D1へ問い合わせる直前の isolate ごとの上限だけ（KVの読み取りは記録するだけ）。
   * isolate ごとに数えるので、アカウント全体の量を抑えるものではない
   */
  RATE_LIMIT_ISOLATE_MODE?: string;
  /** "memory" なら Rate Limiting バインディングがあっても使わず、isolateメモリで数える（プレビュー用） */
  RATE_LIMIT_COUNTER?: string;
  /** Rate Limiting バインディング（任意）。無ければisolateメモリで数える */
  TIMETABLE_RATE_LIMITER?: RateLimit;
}
