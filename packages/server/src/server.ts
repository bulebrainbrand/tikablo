/**
 * 近接ボイスチャットのサーバー（1 サーバー = 1 ルーム）。
 *
 * - index.ts（Bloxd の位置取得ループ）は `updatePositions(positions)` を 50ms ごとに呼ぶ
 * - このファイルを直接実行すると（`vpx src/server.ts` など）、Hono + @hono/node-server で
 *   HTTP / WebSocket を起動し、同時に index.ts の位置取得ループを開始する
 * - 音声はブラウザ同士の WebRTC（フルメッシュ）で直接流れる。このサーバーは
 *   近接判定とシグナリングだけを扱う
 *
 * 環境変数
 * - PORT                  待ち受けポート（既定 8787）
 * - STATIC_DIR            ブラウザ用ビルド（既定 packages/page/dist）
 * - POSITION_HEARTBEAT_MS この時間位置が届かないユーザーは誰とも繋がない（既定 30000）
 * - TURN_URL              TURN の URL（カンマ区切りで複数可）。未設定なら STUN のみ
 * - TURN_USERNAME         TURN のユーザー名（任意）
 * - TURN_CREDENTIAL       TURN のクレデンシャル（任意。/api/config でブラウザへ渡る）
 */

import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createApp, type PublicConfig } from "./app.ts";
import type { IceServer } from "./protocol.ts";
import { VoiceRoom } from "./voice-room.ts";

/** 既定の ICE サーバー。cloudflared 越しなので STUN のみ */
export const STUN_URL = "stun:stun.cloudflare.com:3478";

/** 環境変数から /api/config で配る ICE サーバーを組み立てる */
export const iceServersFromEnv = (env: NodeJS.ProcessEnv = process.env): IceServer[] => {
  const iceServers: IceServer[] = [{ urls: STUN_URL }];

  const turnUrls = (env.TURN_URL ?? "")
    .split(",")
    .map((url) => url.trim())
    .filter((url) => url.length > 0);
  if (turnUrls.length === 0) return iceServers;

  const turn: IceServer = { urls: turnUrls };
  const username = env.TURN_USERNAME?.trim();
  const credential = env.TURN_CREDENTIAL?.trim();
  if (username) turn.username = username;
  if (credential) turn.credential = credential;
  iceServers.push(turn);
  return iceServers;
};

const readEnv = () => ({
  port: Number(process.env.PORT ?? 8787),
  staticDir:
    process.env.STATIC_DIR ?? resolve(dirname(fileURLToPath(import.meta.url)), "../../page/dist"),
  heartbeatTimeoutMs: Number(process.env.POSITION_HEARTBEAT_MS ?? 30_000),
  iceServers: iceServersFromEnv(),
});

type RoomRuntime = { room: VoiceRoom; publicConfig: PublicConfig };

let runtime: RoomRuntime | undefined;

/** 最初に必要になったとき 1 度だけ作る（テストで import しても環境変数を要求しない） */
const getRuntime = (): RoomRuntime => {
  if (runtime) return runtime;
  const env = readEnv();
  runtime = {
    room: new VoiceRoom({ heartbeatTimeoutMs: env.heartbeatTimeoutMs }),
    publicConfig: { iceServers: env.iceServers },
  };
  return runtime;
};

/**
 * index.ts から呼ばれる座標更新。全ペアの距離を計算し、許可ペアの増減だけを
 * connect / disconnect としてクライアントへ送る。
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
    console.log(`ICE サーバー: ${JSON.stringify(publicConfig.iceServers)}`);
  });

  // 位置が届かなくなったユーザーとのペアを切る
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
