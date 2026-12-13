/**
 * 1 ペア分の RTCPeerConnection を扱う。
 *
 * フルメッシュなので、接続中の相手ごとに 1 つ作る。サーバーは
 * 「誰と繋ぐか」「どちらが offer を作るか」を connect で指示し、
 * offer / answer / ICE candidate を中継するだけ。
 *
 * - マイクトラックは各 PeerConnection に追加する（offerer / answerer 共通）
 * - offerer は createOffer して送る
 * - answerer は offer を受けて createAnswer を返す
 * - ICE は trickle。リモート SDP を適用する前に届いた candidate はバッファする
 */

import type { SessionDescription } from "@tikablo/server/protocol";

export type MeshHandlers = {
  /** 相手から受け取った音声トラック */
  onTrack: (track: MediaStreamTrack) => void;
  /** 送信すべき ICE candidate（trickle） */
  onIceCandidate: (candidate: RTCIceCandidateInit) => void;
  onConnectionState?: (state: RTCPeerConnectionState) => void;
};

export class MeshPeer {
  readonly #pc: RTCPeerConnection;
  readonly #handlers: MeshHandlers;
  /** リモート SDP 適用前に届いた candidate */
  readonly #pendingCandidates: RTCIceCandidateInit[] = [];
  #remoteDescriptionSet = false;
  #closed = false;

  constructor(iceServers: RTCIceServer[], micTrack: MediaStreamTrack, handlers: MeshHandlers) {
    this.#handlers = handlers;
    this.#pc = new RTCPeerConnection({ iceServers });
    this.#pc.addTrack(micTrack);

    this.#pc.addEventListener("track", (event) => {
      if (this.#closed || event.track.kind !== "audio") return;
      this.#handlers.onTrack(event.track);
    });
    this.#pc.addEventListener("icecandidate", (event) => {
      if (this.#closed || event.candidate === null) return;
      this.#handlers.onIceCandidate(event.candidate.toJSON());
    });
    this.#pc.addEventListener("connectionstatechange", () => {
      if (this.#closed) return;
      this.#handlers.onConnectionState?.(this.#pc.connectionState);
    });
  }

  get peerConnection(): RTCPeerConnection {
    return this.#pc;
  }

  /** offerer 用。offer を作ってローカルに適用し、送信用の SDP を返す */
  async createOffer(): Promise<SessionDescription> {
    await this.#pc.setLocalDescription(await this.#pc.createOffer());
    return this.#localDescription("offer");
  }

  /** answerer 用。offer を適用して answer を返す */
  async handleOffer(offer: SessionDescription): Promise<SessionDescription> {
    if (offer.type !== "offer") throw new Error("offer が必要です");
    if (this.#closed) throw new Error("閉じた接続です");
    await this.#applyRemote(offer);
    await this.#pc.setLocalDescription(await this.#pc.createAnswer());
    return this.#localDescription("answer");
  }

  /** offerer 用。answer を適用する */
  async handleAnswer(answer: SessionDescription): Promise<void> {
    if (answer.type !== "answer") throw new Error("answer が必要です");
    if (this.#closed) throw new Error("閉じた接続です");
    await this.#applyRemote(answer);
  }

  /** trickle ICE。リモート SDP が未適用ならバッファする */
  async handleCandidate(candidate: RTCIceCandidateInit): Promise<void> {
    if (this.#closed) return;
    if (!this.#remoteDescriptionSet) {
      this.#pendingCandidates.push(candidate);
      return;
    }
    await this.#addCandidate(candidate);
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#pendingCandidates.length = 0;
    this.#pc.close();
  }

  async #applyRemote(description: SessionDescription): Promise<void> {
    await this.#pc.setRemoteDescription(description);
    this.#remoteDescriptionSet = true;
    const pending = this.#pendingCandidates.splice(0);
    for (const candidate of pending) await this.#addCandidate(candidate);
  }

  async #addCandidate(candidate: RTCIceCandidateInit): Promise<void> {
    try {
      await this.#pc.addIceCandidate(candidate);
    } catch {
      // 世代の入れ替えなどで古くなった候補は無視してよい
    }
  }

  #localDescription(type: SessionDescription["type"]): SessionDescription {
    const local = this.#pc.localDescription;
    if (local?.type !== type || local.sdp.length === 0) {
      throw new Error(`ブラウザが ${type} を生成できませんでした`);
    }
    return { type, sdp: local.sdp };
  }
}
