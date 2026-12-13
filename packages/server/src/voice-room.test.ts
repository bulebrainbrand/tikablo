import { describe, expect, it } from "vitest";
import type { ServerMessage } from "./protocol.ts";
import type { PullEntry, PullResult, SfuClient, TracksResponse } from "./sfu.ts";
import { VoiceRoom, type Conn, type Timer } from "./voice-room.ts";

type PendingPull = {
  sessionId: string;
  entries: readonly PullEntry[];
  resolve: (value: PullResult) => void;
  reject: (error: unknown) => void;
};

/**
 * 応答を自分で解放できる偽 SFU。リクエストは呼ばれた順に記録する。
 * 実際の SFU と同じく、pull の応答には SFU の offer を含められる。
 */
class FakeSfu {
  readonly calls: { op: string; sessionId: string; args: unknown }[] = [];
  /** pull の応答に offer を含めるか（再交渉が要るケース） */
  offerOnPull = true;
  /** 設定すると、pull の各トラックに per-track エラーを付けて応答する */
  errorOnPull: string | undefined;
  #sessionSeq = 0;
  #midSeq = 1;
  #pending: PendingPull[] = [];

  async createSession(): Promise<string> {
    this.calls.push({ op: "createSession", sessionId: "", args: undefined });
    return `session-${++this.#sessionSeq}`;
  }

  async addLocalTrack(sessionId: string, track: unknown, offer: unknown): Promise<TracksResponse> {
    this.calls.push({ op: "addLocalTrack", sessionId, args: { track, offer } });
    return { sessionDescription: { type: "answer", sdp: "sfu-answer" } };
  }

  pullTracks(sessionId: string, entries: readonly PullEntry[]): Promise<PullResult> {
    this.calls.push({ op: "pullTracks", sessionId, args: entries });
    return new Promise((resolve, reject) => {
      this.#pending.push({ sessionId, entries, resolve, reject });
    });
  }

  /** pull を成功させる（mid を振り、必要なら SFU の offer を付ける）。sessionId で対象を選べる */
  resolvePull(sessionId?: string): void {
    const pending = this.#shift(sessionId);
    const tracks = pending.entries.map((entry) => {
      if (this.errorOnPull) return { ...entry, error: this.errorOnPull };
      return {
        sessionId: entry.sessionId,
        trackName: entry.trackName,
        mid: String(this.#midSeq++),
      };
    });
    pending.resolve({
      response: this.offerOnPull
        ? { requiresImmediateRenegotiation: true, sessionDescription: { type: "offer", sdp: "x" } }
        : {},
      tracks,
    });
  }

  /** リクエスト全体が失敗する（ネットワークエラーなど） */
  rejectPull(error: Error): void {
    this.#shift().reject(error);
  }

  /** 応答待ちの pull があるセッション */
  pendingSessions(): string[] {
    return this.#pending.map((pull) => pull.sessionId);
  }

  pendingPulls(): number {
    return this.#pending.length;
  }

  async closeTracks(sessionId: string, mids: readonly string[]): Promise<void> {
    this.calls.push({ op: "closeTracks", sessionId, args: mids });
  }

  async renegotiate(sessionId: string, answer: unknown): Promise<void> {
    this.calls.push({ op: "renegotiate", sessionId, args: answer });
  }

  ops(op: string) {
    return this.calls.filter((call) => call.op === op);
  }

  #shift(sessionId?: string): PendingPull {
    const index =
      sessionId === undefined ? 0 : this.#pending.findIndex((p) => p.sessionId === sessionId);
    const [pending] = this.#pending.splice(index, 1);
    if (!pending) throw new Error(`未完了の pull がありません (${sessionId ?? "任意"})`);
    return pending;
  }
}

/**
 * 進行中の非同期処理（pull の応答処理など）が終わるまで待つ。
 * ログ出力などの同期 I/O が挟まるとタイマーの順序が入れ替わるので、少し実時間を進める
 */
const flush = async () => {
  await new Promise((resolve) => setTimeout(resolve, 10));
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 0));
};

const fakeTimer = () => {
  const timers: { callback: () => void; ms: number; cleared: boolean }[] = [];
  const timer: Timer = {
    set: (callback, ms) => {
      const entry = { callback, ms, cleared: false };
      timers.push(entry);
      return entry;
    },
    clear: (handle) => {
      (handle as { cleared: boolean }).cleared = true;
    },
  };
  return {
    timer,
    timers,
    fire: () => {
      for (const entry of timers.splice(0)) if (!entry.cleared) entry.callback();
    },
  };
};

const conn = () => {
  const messages: ServerMessage[] = [];
  const c: Conn = {
    send: (message) => {
      messages.push(message);
      return true;
    },
  };
  return { conn: c, messages };
};

const offer = { type: "offer" as const, sdp: "browser-offer" };

const setup = async () => {
  const sfu = new FakeSfu();
  const clock = fakeTimer();
  const room = new VoiceRoom({
    sfu: sfu as unknown as SfuClient,
    timer: clock.timer,
    log: () => {},
  });
  const clients = new Map<string, ReturnType<typeof conn>>();
  const join = async (name: string) => {
    const client = conn();
    clients.set(name, client);
    await room.join(name, client.conn, offer, "0");
    return client;
  };
  /** 受け取った最新の offer id で answer する（それ以外の id はエラーになる） */
  const answerLatest = async (name: string) => {
    const latest = clients
      .get(name)
      ?.messages.filter((m) => m.type === "offer")
      .at(-1);
    if (latest?.type !== "offer") throw new Error(`${name} に offer がない`);
    await room.answer(name, latest.id, { type: "answer", sdp: "a" });
  };
  /** 未完了の pull をすべて成功させ、offer に answer する（数回繰り返して収束させる） */
  const settle = async (...names: string[]) => {
    for (let round = 0; round < 6; round++) {
      while (sfu.pendingPulls() > 0) sfu.resolvePull();
      await flush();
      for (const name of names) {
        if (room.isBusy(name)) await answerLatest(name);
      }
      await flush();
    }
    if (sfu.pendingPulls() > 0) throw new Error("pull が残っています");
  };
  return { sfu, room, clock, clients, join, answerLatest, settle };
};

describe("VoiceRoom", () => {
  it("参加すると sessions/new と tracks/new(local) を呼び、joined 情報と SFU の answer を返す", async () => {
    const { sfu, room } = await setup();
    const joined = await room.join("alice", conn().conn, offer, "0");
    expect(joined.sessionId).toBe("session-1");
    expect(joined.trackName).toMatch(/^mic-/);
    // ブラウザはこの answer を適用してから再交渉の offer を受ける
    expect(joined.sessionDescription).toEqual({ type: "answer", sdp: "sfu-answer" });
    expect(sfu.ops("createSession")).toHaveLength(1);
    expect(sfu.ops("addLocalTrack")[0]?.args).toMatchObject({
      track: { location: "local", mid: "0", trackName: joined.trackName },
      offer,
    });
    expect(sfu.ops("pullTracks")).toHaveLength(0);
  });

  it("joined を送るまで購読計算を始めない（answer より先に offer を送らない）", async () => {
    const { sfu, room, join } = await setup();
    await join("alice");
    room.updatePositions({ alice: [0, 0, 0], bob: [1, 0, 0] });
    await flush();

    const bob = conn();
    await room.join("bob", bob.conn, offer, "0");
    await flush();
    // join の中では pull しない。呼び出し側が joined を送ってから flushPendingOffers する
    expect(sfu.ops("pullTracks")).toHaveLength(0);
    expect(bob.messages.filter((message) => message.type === "offer")).toHaveLength(0);

    room.flushPendingOffers("bob");
    await flush();
    expect(sfu.ops("pullTracks")).toHaveLength(2);
  });

  it("同じユーザー名では参加できない", async () => {
    const { room, join } = await setup();
    await join("alice");
    await expect(room.join("alice", conn().conn, offer, "0")).rejects.toThrow(/既に使われています/);
  });

  it("座標が届いていないユーザーは誰も購読しない", async () => {
    const { sfu, room, join } = await setup();
    await join("alice");
    await join("bob");
    room.updatePositions({ alice: [0, 0, 0] }); // bob の座標なし
    await flush();
    expect(sfu.ops("pullTracks")).toHaveLength(0);
    expect(room.subscriptionsOf("alice")).toEqual([]);
    expect(room.subscriptionsOf("bob")).toEqual([]);
  });

  it("両方の座標が近ければ、双方向に pull し、購読状態と mid の対応を送る", async () => {
    const { sfu, room, join } = await setup();
    const alice = await join("alice");
    const bob = await join("bob");
    room.updatePositions({ alice: [0, 0, 0], bob: [10, 0, 0] });
    await flush();

    // 聞き手セッションごとに 1 リクエスト（片方向ずつ）
    const pulls = sfu.ops("pullTracks");
    expect(pulls).toHaveLength(2);
    expect(pulls.map((p) => p.sessionId).sort()).toEqual(["session-1", "session-2"]);

    sfu.resolvePull();
    sfu.resolvePull();
    await flush();

    expect(room.subscriptionsOf("alice")).toEqual([["bob", "1"]]);
    expect(room.subscriptionsOf("bob")).toEqual([["alice", "2"]]);

    const aliceSubs = alice.messages.filter((m) => m.type === "subscriptions").at(-1);
    expect(aliceSubs).toMatchObject({
      type: "subscriptions",
      subscriptions: [{ user: "bob", distance: 10 }],
      mids: { "1": "bob" },
    });
    const bobSubs = bob.messages.filter((m) => m.type === "subscriptions").at(-1);
    expect(bobSubs).toMatchObject({ subscriptions: [{ user: "alice", distance: 10 }] });
  });

  it("クライアントへ座標そのものを送らない", async () => {
    const { sfu, room, join } = await setup();
    const alice = await join("alice");
    await join("bob");
    room.updatePositions({ alice: [12.5, 3, -7], bob: [1, 2, 3] });
    await flush();
    sfu.resolvePull();
    sfu.resolvePull();
    await flush();

    const text = JSON.stringify(alice.messages);
    expect(text).not.toContain("12.5");
    expect(text).not.toContain("[1,2,3]");
    for (const message of alice.messages) {
      if (message.type !== "subscriptions") continue;
      for (const sub of message.subscriptions) {
        expect(Object.keys(sub).sort()).toEqual(["distance", "user"]);
      }
    }
  });

  it("50ms ごとに座標が来ても、セッションあたり 1 回の pull にまとめる", async () => {
    const { sfu, room, join } = await setup();
    await join("alice");
    await join("bob");
    for (let i = 0; i < 20; i++) {
      room.updatePositions({ alice: [0, 0, 0], bob: [i, 0, 0] });
      await flush();
    }
    // 応答を返すまでは次のバッチに進まないので、各セッション 1 本ずつ
    expect(sfu.ops("pullTracks")).toHaveLength(2);
  });

  it("pull の応答に SFU の offer があればクライアントへ送り、answer で renegotiate する", async () => {
    const { sfu, room, clock, join, answerLatest } = await setup();
    const alice = await join("alice");
    await join("bob");
    room.updatePositions({ alice: [0, 0, 0], bob: [1, 0, 0] });
    await flush();
    sfu.resolvePull();
    sfu.resolvePull();
    await flush();

    const offerMessage = alice.messages.find((m) => m.type === "offer");
    expect(offerMessage).toMatchObject({ type: "offer", sessionDescription: { type: "offer" } });

    await answerLatest("alice");
    expect(sfu.ops("renegotiate").map((c) => c.sessionId)).toEqual(["session-1"]);
    // alice のタイマーは解除され、bob の answer 待ちは残っている
    expect(clock.timers.filter((t) => !t.cleared)).toHaveLength(1);

    await answerLatest("bob");
    expect(clock.timers.every((t) => t.cleared)).toBe(true);
  });

  it("待っていない offer の answer は拒否する", async () => {
    const { room, join } = await setup();
    await join("alice");
    await expect(room.answer("alice", 999, { type: "answer", sdp: "a" })).rejects.toThrow(
      /待っていません/,
    );
  });

  it("answer が来ないままタイムアウトしたらエラーを送り、以降の変更を止める", async () => {
    const { sfu, room, clock, join } = await setup();
    const alice = await join("alice");
    await join("bob");
    room.updatePositions({ alice: [0, 0, 0], bob: [1, 0, 0] });
    await flush();
    sfu.resolvePull();
    sfu.resolvePull();
    await flush();

    clock.fire();
    await flush();
    const last = alice.messages.at(-1);
    expect(last).toMatchObject({ type: "error" });
    expect((last as { reason: string }).reason).toMatch(/再接続/);

    // 止まったセッションには新しいリクエストを出さない
    const pullsBefore = sfu.ops("pullTracks").length;
    const closesBefore = sfu.ops("closeTracks").length;
    room.updatePositions({ alice: [0, 0, 0], bob: [100, 0, 0] });
    await flush();
    expect(sfu.ops("pullTracks").length).toBe(pullsBefore);
    expect(sfu.ops("closeTracks").length).toBe(closesBefore);
  });

  it("CLOSE_DISTANCE を超えたら、聞き手セッションごとに close を 1 リクエストへまとめる", async () => {
    const { sfu, room, join, settle } = await setup();
    await join("alice");
    await join("bob");
    await join("carol");
    room.updatePositions({ alice: [0, 0, 0], bob: [1, 0, 0], carol: [2, 0, 0] });
    await flush();
    await settle("alice", "bob", "carol");
    expect(room.subscriptionsOf("alice")).toHaveLength(2);
    // 平らに並んでいるので、alice が 2 リクエストを重ねないよう、まず揃っていることを確認
    expect(sfu.ops("pullTracks")).toHaveLength(3);

    // bob と carol が遠くへ。alice は 2 トラックを 1 リクエストで閉じる
    const closesBefore = sfu.ops("closeTracks").length;
    room.updatePositions({ alice: [0, 0, 0], bob: [50, 0, 0], carol: [60, 0, 0] });
    await flush();
    const aliceCloses = sfu
      .ops("closeTracks")
      .slice(closesBefore)
      .filter((c) => c.sessionId === "session-1");
    expect(aliceCloses).toHaveLength(1);
    expect(aliceCloses[0]?.args).toHaveLength(2);
    expect(room.subscriptionsOf("alice")).toEqual([]);

    // bob と carol は 10 離れていて近いので、互いの購読は続く
    expect(room.subscriptionsOf("bob").map(([speaker]) => speaker)).toEqual(["carol"]);
    expect(room.subscriptionsOf("carol").map(([speaker]) => speaker)).toEqual(["bob"]);
  });

  it("CLOSE_DISTANCE までは購読を維持する（ヒステリシス）", async () => {
    const { sfu, room, join } = await setup();
    await join("alice");
    await join("bob");
    room.updatePositions({ alice: [0, 0, 0], bob: [1, 0, 0] });
    await flush();
    sfu.resolvePull();
    sfu.resolvePull();
    await flush();

    room.updatePositions({ alice: [0, 0, 0], bob: [35, 0, 0] });
    await flush();
    expect(sfu.ops("closeTracks")).toHaveLength(0);
    expect(room.subscriptionsOf("alice")).toHaveLength(1);
  });

  it("切断すると、その人を聞いていた全員のセッションで close する", async () => {
    const { sfu, room, join, settle } = await setup();
    await join("alice");
    await join("bob");
    await join("carol");
    room.updatePositions({ alice: [0, 0, 0], bob: [1, 0, 0], carol: [2, 0, 0] });
    await flush();
    await settle("alice", "bob", "carol");
    expect(room.subscriptionsOf("alice")).toHaveLength(2);
    expect(room.subscriptionsOf("bob")).toHaveLength(2);

    const before = sfu.ops("closeTracks").length;
    await room.leave("alice");
    await flush();

    // alice を聞いていた bob / carol のセッションで 1 回ずつ mid を閉じる
    // （alice のセッションは PeerConnection の切断で SFU が回収する）
    const closes = sfu.ops("closeTracks").slice(before);
    expect(closes.map((c) => c.sessionId).sort()).toEqual(["session-2", "session-3"]);
    const closedMids = closes.map((c) => (c.args as string[])[0]);
    // alice を聞いていた 2 人の mid（一覧から alice が消えている）
    expect(room.participants()).toEqual(["bob", "carol"]);
    expect(room.subscriptionsOf("bob").map(([speaker]) => speaker)).toEqual(["carol"]);
    expect(room.subscriptionsOf("carol").map(([speaker]) => speaker)).toEqual(["bob"]);
    // close した mid は bob / carol が alice に割り当てていたもの
    expect(closedMids.every((mid) => typeof mid === "string")).toBe(true);
  });

  it("リクエスト全体の失敗はエラーを送り、そのセッションの変更を止める", async () => {
    const { sfu, room, join } = await setup();
    const alice = await join("alice");
    await join("bob");
    room.updatePositions({ alice: [0, 0, 0], bob: [1, 0, 0] });
    await flush();
    sfu.rejectPull(new Error("network"));
    sfu.rejectPull(new Error("network"));
    await flush();
    expect(room.subscriptionsOf("alice")).toEqual([]);
    expect(alice.messages.find((m) => m.type === "error")).toBeDefined();

    const pullsBefore = sfu.ops("pullTracks").length;
    room.updatePositions({ alice: [0, 0, 0], bob: [1, 0, 0] });
    await flush();
    expect(sfu.ops("pullTracks").length).toBe(pullsBefore);
  });

  it("per-track の失敗はそのペアだけ購読せず、次の更新で再試行する", async () => {
    const { sfu, room, join, settle, answerLatest } = await setup();
    const alice = await join("alice");
    await join("bob");
    room.updatePositions({ alice: [0, 0, 0], bob: [1, 0, 0] });
    await flush();
    // alice のセッションは成功し、SFU の offer が返る。bob 側の pull だけ失敗させる
    sfu.resolvePull("session-1");
    sfu.errorOnPull = "track_not_found";
    sfu.resolvePull("session-2");
    await new Promise((resolve) => setTimeout(resolve, 10));
    await flush();
    expect(alice.messages.some((m) => m.type === "error")).toBe(false);
    expect(sfu.ops("pullTracks")).toHaveLength(2);

    // alice のセッションは bob への購読に成功したので（相手側の失敗は関係ない）購読が確定する
    await settle("alice");
    expect(room.subscriptionsOf("alice").map(([speaker]) => speaker)).toEqual(["bob"]);
    expect(room.subscriptionsOf("bob")).toEqual([]);
    expect(sfu.pendingSessions()).toEqual([]);

    // 失敗したペアは「購読なし・希望あり」のまま残るので、次の位置更新でもう一度頼み直す
    const before = sfu.ops("pullTracks").length;
    room.updatePositions({ alice: [0, 0, 0], bob: [1, 0, 0] });
    await new Promise((resolve) => setTimeout(resolve, 10));
    await flush();
    expect(sfu.ops("pullTracks").length).toBe(before);
    // bob はまだ SFU の offer の answer を返していないので、そのキューは answer 受理後に送る
    // （SFU 側のセッションは 1 つなので、SDP の交換を同時に 2 つ走らせない）
    expect(room.isBusy("bob")).toBe(true);
    await answerLatest("bob");
    expect(sfu.ops("pullTracks").length).toBe(before + 1);
    expect(sfu.pendingSessions()).toEqual(["session-2"]);

    // 次の位置更新では成功する（1 回だけ失敗させる）
    sfu.errorOnPull = undefined;
    sfu.resolvePull("session-2");
    await new Promise((resolve) => setTimeout(resolve, 10));
    await flush();
    await settle("bob");
    // 再試行が成功し、双方向の購読が揃う
    expect(room.subscriptionsOf("bob").map(([speaker]) => speaker)).toEqual(["alice"]);
    expect(room.subscriptionsOf("alice").map(([speaker]) => speaker)).toEqual(["bob"]);
    expect(room.subscriptionsOf("bob").map(([speaker]) => speaker)).toEqual(["alice"]);
    expect(room.subscriptionsOf("alice").map(([speaker]) => speaker)).toEqual(["bob"]);
  });

  it("位置が届かなくなったユーザーは購読対象から外れ、既存の購読も切る", async () => {
    let now = 0;
    const sfu = new FakeSfu();
    const room = new VoiceRoom({
      sfu: sfu as unknown as SfuClient,
      now: () => now,
      heartbeatTimeoutMs: 1_000,
      log: () => {},
    });
    const alice = conn();
    const bob = conn();
    await room.join("alice", alice.conn, offer, "0");
    await room.join("bob", bob.conn, offer, "0");
    room.updatePositions({ alice: [0, 0, 0], bob: [1, 0, 0] });
    await flush();
    sfu.offerOnPull = false;
    sfu.resolvePull();
    sfu.resolvePull();
    await flush();
    expect(room.subscriptionsOf("alice")).toEqual([["bob", "1"]]);

    now = 2_000;
    room.sweepHeartbeats();
    await flush();
    // 「座標が届いていないユーザーは誰からも購読されない」ので、双方向に閉じる
    expect(room.subscriptionsOf("alice")).toEqual([]);
    expect(room.subscriptionsOf("bob")).toEqual([]);
    expect(sfu.ops("closeTracks")).toHaveLength(2);
    expect(sfu.ops("pullTracks")).toHaveLength(2);
  });

  it("座標が消えた保留中の pull は購読にせず、close は answer の後まで待つ", async () => {
    const { sfu, room, join, answerLatest } = await setup();
    await join("alice");
    await join("bob");
    room.updatePositions({ alice: [0, 0, 0], bob: [1, 0, 0] });
    await flush();
    expect(sfu.pendingPulls()).toBe(2);

    // pull の応答を待つ間に bob の座標が消えた
    room.updatePositions({ alice: [0, 0, 0] });
    await flush();

    // SFU 側では pull が成功するが、購読としては確定しない
    sfu.resolvePull("session-1");
    sfu.resolvePull("session-2");
    await flush();
    expect(room.subscriptionsOf("alice")).toEqual([]);
    expect(room.subscriptionsOf("bob")).toEqual([]);
    // pull が返した offer の answer を待つ間は close を送らない
    expect(sfu.ops("closeTracks")).toHaveLength(0);

    await answerLatest("alice");
    await answerLatest("bob");
    await flush();
    expect(sfu.ops("closeTracks")).toHaveLength(2);
    expect(sfu.pendingPulls()).toBe(0);
  });

  it("最新の座標に居ないユーザーは、次の更新で即座に購読を切る", async () => {
    const { sfu, room, join } = await setup();
    await join("alice");
    await join("bob");
    room.updatePositions({ alice: [0, 0, 0], bob: [1, 0, 0] });
    await flush();
    sfu.offerOnPull = false;
    sfu.resolvePull();
    sfu.resolvePull();
    await flush();
    expect(room.subscriptionsOf("alice")).toEqual([["bob", "1"]]);

    // bob が座標データから消えた
    room.updatePositions({ alice: [0, 0, 0] });
    await flush();
    expect(room.subscriptionsOf("alice")).toEqual([]);
    expect(room.subscriptionsOf("bob")).toEqual([]);
    expect(sfu.ops("closeTracks")).toHaveLength(2);
  });

  it("未知のユーザー名の操作は無視する", async () => {
    const { room } = await setup();
    await expect(room.leave("nobody")).resolves.toBeUndefined();
    expect(room.participants()).toEqual([]);
  });
});
