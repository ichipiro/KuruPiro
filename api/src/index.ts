import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { bodyLimit } from 'hono/body-limit';
import * as Sentry from '@sentry/cloudflare';
import type { Env } from '@/types';
import { sentryOptions, withoutIncomingTraceHeaders } from '@/sentry';
import { injectServiceFactory } from '@/presentation/middleware';
import { BadRequestError } from '@/presentation/errors';
import { BusController } from '@/presentation/controllers';
import { DebugController } from '@/presentation/controllers';
import { HealthController } from '@/presentation/controllers';
import type { ServiceFactory } from '@/infrastructure/di/ServiceFactory';
import { TooManyRequestsError } from '@/infrastructure/ratelimit/TimetableLookupLimiter';

const app = new Hono<{
  Bindings: Env;
  Variables: {
    factory: ServiceFactory;
  };
}>();

// グローバルミドルウェア
// DEBUG_MODEがtrueの場合のみオープンなCORS設定を使用
//
// maxAge(Access-Control-Max-Age)はプリフライト結果（許可判定のみ・データは
// 含まない）をブラウザにキャッシュさせる秒数。未指定だと既定5秒のため、
// サイネージの15秒ポーリングで毎回 OPTIONS+POST の2往復になっていた。
// 7200秒はChromium系が受け付ける上限（超過分は切り詰められる）。
// exposeHeaders(Access-Control-Expose-Headers)が無いと、クロスオリジンの
// fetchからはリアルタイム鮮度ヘッダが読めない（サイネージが検知に使う）
const REALTIME_FRESHNESS_HEADERS = ['X-Realtime-Updated-At', 'X-Realtime-Age-Seconds'];

app.use('*', async (c, next) => {
  const isDebugMode = c.env.DEBUG_MODE === 'true';
  if (isDebugMode) {
    return cors({
      origin: '*',
      allowMethods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
      allowHeaders: ['Content-Type', 'Authorization'],
      exposeHeaders: REALTIME_FRESHNESS_HEADERS,
      maxAge: 7200,
    })(c, next);
  }
  return cors({ origin: '*', exposeHeaders: REALTIME_FRESHNESS_HEADERS, maxAge: 7200 })(c, next);
});
app.use('*', injectServiceFactory());

// バッチのボディは実利用で数百バイト。大きなボディはパースせずに413で返す
// （onErrorを渡さないとHTTPExceptionがapp.onErrorへ流れて500になるため、ここで応答する）
app.use(
  '/api/trips/batch',
  bodyLimit({ maxSize: 8 * 1024, onError: (c) => c.json({ error: 'Payload Too Large' }, 413) })
);

// ヘルスチェックエンドポイント
app.get('/', (c) => {
  return c.json({ status: 'healthy' });
});

// 外形監視用: リアルタイム提供が止まっているとき(未取得・5分上限超過)に503を返す
app.get('/api/health', HealthController.getHealth);

// デバッグ用エンドポイントは DEBUG_MODE 環境（プレビュー・ローカル）でのみ有効。
// 本番の [vars] には DEBUG_MODE が無いため、配下はすべて404になる
app.use('/api/debug/*', async (c, next) => {
  if (c.env.DEBUG_MODE !== 'true') {
    return c.json({ error: 'Not found' }, 404);
  }
  await next();
});
app.post('/api/debug/update-realtime', DebugController.updateRealtime);
app.get('/api/debug/cache-info', DebugController.getCacheInfo);
app.get('/api/debug/realtime/:trip_id', DebugController.getRealtimeDetail);

// Sentry疎通確認用（DEBUG_MODE環境のみ）。onError→captureExceptionの実経路を通す
app.get('/api/debug/sentry-test', () => {
  throw new Error(`Sentry test error ${new Date().toISOString()}`);
});

app.get('/api/trips', BusController.getTrips);
app.post('/api/trips/batch', BusController.batchTrips);

// グローバルエラーハンドラー
//
// Honoはハンドラー内のthrowをミドルウェアのtry/catchへ伝播させず
// 直接ここへ渡すため、ステータス判定はonErrorで行うのが唯一の正解。
// 以前はerrorHandlerミドルウェアで判定していたが一度も実行されておらず、
// BadRequestErrorも500で返っていた。
app.onError((err, c) => {
  if (err instanceof BadRequestError) {
    return c.json({ error: err.message }, 400);
  }
  // 時刻表のキャッシュ外検索の回数制限（RATE_LIMIT_MODE=enforce のときだけ起きる）。
  // 5xxにするとPagesプロキシが再試行するので429で返す
  if (err instanceof TooManyRequestsError) {
    return c.json({ error: 'Too Many Requests' }, 429, { 'Retry-After': '60' });
  }
  // Honoがthrowをここで握りつぶすため、withSentryの自動捕捉には乗らない。
  // 想定外エラー(500)だけを明示的にSentryへ送る
  Sentry.captureException(err);
  console.error('Worker error', err);
  // 内部エラーの詳細（D1/R2の生エラー文など）はログにのみ残し、
  // クライアントへは固定文言を返す
  return c.json({ error: 'Internal Server Error' }, 500);
});

// Durable Objectのエクスポート（Sentry計装を噛ませる）
// RealtimeCacheは旧式の `implements DurableObject` クラスのため
// ラッパーのジェネリクス制約(cloudflare:workersのDurableObject継承)に合わないが、
// ランタイムはどちらも new (state, env) で互換。型だけ元クラスに戻す
import { RealtimeCache as RealtimeCacheCore } from './realtimeCache';
export const RealtimeCache = Sentry.instrumentDurableObjectWithSentry(
  sentryOptions,
  RealtimeCacheCore as never
) as unknown as typeof RealtimeCacheCore;

// Workerのエクスポート
const instrumented = Sentry.withSentry(sentryOptions, {
  fetch: app.fetch,
  async scheduled(_event: ScheduledEvent, _env: Env, _ctx: ExecutionContext): Promise<void> {
    // No-op: cronは未使用（GTFSデータの更新はGitHub Actionsが行う）
  },
});

// 受信したトレースヘッダは、Sentryの計装に渡す前に取り除く（sentry.ts の説明を参照）。
// Worker からDurable Objectへの呼び出しでのトレースの受け渡しは、この外側では変わらない
export default {
  fetch: (request: Request, env: Env, ctx: ExecutionContext) =>
    instrumented.fetch!(withoutIncomingTraceHeaders(request) as never, env, ctx),
  scheduled: instrumented.scheduled,
};
