/**
 * 近接ボイスチャットのサーバー（1 サーバー = 1 ルーム）。
 *
 * - index.ts（Bloxd の位置取得ループ）は `updatePositions(positions)` を 50ms ごとに呼ぶ
 * - このファイルを直接実行すると（`vpx src/server.ts` など）、Hono + @hono/node-server で
 *   HTTP / WebSocket を起動し、同時に index.ts の位置取得ループを開始する
 *
 * 環境変数（Secret はサーバー内だけで使い、ブラウザには App ID しか渡さない）
 * - SFU_APP_ID            Cloudflare Realtime SFU の App ID
 * - SFU_APP_SECRET        Cloudflare Realtime SFU の App Secret
 * - PORT                  待ち受けポート（既定 8787）
 * - STATIC_DIR            ブラウザ用ビルド（既定 packages/page/dist）
 * - SFU_BASE_URL          SFU の API ベース URL（既定 https://rtc.live.cloudflare.com/v1）
 * - POSITION_HEARTBEAT_MS この時間位置が届かないユーザーは購読対象外（既定 30000）
 */

import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createApp, type PublicConfig } from "./app.ts";
import { SfuClient } from "./sfu.ts";
import { VoiceRoom } from "./voice-room.ts";

/** ブラウザへ渡す ICE サーバー。cloudflared 越しなので STUN のみ */
export const ICE_SERVERS = [{ urls: "stun:stun.cloudflare.com:3478" }];

const log = (message: string, error?: unknown) => {
  console.error(message, error ?? "");
};

const readEnv = () => {
  const sfuAppId = process.env.SFU_APP_ID;
  const sfuAppSecret = process.env.SFU_APP_SECRET;
  if (!sfuAppId || !sfuAppSecret) {
    throw new Error("環境変数 SFU_APP_ID と SFU_APP_SECRET を設定してください");
  }
  return {
    sfuAppId,
    sfuAppSecret,
    baseUrl: process.env.SFU_BASE_URL,
    port: Number(process.env.PORT ?? 8787),
    staticDir:
      process.env.STATIC_DIR ?? resolve(dirname(fileURLToPath(import.meta.url)), "../../page/dist"),
    heartbeatTimeoutMs: Number(process.env.POSITION_HEARTBEAT_MS ?? 30_000),
  };
};

type RoomRuntime = { room: VoiceRoom; publicConfig: PublicConfig };

let runtime: RoomRuntime | undefined;

/** 最初に必要になったとき 1 度だけ作る（テストで import しても環境変数を要求しない） */
const getRuntime = (): RoomRuntime => {
  if (runtime) return runtime;
  const env = readEnv();
  const sfu = new SfuClient({
    appId: env.sfuAppId,
    appSecret: env.sfuAppSecret,
    baseUrl: env.baseUrl,
  });
  runtime = {
    room: new VoiceRoom({ sfu, log, heartbeatTimeoutMs: env.heartbeatTimeoutMs }),
    publicConfig: { sfuAppId: env.sfuAppId, iceServers: ICE_SERVERS },
  };
  return runtime;
};

/**
 * index.ts から呼ばれる座標更新。全ペアの距離を計算し、変化があったペアだけ
 * 聞き手セッションへ tracks/new(remote) / tracks/close を発行する。
 */
export const updatePositions = (positions: Record<string, [number, number, number]>): void => {
  getRuntime().room.updatePositions(positions);
};

const startServer = async () => {
  // WebSocket は @hono/node-server の serve に noServer の WebSocketServer を渡して処理する
  const { serve } = await import("@hono/node-server");
  const { WebSocketServer } = await import("ws");

  const env = readEnv();
  const { room, publicConfig } = getRuntime();
  const app = createApp({ room, publicConfig, staticDir: env.staticDir });

  const wss = new WebSocketServer({ noServer: true });
  const server = serve({ fetch: app.fetch, port: env.port, websocket: { server: wss } }, (info) => {
    console.log(`近接ボイスチャット: http://localhost:${info.port}`);
    console.log(`静的ファイル: ${env.staticDir}`);
  });

  // 位置が届かなくなったユーザーを購読対象から外す
  const sweep = setInterval(() => room.sweepHeartbeats(), 2_000);
  sweep.unref();

  const shutdown = () => {
    clearInterval(sweep);
    for (const client of wss.clients) client.terminate();
    server.close();
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);

  // Bloxd から座標を取得し、updatePositions を呼び続ける
  await import("./index.ts");
};

const direct =
  process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (direct) await startServer();
