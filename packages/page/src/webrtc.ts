/**
 * 最初の offer を送る前に ICE 候補の収集を待つためのヘルパー。
 *
 * 参照: https://developers.cloudflare.com/realtime/sfu/get-started/connection-patterns/
 * 「After setting a local description, gather network candidates before sending
 *  pc.localDescription to your backend.」
 */

import { ICE_GATHERING_TIMEOUT_MS } from "./constants.ts";

const hasCandidate = (sdp: string | undefined): boolean =>
  sdp?.split(/\r?\n/).some((line) => line.startsWith("a=candidate:")) ?? false;

/**
 * ICE 候補の収集完了を待つ。STUN が応答しない環境でも詰まらないよう、上限時間で打ち切る。
 * 候補が 1 つも無いまま打ち切った場合は接続できないのでエラーにする。
 */
export const waitForIceGathering = async (pc: RTCPeerConnection): Promise<void> => {
  if (pc.iceGatheringState === "complete") return;

  await new Promise<void>((resolve, reject) => {
    const finish = (error?: Error) => {
      clearTimeout(timer);
      pc.removeEventListener("icegatheringstatechange", onStateChange);
      if (error) reject(error);
      else resolve();
    };
    const onStateChange = () => {
      if (pc.iceGatheringState === "complete") finish();
    };
    const timer = setTimeout(() => {
      finish(
        hasCandidate(pc.localDescription?.sdp)
          ? undefined
          : new Error("ネットワーク候補（ICE）を取得できませんでした"),
      );
    }, ICE_GATHERING_TIMEOUT_MS);
    pc.addEventListener("icegatheringstatechange", onStateChange);
  });
};
