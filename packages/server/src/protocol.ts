/**
 * ブラウザとバックエンドの WebSocket メッセージ（JSON テキスト）。
 * サーバー / クライアントの両方から import する。
 *
 * WebRTC はフルメッシュ（1 ペア = 1 RTCPeerConnection）。サーバーは
 * 近接判定とシグナリングの中継だけを行い、音声はブラウザ同士で直接流れる。
 *
 * クライアント → サーバー
 * - join      ：ユーザー名
 * - offer     ：許可された相手への offer
 * - answer    ：許可された相手への answer
 * - candidate ：trickle ICE の候補
 * - leave     ：明示的な退出（WebSocket の切断でも同じ扱い）
 *
 * サーバー → クライアント
 * - joined      ：参加完了
 * - connect     ：このペアで接続を開始する。小さいユーザー名側が offerer
 * - disconnect  ：このペアを閉じる（generation が一致するときだけ処理する）
 * - offer / answer / candidate
 *                 送信者は from（サーバーが接続から付与）。generation が古いものは無視する
 * - subscriptions：接続中の相手とその距離だけ。座標そのものは送らない
 * - error       ：参加失敗などの理由
 *
 * 中継は「許可ペアの当事者」「現在の世代」の両方を満たすときだけ行う。
 * クライアントが申告した from は使わない。
 */

export type SessionDescription = { type: "offer"; sdp: string } | { type: "answer"; sdp: string };

export type PeerRole = "offerer" | "answerer";

/** /api/config で配る ICE サーバー（ブラウザの RTCIceServer と構造互換） */
export type IceServer = {
  urls: string | string[];
  username?: string;
  credential?: string;
};

/** JSON で運ぶ ICE 候補。RTCIceCandidateInit と構造互換 */
export type IceCandidate = {
  candidate: string;
  sdpMid?: string | null;
  sdpMLineIndex?: number | null;
  usernameFragment?: string | null;
};

export type ClientMessage =
  | { type: "join"; userName: string }
  | {
      type: "offer";
      to: string;
      generation: number;
      sessionDescription: SessionDescription;
    }
  | {
      type: "answer";
      to: string;
      generation: number;
      sessionDescription: SessionDescription;
    }
  | {
      type: "candidate";
      to: string;
      generation: number;
      candidate: IceCandidate;
    }
  | { type: "leave" };

export type Subscription = {
  /** 接続中の相手のユーザー名 */
  user: string;
  /** 自分との距離（3D ユークリッド） */
  distance: number;
};

export type ServerMessage =
  | { type: "joined"; userName: string }
  | { type: "connect"; peer: string; role: PeerRole; generation: number }
  | { type: "disconnect"; peer: string; generation: number }
  | {
      type: "offer";
      from: string;
      generation: number;
      sessionDescription: SessionDescription;
    }
  | {
      type: "answer";
      from: string;
      generation: number;
      sessionDescription: SessionDescription;
    }
  | {
      type: "candidate";
      from: string;
      generation: number;
      candidate: IceCandidate;
    }
  /** 接続中の相手と距離だけ。mid の対応はない（音声は相手の名前で紐付ける） */
  | { type: "subscriptions"; subscriptions: Subscription[] }
  | { type: "error"; reason: string };

export const MAX_USER_NAME_LENGTH = 64;
/** SDP の上限（1 メッセージあたり） */
export const MAX_SDP_LENGTH = 16 * 1024;
/** ICE candidate の candidate 文字列の上限 */
export const MAX_CANDIDATE_LENGTH = 2 * 1024;
const MAX_SDP_MID_LENGTH = 64;
const MAX_USERNAME_FRAGMENT_LENGTH = 256;

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const isSessionDescription = (value: unknown): value is SessionDescription =>
  isRecord(value) &&
  (value.type === "offer" || value.type === "answer") &&
  typeof value.sdp === "string" &&
  value.sdp.length > 0 &&
  value.sdp.length <= MAX_SDP_LENGTH;

const isValidGeneration = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 1;

const isValidPeerName = (value: unknown): value is string =>
  typeof value === "string" && value.length >= 1 && value.length <= MAX_USER_NAME_LENGTH;

/** candidate の不要なフィールドを落としつつ検証する */
const normalizeCandidate = (value: unknown): IceCandidate | undefined => {
  if (!isRecord(value)) return undefined;
  const { candidate, sdpMid, sdpMLineIndex, usernameFragment } = value;
  if (
    typeof candidate !== "string" ||
    candidate.length === 0 ||
    candidate.length > MAX_CANDIDATE_LENGTH
  ) {
    return undefined;
  }
  if (sdpMid !== undefined && sdpMid !== null) {
    if (typeof sdpMid !== "string" || sdpMid.length > MAX_SDP_MID_LENGTH) return undefined;
  }
  if (sdpMLineIndex !== undefined && sdpMLineIndex !== null) {
    if (typeof sdpMLineIndex !== "number" || !Number.isSafeInteger(sdpMLineIndex)) {
      return undefined;
    }
    if (sdpMLineIndex < 0) return undefined;
  }
  if (usernameFragment !== undefined && usernameFragment !== null) {
    if (
      typeof usernameFragment !== "string" ||
      usernameFragment.length > MAX_USERNAME_FRAGMENT_LENGTH
    ) {
      return undefined;
    }
  }
  const normalized: IceCandidate = { candidate };
  if (sdpMid !== undefined) normalized.sdpMid = sdpMid;
  if (sdpMLineIndex !== undefined) normalized.sdpMLineIndex = sdpMLineIndex;
  if (usernameFragment !== undefined) normalized.usernameFragment = usernameFragment;
  return normalized;
};

export type ParseResult = { ok: true; message: ClientMessage } | { ok: false; reason: string };

/** 受け取った生メッセージ（テキスト）の検証 */
export const parseClientMessage = (raw: string): ParseResult => {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return { ok: false, reason: "JSON として読めません" };
  }
  if (!isRecord(value)) return { ok: false, reason: "オブジェクトではありません" };

  switch (value.type) {
    case "join": {
      const { userName } = value;
      const name = typeof userName === "string" ? userName.trim() : "";
      if (name.length === 0 || name.length > MAX_USER_NAME_LENGTH) {
        return { ok: false, reason: `userName は 1〜${MAX_USER_NAME_LENGTH} 文字にしてください` };
      }
      return { ok: true, message: { type: "join", userName: name } };
    }
    case "offer":
    case "answer": {
      const { to, generation, sessionDescription } = value;
      if (!isValidPeerName(to)) return { ok: false, reason: "宛先が不正です" };
      if (!isValidGeneration(generation)) return { ok: false, reason: "generation が不正です" };
      if (!isSessionDescription(sessionDescription) || sessionDescription.type !== value.type) {
        return { ok: false, reason: `sessionDescription に ${value.type} が必要です` };
      }
      return {
        ok: true,
        message: {
          type: value.type,
          to,
          generation,
          sessionDescription,
        },
      };
    }
    case "candidate": {
      const { to, generation } = value;
      if (!isValidPeerName(to)) return { ok: false, reason: "宛先が不正です" };
      if (!isValidGeneration(generation)) return { ok: false, reason: "generation が不正です" };
      const candidate = normalizeCandidate(value.candidate);
      if (candidate === undefined) return { ok: false, reason: "candidate が不正です" };
      return { ok: true, message: { type: "candidate", to, generation, candidate } };
    }
    case "leave":
      return { ok: true, message: { type: "leave" } };
    default:
      return { ok: false, reason: "未知のメッセージ種別です" };
  }
};
