/**
 * 画面（1 枚だけ）。ユーザー名入力・参加ボタン・ミュート切り替え・聞こえている相手の一覧。
 * DOM は index.html の要素を使い、状態は ViewState から描き直す。
 */

export type ViewState = {
  phase: "idle" | "joining" | "joined" | "error";
  userName: string;
  muted: boolean;
  /** 聞こえている相手（距離の近い順） */
  players: { user: string; distance: number }[];
  message: string | undefined;
  audioState: AudioContextState;
};

export type UiActions = {
  onJoin: (userName: string) => void;
  onLeave: () => void;
  onToggleMute: () => void;
};

const element = <T extends HTMLElement>(id: string): T => {
  const found = document.getElementById(id);
  if (!found) throw new Error(`#${id} が見つかりません`);
  return found as T;
};

export const render = (initial: ViewState, actions: UiActions) => {
  const form = element<HTMLFormElement>("join-form");
  const nameInput = element<HTMLInputElement>("user-name");
  const joinButton = element<HTMLButtonElement>("join-button");
  const leaveButton = element<HTMLButtonElement>("leave-button");
  const muteButton = element<HTMLButtonElement>("mute-button");
  const status = element<HTMLParagraphElement>("status");
  const players = element<HTMLUListElement>("players");
  const audioState = element<HTMLSpanElement>("audio-state");
  const stage = element<HTMLDivElement>("stage");
  const lobby = element<HTMLDivElement>("lobby");

  nameInput.value = initial.userName;

  form.addEventListener("submit", (event) => {
    event.preventDefault();
    actions.onJoin(nameInput.value);
  });
  leaveButton.addEventListener("click", () => actions.onLeave());
  muteButton.addEventListener("click", () => actions.onToggleMute());

  const update = (state: ViewState) => {
    const busy = state.phase === "joining";
    const joined = state.phase === "joined";

    lobby.hidden = joined;
    stage.hidden = !joined;
    nameInput.disabled = busy || joined;
    joinButton.disabled = busy || joined;
    joinButton.textContent = busy ? "接続中…" : "参加";

    muteButton.textContent = state.muted ? "ミュート解除" : "ミュート";
    muteButton.setAttribute("aria-pressed", String(state.muted));
    muteButton.dataset.muted = String(state.muted);

    status.textContent = state.message ?? "";
    status.dataset.kind = state.phase === "error" ? "error" : "info";

    audioState.textContent = state.audioState === "running" ? "音声：再生中" : "音声：停止中";
    audioState.dataset.state = state.audioState;

    players.replaceChildren(
      ...state.players.map((player) => {
        const item = document.createElement("li");
        const name = document.createElement("span");
        name.className = "player-name";
        name.textContent = player.user;
        const distance = document.createElement("span");
        distance.className = "player-distance";
        distance.textContent = `${player.distance.toFixed(1)}m`;
        item.append(name, distance);
        return item;
      }),
    );
    if (state.players.length === 0) {
      const empty = document.createElement("li");
      empty.className = "empty";
      empty.textContent = "近くに誰もいません";
      players.append(empty);
    }
  };

  update(initial);
  return { update };
};
