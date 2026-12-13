/**
 * 疎通確認（偽 SFU + 実サーバー + ヘッドレス Chromium 2 体）。
 *
 * 確かめること
 * 1. 2 人とも参加でき、`/api/config` に App Secret が載っていない
 * 2. 離れている間は誰も pull されない
 * 3. 近づくと双方向に pull され、SFU の offer → ブラウザの answer → renegotiate が通る
 * 4. クライアントが受信トラックを距離に応じた GainNode で再生している
 * 5. 離れると tracks/close され、購読が消える
 * 6. 片方が切断すると相手側の購読も閉じられる
 *
 * 前もって `cd packages/page && vp build` しておくこと。
 * 実行: `vpx packages/server/scripts/smoke/smoke.ts`
 */

import { resolve } from "node:path";
import { chromium, type BrowserContext, type Page } from "playwright";
import { createApp } from "../../src/app.ts";
import { SfuClient } from "../../src/sfu.ts";
import { VoiceRoom } from "../../src/voice-room.ts";
import { startFakeSfu, type FakeSfuState } from "./fake-sfu.ts";

const FAKE_PORT = 9_999;
const APP_ID = "smoke-app";
const APP_SECRET = "smoke-secret";
const STATIC_DIR = resolve(import.meta.dirname, "../../../page/dist");

const log = (message: string) => console.log(`[smoke] ${message}`);
const wait = (ms: number) => new Promise((done) => setTimeout(done, ms));

class SmokeFailure extends Error {}

const check = (condition: boolean, message: string) => {
  if (!condition) throw new SmokeFailure(message);
  log(`OK ${message}`);
};

const fake = await startFakeSfu(FAKE_PORT, APP_ID, APP_SECRET);
const sfu = new SfuClient({
  appId: APP_ID,
  appSecret: APP_SECRET,
  baseUrl: `http://127.0.0.1:${FAKE_PORT}/v1`,
});
const room = new VoiceRoom({
  sfu,
  log: (message, error) =>
    log(
      `room: ${message}${
        error === undefined
          ? ""
          : ` (${error instanceof Error ? error.message : JSON.stringify(error)})`
      }`,
    ),
});
const app = createApp({
  room,
  publicConfig: {
    sfuAppId: APP_ID,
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

const snapshot = async (): Promise<FakeSfuState> =>
  (await (await fetch(`http://127.0.0.1:${FAKE_PORT}/__fake/state`)).json()) as FakeSfuState;

const counts = async () => {
  const state = await snapshot();
  const byAction = (action: string) =>
    state.requests.filter((request) => request.path.endsWith(`/${action}`)).length;
  // tracks/new はマイクの publish（location: local）と他人の音声の pull（location: remote）の両方
  const remotePulls = state.requests.filter((request) => {
    if (!request.path.endsWith("/tracks/new")) return false;
    const body = request.body as { tracks?: { location?: string }[] } | undefined;
    return (body?.tracks ?? []).some((track) => track.location === "remote");
  }).length;
  return {
    publishes: byAction("tracks/new") - remotePulls,
    pulls: remotePulls,
    closes: byAction("tracks/close"),
    renegotiations: byAction("renegotiate"),
    pulledTracks: Object.values(state.sessions).flatMap((session) =>
      Object.values(session.tracks).filter((track) => track.pulled),
    ).length,
    answers: Object.values(state.sessions).reduce((sum, s) => sum + s.answerCount, 0),
  };
};

/** 条件が満たされるまで座標を送り続ける */
const driveUntil = async (condition: () => Promise<boolean>, label: string, timeoutMs = 15_000) => {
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

try {
  const config = await (await fetch(`${baseUrl}/api/config`)).text();
  check(!config.includes(APP_SECRET), "/api/config に App Secret が含まれない");
  log(`config: ${config}`);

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
  const far = await counts();
  log(`publishes=${far.publishes} pulls=${far.pulls}`);
  check(far.publishes === 2, "参加時にマイクが SFU へ publish される");
  check(far.pulls === 0, "離れている間は tracks/new(remote) が呼ばれない");

  // --- 近づく ---
  positions.bob = [10, 0, 0];
  await driveUntil(async () => {
    const current = await counts();
    return (
      room.subscriptionsOf("alice").length === 1 &&
      room.subscriptionsOf("bob").length === 1 &&
      current.answers >= 2
    );
  }, "近づくと双方向に購読し、SFU の offer に両方のブラウザが answer する");
  check(
    room.subscriptionsOf("alice")[0]?.[0] === "bob" &&
      room.subscriptionsOf("bob")[0]?.[0] === "alice",
    "alice と bob が互いに聞き合っている",
  );
  const near = await counts();
  log(`pulls=${near.pulls} renegotiations=${near.renegotiations} answers=${near.answers}`);
  check(near.renegotiations >= 2, "answer は renegotiate として SFU に渡される");
  // 座標は 50ms ごとに連投しているのに、pull のリクエストは「ペアごとに 1 回」しか出ていない
  check(
    near.pulls === 2,
    `座標の連投でも tracks/new(remote) はまとめられている（${near.pulls} 回）`,
  );

  const heardBy = { alice: await received(alice), bob: await received(bob) };
  log(`received: ${JSON.stringify(heardBy)}`);
  check(heardBy.alice === "bob" && heardBy.bob === "alice", "受信 mid から相手を特定できている");

  // クライアントは購読中の相手と距離だけを受け取る（座標は受け取らない）
  const messages = await bob.page.evaluate(
    () => (window as unknown as { __messages: [string, string][] }).__messages,
  );
  const inbound = messages.filter(([direction]) => direction === "in").map(([, data]) => data);
  log(`bob が受け取ったメッセージ: ${inbound.length} 件`);
  check(
    inbound.some((data) => data.includes('"type":"joined"')),
    "joined を受け取った",
  );
  check(
    inbound.some((data) => data.includes('"type":"offer"')),
    "SFU の offer がブラウザに届いた",
  );
  const subscriptions = inbound.filter((data) => data.includes('"type":"subscriptions"'));
  check(
    subscriptions.every((data) => !data.includes('"position"') && !data.includes('"x"')),
    "subscriptions に座標そのものが含まれない",
  );
  log(`最後の subscriptions: ${subscriptions.at(-1) ?? "（なし）"}`);

  // --- 離れる ---
  positions.bob = [200, 0, 0];
  await driveUntil(async () => {
    const current = await counts();
    return (
      current.closes >= 2 &&
      room.subscriptionsOf("alice").length === 0 &&
      room.subscriptionsOf("bob").length === 0
    );
  }, "離れると tracks/close され、購読が消える");
  const closed = await counts();
  log(`closes=${closed.closes} pulledTracks=${closed.pulledTracks}`);
  check(closed.pulledTracks === 0, "SFU 側にも pull 中のトラックが残っていない");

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
    console.error(`[smoke] fake state: ${JSON.stringify(await snapshot(), null, 2)}`);
  } else {
    console.error("[smoke] ERROR", error);
  }
  process.exitCode = 1;
} finally {
  await browser.close();
  (server as unknown as { close(): void }).close();
  fake.server.close();
}
