import { describe, it, expect } from 'vitest';
import { sentryOptions, withoutIncomingTraceHeaders } from '@/sentry';
import type { Env } from '@/types';

const makeEnv = (overrides: Partial<Record<keyof Env, string>> = {}): Env =>
  ({ ...overrides }) as unknown as Env;

describe('sentryOptions', () => {
  it('環境変数からDSN・環境・サンプルレートを組み立てる', () => {
    const options = sentryOptions(
      makeEnv({
        SENTRY_DSN: 'https://key@example.ingest.sentry.io/1',
        SENTRY_ENVIRONMENT: 'preview',
        SENTRY_TRACES_SAMPLE_RATE: '1.0',
      })
    );

    expect(options.dsn).toBe('https://key@example.ingest.sentry.io/1');
    expect(options.environment).toBe('preview');
    expect(options.tracesSampleRate).toBe(1.0);
  });

  it('未設定時はDSNなし(無効)・production・既定レートになる', () => {
    const options = sentryOptions(makeEnv());

    expect(options.dsn).toBeUndefined();
    expect(options.environment).toBe('production');
    expect(options.tracesSampleRate).toBe(0.05);
  });

  it.each(['abc', '-0.1', '1.5', ''])('不正なサンプルレート(%s)は既定値に落とす', (raw) => {
    const options = sentryOptions(makeEnv({ SENTRY_TRACES_SAMPLE_RATE: raw }));

    expect(options.tracesSampleRate).toBe(0.05);
  });

  it('console出力をLogsへ送る統合を含む', () => {
    const options = sentryOptions(makeEnv());
    const integrations = options.integrations as Array<{ name: string }>;

    expect(integrations).toHaveLength(1);
    expect(integrations[0].name).toBe('ConsoleLogs');
  });
});

describe('withoutIncomingTraceHeaders', () => {
  it('トレース継続用のヘッダを取り除き、ほかのヘッダとボディは残す', async () => {
    const request = new Request('https://api/api/trips/batch', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'CF-Connecting-IP': '203.0.113.7',
        'sentry-trace': '0123456789abcdef0123456789abcdef-0123456789abcdef-1',
        baggage: 'sentry-sampled=true,sentry-sample_rand=0.000001',
        traceparent: '00-0123456789abcdef0123456789abcdef-0123456789abcdef-01',
        tracestate: 'vendor=value',
      },
      body: '[{"origin":"22030_2","destination":"51240_"}]',
    });

    const stripped = withoutIncomingTraceHeaders(request);

    for (const name of ['sentry-trace', 'baggage', 'traceparent', 'tracestate']) {
      expect(stripped.headers.has(name)).toBe(false);
    }
    expect(stripped.headers.get('Content-Type')).toBe('application/json');
    expect(stripped.headers.get('CF-Connecting-IP')).toBe('203.0.113.7');
    expect(stripped.method).toBe('POST');
    expect(stripped.url).toBe('https://api/api/trips/batch');
    expect(await stripped.text()).toBe('[{"origin":"22030_2","destination":"51240_"}]');
  });

  it('該当するヘッダが無ければ同じリクエストをそのまま返す', () => {
    const request = new Request('https://api/api/trips?origin=22030_2&destination=51240_');
    expect(withoutIncomingTraceHeaders(request)).toBe(request);
  });
});
