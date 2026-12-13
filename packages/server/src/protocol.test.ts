import { describe, expect, it } from "vitest";
import {
  MAX_CANDIDATE_LENGTH,
  MAX_SDP_LENGTH,
  MAX_USER_NAME_LENGTH,
  parseClientMessage,
} from "./protocol.ts";

const offer = { type: "offer", sdp: "v=0\r\n" };
const answer = { type: "answer", sdp: "v=0\r\n" };

describe("parseClientMessage", () => {
  it("join はユーザー名を trim して受け入れる", () => {
    const parsed = parseClientMessage(JSON.stringify({ type: "join", userName: "  alice  " }));
    expect(parsed).toEqual({ ok: true, message: { type: "join", userName: "alice" } });
  });

  it("join のユーザー名の長さを制限する", () => {
    expect(
      parseClientMessage(
        JSON.stringify({ type: "join", userName: "x".repeat(MAX_USER_NAME_LENGTH + 1) }),
      ).ok,
    ).toBe(false);
    expect(parseClientMessage(JSON.stringify({ type: "join", userName: "   " })).ok).toBe(false);
  });

  it("許可ペア向けの offer / answer / candidate を受け入れる", () => {
    expect(
      parseClientMessage(
        JSON.stringify({ type: "offer", to: "bob", generation: 1, sessionDescription: offer }),
      ),
    ).toEqual({
      ok: true,
      message: { type: "offer", to: "bob", generation: 1, sessionDescription: offer },
    });

    expect(
      parseClientMessage(
        JSON.stringify({ type: "answer", to: "alice", generation: 2, sessionDescription: answer }),
      ),
    ).toEqual({
      ok: true,
      message: { type: "answer", to: "alice", generation: 2, sessionDescription: answer },
    });

    const candidate = {
      candidate: "candidate:1 1 UDP 1 127.0.0.1 5000 typ host",
      sdpMid: "0",
      sdpMLineIndex: 0,
      usernameFragment: "ufrag",
    };
    expect(
      parseClientMessage(
        JSON.stringify({ type: "candidate", to: "bob", generation: 1, candidate }),
      ),
    ).toEqual({
      ok: true,
      message: { type: "candidate", to: "bob", generation: 1, candidate },
    });
  });

  it("クライアントが申告した from は無視する", () => {
    const parsed = parseClientMessage(
      JSON.stringify({
        type: "offer",
        to: "bob",
        generation: 1,
        from: "mallory",
        sessionDescription: offer,
      }),
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok || parsed.message.type !== "offer") throw new Error("offer ではありません");
    expect("from" in parsed.message).toBe(false);
  });

  it("SDP と candidate のサイズ上限を超えたら拒否する", () => {
    const hugeSdp = { type: "offer", sdp: "x".repeat(MAX_SDP_LENGTH + 1) };
    expect(
      parseClientMessage(
        JSON.stringify({ type: "offer", to: "bob", generation: 1, sessionDescription: hugeSdp }),
      ).ok,
    ).toBe(false);

    const hugeCandidate = { candidate: "x".repeat(MAX_CANDIDATE_LENGTH + 1) };
    expect(
      parseClientMessage(
        JSON.stringify({ type: "candidate", to: "bob", generation: 1, candidate: hugeCandidate }),
      ).ok,
    ).toBe(false);
  });

  it("宛先・世代・SDP の種別が不正なら拒否する", () => {
    expect(
      parseClientMessage(
        JSON.stringify({ type: "offer", to: "", generation: 1, sessionDescription: offer }),
      ).ok,
    ).toBe(false);
    expect(
      parseClientMessage(
        JSON.stringify({ type: "offer", to: "bob", generation: 0, sessionDescription: offer }),
      ).ok,
    ).toBe(false);
    expect(
      parseClientMessage(
        JSON.stringify({ type: "offer", to: "bob", generation: 1.5, sessionDescription: offer }),
      ).ok,
    ).toBe(false);
    expect(
      parseClientMessage(
        JSON.stringify({
          type: "offer",
          to: "bob",
          generation: 1,
          sessionDescription: answer,
        }),
      ).ok,
    ).toBe(false);
  });

  it("candidate の必須フィールドと長さを検証する", () => {
    expect(
      parseClientMessage(
        JSON.stringify({ type: "candidate", to: "bob", generation: 1, candidate: {} }),
      ).ok,
    ).toBe(false);
    expect(
      parseClientMessage(
        JSON.stringify({
          type: "candidate",
          to: "bob",
          generation: 1,
          candidate: { candidate: "c", sdpMid: "x".repeat(65) },
        }),
      ).ok,
    ).toBe(false);
    expect(parseClientMessage(JSON.stringify({ type: "leave" }))).toEqual({
      ok: true,
      message: { type: "leave" },
    });
    expect(parseClientMessage(JSON.stringify({ type: "unknown" })).ok).toBe(false);
    expect(parseClientMessage("not json").ok).toBe(false);
  });
});
