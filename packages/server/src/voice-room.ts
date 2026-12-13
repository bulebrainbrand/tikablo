/**
 * 近接ボイスチャットの本体。WebSocket / HTTP に依存しない。
 *
 * - 参加者はユーザー名で識別。ユーザー名 → SFU セッション / trackName をメモリに持つ
 * - クライアントは購読を自分で要求できない。pull / close はすべてここで決める
 * - SFU への変更は「聞き手セッションへの tracks/new」と「聞き手セッションへの tracks/close」だけ。
 *   updatePositions ごとに全ペアを評価しても、実リクエストはセッションごとに
 *   1 バッチ（tracks/new 最大 1 回 + tracks/close 最大 1 回）にまとめる（秒 50 リクエスト対策）
 * - SFU が offer を返したらクライアントへ送り、answer を受け取ったら renegotiate する。
 *   バッチは offer の answer が受理されるまで（または失敗するまで）次に進まないので、
 *   SDP 交換が同時に 2 つ走ることはない
 *
 * 状態
 * - 希望 (#wants)：座標から計算した「聞きたい」ペア。双方向で希望が揃ったペアだけ pull する
 * - 確定 (#subs)：tracks/new(remote) が成功し、聞き手セッションの mid を得たペア
 */

import {
  isValidPosition,
  pairKey,
  planPairs,
  type PairKey,
  type SessionId,
  type Vec3,
} from "./proximity.ts";
import type { ServerMessage, SessionDescription } from "./protocol.ts";
import type { PullEntry, SfuClient } from "./sfu.ts";

/** クライアント 1 接続の送信口。送れたら true（切断済みなら false） */
export type Conn = {
  send(message: ServerMessage): boolean;
};

export type Log = (message: string, error?: unknown) => void;

/** タイマー（テストでは手動で進める） */
export type Timer = {
  set: (callback: () => void, ms: number) => unknown;
  clear: (handle: unknown) => void;
};

export type VoiceRoomOptions = {
  sfu: SfuClient;
  /**
   * SFU の offer をクライアントへ送ってから answer が返るまでの上限。
   * 過ぎたら交渉を中止してクライアントに再接続を促す（SFU 側セッションは
   * PeerConnection の切断まで詰まっている可能性があるため）
   */
  renegotiationTimeoutMs?: number;
  /** この時間以上位置が届かないユーザーは、誰も購読しない・誰からも購読されない（0 で無効） */
  heartbeatTimeoutMs?: number;
  now?: () => number;
  timer?: Timer;
  log?: Log;
};

export type Joined = {
  userName: string;
  sessionId: string;
  trackName: string;
  /** publish の offer に対する SFU の answer（クライアントが最初に適用する） */
  sessionDescription?: SessionDescription;
};

export const DEFAULT_RENEGOTIATION_TIMEOUT_MS = 20_000;
export const DEFAULT_HEARTBEAT_TIMEOUT_MS = 30_000;

export const describeError = (error: unknown): string => {
  if (error instanceof AggregateError) return error.errors.map(describeError).join("; ");
  return error instanceof Error ? error.message : String(error);
};

const nodeTimer: Timer = {
  set: (callback, ms) => setTimeout(callback, ms),
  clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

type Participant = {
  name: string;
  conn: Conn;
  sessionId: SessionId;
  trackName: string;
  closed: boolean;
};

type Subscription = {
  /** 聞き手セッション内の mid（tracks/close に使う） */
  mid: string;
  distance: number;
};

type Renegotiation = {
  id: number;
  offer: SessionDescription;
  /** クライアントへ送ったか（join 応答前は false で保留） */
  sent: boolean;
  handle: unknown;
};

type QueueItem =
  | { kind: "pull"; speaker: Participant }
  | { kind: "close"; speaker: Participant }
  /** 話し手の購読が確定しなかったが、SFU 側に pull されてしまった mid */
  | { kind: "closeMids"; mids: string[] };

type PullOutcome = {
  /** pull 応答が返る間に話し手が切断・再接続された mid */
  staleMids: string[];
  /** pull したが、その間に購読条件を満たさなくなった mid */
  retireMids: string[];
};

type SessionState = {
  /** まだ処理していない変更 */
  queue: QueueItem[];
  /** バッチを実行中 */
  running: boolean;
  /** offer の answer 待ち */
  renegotiating: Renegotiation | undefined;
  /** SFU 側の状態が不確か（失敗）。クライアントの再接続まで新しい変更を送らない */
  stuck: boolean;
};

const emptySessionState = (): SessionState => ({
  queue: [],
  running: false,
  renegotiating: undefined,
  stuck: false,
});

/** expected が今も同じセッションのまま生きているか（再接続で置き換わっていないか） */
const isSameSession = (expected: Participant, live: Participant | undefined): boolean =>
  live !== undefined && !live.closed && live.sessionId === expected.sessionId;

const speakerNames = (speakers: readonly Participant[]): string[] =>
  speakers.map((speaker) => speaker.name);

export class VoiceRoom {
  readonly #sfu: SfuClient;
  readonly #renegotiationTimeoutMs: number;
  readonly #heartbeatTimeoutMs: number;
  readonly #now: () => number;
  readonly #timer: Timer;
  readonly #log: Log;

  /** ユーザー名 → 参加 */
  readonly #participants = new Map<string, Participant>();
  /** ユーザー名 → セッションの送信状態 */
  readonly #sessions = new Map<string, SessionState>();
  /** 聞き手 → 話し手 → 確定した購読 */
  readonly #subs = new Map<string, Map<string, Subscription>>();
  /** 希望しているペア */
  readonly #wants = new Set<PairKey>();
  /** 位置（ユーザー名 → 座標）と、最後に位置が届いた時刻 */
  #positions = new Map<string, Vec3>();
  readonly #positionSeenAt = new Map<string, number>();
  /** 最後に各クライアントへ送った購読状態 */
  readonly #lastSent = new Map<string, string>();
  #offerSeq = 1;

  constructor({
    sfu,
    renegotiationTimeoutMs = DEFAULT_RENEGOTIATION_TIMEOUT_MS,
    heartbeatTimeoutMs = DEFAULT_HEARTBEAT_TIMEOUT_MS,
    now = Date.now,
    timer = nodeTimer,
    log = (message, error) => console.error(message, error ?? ""),
  }: VoiceRoomOptions) {
    this.#sfu = sfu;
    this.#renegotiationTimeoutMs = renegotiationTimeoutMs;
    this.#heartbeatTimeoutMs = heartbeatTimeoutMs;
    this.#now = now;
    this.#timer = timer;
    this.#log = log;
  }

  // -------------------------------------------------------------------------
  // 参照（テスト・デバッグ用）
  // -------------------------------------------------------------------------

  /** 確定している購読：聞き手 → [(話し手, 聞き手セッションの mid)] */
  subscriptionsOf(listener: string): [speaker: string, mid: string][] {
    return [...(this.#subs.get(listener) ?? [])].map(([speaker, sub]) => [speaker, sub.mid]);
  }

  participants(): string[] {
    return [...this.#participants.keys()];
  }

  /** 送信中、または answer 待ちの交渉がある */
  isBusy(userName: string): boolean {
    const state = this.#sessions.get(userName);
    return state !== undefined && (state.running || state.renegotiating !== undefined);
  }

  // -------------------------------------------------------------------------
  // クライアント向け API
  // -------------------------------------------------------------------------

  /**
   * 参加。sessions/new → tracks/new(local) を実行してから登録する。
   * 呼び出し側は戻り値を joined として送り、その後 flushPendingOffers を呼ぶこと。
   * pull の計算は flushPendingOffers まで遅らせ、SFU の answer がブラウザに届く前に
   * 再交渉の offer が送られないようにする。
   */
  async join(
    userName: string,
    conn: Conn,
    offer: SessionDescription,
    micMid: string,
  ): Promise<Joined> {
    if (this.#participants.has(userName)) {
      throw new Error(`ユーザー名「${userName}」は既に使われています`);
    }

    const sessionId = await this.#sfu.createSession();
    const trackName = `mic-${crypto.randomUUID()}`;
    const response = await this.#sfu.addLocalTrack(
      sessionId,
      { location: "local", mid: micMid, trackName },
      offer,
    );

    const participant: Participant = { name: userName, conn, sessionId, trackName, closed: false };
    this.#participants.set(userName, participant);
    this.#sessions.set(userName, emptySessionState());
    this.#subs.set(userName, new Map());

    // publish の応答は通常 answer。これを joined に載せてブラウザに適用させる。
    // offer が返る組み合わせもあるので、その場合は joined の後に送る（sent = false で保留）
    const sfuDescription = response.sessionDescription;
    const sessionDescription = sfuDescription?.type === "answer" ? sfuDescription : undefined;
    if (response.requiresImmediateRenegotiation && sfuDescription?.type === "offer") {
      this.#getState(userName).renegotiating = {
        id: this.#offerSeq++,
        offer: sfuDescription,
        sent: false,
        handle: undefined,
      };
    }

    return { userName, sessionId, trackName, sessionDescription };
  }

  /**
   * joined を送った後に呼ぶ。保留していた offer を送り、既に位置が届いている人との
   * 購読計算を開始する（新しい参加者への offer が joined より先に届かないようにする）。
   */
  flushPendingOffers(userName: string): void {
    const state = this.#sessions.get(userName);
    const negotiation = state?.renegotiating;
    if (state && negotiation && !negotiation.sent) this.#sendOffer(userName, negotiation);
    this.reconcile();
  }

  /** クライアントから renegotiate 用の answer を受け取った */
  async answer(userName: string, id: number, answer: SessionDescription): Promise<void> {
    const participant = this.#participants.get(userName);
    const state = this.#sessions.get(userName);
    const negotiation = state?.renegotiating;
    if (!participant || !state || !negotiation) throw new Error(`offer ${id} は待っていません`);
    if (negotiation.id !== id) throw new Error(`offer ${id} は最新の offer ではありません`);

    try {
      await this.#sfu.renegotiate(participant.sessionId, answer);
    } catch (error) {
      // 拒否された answer はセッションが詰まっている可能性を示す。
      // SFU 側は次の変更で新しい offer を返すので、このセッションを止めて再接続を促す
      this.#finishNegotiation(userName, error, true);
      throw error;
    }
    this.#finishNegotiation(userName, undefined, false);
  }

  /**
   * 座標の更新（index.ts の updatePositions から 50ms ごと）。全ペアの距離を計算し、
   * 変化があったペアだけ SFU へ反映する。クライアントには購読中の相手との距離だけを送る。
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
    this.reconcile();
  }

  /** 位置が届かなくなったユーザーは誰も購読しない・誰からも購読されない（ハートビート切れ） */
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
    if (changed) this.reconcile();
  }

  /** 切断。その人のトラックを全員側で close し、状態を消す */
  async leave(userName: string): Promise<void> {
    const participant = this.#participants.get(userName);
    if (!participant) return;
    participant.closed = true;

    // 自分を聞いていた相手（相手のセッションに pull されている自分のトラック）を、
    // 相手のセッションで改めて閉じるために、相手とその mid を控えておく
    const closes = new Map<string, { speaker: string; mid: string }[]>();
    for (const [listener, speakers] of this.#subs) {
      const sub = speakers.get(userName);
      if (listener === userName || !sub || !this.#participants.has(listener)) continue;
      const list = closes.get(listener) ?? [];
      list.push({ speaker: userName, mid: sub.mid });
      closes.set(listener, list);
    }

    // 状態を消す。自分が聞いていた側（自分のセッション）は PeerConnection の切断で SFU が回収する
    this.#subs.delete(userName);
    for (const speakers of this.#subs.values()) speakers.delete(userName);
    for (const key of Array.from(this.#wants)) {
      const separator = key.indexOf("\u0000");
      if (key.slice(0, separator) === userName || key.slice(separator + 1) === userName) {
        this.#wants.delete(key);
      }
    }
    this.#participants.delete(userName);
    this.#lastSent.delete(userName);
    // 自分を聞いていた相手にも、空の購読状態（mid の対応が消えたこと）を届ける
    for (const listener of this.#subs.keys()) this.#lastSent.delete(listener);
    this.#positions.delete(userName);
    this.#positionSeenAt.delete(userName);
    const state = this.#sessions.get(userName);
    if (state?.renegotiating?.handle !== undefined) {
      this.#timer.clear(state.renegotiating.handle);
    }
    this.#sessions.delete(userName);

    // close は相手セッションごとに 1 リクエストへまとめる。そのセッションが
    // バッチ実行中 / 再交渉中なら、SDP 交換を重ねないようキューに積んで後回しにする
    const immediate: Promise<void>[] = [];
    for (const [listener, targets] of closes) {
      const listenerParticipant = this.#participants.get(listener);
      const listenerState = this.#sessions.get(listener);
      if (!listenerParticipant || !listenerState) continue;
      const mids = targets.map((target) => target.mid);
      if (listenerState.running || listenerState.renegotiating !== undefined) {
        listenerState.queue.push({ kind: "closeMids", mids });
        continue;
      }
      immediate.push(
        this.#sfu.closeTracks(listenerParticipant.sessionId, mids).catch((error: unknown) => {
          this.#log(`切断時の close に失敗: ${userName}`, error);
        }),
      );
    }
    await Promise.all(immediate);
    this.reconcile();
  }

  // -------------------------------------------------------------------------
  // 計算と反映
  // -------------------------------------------------------------------------

  /** 現在の位置と購読状態を評価し、pull / close を各セッションのキューに積んで送る */
  reconcile(): void {
    this.#planPullClosure();
    for (const [name, state] of this.#sessions) {
      if (state.queue.length === 0) continue;
      const participant = this.#participants.get(name);
      if (participant) this.#pump(participant);
    }
    this.#sendDistances();
  }

  #planPullClosure(): void {
    const avatars = new Map<string, { sessionId: SessionId; trackName: string }>();
    for (const participant of this.#participants.values()) {
      if (!participant.closed) {
        avatars.set(participant.name, {
          sessionId: participant.sessionId,
          trackName: participant.trackName,
        });
      }
    }

    const active = new Set<PairKey>();
    for (const [listener, speakers] of this.#subs) {
      for (const speaker of speakers.keys()) active.add(pairKey(listener, speaker));
    }

    const plan = planPairs({ positions: this.#positions, avatars, active });

    for (const decision of plan.close) {
      // 確定購読を外し、両方向の希望も外す
      this.#wants.delete(pairKey(decision.listener, decision.speaker));
      this.#wants.delete(pairKey(decision.speaker, decision.listener));
      const sub = this.#subs.get(decision.listener)?.get(decision.speaker);
      const listener = this.#participants.get(decision.listener);
      const speaker = this.#participants.get(decision.speaker);
      if (!sub || !listener || !speaker) continue;
      this.#getState(listener.name).queue.push({ kind: "close", speaker });
    }

    // 希望は「今近い（plan.pull）」または「購読中（active）」のペアだけに絞る。
    // 保留中の pull の応答を待つ間に座標が消えた / 遠ざかった場合、そのペアを
    // 購読として確定させない（#pull の stillWanted が false になる）
    const desired = new Set<PairKey>(active);
    for (const decision of plan.pull) desired.add(pairKey(decision.listener, decision.speaker));
    for (const key of Array.from(this.#wants)) {
      if (!desired.has(key)) this.#wants.delete(key);
    }

    // まず全ペアの希望を更新してから積む。そうしないと、A→B を積んだ時点では
    // B→A の希望がまだ無く、B の pull が 1 バッチ遅れてしまう
    for (const decision of plan.pull) this.#wants.add(pairKey(decision.listener, decision.speaker));

    for (const decision of plan.pull) {
      const listener = this.#participants.get(decision.listener);
      const speaker = this.#participants.get(decision.speaker);
      if (!listener || !speaker) continue;
      // 双方向で希望が揃ったときだけ pull する
      if (!this.#wants.has(pairKey(decision.speaker, decision.listener))) continue;
      if (this.#subs.get(decision.listener)?.has(decision.speaker)) continue;
      // 同じセッションのバッチに、同じ話し手の pull がすでに積まれているなら追加しない
      const queued = this.#getState(decision.listener).queue.some(
        (item) => item.kind === "pull" && item.speaker.name === decision.speaker,
      );
      if (queued) continue;
      this.#getState(listener.name).queue.push({ kind: "pull", speaker });
    }
  }

  #getState(userName: string): SessionState {
    let state = this.#sessions.get(userName);
    if (!state) {
      state = emptySessionState();
      this.#sessions.set(userName, state);
    }
    return state;
  }

  /**
   * セッションのバッチを進める。実行中のバッチがあれば、終了時にこの関数が再び呼ばれて
   * 次のバッチ（その間に積まれた分）を処理する。
   */
  #pump(participant: Participant): void {
    const state = this.#getState(participant.name);
    if (state.running || participant.closed || state.stuck) return;
    if (state.renegotiating) return; // join 応答前の保留 or answer 待ち
    if (state.queue.length === 0) return;

    // バッチを取り出す（以降の reconcile で積まれた分は次のバッチ）
    const queue = state.queue.splice(0);
    const closes = new Map<string, Participant>();
    const closeMids: string[] = [];
    for (const item of queue) {
      if (item.kind === "close") closes.set(item.speaker.name, item.speaker);
      else if (item.kind === "closeMids") closeMids.push(...item.mids);
    }

    // 実際に pull するのは「まだ購読していない相手」だけ。
    // 同じバッチに入っている pull は 1 リクエストにまとめる
    const pulls = new Map<string, Participant>();
    for (const item of queue) {
      if (item.kind !== "pull" || item.speaker.closed) continue;
      const stillWanted =
        this.#wants.has(pairKey(participant.name, item.speaker.name)) &&
        this.#wants.has(pairKey(item.speaker.name, participant.name));
      const subscribed = this.#subs.get(participant.name)?.has(item.speaker.name) ?? false;
      if (!stillWanted || subscribed) continue;
      if (closes.has(item.speaker.name)) continue;
      pulls.set(item.speaker.name, item.speaker);
    }

    state.running = true;
    void this.#runBatch(participant, state, [...pulls.values()], [...closes.values()], closeMids);
  }

  async #runBatch(
    participant: Participant,
    state: SessionState,
    pulls: Participant[],
    closes: Participant[],
    closeMids: string[],
  ): Promise<void> {
    try {
      // 1. pull：1 リクエストにまとめる
      const midsToClose: string[] = [...closeMids];
      if (pulls.length > 0) {
        const outcome = await this.#pull(participant, pulls);
        midsToClose.push(...outcome.staleMids, ...outcome.retireMids);
      }

      // 2. close：1 リクエストにまとめる（pull 中に距離が離れた分もここに回す）
      const toClose = [...closes];
      if (state.renegotiating !== undefined) {
        // SFU の offer に answer を返すまで、同じセッションへの次の変更は送らない。
        // 次の #pump は answer 受理後に走る
        if (!participant.closed) {
          for (const speaker of toClose) state.queue.push({ kind: "close", speaker });
          if (midsToClose.length > 0) state.queue.push({ kind: "closeMids", mids: midsToClose });
        }
      } else if ((toClose.length > 0 || midsToClose.length > 0) && !participant.closed) {
        await this.#closeSubscriptions(participant.name, speakerNames(toClose), midsToClose);
      }
    } catch (error) {
      // どこまで SFU に届いたか分からないので、セッションごと止める（再接続で回復）
      this.#log(`SFU の変更に失敗: ${participant.name}`, error);
      state.stuck = true;
      this.#send(participant.name, {
        type: "error",
        reason: `SFU との通信に失敗しました（${describeError(error)}）。再接続してください`,
      });
    }

    this.#sendDistances();
    state.running = false;
    if (state.renegotiating) return; // answer 待ち。受理 / 失敗時に再開する
    if (!state.stuck && !participant.closed) this.#pump(participant);
  }

  /**
   * pull を実行し、確定できた購読を #subs に入れる。
   * close は呼び出し側（#runBatch）が、SFU の再交渉が終わってからまとめて行う。
   * 戻り値は「SFU 側には pull されたが、購読として残さない mid」。
   */
  async #pull(participant: Participant, speakers: Participant[]): Promise<PullOutcome> {
    const entries: PullEntry[] = speakers.map((s) => ({
      sessionId: s.sessionId,
      trackName: s.trackName,
    }));
    const result = await this.#sfu.pullTracks(participant.sessionId, entries);

    const subs = this.#subs.get(participant.name) ?? new Map<string, Subscription>();
    this.#subs.set(participant.name, subs);
    // 応答を待つ間に切断・再接続された話し手（pull されてしまった分を閉じる）
    const staleMids: string[] = [];
    // pull したが、その間に条件を満たさなくなった話し手の mid（購読からは外す）
    const retireMids: string[] = [];

    for (const track of result.tracks) {
      const expected = speakers.find((s) => s.trackName === track.trackName);
      if (!expected) continue;
      const live = this.#participants.get(expected.name);
      if (!isSameSession(expected, live)) {
        if (track.mid !== undefined) staleMids.push(track.mid);
        continue;
      }
      if (track.error !== undefined || track.mid === undefined) {
        // このペアだけ失敗。購読は確定しないので、次の位置更新で再試行させる
        // （close の応答が届かず SFU 側に購読が残っている場合、tracks/new で回復できる）
        this.#log(
          `pull に失敗: ${participant.name} → ${expected.name} (${track.error ?? "mid なし"})`,
        );
        continue;
      }

      subs.set(expected.name, { mid: track.mid, distance: 0 });
      const stillWanted =
        this.#wants.has(pairKey(participant.name, expected.name)) &&
        this.#wants.has(pairKey(expected.name, participant.name));
      if (!stillWanted) {
        subs.delete(expected.name);
        retireMids.push(track.mid);
      }
    }

    // offer より先に距離を送り、クライアントが mid → ユーザーを引けるようにする
    this.#sendDistances();

    const offer = result.response.sessionDescription;
    if (result.response.requiresImmediateRenegotiation && offer?.type === "offer") {
      const state = this.#getState(participant.name);
      state.renegotiating = { id: this.#offerSeq++, offer, sent: true, handle: undefined };
      this.#sendOffer(participant.name, state.renegotiating);
    } else if (result.response.requiresImmediateRenegotiation) {
      this.#log(`tracks/new(remote): offer なしの再交渉要求 (${participant.name})`);
    }
    return { staleMids, retireMids };
  }

  /**
   * 指定した話し手の購読と、追加の mid を 1 リクエストで閉じ、確定購読から外す。
   * extraMids は pull 応答で確保されたが購読として残さないトラックに使う。
   */
  async #closeSubscriptions(
    listener: string,
    speakers: string[],
    extraMids: readonly string[] = [],
  ): Promise<void> {
    const listenerParticipant = this.#participants.get(listener);
    const subs = this.#subs.get(listener);
    if (!listenerParticipant) return;
    const targets = speakers
      .map((speaker) => ({ speaker, sub: subs?.get(speaker) }))
      .filter((t): t is { speaker: string; sub: Subscription } => t.sub !== undefined);
    const mids = [...new Set([...extraMids, ...targets.map((t) => t.sub.mid)])];
    if (mids.length === 0) return;

    await this.#sfu.closeTracks(listenerParticipant.sessionId, mids);
    for (const { speaker } of targets) subs?.delete(speaker);
  }

  #sendOffer(userName: string, negotiation: Renegotiation): void {
    negotiation.sent = true;
    negotiation.handle = this.#timer.set(() => {
      const state = this.#sessions.get(userName);
      if (state?.renegotiating !== negotiation) return;
      this.#finishNegotiation(userName, new Error("SFU の offer に応答がありませんでした"), true);
    }, this.#renegotiationTimeoutMs);
    this.#send(userName, {
      type: "offer",
      id: negotiation.id,
      sessionDescription: negotiation.offer,
    });
  }

  /** answer の受理 / 失敗 / タイムアウトでバッチを再開する */
  #finishNegotiation(userName: string, error: unknown, stuck: boolean): void {
    const state = this.#sessions.get(userName);
    const negotiation = state?.renegotiating;
    if (!state || !negotiation) return;
    if (negotiation.handle !== undefined) this.#timer.clear(negotiation.handle);
    state.renegotiating = undefined;
    if (stuck) state.stuck = true;

    if (error !== undefined) {
      this.#log(`再交渉が完了しませんでした: ${userName}`, error);
      this.#send(userName, {
        type: "error",
        reason: `再交渉に失敗しました（${describeError(error)}）。再接続してください`,
      });
    }

    // 実行中のバッチがあれば、その終了時に #pump される（同時に 2 つ走らせない）。
    // ここで running を false にすると、まだ #pull の後処理が残っているバッチと
    // 次のバッチが並行して同じセッションへリクエストを送ってしまう
    const participant = this.#participants.get(userName);
    if (participant && !state.stuck && !state.running) this.#pump(participant);
  }

  // -------------------------------------------------------------------------
  // 送信
  // -------------------------------------------------------------------------

  /**
   * クライアントへは「聞いている相手とその距離」と「受信 mid → 相手」だけを送る
   * （変化したときだけ）。座標そのものは送らない。
   */
  #sendDistances(): void {
    for (const [listener, speakers] of this.#subs) {
      const from = this.#positions.get(listener);
      const sorted = [...speakers].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
      const subscriptions = sorted.map(([user, sub]) => {
        const to = this.#positions.get(user);
        if (from && to) {
          sub.distance = Math.hypot(from[0] - to[0], from[1] - to[1], from[2] - to[2]);
        }
        return { user, distance: sub.distance };
      });
      const mids = Object.fromEntries(sorted.map(([user, sub]) => [sub.mid, user]));
      const serialized = JSON.stringify([subscriptions, mids]);
      if (this.#lastSent.get(listener) === serialized) continue;
      if (this.#send(listener, { type: "subscriptions", subscriptions, mids })) {
        this.#lastSent.set(listener, serialized);
      }
    }
  }

  #send(userName: string, message: ServerMessage): boolean {
    const participant = this.#participants.get(userName);
    if (!participant || participant.closed) return false;
    return participant.conn.send(message);
  }
}
