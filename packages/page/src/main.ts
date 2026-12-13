/**
 * 近接ボイスチャットのブラウザ側。
 *
 * 流れ
 * 1. 参加ボタン（ユーザー操作）の中で AudioContext を作って resume し、マイクを取得
 * 2. WebSocket を開き、マイクを含む offer を join として送る
 * 3. joined を受け取ったら参加完了。以降サーバーから届く
 *    - subscriptions：聞いている相手と距離、受信 mid → 相手の対応
 *    - offer：SFU が新しい受信トラックを追加したので answer を返す
 *    に従って音量を距離で変える
 *
 * クライアントは購読を要求できない。誰を聞くかはサーバーが座標から決める。
 */

import type { ServerMessage } from "@tikablo/server/protocol";
import { VoiceOutput } from "./audio.ts";
import { MAX_USER_NAME_LENGTH, STUN_URL } from "./constants.ts";
import { SfuPeer } from "./session.ts";
import { render, type ViewState } from "./ui.ts";

type Config = { sfuAppId: string; iceServers: { urls: string }[] };

const state: ViewState = {
  phase: "idle",
  userName: "",
  muted: false,
  players: [],
  message: undefined,
  audioState: "suspended",
};

let socket: WebSocket | undefined;
let peer: SfuPeer | undefined;
let voice: VoiceOutput | undefined;
let mic: MediaStream | undefined;
let micTrack: MediaStreamTrack | undefined;
/** 受信 mid → ユーザー名（サーバーが送ってくる） */
const midToUser = new Map<string, string>();
/** 受信 mid → 距離 */
const midToDistance = new Map<string, number>();
/** 受信 mid → 再生中のプレイヤー */
const playing = new Set<string>();
/** 受信 mid → トラック（デバッグ表示用） */
const receivedTracks = new Map<string, MediaStreamTrack>();

type DebugInfo = {
  mid: string;
  user: string | undefined;
  distance: number | undefined;
  track: MediaStreamTrack;
};
const debugWindow = window as unknown as { __tikablo?: DebugInfo };

/** 動作確認用（ブラウザの開発者ツール・smoke から受信状況を確認できるようにする） */
const syncDebug = () => {
  const mid = playing.values().next().value;
  const track = mid === undefined ? undefined : receivedTracks.get(mid);
  if (mid === undefined || track === undefined) {
    delete debugWindow.__tikablo;
    return;
  }
  debugWindow.__tikablo = {
    mid,
    user: midToUser.get(mid),
    distance: midToDistance.get(mid),
    track,
  };
};

const ui = render(state, {
  onJoin: (userName) => void join(userName),
  onLeave: () => leave(),
  onToggleMute: () => toggleMute(),
});

const setState = (patch: Partial<ViewState>) => {
  Object.assign(state, patch);
  ui.update(state);
};

const fail = (reason: string) => {
  setState({ phase: "error", message: reason });
  teardown();
};

const fetchConfig = async (): Promise<Config> => {
  const response = await fetch("/api/config");
  if (!response.ok) throw new Error(`設定を取得できませんでした（HTTP ${response.status}）`);
  const config = (await response.json()) as Config;
  return config;
};

const join = async (userName: string) => {
  if (state.phase === "joining" || state.phase === "joined") return;
  const name = userName.trim();
  if (name.length === 0 || name.length > MAX_USER_NAME_LENGTH) {
    setState({ message: `ユーザー名は 1〜${MAX_USER_NAME_LENGTH} 文字で入力してください` });
    return;
  }

  setState({ phase: "joining", userName: name, message: "接続しています…" });

  try {
    // ユーザー操作の中で AudioContext を用意する（自動再生制限を避ける）
    voice ??= new VoiceOutput(new AudioContext());
    await voice.resume();

    mic = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      video: false,
    });
    micTrack = mic.getAudioTracks()[0];
    if (!micTrack) throw new Error("マイクが見つかりませんでした");
    micTrack.enabled = !state.muted;

    const config = await fetchConfig();
    const iceServers: RTCIceServer[] = config.iceServers.length
      ? config.iceServers
      : [{ urls: STUN_URL }];

    peer = new SfuPeer(iceServers, {
      onTrack: (track, mid) => attachTrack(track, mid),
      onConnectionState: (connectionState) => {
        if (connectionState === "failed")
          fail("SFU との接続に失敗しました。もう一度参加してください");
      },
    });

    const transceiver = peer.addMicrophone(micTrack);
    const offer = await peer.createJoinOffer();
    const mid = transceiver.mid;
    if (!mid) throw new Error("マイクのトランシーバ mid を取得できませんでした");

    socket = new WebSocket(
      `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws`,
    );
    // joined の answer 適用中に次の offer が走らないよう、メッセージを直列処理する
    let handling = Promise.resolve();
    socket.addEventListener("message", (event) => {
      if (typeof event.data !== "string") return;
      const raw = event.data;
      handling = handling
        .then(() => handleMessage(raw))
        .catch((error: unknown) => {
          if (state.phase !== "error") {
            fail(
              `メッセージの処理に失敗しました（${error instanceof Error ? error.message : String(error)}）`,
            );
          }
        });
    });
    socket.addEventListener("close", () => {
      if (state.phase === "joined" || state.phase === "joining") {
        fail("サーバーとの接続が切れました。もう一度参加してください");
      }
    });
    await new Promise<void>((resolve, reject) => {
      socket?.addEventListener("open", () => resolve(), { once: true });
      socket?.addEventListener("error", () => reject(new Error("サーバーに接続できませんでした")), {
        once: true,
      });
    });

    socket.send(JSON.stringify({ type: "join", userName: name, sessionDescription: offer, mid }));
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error));
  }
};

/** サーバーからのメッセージ */
const handleMessage = async (raw: string) => {
  let message: ServerMessage;
  try {
    message = JSON.parse(raw) as ServerMessage;
  } catch {
    return;
  }

  switch (message.type) {
    case "joined": {
      const current = peer;
      if (!current) break;
      if (message.sessionDescription === undefined) {
        fail("SFU の参加応答（answer）がありません。もう一度参加してください");
        return;
      }
      try {
        // これを忘れると have-local-offer のままになり、再交渉の offer を適用できない
        await current.acceptJoinAnswer(message.sessionDescription);
      } catch (error) {
        fail(
          `SFU の answer を適用できませんでした（${error instanceof Error ? error.message : String(error)}）`,
        );
        return;
      }
      setState({ phase: "joined", message: undefined });
      break;
    }
    case "subscriptions": {
      midToUser.clear();
      for (const [mid, user] of Object.entries(message.mids)) midToUser.set(mid, user);
      midToDistance.clear();
      for (const { user, distance } of message.subscriptions) {
        // 同じ相手が複数の mid を持つことはないが、念のため距離はユーザー単位で持つ
        for (const [mid, owner] of midToUser) if (owner === user) midToDistance.set(mid, distance);
      }
      // 購読が切れた相手の音は止める
      for (const mid of Array.from(playing)) {
        if (!midToUser.has(mid)) {
          voice?.remove(mid);
          playing.delete(mid);
          receivedTracks.delete(mid);
        }
      }
      for (const mid of playing) voice?.setDistance(mid, midToDistance.get(mid) ?? 0);
      refreshPlayers();
      break;
    }
    case "offer": {
      const current = peer;
      if (!current) break;
      try {
        const answer = await current.answerSfuOffer(message.sessionDescription);
        send({ type: "answer", id: message.id, sessionDescription: answer });
      } catch (error) {
        fail(
          `SFU の offer に応答できませんでした（${error instanceof Error ? error.message : String(error)}）`,
        );
      }
      break;
    }
    case "error":
      fail(message.reason);
      break;
  }
};

/** 受信トラックを距離に応じた音量で再生する */
const attachTrack = (track: MediaStreamTrack, mid: string) => {
  if (!voice || track.kind !== "audio") return;
  voice.add(mid, new MediaStream([track]), midToUser.get(mid) ?? mid, midToDistance.get(mid) ?? 0);
  receivedTracks.set(mid, track);
  playing.add(mid);
  refreshPlayers();
};

const refreshPlayers = () => {
  const players = [...playing]
    .map((mid) => ({
      user: midToUser.get(mid) ?? "（不明）",
      distance: midToDistance.get(mid) ?? 0,
    }))
    .sort((a, b) => a.distance - b.distance);
  setState({ players, audioState: voice?.context.state ?? "suspended" });
  syncDebug();
};

const send = (message: unknown) => {
  if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
};

const toggleMute = () => {
  const muted = !state.muted;
  if (micTrack) micTrack.enabled = !muted;
  setState({ muted });
};

const teardown = () => {
  send({ type: "leave" });
  socket?.close();
  socket = undefined;
  peer?.close();
  peer = undefined;
  voice?.clear();
  playing.clear();
  receivedTracks.clear();
  midToUser.clear();
  midToDistance.clear();
  syncDebug();
  for (const track of mic?.getTracks() ?? []) track.stop();
  mic = undefined;
  micTrack = undefined;
};

const leave = () => {
  teardown();
  setState({ phase: "idle", players: [], message: "退出しました" });
};

/** 再接続時に AudioContext が止まっていることがあるので、クリックで再開する */
document.addEventListener("click", () => {
  void voice?.resume().then(() => refreshPlayers());
});
