/**
 * SFU との 1 つの RTCPeerConnection を扱う。
 *
 * サーバー（voice-room.ts）は「1 参加 = 1 セッション」で、最初の offer でマイクを
 * publish し、同じセッションへ tracks/new(remote) で他人の音声を pull する。
 * そのためブラウザも 1 つの PeerConnection で：
 *
 * - 参加時：マイクを受信なしのトランシーバで追加し、offer を作って送る
 * - 参加後：サーバーが SFU の offer を転送してきたら setRemoteDescription → createAnswer
 *   → setLocalDescription で応え、answer を返す（サーバーが renegotiate する）
 * - 受け取った音声トラックは event.transceiver.mid で識別する
 *
 * 参照: https://developers.cloudflare.com/realtime/sfu/get-started/connection-patterns/
 */

import type { SessionDescription } from "@tikablo/server/protocol";
import { waitForIceGathering } from "./webrtc.ts";

export type SessionHandlers = {
  /** SFU から受け取った音声トラック（mid は受信トランシーバの mid） */
  onTrack: (track: MediaStreamTrack, mid: string) => void;
  onConnectionState: (state: RTCPeerConnectionState) => void;
};

export class SfuPeer {
  readonly #pc: RTCPeerConnection;
  readonly #handlers: SessionHandlers;
  readonly #seen = new WeakSet<MediaStreamTrack>();
  /** mid が確定していない段階で届いたトラック */
  readonly #pending: { track: MediaStreamTrack; mid: string | undefined }[] = [];
  /** 接続が進んだときに未処理のトラックを再走査する */
  #onProgress: (() => void) | undefined;
  #closed = false;

  constructor(iceServers: RTCIceServer[], handlers: SessionHandlers) {
    this.#handlers = handlers;
    this.#pc = new RTCPeerConnection({ iceServers, bundlePolicy: "max-bundle" });
    this.#pc.addEventListener("track", (event) => {
      const mid = event.transceiver.mid ?? undefined;
      this.#deliver(event.track, mid);
      // mid は接続が進むと確定する。確定したらもう一度走査する
      this.#onProgress = () => this.#deliver(event.track, event.transceiver.mid ?? undefined);
    });
    this.#pc.addEventListener("signalingstatechange", () => this.#onProgress?.());
    this.#pc.addEventListener("connectionstatechange", () => {
      this.#onProgress?.();
      this.#handlers.onConnectionState(this.#pc.connectionState);
    });
  }

  get peerConnection(): RTCPeerConnection {
    return this.#pc;
  }

  /** マイクを送信専用のトランシーバとして追加する（offer 作成前に呼ぶ） */
  addMicrophone(track: MediaStreamTrack): RTCRtpTransceiver {
    return this.#pc.addTransceiver(track, { direction: "sendonly" });
  }

  /** 参加用の offer。ICE 候補を集め終えてから返す */
  async createJoinOffer(): Promise<SessionDescription> {
    await this.#pc.setLocalDescription(await this.#pc.createOffer());
    await waitForIceGathering(this.#pc);
    const local = this.#pc.localDescription;
    if (local?.type !== "offer" || local.sdp.length === 0) {
      throw new Error("ブラウザがオファーを生成できませんでした");
    }
    return { type: "offer", sdp: local.sdp };
  }

  /**
   * join の offer に対する SFU の answer を適用する。
   * これを忘れると have-local-offer のまま残り、次の再交渉 offer を受け取れない。
   */
  async acceptJoinAnswer(answer: SessionDescription): Promise<void> {
    if (answer.type !== "answer") throw new Error("join の応答が answer ではありません");
    if (this.#pc.signalingState !== "have-local-offer") {
      throw new Error(`join の answer を適用できない状態です（${this.#pc.signalingState}）`);
    }
    await this.#pc.setRemoteDescription({ type: "answer", sdp: answer.sdp });
  }

  /** SFU の offer に応答し、サーバーへ返す answer を作る */
  async answerSfuOffer(offer: SessionDescription): Promise<SessionDescription> {
    if (offer.type !== "offer") throw new Error("SFU の再交渉が offer ではありません");
    await this.#pc.setRemoteDescription({ type: "offer", sdp: offer.sdp });
    await this.#pc.setLocalDescription(await this.#pc.createAnswer());
    // Cloudflare SFU は trickle ICE を受け取らないので、candidate を集め終えてから返す
    await waitForIceGathering(this.#pc);
    const local = this.#pc.localDescription;
    if (local?.type !== "answer" || local.sdp.length === 0) {
      throw new Error("ブラウザがアンサーを生成できませんでした");
    }
    return { type: "answer", sdp: local.sdp };
  }

  #deliver(track: MediaStreamTrack, mid: string | undefined): void {
    if (this.#closed || this.#seen.has(track)) return;
    if (mid === undefined) {
      if (!this.#pending.some((item) => item.track === track)) this.#pending.push({ track, mid });
      return;
    }
    this.#seen.add(track);
    this.#handlers.onTrack(track, mid);
  }

  close(): void {
    this.#closed = true;
    this.#onProgress = undefined;
    this.#pc.close();
  }
}
