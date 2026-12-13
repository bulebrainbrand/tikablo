/**
 * クライアント側の音量と距離のしきい値。
 * 聞き始める / 聞くのをやめる判定はサーバーが行い、ここは「音をどう小さくするか」だけ。
 */

/** この距離までは最大音量 */
export const GAIN_FULL_DISTANCE = 2;
/** この距離以降は無音（サーバーが購読を切る手前とほぼ同じ） */
export const GAIN_SILENT_DISTANCE = 32;

/** 距離が変わったときの音量変化の滑らかさ（GainNode.setTargetAtTime の時定数、秒） */
export const GAIN_SMOOTHING_SECONDS = 0.15;

/** 参加者の音量をまとめて制御するノードのゲイン */
export const MASTER_GAIN = 1;

export const MAX_USER_NAME_LENGTH = 64;

export const STUN_URL = "stun:stun.cloudflare.com:3478";

/** ICE 候補の収集を待つ上限（ms）。STUN が応答しない環境でも参加できるようにする */
export const ICE_GATHERING_TIMEOUT_MS = 3_000;
