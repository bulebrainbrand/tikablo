/**
 * 近接判定のルール。SFU や WebSocket に依存しない純関数だけを置く。
 *
 * - 聞き手 A が話し手 B の声を聞くには、両方向で近いことが必要（対称）。
 *   DS(A,B) <= PULL_DISTANCE かつ DS(B,A) <= PULL_DISTANCE。
 * - 一度 pull したら DS(A,B) > CLOSE_DISTANCE になるまで維持する（ヒステリシス）。
 * - 座標が届いていないユーザーは誰も購読しないし、誰からも購読されない。
 *   片方向の判定だけ壊れると「A は B を聞くが B は A を聞かない」状態になり、
 *   双方向ルールをとることで、座標欠損時は必ずペアごと切れる。
 */

export type Vec3 = [number, number, number];
export type SessionId = string;

/** この距離以下なら聞き始める */
export const PULL_DISTANCE = 32;
/** この距離を超えたら聞くのをやめる（ヒステリシス） */
export const CLOSE_DISTANCE = 36;

/** ユーザー名 → 座標。index.ts から 50ms ごとに渡される */
export type Positions = Record<string, Vec3>;

/** ペア (listener → speaker)。listener が speaker のトラックを pull する */
export type PairKey = `${string}\u0000${string}`;

export const pairKey = (listener: string, speaker: string): PairKey =>
  `${listener}\u0000${speaker}`;

export const distance = (a: Vec3, b: Vec3): number =>
  Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);

export const isValidPosition = (value: unknown): value is Vec3 =>
  Array.isArray(value) &&
  value.length === 3 &&
  value.every((n) => typeof n === "number" && Number.isFinite(n));

export type PeerTrack = { sessionId: SessionId; trackName: string };

export type PairDecision = {
  listener: string;
  speaker: string;
  listenerSessionId: SessionId;
  speakerSessionId: SessionId;
  speakerTrackName: string;
  distance: number;
};

export type PairPlan = {
  /** 聞き始めるペア */
  pull: PairDecision[];
  /** 聞くのをやめるペア */
  close: PairDecision[];
};

export type PlanInput = {
  /** 座標が届いている参加者。キーの有無がそのまま「座標あり」 */
  positions: ReadonlyMap<string, Vec3>;
  /** sessionId / trackName が確立済みの参加者（未確立の人は対象外） */
  avatars: ReadonlyMap<string, PeerTrack>;
  /** 今 pull 中のペア */
  active: ReadonlySet<PairKey>;
};

/**
 * 全ペア（順序つき）を評価して、pull すべきペアと close すべきペアを返す。
 * 順序は (聞き手名, 話し手名) で決定的（同じ状態なら同じ結果になる）。
 */
export const planPairs = ({ positions, avatars, active }: PlanInput): PairPlan => {
  const pull: PairDecision[] = [];
  const close: PairDecision[] = [];

  for (const [listener, listenerTrack] of avatars) {
    for (const [speaker, speakerTrack] of avatars) {
      if (listener === speaker) continue;

      const key = pairKey(listener, speaker);
      const from = positions.get(listener);
      const to = positions.get(speaker);

      // 座標が届いていないユーザーは誰も購読しないし、誰からも購読されない。
      // 既に購読中なら、位置が戻るまでペアごと切る（片方向だけ残さない）
      if (from === undefined || to === undefined) {
        if (active.has(key)) {
          close.push(
            decisionOf(listener, listenerTrack, speaker, speakerTrack, Number.POSITIVE_INFINITY),
          );
        }
        continue;
      }

      const d = distance(from, to);

      if (active.has(key)) {
        if (d > CLOSE_DISTANCE)
          close.push(decisionOf(listener, listenerTrack, speaker, speakerTrack, d));
        continue;
      }
      // 距離は対称なので、両方向のループで同じ判定になる。
      // pull するのは両方向の希望が揃ったときだけ（voice-room.ts）
      if (d > PULL_DISTANCE) continue;
      pull.push(decisionOf(listener, listenerTrack, speaker, speakerTrack, d));
    }
  }

  return { pull, close };
};

const decisionOf = (
  listener: string,
  listenerTrack: PeerTrack,
  speaker: string,
  speakerTrack: PeerTrack,
  d: number,
): PairDecision => ({
  listener,
  speaker,
  listenerSessionId: listenerTrack.sessionId,
  speakerSessionId: speakerTrack.sessionId,
  speakerTrackName: speakerTrack.trackName,
  distance: d,
});
