import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const workflow = readFileSync(
  fileURLToPath(new URL('../../../../../../.github/workflows/deploy-preview-worker.yml', import.meta.url)),
  'utf8'
);
const deployLine = workflow.split('\n').find((line) => line.includes('wrangler deploy')) ?? '';

describe('プレビューWorkerのデプロイ設定', () => {
  it('回数制限は利用者ごと・isolate ごとも記録だけに固定する', () => {
    expect(deployLine).toContain('RATE_LIMIT_MODE:log');
    expect(deployLine).toContain('RATE_LIMIT_ISOLATE_MODE:log');
  });

  it('Rate Limiting バインディングを使わず、本番とカウンタを共有しない', () => {
    expect(deployLine).toContain('RATE_LIMIT_COUNTER:memory');
  });
});
