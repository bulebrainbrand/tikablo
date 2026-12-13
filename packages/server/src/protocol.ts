/**
 * ブラウザとバックエンドの WebSocket メッセージ（JSON テキスト）。
 * サーバー / クライアントの両方から import する。
 *
 * クライアント → サーバー
 * - join   ：ユーザー名、自分のマイクを含む offer、そのマイクトランシーバの mid
 * - answer ：SFU の offer に対する answer（id で対応付ける）
 * - leave  ：明示的な退出（省略しても WebSocket の切断で同じ扱い）
 *
 * サーバー → クライアント
 * - joined        ：参加完了（自分の sessionId / trackName と、publish の offer に対する
 *                    SFU の answer）。クライアントは最初にこの answer を適用する
 * - offer         ：SFU が返した offer。answer を作って返す
 * - subscriptions ：購読中の相手と「その相手との距離」、および受信 mid → 相手の対応。
 *                   他人の座標は一切送らない
 * - error         ：参加失敗・再交渉失敗などの理由
 *
 * ICE 候補はサーバーを経由しない（cloudflared は HTTP / WebSocket のみを通す）。
 * STUN だけ使うため、対称 NAT などでは繋がらないことがある（必要なら TURN を足す）。
 */

export type SessionDescription = { type: "offer"; sdp: string } | { type: "answer"; sdp: string };

export type ClientMessage =
  | {
      type: "join";
      userName: string;
      sessionDescription: SessionDescription;
      /** マイクを送っているトランシーバの mid */
      mid: string;
    }
  | { type: "answer"; id: number; sessionDescription: SessionDescription }
  | { type: "leave" };

export type Subscription = {
  /** 聞いている相手のユーザー名 */
  user: string;
  /** 自分との距離（3D ユークリッド） */
  distance: number;
};

export type ServerMessage =
  | {
      type: "joined";
      userName: string;
      sessionId: string;
      trackName: string;
      /**
       * join で送った offer に対する SFU の answer。
       * Cloudflare SFU の tracks/new(local) は answer を返すので、クライアントは
       * 再交渉の offer を受け取る前にこれを setRemoteDescription する必要がある。
       */
      sessionDescription?: SessionDescription;
    }
  | { type: "offer"; id: number; sessionDescription: SessionDescription }
  /**
   * 購読中の相手とその距離。mid は「自分のセッションで受信するトラックの mid」で、
   * SFU の offer で新しい受信トラックが増えるたびに、その mid と相手の対応が追加される。
   * クライアントは track イベントの transceiver.mid と突き合わせて誰の声かを決める。
   */
  | { type: "subscriptions"; subscriptions: Subscription[]; mids: Record<string, string> }
  | { type: "error"; reason: string };

export const MAX_USER_NAME_LENGTH = 64;

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const isSessionDescription = (value: unknown): value is SessionDescription =>
  isRecord(value) &&
  (value.type === "offer" || value.type === "answer") &&
  typeof value.sdp === "string" &&
  value.sdp.length > 0;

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
      const { userName, sessionDescription, mid } = value;
      const name = typeof userName === "string" ? userName.trim() : "";
      if (name.length === 0 || name.length > MAX_USER_NAME_LENGTH) {
        return { ok: false, reason: `userName は 1〜${MAX_USER_NAME_LENGTH} 文字にしてください` };
      }
      if (!isSessionDescription(sessionDescription) || sessionDescription.type !== "offer") {
        return { ok: false, reason: "sessionDescription に offer が必要です" };
      }
      if (typeof mid !== "string" || mid.length === 0 || mid.length > 32) {
        return { ok: false, reason: "mid が必要です" };
      }
      return {
        ok: true,
        message: { type: "join", userName: name, sessionDescription, mid },
      };
    }
    case "answer": {
      const { id, sessionDescription } = value;
      if (typeof id !== "number" || !Number.isSafeInteger(id)) {
        return { ok: false, reason: "id が不正です" };
      }
      if (!isSessionDescription(sessionDescription) || sessionDescription.type !== "answer") {
        return { ok: false, reason: "sessionDescription に answer が必要です" };
      }
      return {
        ok: true,
        message: { type: "answer", id, sessionDescription },
      };
    }
    case "leave":
      return { ok: true, message: { type: "leave" } };
    default:
      return { ok: false, reason: "未知のメッセージ種別です" };
  }
};
