import { describe, expect, it } from "vitest";
import type { ServerMessage } from "./protocol.ts";
import { VoiceRoom, type Conn } from "./voice-room.ts";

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

type MessageOf<T extends ServerMessage["type"]> = Extract<ServerMessage, { type: T }>;

const ofType = <T extends ServerMessage["type"]>(
  messages: ServerMessage[],
  type: T,
): MessageOf<T>[] => messages.filter((message): message is MessageOf<T> => message.type === type);

const offer = (sdp = "browser-offer") => ({ type: "offer" as const, sdp });
const answer = (sdp = "browser-answer") => ({ type: "answer" as const, sdp });

const setup = () => {
  let now = 0;
  const room = new VoiceRoom({
    now: () => now,
    heartbeatTimeoutMs: 1_000,
  });
  const clients = new Map<string, ReturnType<typeof conn>>();

  /** app.ts と同じ順序（join → joined → activate）を模す */
  const join = (name: string) => {
    const client = conn();
    clients.set(name, client);
    room.join(name, client.conn);
    room.activate(name);
    return client;
  };

  const advance = (ms: number) => {
    now += ms;
  };

  return { room, clients, join, advance };
};

describe("VoiceRoom", () => {
  it("同じユーザー名では参加できない", () => {
    const { room, join } = setup();
    join("alice");
    expect(() => room.join("alice", conn().conn)).toThrow(/既に使われています/);
    expect(room.participants()).toEqual(["alice"]);
  });

  it("座標が届いていないユーザーは誰とも繋がらない", () => {
    const { room, join } = setup();
    const alice = join("alice");
    const bob = join("bob");
    room.updatePositions({ alice: [0, 0, 0] });

    expect(ofType(alice.messages, "connect")).toHaveLength(0);
    expect(ofType(bob.messages, "connect")).toHaveLength(0);
    expect(room.connectionsOf("alice")).toEqual([]);
    expect(room.connectionsOf("bob")).toEqual([]);
  });

  it("近ければ両者に connect を送り、辞書順で小さい側を offerer にする", () => {
    const { room, join } = setup();
    const alice = join("alice");
    const bob = join("bob");
    room.updatePositions({ alice: [0, 0, 0], bob: [10, 0, 0] });

    const aliceConnect = ofType(alice.messages, "connect");
    const bobConnect = ofType(bob.messages, "connect");
    expect(aliceConnect).toHaveLength(1);
    expect(bobConnect).toHaveLength(1);
    expect(aliceConnect[0]).toMatchObject({ peer: "bob", role: "offerer" });
    expect(bobConnect[0]).toMatchObject({ peer: "alice", role: "answerer" });
    expect(aliceConnect[0]?.generation).toBe(bobConnect[0]?.generation);

    expect(room.connectionsOf("alice")).toEqual([
      {
        peer: "bob",
        role: "offerer",
        generation: aliceConnect[0]?.generation,
      },
    ]);
    expect(ofType(alice.messages, "subscriptions").at(-1)?.subscriptions).toEqual([
      { user: "bob", distance: 10 },
    ]);
    expect(ofType(bob.messages, "subscriptions").at(-1)?.subscriptions).toEqual([
      { user: "alice", distance: 10 },
    ]);
  });

  it("座標そのものはクライアントへ送らず、接続中の相手との距離だけを送る", () => {
    const { room, join } = setup();
    const alice = join("alice");
    join("bob");
    join("carol");
    room.updatePositions({
      alice: [12.5, 3, -7],
      bob: [1, 2, 3],
      carol: [500, 0, 0],
    });

    const text = JSON.stringify(alice.messages);
    expect(text).not.toContain("12.5");
    expect(text).not.toContain("[1,2,3]");
    const subscriptions = ofType(alice.messages, "subscriptions").at(-1)?.subscriptions ?? [];
    expect(subscriptions.map((sub) => sub.user)).toEqual(["bob"]);
    for (const sub of subscriptions) expect(Object.keys(sub).sort()).toEqual(["distance", "user"]);
    expect(room.connectionsOf("alice").map((connection) => connection.peer)).toEqual(["bob"]);
  });

  it("許可ペアの offer / answer / candidate は from をサーバーが付けて中継する", () => {
    const { room, join } = setup();
    const alice = join("alice");
    const bob = join("bob");
    room.updatePositions({ alice: [0, 0, 0], bob: [1, 0, 0] });
    const generation = ofType(alice.messages, "connect")[0]?.generation;
    expect(generation).toBeDefined();

    expect(room.offer("alice", "bob", generation!, offer())).toBe(true);
    expect(ofType(bob.messages, "offer").at(-1)).toMatchObject({
      type: "offer",
      from: "alice",
      generation,
    });

    expect(room.answer("bob", "alice", generation!, answer())).toBe(true);
    expect(ofType(alice.messages, "answer").at(-1)).toMatchObject({
      type: "answer",
      from: "bob",
      generation,
    });

    const candidate = { candidate: "candidate:1 1 UDP 1 127.0.0.1 5000 typ host", sdpMid: "0" };
    expect(room.candidate("alice", "bob", generation!, candidate)).toBe(true);
    expect(ofType(bob.messages, "candidate").at(-1)).toMatchObject({
      type: "candidate",
      from: "alice",
      generation,
      candidate,
    });
  });

  it("許可外の相手・古い世代・切断後のシグナリングは捨てる", () => {
    const { room, join } = setup();
    const alice = join("alice");
    const bob = join("bob");
    join("carol");
    room.updatePositions({
      alice: [0, 0, 0],
      bob: [1, 0, 0],
      carol: [300, 0, 0],
    });
    const generation = ofType(alice.messages, "connect")[0]?.generation;
    expect(generation).toBeDefined();

    // carol は alice / bob の許可ペアではない
    expect(room.offer("carol", "bob", generation!, offer())).toBe(false);
    expect(room.offer("carol", "alice", generation!, offer())).toBe(false);
    expect(ofType(bob.messages, "offer")).toHaveLength(0);
    expect(ofType(alice.messages, "offer")).toHaveLength(0);

    // 許可ペアでも世代が違えば捨てる
    expect(room.offer("alice", "bob", generation! + 1, offer())).toBe(false);
    expect(ofType(bob.messages, "offer")).toHaveLength(0);

    // 遠ざかって disconnect された後は、古い世代の中継を受け付けない
    room.updatePositions({ alice: [0, 0, 0], bob: [300, 0, 0], carol: [300, 0, 0] });
    expect(room.offer("alice", "bob", generation!, offer())).toBe(false);
    expect(room.candidate("alice", "bob", generation!, { candidate: "late" })).toBe(false);
    expect(ofType(bob.messages, "offer")).toHaveLength(0);
  });

  it("36 を超えるまで維持し、超えたら両者に disconnect を送る（ヒステリシス）", () => {
    const { room, join } = setup();
    const alice = join("alice");
    const bob = join("bob");
    room.updatePositions({ alice: [0, 0, 0], bob: [1, 0, 0] });
    expect(ofType(alice.messages, "connect")).toHaveLength(1);

    room.updatePositions({ alice: [0, 0, 0], bob: [35, 0, 0] });
    expect(ofType(alice.messages, "disconnect")).toHaveLength(0);
    expect(ofType(bob.messages, "disconnect")).toHaveLength(0);
    expect(room.connectionsOf("alice")).toHaveLength(1);
    expect(ofType(alice.messages, "subscriptions").at(-1)?.subscriptions).toEqual([
      { user: "bob", distance: 35 },
    ]);

    room.updatePositions({ alice: [0, 0, 0], bob: [36, 0, 0] });
    expect(ofType(alice.messages, "disconnect")).toHaveLength(0);

    room.updatePositions({ alice: [0, 0, 0], bob: [36.01, 0, 0] });
    expect(ofType(alice.messages, "disconnect")).toHaveLength(1);
    expect(ofType(bob.messages, "disconnect")).toHaveLength(1);
    expect(room.connectionsOf("alice")).toEqual([]);
    expect(ofType(alice.messages, "subscriptions").at(-1)?.subscriptions).toEqual([]);
  });

  it("再接続では新しい世代を発行し、古い世代のシグナリングを受け付けない", () => {
    const { room, join } = setup();
    const alice = join("alice");
    const bob = join("bob");
    room.updatePositions({ alice: [0, 0, 0], bob: [1, 0, 0] });
    const first = ofType(alice.messages, "connect")[0]?.generation;
    expect(first).toBeDefined();

    room.updatePositions({ alice: [0, 0, 0], bob: [100, 0, 0] });
    expect(ofType(alice.messages, "disconnect")[0]?.generation).toBe(first);

    room.updatePositions({ alice: [0, 0, 0], bob: [1, 0, 0] });
    const second = ofType(alice.messages, "connect")[1]?.generation;
    expect(second).toBeDefined();
    expect(second!).toBeGreaterThan(first!);

    expect(room.offer("alice", "bob", first!, offer())).toBe(false);
    expect(room.offer("alice", "bob", second!, offer())).toBe(true);
    expect(ofType(bob.messages, "offer").at(-1)?.generation).toBe(second);
  });

  it("退出すると、その人の全ペアに disconnect を送り、残った距離を送り直す", () => {
    const { room, join } = setup();
    const alice = join("alice");
    join("bob");
    const carol = join("carol");
    room.updatePositions({
      alice: [0, 0, 0],
      bob: [1, 0, 0],
      carol: [2, 0, 0],
    });
    const bobGeneration = room
      .connectionsOf("alice")
      .find((connection) => connection.peer === "bob")?.generation;
    expect(bobGeneration).toBeDefined();

    room.leave("bob");

    expect(room.participants()).toEqual(["alice", "carol"]);
    expect(ofType(alice.messages, "disconnect")).toEqual([
      { type: "disconnect", peer: "bob", generation: bobGeneration },
    ]);
    expect(ofType(carol.messages, "disconnect").map((message) => message.peer)).toEqual(["bob"]);
    expect(room.connectionsOf("alice").map((connection) => connection.peer)).toEqual(["carol"]);
    expect(room.connectionsOf("carol").map((connection) => connection.peer)).toEqual(["alice"]);
    expect(ofType(alice.messages, "subscriptions").at(-1)?.subscriptions).toEqual([
      { user: "carol", distance: 2 },
    ]);
  });

  it("ハートビート切れでペアを閉じ、座標が戻れば新しい世代で繋ぎ直す", () => {
    const { room, join, advance } = setup();
    const alice = join("alice");
    const bob = join("bob");
    room.updatePositions({ alice: [0, 0, 0], bob: [1, 0, 0] });
    const first = ofType(alice.messages, "connect")[0]?.generation;
    expect(first).toBeDefined();

    advance(2_000);
    room.sweepHeartbeats();

    expect(ofType(alice.messages, "disconnect")[0]?.generation).toBe(first);
    expect(ofType(bob.messages, "disconnect")[0]?.generation).toBe(first);
    expect(room.connectionsOf("alice")).toEqual([]);
    expect(ofType(alice.messages, "subscriptions").at(-1)?.subscriptions).toEqual([]);

    room.updatePositions({ alice: [0, 0, 0], bob: [1, 0, 0] });
    const second = ofType(alice.messages, "connect")[1]?.generation;
    expect(second).toBeDefined();
    expect(second!).toBeGreaterThan(first!);
  });

  it("未知のユーザー名の退出は無視する", () => {
    const { room } = setup();
    expect(() => room.leave("nobody")).not.toThrow();
    expect(room.participants()).toEqual([]);
  });
});
