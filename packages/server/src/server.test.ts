import { describe, expect, it } from "vitest";
import { iceServersFromEnv, STUN_URL } from "./server.ts";

describe("iceServersFromEnv", () => {
  it("TURN が未設定なら STUN だけを返す", () => {
    expect(iceServersFromEnv({})).toEqual([{ urls: STUN_URL }]);
  });

  it("TURN_URL をカンマ区切りで読み、資格情報を付ける", () => {
    const iceServers = iceServersFromEnv({
      TURN_URL: " turn:turn.example.com:3478, turn:backup.example.com:3478 ",
      TURN_USERNAME: " user ",
      TURN_CREDENTIAL: " secret ",
    });
    expect(iceServers).toEqual([
      { urls: STUN_URL },
      {
        urls: ["turn:turn.example.com:3478", "turn:backup.example.com:3478"],
        username: "user",
        credential: "secret",
      },
    ]);
  });

  it("TURN_URL だけでも資格情報なしで TURN を追加する", () => {
    expect(iceServersFromEnv({ TURN_URL: "turn:turn.example.com:3478" })).toEqual([
      { urls: STUN_URL },
      { urls: ["turn:turn.example.com:3478"] },
    ]);
  });

  it("TURN_URL が空文字や空白だけなら STUN だけを返す", () => {
    expect(iceServersFromEnv({ TURN_URL: "" })).toEqual([{ urls: STUN_URL }]);
    expect(iceServersFromEnv({ TURN_URL: " , , " })).toEqual([{ urls: STUN_URL }]);
  });
});
