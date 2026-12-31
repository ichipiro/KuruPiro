import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import worker from '@/index';
import type { Env } from '@/types';

/**
 * 受信したトレースヘッダでサンプリングの判定が変わらないことを、
 * 実際のWorkerエントリとSentry SDKを通して確かめる（送信はfetchのモックで受ける）
 */
describe('Sentryのトレース（Workerエントリ）', () => {
  const makeEnv = (rate: string) =>
    ({
      GTFS_STATIC_URL: 'https://example.com/static',
      GTFS_REALTIME_URL: 'https://example.com/realtime',
      SENTRY_DSN: 'https://public@o1.ingest.sentry.io/1',
      SENTRY_ENVIRONMENT: 'test',
      SENTRY_TRACES_SAMPLE_RATE: rate,
    }) as unknown as Env;

  /** ヘルスチェックを1回呼び、Sentryへ送られた envelope の項目の種類と、トレースIDを返す */
  const send = async (rate: string, headers: Record<string, string>) => {
    const itemTypes: string[] = [];
    const traceIds: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      const body = typeof init?.body === 'string' ? init.body : new TextDecoder().decode(init?.body as Uint8Array);
      for (const line of body.split('\n')) {
        try {
          const parsed = JSON.parse(line) as { type?: string };
          if (parsed.type) itemTypes.push(parsed.type);
        } catch {
          // 項目の本文（JSONでない行）は読み飛ばす
        }
      }
      for (const match of body.matchAll(/"trace_id":"([0-9a-f]{32})"/g)) {
        traceIds.push(match[1]);
      }
      return new Response('{}', { status: 200 });
    });
    const pending: Promise<unknown>[] = [];
    const ctx = {
      waitUntil: (p: Promise<unknown>) => pending.push(p),
      passThroughOnException: () => {},
    } as unknown as ExecutionContext;

    const res = await worker.fetch!(new Request('http://localhost/', { headers }) as never, makeEnv(rate), ctx);
    expect(res.status).toBe(200);
    await Promise.allSettled(pending);
    await new Promise((resolve) => setTimeout(resolve, 20));
    return { itemTypes, traceIds };
  };

  const INCOMING_TRACE_ID = '0123456789abcdef0123456789abcdef';

  beforeEach(() => {
    // SDKはisolateごとにクライアントを1つ使い回すので、テストごとに作り直させる
    delete (globalThis as Record<string, unknown>).__SENTRY_CLOUDFLARE_CLIENT__;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('レートが1ならトレースを送る（送信の確かめ方が働いていること）', async () => {
    const { itemTypes } = await send('1', {});
    expect(itemTypes).toContain('span');
  });

  it('サンプリング済みを示す sentry-trace・baggage を受けても、設定したレートで判定する', async () => {
    const { itemTypes } = await send('0', {
      'sentry-trace': `${INCOMING_TRACE_ID}-0123456789abcdef-1`,
      baggage: `sentry-trace_id=${INCOMING_TRACE_ID},sentry-sampled=true,sentry-sample_rand=0.000001,sentry-sample_rate=1`,
    });

    expect(itemTypes).not.toContain('span');
  });

  it('受信した sample_rand を自分の判定に使わない', async () => {
    // 判定の付いていない親から受け取った乱数も、自分の判定には使わない
    const { itemTypes } = await send('0.000002', {
      'sentry-trace': `${INCOMING_TRACE_ID}-0123456789abcdef`,
      baggage: `sentry-trace_id=${INCOMING_TRACE_ID},sentry-sample_rand=0.000001`,
    });

    expect(itemTypes).not.toContain('span');
  });

  it('受信したトレースIDを引き継がない', async () => {
    const { traceIds } = await send('1', {
      'sentry-trace': `${INCOMING_TRACE_ID}-0123456789abcdef-1`,
      baggage: `sentry-trace_id=${INCOMING_TRACE_ID},sentry-sampled=true`,
    });

    expect(traceIds.length).toBeGreaterThan(0);
    expect(traceIds).not.toContain(INCOMING_TRACE_ID);
  });
});
