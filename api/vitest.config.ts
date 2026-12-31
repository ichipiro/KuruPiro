import { defineConfig } from 'vitest/config';
import path from 'path';

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    setupFiles: ['./src/__tests__/setup/vitest.setup.ts'],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'json', 'html'],
      // 単体テストのカバレッジの集計対象から外すもの。
      // Workerエントリを通す統合テストがあると、エントリから辿れる組み立て用の
      // ファイルやD1の実体が要るアダプタまで読み込まれ、単体テストで測る対象が
      // テストの書き方しだいで変わってしまうため、明示的に外して基準をそろえる。
      exclude: [
        'src/__tests__/**',
        'src/index.ts', // Workerエントリ（ルート登録）。ルーティングは統合テストで検証
        'src/infrastructure/di/**', // DI container は統合テストで検証
        'src/infrastructure/persistence/repositories/Drizzle*.ts', // D1の実体が要る
        'src/infrastructure/persistence/mappers.ts', // D1の行の変換（同上）
        'src/infrastructure/external/gtfs/ProtobufDecoder.ts', // 実フィードのデコード（単体テストではモック）
        'database/**', // GTFS取り込みスクリプト（Worker外）
        '**/*.d.ts',
        '**/node_modules/**',
        'drizzle/**',
        'dist/**',
      ],
      thresholds: {
        lines: 85,
        functions: 85,
        branches: 85,
        statements: 85,
      },
    },
  },
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
    },
  },
});
