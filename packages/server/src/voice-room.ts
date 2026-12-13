/**
 * 近接ボイスチャットの本体。WebSocket / HTTP に依存しない。
 *
 * - 参加者はユーザー名で識別する（1 サーバー = 1 ルーム）
 * - 「誰と繋ぐか」はこのクラスだけが決める。クライアントは接続を要求できない
 * - 許可ペア（順序なし）ごとに 1 つの RTCPeerConnection をブラウザが作る。
 *   サーバーは connect / disconnect / offer / answer / candidate を中継するだけ
 * - 許可ペアは proximity.planPairs の結果から作る。判定ルールは proximity.ts に置く
 * - ペアが許可されたら両者に connect（相手・役割・世代）を送る。
 *   ユーザー名が辞書順で小さい側が offerer
 * - 許可が外れたら両者に disconnect を送る。クライアントはその PeerConnection を閉じる
 * - offer / answer / candidate は、送信者が許可ペアの当事者で、世代が現在と一致する
 *   ときだけ中継する。from はクライアントの申告ではなく、このクラスが接続から付ける
 *
 * 世代番号
 * - ペアを許可するたびにルーム全体のカウンタを進め、connect と disconnect に載せる
 * - 古い世代のシグナリングはサーバーでも捨てる。クライアント側でも一致しない世代を無視する
 * - 同じペアで disconnect → connect が起きても、古い PeerConnection のメッセージが
 *   新しい接続へ混ざらない
 */

import {
  distance,
  isValidPosition,
  pairKey,
  planPairs,
  type PairKey,
  type Vec3,
} from "./proximity.ts";
import type {
  IceCandidate,
  PeerRole,
  ServerMessage,
  SessionDescription,
  Subscription,
} from "./protocol.ts";

/** クライアント 1 接続の送信口。送れたら true（切断済みなら false） */
export type Conn = {
  send(message: ServerMessage): boolean;
};

export type VoiceRoomOptions = {
  /** この時間以上位置が届かないユーザーは、誰とも繋がらない・誰からも繋がれない（0 で無効） */
  heartbeatTimeoutMs?: number;
  now?: () => number;
};

export type Joined = {
  userName: string;
};

/** テスト・デバッグ用の接続情報 */
export type Connection = {
  peer: string;
  role: PeerRole;
  generation: number;
};

export const DEFAULT_HEARTBEAT_TIMEOUT_MS = 30_000;

type Participant = {
  name: string;
  conn: Conn;
  /** joined を送り終えるまで false。connect / 距離を先に送らない */
  ready: boolean;
  closed: boolean;
};

type Pair = {
  a: string;
  b: string;
  generation: number;
};

const nodeNow = Date.now;

/** planPairs に渡すためのダミー。判定は listener / speaker の名前だけを見る */
const dummyTrack = (name: string) => ({ sessionId: name, trackName: name });

/** 順序なしのペアキー（ユーザー名に制御文字が入っても衝突しない） */
const pairId = (a: string, b: string): string => JSON.stringify(a < b ? [a, b] : [b, a]);

const roleFor = (self: string, other: string): PeerRole => (self < other ? "offerer" : "answerer");

export class VoiceRoom {
  readonly #heartbeatTimeoutMs: number;
  readonly #now: () => number;

  /** ユーザー名 → 参加 */
  readonly #participants = new Map<string, Participant>();
  /** 順序なしキー → 許可ペア */
  readonly #pairs = new Map<string, Pair>();
  /** 位置（ユーザー名 → 座標）と、最後に位置が届いた時刻 */
  #positions = new Map<string, Vec3>();
  readonly #positionSeenAt = new Map<string, number>();
  /** 最後に各クライアントへ送った距離リスト */
  readonly #lastSent = new Map<string, string>();
  #generation = 0;

  constructor({
    heartbeatTimeoutMs = DEFAULT_HEARTBEAT_TIMEOUT_MS,
    now = nodeNow,
  }: VoiceRoomOptions = {}) {
    this.#heartbeatTimeoutMs = heartbeatTimeoutMs;
    this.#now = now;
  }

  // -------------------------------------------------------------------------
  // 参照（テスト・デバッグ用）
  // -------------------------------------------------------------------------

  participants(): string[] {
    return [...this.#participants.keys()];
  }

  /** その人が現在許可されているペア（テスト・smoke 用） */
  connectionsOf(userName: string): Connection[] {
    const connections: Connection[] = [];
    for (const pair of this.#pairs.values()) {
      if (pair.a === userName) {
        connections.push({
          peer: pair.b,
          role: roleFor(userName, pair.b),
          generation: pair.generation,
        });
      } else if (pair.b === userName) {
        connections.push({
          peer: pair.a,
          role: roleFor(userName, pair.a),
          generation: pair.generation,
        });
      }
    }
    return connections.sort((a, b) => (a.peer < b.peer ? -1 : a.peer > b.peer ? 1 : 0));
  }

  // -------------------------------------------------------------------------
  // クライアント向け API
  // -------------------------------------------------------------------------

  /**
   * 参加を登録する。呼び出し側は joined を送ったあとに activate を呼ぶこと。
   * activate より前に connect / 距離を送らないよう、ready = false で登録する。
   */
  join(userName: string, conn: Conn): Joined {
    if (this.#participants.has(userName)) {
      throw new Error(`ユーザー名「${userName}」は既に使われています`);
    }
    this.#participants.set(userName, {
      name: userName,
      conn,
      ready: false,
      closed: false,
    });
    return { userName };
  }

  /** joined を送った後に呼ぶ。ここから近接判定と connect を始める */
  activate(userName: string): void {
    const participant = this.#participants.get(userName);
    if (!participant || participant.closed) return;
    participant.ready = true;
    this.#reconcile();
  }

  /**
   * 座標の更新（index.ts の updatePositions から 50ms ごと）。
   * 全ペアの距離を計算し、許可ペアの増減を connect / disconnect として反映する。
   */
  updatePositions(positions: Record<string, unknown>): void {
    const next = new Map<string, Vec3>();
    for (const [name, value] of Object.entries(positions)) {
      // NaN / Infinity が混ざると距離が壊れるので、その座標は「無い」ものとして扱う
      if (isValidPosition(value)) next.set(name, value);
    }
    const now = this.#now();
    for (const name of next.keys()) this.#positionSeenAt.set(name, now);
    this.#positions = next;
    this.#reconcile();
  }

  /** 位置が届かなくなったユーザーとのペアを切る（ハートビート切れ） */
  sweepHeartbeats(): void {
    if (this.#heartbeatTimeoutMs <= 0) return;
    const now = this.#now();
    let changed = false;
    for (const [name, seenAt] of this.#positionSeenAt) {
      if (now - seenAt <= this.#heartbeatTimeoutMs) continue;
      this.#positionSeenAt.delete(name);
      this.#positions.delete(name);
      changed = true;
    }
    if (changed) this.#reconcile();
  }

  /** 切断・退出。その人が含まれる全ペアを閉じ、残った参加者へ距離を送り直す */
  leave(userName: string): void {
    const participant = this.#participants.get(userName);
    if (!participant) return;
    participant.closed = true;
    participant.ready = false;

    for (const [key, pair] of Array.from(this.#pairs)) {
      if (pair.a !== userName && pair.b !== userName) continue;
      this.#pairs.delete(key);
      const other = pair.a === userName ? pair.b : pair.a;
      this.#send(other, { type: "disconnect", peer: userName, generation: pair.generation });
    }

    this.#participants.delete(userName);
    this.#lastSent.delete(userName);
    this.#positions.delete(userName);
    this.#positionSeenAt.delete(userName);
    this.#reconcile();
  }

  // -------------------------------------------------------------------------
  // シグナリング中継
  // -------------------------------------------------------------------------

  offer(
    from: string,
    to: string,
    generation: number,
    sessionDescription: SessionDescription,
  ): boolean {
    return this.#relay(from, to, generation, {
      type: "offer",
      from,
      generation,
      sessionDescription,
    });
  }

  answer(
    from: string,
    to: string,
    generation: number,
    sessionDescription: SessionDescription,
  ): boolean {
    return this.#relay(from, to, generation, {
      type: "answer",
      from,
      generation,
      sessionDescription,
    });
  }

  candidate(from: string, to: string, generation: number, candidate: IceCandidate): boolean {
    return this.#relay(from, to, generation, {
      type: "candidate",
      from,
      generation,
      candidate,
    });
  }

  /** 送信者が to と許可ペアで、世代が現在と一致するときだけ中継する */
  #relay(from: string, to: string, generation: number, message: ServerMessage): boolean {
    if (from === to) return false;
    const pair = this.#pairs.get(pairId(from, to));
    if (!pair || pair.generation !== generation) return false;
    if (pair.a !== from && pair.b !== from) return false;
    return this.#send(to, message);
  }

  // -------------------------------------------------------------------------
  // 計算と反映
  // -------------------------------------------------------------------------

  /** 現在の位置から許可ペアを計算し、connect / disconnect / 距離を送る */
  #reconcile(): void {
    const avatars = new Map<string, ReturnType<typeof dummyTrack>>();
    for (const participant of this.#participants.values()) {
      if (!participant.ready || participant.closed) continue;
      avatars.set(participant.name, dummyTrack(participant.name));
    }

    const active = new Set<PairKey>();
    for (const pair of this.#pairs.values()) {
      active.add(pairKey(pair.a, pair.b));
      active.add(pairKey(pair.b, pair.a));
    }

    const plan = planPairs({ positions: this.#positions, avatars, active });

    // close は双方向に返るので、順序なしキーで 1 回だけ処理する
    const closed = new Set<string>();
    for (const decision of plan.close) {
      const key = pairId(decision.listener, decision.speaker);
      if (closed.has(key)) continue;
      closed.add(key);
      this.#closePair(key);
    }

    // pull は双方向に揃っているものだけを許可ペアにする
    const pulls = new Set(
      plan.pull.map((decision) => pairKey(decision.listener, decision.speaker)),
    );
    const opened = new Set<string>();
    for (const decision of plan.pull) {
      if (!pulls.has(pairKey(decision.speaker, decision.listener))) continue;
      const key = pairId(decision.listener, decision.speaker);
      if (opened.has(key) || this.#pairs.has(key)) continue;
      opened.add(key);
      this.#openPair(decision.listener, decision.speaker);
    }

    this.#sendDistances();
  }

  #openPair(a: string, b: string): void {
    const first = this.#participants.get(a);
    const second = this.#participants.get(b);
    if (!first || !second || first.closed || second.closed || !first.ready || !second.ready) {
      return;
    }

    const generation = ++this.#generation;
    this.#pairs.set(pairId(a, b), { a, b, generation });
    this.#send(a, { type: "connect", peer: b, role: roleFor(a, b), generation });
    this.#send(b, { type: "connect", peer: a, role: roleFor(b, a), generation });
  }

  #closePair(key: string): void {
    const pair = this.#pairs.get(key);
    if (!pair) return;
    this.#pairs.delete(key);
    this.#send(pair.a, {
      type: "disconnect",
      peer: pair.b,
      generation: pair.generation,
    });
    this.#send(pair.b, {
      type: "disconnect",
      peer: pair.a,
      generation: pair.generation,
    });
  }

  /**
   * 接続中の相手との距離だけを送る（変化したときだけ）。座標そのものは送らない。
   * 許可ペアがない参加者にも空配列を送る（前回のリストを消すため）。
   */
  #sendDistances(): void {
    for (const participant of this.#participants.values()) {
      if (!participant.ready || participant.closed) continue;
      const from = this.#positions.get(participant.name);
      const subscriptions: Subscription[] = [];
      for (const pair of this.#pairs.values()) {
        const other =
          pair.a === participant.name ? pair.b : pair.b === participant.name ? pair.a : undefined;
        if (other === undefined) continue;
        const to = this.#positions.get(other);
        if (!from || !to) continue;
        subscriptions.push({ user: other, distance: distance(from, to) });
      }
      subscriptions.sort((a, b) => (a.user < b.user ? -1 : a.user > b.user ? 1 : 0));

      const serialized = JSON.stringify(subscriptions);
      if (this.#lastSent.get(participant.name) === serialized) continue;
      if (this.#send(participant.name, { type: "subscriptions", subscriptions })) {
        this.#lastSent.set(participant.name, serialized);
      }
    }
  }

  #send(userName: string, message: ServerMessage): boolean {
    const participant = this.#participants.get(userName);
    if (!participant || participant.closed || !participant.ready) return false;
    return participant.conn.send(message);
  }
}
