import { describe, expect, it } from "vitest";
import { SFU_BASE_URL, SfuClient, SfuRequestError } from "./sfu.ts";

type Call = { method: string; url: string; headers: Record<string, string>; body: unknown };

/** 呼ばれた順に応答を返す偽 fetch */
const fakeFetch = (responses: unknown[]) => {
  const calls: Call[] = [];
  const fetch = (async (input: string | URL, init?: RequestInit) => {
    calls.push({
      method: init?.method ?? "GET",
      url: String(input),
      headers: (init?.headers ?? {}) as Record<string, string>,
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
    });
    const next = responses.shift();
    if (next === undefined) throw new Error("想定外のリクエスト");
    if (next instanceof Response) return next;
    return new Response(JSON.stringify(next), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof globalThis.fetch;
  return { fetch, calls };
};

const client = (fetch: typeof globalThis.fetch) =>
  new SfuClient({ appId: "app-1", appSecret: "secret-1", fetch });

describe("SfuClient", () => {
  it("sessions/new は本文なしで POST し、Bearer に App Secret を付ける", async () => {
    const { fetch, calls } = fakeFetch([{ sessionId: "s1" }]);
    await expect(client(fetch).createSession()).resolves.toBe("s1");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.method).toBe("POST");
    expect(calls[0]?.url).toBe(`${SFU_BASE_URL}/apps/app-1/sessions/new`);
    expect(calls[0]?.headers.authorization).toBe("Bearer secret-1");
    expect(calls[0]?.body).toBeUndefined();
  });

  it("tracks/new(local) は offer と mid / trackName を location: local で送る", async () => {
    const { fetch, calls } = fakeFetch([
      { sessionDescription: { type: "answer", sdp: "sfu-answer" } },
    ]);
    const response = await client(fetch).addLocalTrack(
      "s1",
      { location: "local", mid: "0", trackName: "mic" },
      { type: "offer", sdp: "browser-offer" },
    );
    expect(response.sessionDescription).toEqual({ type: "answer", sdp: "sfu-answer" });
    expect(calls[0]?.url).toBe(`${SFU_BASE_URL}/apps/app-1/sessions/s1/tracks/new`);
    expect(calls[0]?.body).toEqual({
      sessionDescription: { type: "offer", sdp: "browser-offer" },
      tracks: [{ location: "local", mid: "0", trackName: "mic" }],
    });
  });

  it("tracks/new(local) の per-track エラーは例外にする", async () => {
    const { fetch } = fakeFetch([
      { tracks: [{ mid: "0", errorCode: "invalid_track", errorDescription: "bad" }] },
    ]);
    await expect(
      client(fetch).addLocalTrack(
        "s1",
        { location: "local", mid: "0", trackName: "mic" },
        { type: "offer", sdp: "o" },
      ),
    ).rejects.toBeInstanceOf(SfuRequestError);
  });

  it("tracks/new(remote) は SDP なしで複数トラックを 1 回で pull し、mid を対応付ける", async () => {
    const { fetch, calls } = fakeFetch([
      {
        requiresImmediateRenegotiation: true,
        sessionDescription: { type: "offer", sdp: "sfu-offer" },
        tracks: [
          { location: "remote", mid: "1", sessionId: "sa", trackName: "mic-a" },
          { location: "remote", mid: "2", sessionId: "sb", trackName: "mic-b" },
        ],
      },
    ]);
    const result = await client(fetch).pullTracks("s1", [
      { sessionId: "sa", trackName: "mic-a" },
      { sessionId: "sb", trackName: "mic-b" },
    ]);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.body).toEqual({
      tracks: [
        { location: "remote", sessionId: "sa", trackName: "mic-a" },
        { location: "remote", sessionId: "sb", trackName: "mic-b" },
      ],
    });
    expect(result.tracks).toEqual([
      { sessionId: "sa", trackName: "mic-a", mid: "1", error: undefined },
      { sessionId: "sb", trackName: "mic-b", mid: "2", error: undefined },
    ]);
    expect(result.response.requiresImmediateRenegotiation).toBe(true);
  });

  it("tracks/new(remote) は応答順が違っても sessionId + trackName で照合する", async () => {
    const { fetch } = fakeFetch([
      {
        tracks: [
          { mid: "9", sessionId: "sb", trackName: "mic-b" },
          { mid: "8", sessionId: "sa", trackName: "mic-a" },
        ],
      },
    ]);
    const result = await client(fetch).pullTracks("s1", [
      { sessionId: "sa", trackName: "mic-a" },
      { sessionId: "sb", trackName: "mic-b" },
    ]);
    expect(result.tracks.map((t) => t.mid)).toEqual(["8", "9"]);
  });

  it("tracks/new(remote) の一部失敗は error として返す（例外にしない）", async () => {
    const { fetch } = fakeFetch([
      {
        tracks: [
          { mid: "1", sessionId: "sa", trackName: "mic-a" },
          { sessionId: "sb", trackName: "mic-b", errorCode: "track_not_found" },
        ],
      },
    ]);
    const result = await client(fetch).pullTracks("s1", [
      { sessionId: "sa", trackName: "mic-a" },
      { sessionId: "sb", trackName: "mic-b" },
    ]);
    expect(result.tracks[0]).toMatchObject({ mid: "1", error: undefined });
    expect(result.tracks[1]).toMatchObject({ mid: undefined, error: "track_not_found" });
  });

  it("tracks/close は force: true でまとめて送る", async () => {
    const { fetch, calls } = fakeFetch([{ tracks: [{ mid: "1" }, { mid: "2" }] }]);
    await client(fetch).closeTracks("s1", ["1", "2"]);
    expect(calls[0]?.method).toBe("PUT");
    expect(calls[0]?.url).toBe(`${SFU_BASE_URL}/apps/app-1/sessions/s1/tracks/close`);
    expect(calls[0]?.body).toEqual({ tracks: [{ mid: "1" }, { mid: "2" }], force: true });
  });

  it("tracks/close の「すでに閉じている」は成功扱い", async () => {
    const { fetch } = fakeFetch([
      {
        tracks: [
          {
            mid: "1",
            errorCode: "close_track_error",
            errorDescription: "Track doesn't exist or was already closed",
          },
        ],
      },
    ]);
    await expect(client(fetch).closeTracks("s1", ["1"])).resolves.toBeUndefined();
  });

  it("tracks/close のその他のエラーは例外", async () => {
    const { fetch } = fakeFetch([{ tracks: [{ mid: "1", errorCode: "internal_error" }] }]);
    await expect(client(fetch).closeTracks("s1", ["1"])).rejects.toBeInstanceOf(SfuRequestError);
  });

  it("renegotiate は answer を PUT する", async () => {
    const { fetch, calls } = fakeFetch([{}]);
    await client(fetch).renegotiate("s1", { type: "answer", sdp: "a" });
    expect(calls[0]?.method).toBe("PUT");
    expect(calls[0]?.url).toBe(`${SFU_BASE_URL}/apps/app-1/sessions/s1/renegotiate`);
    expect(calls[0]?.body).toEqual({ sessionDescription: { type: "answer", sdp: "a" } });
  });

  it("HTTP エラーはエラーコード付きの例外になり、Secret を含まない", async () => {
    const { fetch } = fakeFetch([
      new Response(JSON.stringify({ errorCode: "unauthorized", errorDescription: "bad token" }), {
        status: 401,
      }),
    ]);
    const error = await client(fetch)
      .createSession()
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SfuRequestError);
    expect((error as SfuRequestError).status).toBe(401);
    expect((error as SfuRequestError).errorCode).toBe("unauthorized");
    expect(String(error)).not.toContain("secret-1");
  });
});
