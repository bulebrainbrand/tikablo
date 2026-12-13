/**
 * 疎通確認（実サーバー + ヘッドレス/有窓 Chromium 2 体、WebRTC フルメッシュ）。
 *
 * 確かめること
 * 1. 2 人とも参加でき、/api/config に ICE サーバーが載っている
 * 2. 離れている間は connect されない
 * 3. 近づくと connect → offer / answer / trickle ICE が通り、音声トラックが届く
 * 4. 小さいユーザー名側が offerer になり、両者の世代が一致する
 * 5. クライアントは接続中の相手と距離だけを受け取り、座標は受け取らない
 * 6. 離れると disconnect され、音声が止まる
 * 7. 片方が切断すると、サーバーから消えて相手側の音声も止まる
 *
 * 前もって `cd packages/page && vp build` しておくこと。
 * 実行: `vpx packages/server/scripts/smoke/smoke.ts`
 */

import { resolve } from "node:path";
import { chromium, type BrowserContext, type Page } from "playwright";
import { createApp } from "../../src/app.ts";
import { VoiceRoom } from "../../src/voice-room.ts";

const STATIC_DIR = resolve(import.meta.dirname, "../../../page/dist");

const log = (message: string) => console.log(`[smoke] ${message}`);
const wait = (ms: number) => new Promise((done) => setTimeout(done, ms));

class SmokeFailure extends Error {}

const check = (condition: boolean, message: string) => {
  if (!condition) throw new SmokeFailure(message);
  log(`OK ${message}`);
};

const room = new VoiceRoom();
const app = createApp({
  room,
  publicConfig: {
    iceServers: [{ urls: "stun:stun.cloudflare.com:3478" }],
  },
  staticDir: STATIC_DIR,
});

const { serve } = await import("@hono/node-server");
const { WebSocketServer } = await import("ws");
// serve() はバックグラウンドで listen するので、待ち受け完了（callback）を待つ
const server = await new Promise<ReturnType<typeof serve>>((ready) => {
  const started = serve(
    {
      fetch: app.fetch,
      port: 0,
      hostname: "127.0.0.1",
      websocket: { server: new WebSocketServer({ noServer: true }) },
    },
    (info) => {
      log(`server http://127.0.0.1:${info.port}`);
      ready(started);
    },
  );
});
const port = (server as unknown as { address(): { port: number } | null }).address()?.port ?? 0;
const baseUrl = `http://127.0.0.1:${port}`;

const positions: Record<string, [number, number, number]> = {};
/** 座標を 50ms ごとに送る（index.ts と同じ） */
const drivePositions = () => room.updatePositions(positions);

const browser = await chromium.launch({
  // WebAudio はヘッドレスでも動くが、音声デバイス周りを実物に近づけるため有窓で起動する
  headless: false,
  args: [
    "--use-fake-ui-for-media-stream",
    "--use-fake-device-for-media-stream",
    "--autoplay-policy=no-user-gesture-required",
  ],
});

type Client = { name: string; context: BrowserContext; page: Page; errors: string[] };

const openClient = async (name: string): Promise<Client> => {
  const context = await browser.newContext({ permissions: ["microphone"] });
  const page = await context.newPage();
  const errors: string[] = [];
  page.on("pageerror", (error) => {
    errors.push(error.message);
    log(`${name} pageerror: ${error.message}`);
  });
  page.on("console", (message) => {
    if (message.type() === "error" || message.type() === "warning") {
      log(`${name} console.${message.type()}: ${message.text()}`);
    }
  });

  // 受け取った WebSocket メッセージを記録して、座標が漏れていないことを確かめる
  await page.addInitScript(() => {
    const messages: unknown[] = [];
    (window as unknown as { __messages: unknown[] }).__messages = messages;
    // oxlint-disable-next-line typescript/unbound-method -- 元の send を call で呼ぶ
    const send = WebSocket.prototype.send;
    WebSocket.prototype.send = function (data: string | ArrayBufferLike | Blob | ArrayBufferView) {
      if (typeof data === "string") messages.push(["out", data]);
      return send.call(this, data as string | Blob | ArrayBuffer);
    };
    const OriginalSocket = window.WebSocket;
    window.WebSocket = class extends OriginalSocket {
      constructor(url: string | URL, protocols?: string | string[]) {
        super(url, protocols);
        this.addEventListener("message", (event) => {
          if (typeof event.data === "string") messages.push(["in", event.data]);
        });
      }
    } as unknown as typeof WebSocket;
  });

  await page.goto(baseUrl);
  await page.fill("#user-name", name);
  await page.click("#join-button");
  // 参加すると lobby が隠れて stage が表示される
  await page.waitForSelector("#stage:not([hidden])", { timeout: 20_000 }).catch(async () => {
    const status = await page.textContent("#status");
    const messages = await page.evaluate(
      () => (window as unknown as { __messages: [string, string][] }).__messages ?? [],
    );
    throw new SmokeFailure(
      `${name} が参加できませんでした（status: ${status ?? ""} / ${JSON.stringify(messages)}）`,
    );
  });
  return { name, context, page, errors };
};

/** 条件が満たされるまで座標を送り続ける */
const driveUntil = async (condition: () => Promise<boolean>, label: string, timeoutMs = 20_000) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    drivePositions();
    await wait(50);
    if (await condition()) {
      log(`OK ${label}`);
      return;
    }
  }
  throw new SmokeFailure(`タイムアウト: ${label}`);
};

const received = (client: Client) =>
  client.page.evaluate(() => {
    const debug = (window as unknown as { __tikablo?: { user?: string; distance?: number } })
      .__tikablo;
    return debug?.user ?? null;
  });

const inboundMessages = async (client: Client) => {
  const messages = await client.page.evaluate(
    () => (window as unknown as { __messages: [string, string][] }).__messages,
  );
  return messages.filter(([direction]) => direction === "in").map(([, data]) => data);
};

try {
  const config = (await (await fetch(`${baseUrl}/api/config`)).json()) as {
    iceServers?: { urls?: unknown }[];
  };
  check(
    Array.isArray(config.iceServers) && config.iceServers.length > 0,
    "/api/config に ICE サーバーがある",
  );
  log(`config: ${JSON.stringify(config)}`);

  positions.alice = [0, 0, 0];
  positions.bob = [100, 0, 0];

  // --- 離れた状態で参加 ---
  const alice = await openClient("alice");
  const bob = await openClient("bob");
  check(room.participants().sort().join(",") === "alice,bob", "2 人ともサーバーに参加している");
  for (let i = 0; i < 10; i++) {
    drivePositions();
    await wait(50);
  }
  check(room.connectionsOf("alice").length === 0, "離れている間は alice に許可ペアがない");
  check(room.connectionsOf("bob").length === 0, "離れている間は bob に許可ペアがない");
  check(
    (await received(alice)) === null && (await received(bob)) === null,
    "まだ音声は届いていない",
  );

  // --- 近づく ---
  positions.bob = [10, 0, 0];
  await driveUntil(async () => {
    const aliceConnections = room.connectionsOf("alice");
    const bobConnections = room.connectionsOf("bob");
    return (
      aliceConnections.length === 1 &&
      bobConnections.length === 1 &&
      (await received(alice)) === "bob" &&
      (await received(bob)) === "alice"
    );
  }, "近づくと connect → offer / answer / ICE が通り、双方向に音声が届く");

  const aliceConnection = room.connectionsOf("alice")[0];
  const bobConnection = room.connectionsOf("bob")[0];
  check(
    aliceConnection?.peer === "bob" && bobConnection?.peer === "alice",
    "互いの許可ペアが一致する",
  );
  check(aliceConnection?.role === "offerer", "辞書順で小さい alice が offerer");
  check(bobConnection?.role === "answerer", "bob が answerer");
  check(aliceConnection?.generation === bobConnection?.generation, "両者の世代番号が一致する");

  const bobInbound = await inboundMessages(bob);
  check(
    bobInbound.some((data) => data.includes('"type":"connect"')),
    "bob が connect を受け取った",
  );
  check(
    bobInbound.some((data) => data.includes('"type":"offer"')),
    "bob が offer を受け取った",
  );
  check(
    bobInbound.some((data) => data.includes('"type":"candidate"')),
    "bob が ICE candidate を受け取った",
  );
  const aliceInbound = await inboundMessages(alice);
  check(
    aliceInbound.some((data) => data.includes('"type":"answer"')),
    "alice が answer を受け取った",
  );

  const subscriptions = aliceInbound.filter((data) => data.includes('"type":"subscriptions"'));
  check(
    subscriptions.every((data) => !data.includes('"position"') && !data.includes('"x"')),
    "subscriptions に座標そのものが含まれない",
  );
  log(`最後の subscriptions: ${subscriptions.at(-1) ?? "（なし）"}`);

  // --- 離れる ---
  positions.bob = [200, 0, 0];
  await driveUntil(async () => {
    return (
      room.connectionsOf("alice").length === 0 &&
      room.connectionsOf("bob").length === 0 &&
      (await received(alice)) === null &&
      (await received(bob)) === null
    );
  }, "離れると disconnect され、音声が止まる");
  const afterFar = await inboundMessages(alice);
  check(
    afterFar.some((data) => data.includes('"type":"disconnect"')),
    "alice が disconnect を受け取った",
  );

  // --- 切断 ---
  await alice.context.close();
  await driveUntil(
    async () => room.participants().join(",") === "bob",
    "切断したユーザーがサーバーから消える",
  );
  check((await received(bob)) === null, "切断後は相手の音声が無くなる");
  check(bob.errors.length === 0, `ブラウザでエラーが出ていない（${bob.errors.join("; ")}）`);

  log("ALL OK");
} catch (error) {
  if (error instanceof SmokeFailure) {
    console.error(`[smoke] FAILED: ${error.message}`);
  } else {
    console.error("[smoke] ERROR", error);
  }
  process.exitCode = 1;
} finally {
  await browser.close();
  (server as unknown as { close(): void }).close();
}
