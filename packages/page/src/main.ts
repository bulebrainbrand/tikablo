/**
 * 近接ボイスチャットのブラウザ側（WebRTC フルメッシュ）。
 *
 * 流れ
 * 1. 参加ボタン（ユーザー操作）の中で AudioContext を作って resume し、マイクを取得
 * 2. WebSocket を開いて join を送る
 * 3. サーバーが近接判定の結果を connect / disconnect として送ってくる
 *    - connect：相手ごとに RTCPeerConnection を作る。小さい名前側が offerer
 *    - offer / answer / candidate：サーバー経由でやり取りする
 *    - disconnect：その PeerConnection を閉じる
 * 4. 音声はブラウザ同士で直接流れる。距離だけサーバーから届くので、
 *    相手の名前をキーに GainNode の音量を変える
 *
 * クライアントは「誰と繋ぐか」を要求できない。サーバーが座標から決める。
 */

import type { IceServer, ServerMessage } from "@tikablo/server/protocol";
import { VoiceOutput } from "./audio.ts";
import { MAX_USER_NAME_LENGTH, STUN_URL } from "./constants.ts";
import { MeshPeer } from "./session.ts";
import { render, type ViewState } from "./ui.ts";

type Config = { iceServers: IceServer[] };

type ActivePeer = {
  generation: number;
  session: MeshPeer;
};

const state: ViewState = {
  phase: "idle",
  userName: "",
  muted: false,
  players: [],
  message: undefined,
  audioState: "suspended",
};

let socket: WebSocket | undefined;
let voice: VoiceOutput | undefined;
let mic: MediaStream | undefined;
let micTrack: MediaStreamTrack | undefined;
let iceServers: RTCIceServer[] = [{ urls: STUN_URL }];

/** 接続中の相手 → 世代と PeerConnection */
const peers = new Map<string, ActivePeer>();
/** 相手ごとの最後に見た世代（古い connect / signaling を無視する） */
const lastGeneration = new Map<string, number>();
/** 接続中の相手 → 距離（サーバーが送ってくる） */
const peerDistances = new Map<string, number>();
/** 音声を再生中の相手 */
const playing = new Set<string>();
/** 相手 → 受信トラック（デバッグ表示用） */
const receivedTracks = new Map<string, MediaStreamTrack>();

type DebugInfo = {
  user: string;
  distance: number | undefined;
  track: MediaStreamTrack;
};
const debugWindow = window as unknown as { __tikablo?: DebugInfo };

/** 動作確認用（ブラウザの開発者ツール・smoke から受信状況を確認できるようにする） */
const syncDebug = () => {
  const user = playing.values().next().value;
  const track = user === undefined ? undefined : receivedTracks.get(user);
  if (user === undefined || track === undefined) {
    delete debugWindow.__tikablo;
    return;
  }
  debugWindow.__tikablo = { user, distance: peerDistances.get(user), track };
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
  const parsed = (await response.json()) as { iceServers?: unknown };
  return {
    iceServers: Array.isArray(parsed.iceServers) ? (parsed.iceServers as IceServer[]) : [],
  };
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
    iceServers = config.iceServers.length > 0 ? config.iceServers : [{ urls: STUN_URL }];

    socket = new WebSocket(
      `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws`,
    );
    // offer / answer / candidate の処理順を保つ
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

    socket.send(JSON.stringify({ type: "join", userName: name }));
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
    case "joined":
      setState({ phase: "joined", message: undefined });
      break;
    case "connect":
      await handleConnect(message.peer, message.generation, message.role);
      break;
    case "disconnect":
      handleDisconnect(message.peer, message.generation);
      break;
    case "offer": {
      const entry = peers.get(message.from);
      if (!entry || entry.generation !== message.generation) break;
      const answer = await entry.session.handleOffer(message.sessionDescription);
      if (peers.get(message.from) !== entry) break;
      send({
        type: "answer",
        to: message.from,
        generation: message.generation,
        sessionDescription: answer,
      });
      break;
    }
    case "answer": {
      const entry = peers.get(message.from);
      if (!entry || entry.generation !== message.generation) break;
      await entry.session.handleAnswer(message.sessionDescription);
      break;
    }
    case "candidate": {
      const entry = peers.get(message.from);
      if (!entry || entry.generation !== message.generation) break;
      await entry.session.handleCandidate(message.candidate);
      break;
    }
    case "subscriptions": {
      peerDistances.clear();
      for (const { user, distance } of message.subscriptions) peerDistances.set(user, distance);
      // サーバーが「接続中」と言っていない相手の音は止める
      for (const peer of Array.from(playing)) {
        if (!peerDistances.has(peer)) removePeerAudio(peer);
      }
      for (const peer of playing) voice?.setDistance(peer, peerDistances.get(peer) ?? 0);
      refreshPlayers();
      break;
    }
    case "error":
      fail(message.reason);
      break;
  }
};

/** connect：相手との PeerConnection を作る（既存があれば新しい世代で置き換える） */
const handleConnect = async (peer: string, generation: number, role: "offerer" | "answerer") => {
  const track = micTrack;
  if (!track) throw new Error("マイクがありません");

  // 古い connect が遅れて届いても、新しい接続を壊さない
  const previous = lastGeneration.get(peer) ?? 0;
  if (generation <= previous) return;
  lastGeneration.set(peer, generation);

  const existing = peers.get(peer);
  if (existing) {
    existing.session.close();
    peers.delete(peer);
    removePeerAudio(peer);
  }

  const entry: ActivePeer = {
    generation,
    session: undefined as unknown as MeshPeer,
  };
  const session = new MeshPeer(iceServers, track, {
    onTrack: (remote) => attachTrack(peer, remote, entry),
    onIceCandidate: (candidate) => {
      if (peers.get(peer) !== entry) return;
      send({ type: "candidate", to: peer, generation, candidate });
    },
    onConnectionState: (connectionState) => {
      if (peers.get(peer) !== entry) return;
      if (connectionState === "failed") {
        setState({ message: `${peer} との接続に失敗しました` });
      }
    },
  });
  entry.session = session;
  peers.set(peer, entry);

  if (role === "offerer") {
    const offer = await session.createOffer();
    if (peers.get(peer) !== entry) return;
    send({ type: "offer", to: peer, generation, sessionDescription: offer });
  }
  refreshPlayers();
};

/** disconnect：世代が一致するときだけ閉じる */
const handleDisconnect = (peer: string, generation: number) => {
  const previous = lastGeneration.get(peer) ?? 0;
  if (generation < previous) return;
  lastGeneration.set(peer, generation);

  const entry = peers.get(peer);
  if (!entry || entry.generation !== generation) return;
  peers.delete(peer);
  entry.session.close();
  removePeerAudio(peer);
  peerDistances.delete(peer);
  refreshPlayers();
};

/** 受信トラックを距離に応じた音量で再生する（キーは相手のユーザー名） */
const attachTrack = (peer: string, track: MediaStreamTrack, entry: ActivePeer) => {
  if (!voice || track.kind !== "audio") return;
  if (peers.get(peer) !== entry) return;
  voice.add(peer, new MediaStream([track]), peer, peerDistances.get(peer) ?? 0);
  receivedTracks.set(peer, track);
  playing.add(peer);
  refreshPlayers();
};

const removePeerAudio = (peer: string) => {
  voice?.remove(peer);
  playing.delete(peer);
  receivedTracks.delete(peer);
};

const refreshPlayers = () => {
  const players = [...playing]
    .map((peer) => ({ user: peer, distance: peerDistances.get(peer) ?? 0 }))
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
  for (const entry of peers.values()) entry.session.close();
  peers.clear();
  lastGeneration.clear();
  peerDistances.clear();
  voice?.clear();
  playing.clear();
  receivedTracks.clear();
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
