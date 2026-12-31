import { consoleLoggingIntegration } from '@sentry/cloudflare';
import type { CloudflareOptions } from '@sentry/cloudflare';
import type { Env } from '@/types';

/** SENTRY_TRACES_SAMPLE_RATE が未設定・不正値のときの既定値（本番想定の控えめな値） */
const DEFAULT_TRACES_SAMPLE_RATE = 0.05;

/**
 * Worker本体とDurable Objectで共有するSentry初期化オプション
 *
 * SENTRY_DSN未設定（ローカル開発・テスト）ではSDKは何も送信しない。
 * サンプルレートは環境変数で上書き可能（プレビューは1.0、本番は低率）。
 */
export function sentryOptions(env: Env): CloudflareOptions {
  return {
    dsn: env.SENTRY_DSN,
    environment: env.SENTRY_ENVIRONMENT ?? 'production',
    tracesSampleRate: parseTracesSampleRate(env.SENTRY_TRACES_SAMPLE_RATE),
    // console.warn/errorをSentry Logsへ送る(障害の事後調査用)。
    // console.logはポーラーが15秒ごとに吐く定常ログを含むため送らず、
    // 生ログの全量はCloudflare側のWorkers Logsで見る
    integrations: [consoleLoggingIntegration({ levels: ['warn', 'error'] })],
  };
}

/**
 * 外から受け取ったトレースの継続に使われるヘッダ
 *
 * このWorkerを呼ぶ正規のクライアント（フロント、Pagesプロキシ）はSentryを使っておらず、
 * 引き継ぐべき親トレースは無い。SDKは受信した sentry-trace のサンプリング判定と
 * baggage の乱数（sample_rand）を tracesSampleRate より優先するので、
 * 外から送られた値でサンプリングが決まらないよう、SDKに渡す前に取り除く。
 */
const INCOMING_TRACE_HEADERS = ['sentry-trace', 'baggage', 'traceparent', 'tracestate'] as const;

/**
 * 受信リクエストからトレース継続用のヘッダを取り除く
 *
 * 該当するヘッダが無ければ、同じリクエストをそのまま返す（コピーしない）。
 */
export function withoutIncomingTraceHeaders(request: Request): Request {
  if (!INCOMING_TRACE_HEADERS.some((name) => request.headers.has(name))) {
    return request;
  }
  const headers = new Headers(request.headers);
  for (const name of INCOMING_TRACE_HEADERS) {
    headers.delete(name);
  }
  return new Request(request, { headers });
}

function parseTracesSampleRate(raw: string | undefined): number {
  // Number('')は0になるため、空文字は「未設定」として既定値に落とす
  if (raw === undefined || raw.trim() === '') {
    return DEFAULT_TRACES_SAMPLE_RATE;
  }
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > 1) {
    return DEFAULT_TRACES_SAMPLE_RATE;
  }
  return parsed;
}
