/**
 * 聞こえる音量の制御。
 *
 * - 受け取った音声トラックごとに MediaStreamAudioSourceNode → GainNode → destination
 * - 距離に応じて GainNode の gain を setTargetAtTime で滑らかに変える
 * - Chrome の対策：同じ MediaStream を muted の <audio> 要素にも繋ぐ。Web Audio だけに
 *   繋いだ場合、Chrome では受信トラックがデコードされず無音になることがあるため
 */

import { GAIN_SMOOTHING_SECONDS, MASTER_GAIN } from "./constants.ts";
import { gainForDistance } from "./gain.ts";

export type Player = {
  user: string;
  stream: MediaStream;
  element: HTMLAudioElement;
  source: MediaStreamAudioSourceNode;
  gain: GainNode;
  /** 最後に適用した gain（同じ値で setTargetAtTime を呼ばないため） */
  level: number;
};

export class VoiceOutput {
  readonly #context: AudioContext;
  readonly #master: GainNode;
  #players = new Map<string, Player>();

  constructor(context: AudioContext) {
    this.#context = context;
    this.#master = context.createGain();
    this.#master.gain.value = MASTER_GAIN;
    this.#master.connect(context.destination);
  }

  get context(): AudioContext {
    return this.#context;
  }

  /** ブラウザの自動再生制限を解く。ユーザー操作（参加ボタン）の中から呼ぶ */
  async resume(): Promise<void> {
    if (this.#context.state === "suspended") await this.#context.resume();
  }

  /** 音声トラックを追加する。key は通常 trackName（同じ key なら作り直す） */
  add(key: string, stream: MediaStream, streamKey: string, distance: number): Player {
    this.remove(key);

    // Chrome 対策：muted の <audio> にも同じストリームを繋ぐ（音は Web Audio 側で鳴らす）
    const element = document.createElement("audio");
    element.autoplay = true;
    element.muted = true;
    element.hidden = true;
    element.srcObject = stream;
    document.body.append(element);
    element.play().catch(() => {
      // 自動再生が拒否されても Web Audio 側で鳴らせる。失敗は無視してよい
    });

    const source = this.#context.createMediaStreamSource(stream);
    const gain = this.#context.createGain();
    const level = gainForDistance(distance);
    gain.gain.value = level;
    source.connect(gain);
    gain.connect(this.#master);

    const player: Player = { user: streamKey, stream, element, source, gain, level };
    this.#players.set(key, player);
    return player;
  }

  get(key: string): Player | undefined {
    return this.#players.get(key);
  }

  /** 距離を反映する。演出は setTargetAtTime で滑らかに */
  setDistance(key: string, distance: number): void {
    const player = this.#players.get(key);
    if (!player) return;
    const target = gainForDistance(distance);
    if (target === player.level) return;
    player.level = target;
    player.gain.gain.setTargetAtTime(target, this.#context.currentTime, GAIN_SMOOTHING_SECONDS);
  }

  remove(key: string): void {
    const player = this.#players.get(key);
    if (!player) return;
    this.#players.delete(key);
    try {
      player.source.disconnect();
      player.gain.disconnect();
    } catch {
      // すでに切断済み
    }
    player.element.pause();
    player.element.srcObject = null;
    player.element.remove();
    for (const track of player.stream.getTracks()) {
      if (track.readyState === "live") track.stop();
    }
  }

  /** key 以外のものを破棄（再接続時など） */
  keepOnly(keys: ReadonlySet<string>): void {
    for (const key of Array.from(this.#players.keys())) if (!keys.has(key)) this.remove(key);
  }

  clear(): void {
    for (const key of Array.from(this.#players.keys())) this.remove(key);
  }
}
