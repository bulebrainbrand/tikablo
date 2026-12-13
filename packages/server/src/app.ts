/**
 * Hono アプリ。HTTP と WebSocket だけを扱い、メディアは一切通さない。
 *
 * - GET /api/config : ブラウザに渡す公開設定（SFU の App ID / ICE サーバー）。
 *                     App Secret は返さない
 * - GET /ws         : シグナリング用 WebSocket（WebSocket は @hono/node-server の
 *                     upgradeWebSocket で処理する。serve に noServer の wss を渡すこと）
 * - それ以外         : packages/page のビルド成果物（静的ファイル）
 */

import { readFile } from "node:fs/promises";
import { extname, normalize, resolve, sep } from "node:path";
import { Hono, type Context } from "hono";
import { upgradeWebSocket } from "@hono/node-server";
import { parseClientMessage, type ServerMessage } from "./protocol.ts";
import type { VoiceRoom } from "./voice-room.ts";

/** ブラウザへ渡してよい情報だけ */
export type PublicConfig = {
  sfuAppId: string;
  iceServers: { urls: string }[];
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
      /** join の処理中か（同じ接続から二重に join させない） */
      let joining = false;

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

      const leave = async () => {
        if (leaveStarted || userName === undefined) return;
        leaveStarted = true;
        const name = userName;
        userName = undefined;
        await room.leave(name);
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
            if (userName !== undefined || joining) {
              send(ws, { type: "error", reason: "すでに参加しています" });
              return;
            }
            joining = true;
            const conn = { send: (m: ServerMessage) => send(ws, m) };
            void (async () => {
              try {
                const joined = await room.join(
                  message.userName,
                  conn,
                  message.sessionDescription,
                  message.mid,
                );
                if (ws.readyState !== 1) {
                  // 参加処理中に切断された
                  await room.leave(joined.userName);
                  return;
                }
                userName = joined.userName;
                if (!send(ws, { type: "joined", ...joined })) {
                  // joined を届けられないなら参加を成立させない
                  await room.leave(joined.userName);
                  return;
                }
                room.flushPendingOffers(joined.userName);
              } catch (error) {
                send(ws, {
                  type: "error",
                  reason: error instanceof Error ? error.message : "参加できませんでした",
                });
                ws.close(1008, "join failed");
              } finally {
                joining = false;
              }
            })();
            return;
          }

          if (message.type === "answer") {
            const name = userName;
            if (name === undefined) {
              send(ws, { type: "error", reason: "まだ参加していません" });
              return;
            }
            void room
              .answer(name, message.id, message.sessionDescription)
              .catch((error: unknown) => {
                console.error(`renegotiate に失敗 (${name})`, error);
              });
            return;
          }

          // leave
          void leave();
        },
        onClose: () => {
          void leave();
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
