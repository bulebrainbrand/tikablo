/**
 * Hono アプリ。HTTP と WebSocket だけを扱い、メディアは一切通さない。
 *
 * - GET /api/config : ブラウザに渡す公開設定（ICE サーバー）。
 * - GET /ws         : シグナリング用 WebSocket（WebSocket は @hono/node-server の
 *                     upgradeWebSocket で処理する。serve に noServer の wss を渡すこと）
 * - それ以外         : packages/page のビルド成果物（静的ファイル）
 *
 * WebSocket は近接判定の結果を connect / disconnect として送り、
 * offer / answer / candidate を許可ペアの間だけで中継する。
 */

import { readFile } from "node:fs/promises";
import { extname, normalize, resolve, sep } from "node:path";
import { Hono, type Context } from "hono";
import { upgradeWebSocket } from "@hono/node-server";
import { parseClientMessage, type IceServer, type ServerMessage } from "./protocol.ts";
import type { VoiceRoom } from "./voice-room.ts";

/** ブラウザへ渡してよい情報だけ */
export type PublicConfig = {
  iceServers: IceServer[];
};

export type AppOptions = {
  room: VoiceRoom;
  publicConfig: PublicConfig;
  /** 静的ファイルの場所（packages/page/dist） */
  staticDir?: string;
};

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".map": "application/json; charset=utf-8",
  ".woff2": "font/woff2",
};

/** パストラバーサルを防ぎつつ、静的ディレクトリ配下の実ファイルを返す */
const serveStatic = async (c: Context, root: string): Promise<Response> => {
  let pathname: string;
  try {
    pathname = decodeURIComponent(new URL(c.req.url).pathname);
  } catch {
    return c.text("Bad Request", 400);
  }
  const relative = normalize(pathname === "/" ? "index.html" : pathname.replace(/^\/+/, ""));
  const filePath = resolve(root, relative);
  if (filePath !== root && !filePath.startsWith(root + sep)) return c.text("Bad Request", 400);

  try {
    const body = await readFile(filePath);
    return new Response(body, {
      headers: {
        "content-type": MIME_TYPES[extname(filePath)] ?? "application/octet-stream",
        // index.html は更新を拾えるように、それ以外は短めにキャッシュ
        "cache-control": relative === "index.html" ? "no-cache" : "public, max-age=600",
      },
    });
  } catch {
    // SPA ではないので、未知のパスには index.html を返さず 404
    return c.text("Not Found", 404);
  }
};

const json = (message: ServerMessage): string => JSON.stringify(message);

export const createApp = ({ room, publicConfig, staticDir }: AppOptions) => {
  const app = new Hono();

  app.get("/api/config", (c) => c.json(publicConfig));

  app.get(
    "/ws",
    upgradeWebSocket(() => {
      /** この接続のユーザー名（join 成功後） */
      let userName: string | undefined;
      let leaveStarted = false;

      const send = (
        ws: { send(data: string): void; readyState: number },
        message: ServerMessage,
      ) => {
        if (ws.readyState !== 1) return false;
        try {
          ws.send(json(message));
          return true;
        } catch {
          // 送信中に切断された。呼び出し側は「届かなかった」として扱う
          return false;
        }
      };

      const leave = () => {
        if (leaveStarted || userName === undefined) return;
        leaveStarted = true;
        const name = userName;
        userName = undefined;
        room.leave(name);
      };

      return {
        onMessage: (event, ws) => {
          if (typeof event.data !== "string") return;
          const parsed = parseClientMessage(event.data);
          if (!parsed.ok) {
            send(ws, { type: "error", reason: parsed.reason });
            return;
          }
          const message = parsed.message;

          if (message.type === "join") {
            if (userName !== undefined) {
              send(ws, { type: "error", reason: "すでに参加しています" });
              return;
            }
            try {
              room.join(message.userName, { send: (m) => send(ws, m) });
            } catch (error) {
              send(ws, {
                type: "error",
                reason: error instanceof Error ? error.message : "参加できませんでした",
              });
              ws.close(1008, "join failed");
              return;
            }
            if (!send(ws, { type: "joined", userName: message.userName })) {
              // joined を届けられないなら参加を成立させない
              room.leave(message.userName);
              return;
            }
            userName = message.userName;
            // 同じ WebSocket で leave → join し直した場合も、close 時に退出させる
            leaveStarted = false;
            // joined より先に connect / 距離を送らない
            room.activate(userName);
            return;
          }

          const name = userName;
          if (name === undefined) {
            send(ws, { type: "error", reason: "まだ参加していません" });
            return;
          }

          switch (message.type) {
            case "offer":
              room.offer(name, message.to, message.generation, message.sessionDescription);
              break;
            case "answer":
              room.answer(name, message.to, message.generation, message.sessionDescription);
              break;
            case "candidate":
              room.candidate(name, message.to, message.generation, message.candidate);
              break;
            case "leave":
              leave();
              break;
          }
        },
        onClose: () => {
          leave();
        },
        onError: (event) => {
          console.error("WebSocket エラー", event);
        },
      };
    }),
  );

  if (staticDir) {
    const root = resolve(staticDir);
    app.get("*", (c) => serveStatic(c, root));
  }

  return app;
};
