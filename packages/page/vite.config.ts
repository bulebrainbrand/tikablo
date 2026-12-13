import { defineConfig } from "vite-plus";

// `vp test` を packages/page から実行したときの設定。
// テスト本体はサーバー側（packages/server/src/**/*.test.ts）に置いている。
export default defineConfig({
  test: {
    include: ["../server/src/**/*.test.ts"],
    environment: "node",
    // import 先の解決を packages/server の package.json 基準にする
    root: "../server",
    // 既定の forks はテストごとに子プロセスを立てる。spawn が禁じられた環境でも
    // 動くよう worker_threads で回す
    pool: "threads",
  },
});
