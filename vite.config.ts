import { defineConfig } from "vite-plus";

export default defineConfig({
  fmt: {
    // packages/page のビルド成果物は生成物なので整形・lint の対象にしない
    ignorePatterns: ["packages/page/dist/**"],
  },
  lint: {
    options: {
      typeAware: true,
      typeCheck: true,
    },
  },
  run: {
    tasks: {
      build: { command: "vp build", cwd: "./packages/page" },
      start: { command: "vpx src/server.ts", cwd: "./packages/server", cache: false },
    },
  },
});
