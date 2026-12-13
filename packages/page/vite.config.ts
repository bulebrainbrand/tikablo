import { defineConfig } from "vite-plus";

// テストの設定（`vp test` は packages/page の vite.config.ts を読む）。
// テストはサーバー側のロジック（packages/server/src/**/*.test.ts）だけ。
export default defineConfig({
  test: {
    include: ["../server/src/**/*.test.ts"],
    environment: "node",
    // テストは packages/server 側の Vitest で実行する（import 先の解決をサーバーの package.json 基準にする）
    root: "../server",
    // 既定の forks はテストごとに子プロセスを立てる。spawn が禁じられた環境でも動くよう
    // worker_threads で回す
    pool: "threads",
  },
});
