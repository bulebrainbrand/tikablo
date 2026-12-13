/**
 * 動作確認用の偽 SFU（Cloudflare Realtime SFU の Connection API の最小再現）。
 *
 * 実物と同じ形のリクエスト/レスポンスを返し、`/__fake/state` で
 * 「どのセッションがどのトラックを pull しているか」を確認できる。
 * ブラウザとサーバーのやり取り（WebSocket・SDP・pull/close の発行）を、
 * 実 SFU に触らずに確かめるためのもの。
 *
 * SDP はブラウザの join offer を元に生成する。Chrome は手書きの最小 SDP を
 * 拒否することがあるため、codec / extmap / mid などを引き継いで
 * answer と再交渉 offer を作る。
 */

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";

export type FakeTrack = {
  trackName: string;
  /** このセッションが publish したマイク（local）か、pull した音声（remote）か */
  kind: "local" | "remote";
  /** 誰かがこのトラックを pull している */
  pulled: boolean;
  /** tracks/close 済み（SDP には inactive として残す） */
  closed: boolean;
  /** pull されている側の情報（source 側のトラックに付く） */
  source?: { sessionId: string; mid: string };
};

export type FakeSfuState = {
  /** 直近 100 件 */
  requests: { method: string; path: string; body?: unknown }[];
  sessions: Record<string, { tracks: Record<string, FakeTrack>; answerCount: number }>;
};

type LocalTrack = { location: "local"; mid: string; trackName: string };
type RemoteTrack = { location: "remote"; sessionId: string; trackName: string };

const readBody = async (request: IncomingMessage): Promise<unknown> => {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  const text = Buffer.concat(chunks).toString("utf8");
  return text.length > 0 ? JSON.parse(text) : undefined;
};

const send = (response: ServerResponse, status: number, data: unknown) => {
  const body = JSON.stringify(data);
  response.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(body),
  });
  response.end(body);
};

const CRLF = "\r\n";
const FAKE_ICE_UFRAG = "fakeufrag";
const FAKE_ICE_PWD = "fakepasswordfakepassword";
/** 32 バイトの sha-256 fingerprint（接続はしないので値そのものに意味はない） */
const FAKE_FINGERPRINT = `sha-256 ${Array.from({ length: 32 }, (_, index) =>
  ((index * 7) % 256).toString(16).padStart(2, "0").toUpperCase(),
).join(":")}`;

const splitSdp = (sdp: string): string[] => sdp.split(/\r?\n/).filter((line) => line.length > 0);

const originVersion = (lines: string[]): number => {
  const line = lines.find((value) => value.startsWith("o="));
  const version = Number(line?.split(" ")[2]);
  return Number.isFinite(version) ? version : 0;
};

/**
 * ブラウザの offer を SFU 側の SDP に書き換える。
 * - 方向は SFU が受け取るので recvonly（pull 用の m-line は別途 sendonly で足す）
 * - ICE 資格情報 / fingerprint は偽の値に置き換える
 * - ssrc / msid / candidate は送信側の情報なので取り除く
 */
const rewriteMedia = (offerSdp: string, setup: "active" | "actpass"): string[] => {
  const lines = splitSdp(offerSdp);
  const out: string[] = [];
  let inMedia = false;

  for (const line of lines) {
    if (line.startsWith("m=")) {
      inMedia = true;
      out.push(
        line,
        "c=IN IP4 0.0.0.0",
        "a=rtcp:9 IN IP4 0.0.0.0",
        `a=ice-ufrag:${FAKE_ICE_UFRAG}`,
        `a=ice-pwd:${FAKE_ICE_PWD}`,
        `a=fingerprint:${FAKE_FINGERPRINT}`,
        `a=setup:${setup}`,
        "a=recvonly",
      );
      continue;
    }
    if (!inMedia) {
      out.push(line);
      continue;
    }
    if (
      line.startsWith("c=") ||
      line.startsWith("a=rtcp:") ||
      line.startsWith("a=ice-ufrag:") ||
      line.startsWith("a=ice-pwd:") ||
      line.startsWith("a=fingerprint:") ||
      line.startsWith("a=setup:") ||
      line.startsWith("a=candidate:") ||
      line.startsWith("a=end-of-candidates") ||
      line.startsWith("a=ssrc") ||
      line.startsWith("a=msid:") ||
      /^a=(sendonly|recvonly|sendrecv|inactive)$/.test(line)
    ) {
      continue;
    }
    out.push(line);
  }
  return out;
};

/**
 * SFU 側の o= 行にする。session-id はブラウザの offer のまま引き継ぎ、
 * 再交渉 offer では version を進める（Chrome は offer の作り直しを許さない）。
 */
const withOrigin = (lines: string[], version: number): string[] => {
  const sessionId = lines.find((line) => line.startsWith("o="))?.split(" ")[1] ?? "0";
  return lines.map((line) =>
    line.startsWith("o=") ? `o=- ${sessionId} ${version} IN IP4 127.0.0.1` : line,
  );
};

/** a=group:BUNDLE を、このセッションが持つ全 mid に合わせる */
const withBundle = (lines: string[], mids: string[]): string[] => {
  const next = [...lines];
  const index = next.findIndex((line) => line.startsWith("a=group:BUNDLE"));
  const bundle = `a=group:BUNDLE ${mids.join(" ")}`;
  if (index >= 0) next[index] = bundle;
  else next.splice(1, 0, bundle);
  return next;
};

const midOf = (lines: string[]): string[] =>
  lines.filter((line) => line.startsWith("a=mid:")).map((line) => line.slice("a=mid:".length));

/** 新しく pull したトラック用の m-line（SFU → ブラウザなので sendonly / closed は inactive） */
const mediaLines = (mid: string, direction: "sendonly" | "inactive"): string[] => [
  "m=audio 9 UDP/TLS/RTP/SAVPF 111 0 8 9",
  "c=IN IP4 0.0.0.0",
  "a=rtcp:9 IN IP4 0.0.0.0",
  `a=ice-ufrag:${FAKE_ICE_UFRAG}`,
  `a=ice-pwd:${FAKE_ICE_PWD}`,
  "a=ice-options:trickle",
  `a=fingerprint:${FAKE_FINGERPRINT}`,
  "a=setup:actpass",
  `a=mid:${mid}`,
  `a=${direction}`,
  "a=rtcp-mux",
  "a=rtcp-rsize",
  "a=rtpmap:111 opus/48000/2",
  "a=rtcp-fb:111 transport-cc",
  "a=fmtp:111 minptime=10;useinbandfec=1",
  "a=rtpmap:0 PCMU/8000",
  "a=rtpmap:8 PCMA/8000",
  "a=rtpmap:9 G722/8000",
];

const toSdp = (lines: string[]): string => [...lines, ""].join(CRLF);

/** publish の offer に対する answer（ブラウザの o= / バージョンをそのまま返す） */
const answerSdp = (offerSdp: string): string => {
  const lines = rewriteMedia(offerSdp, "active");
  return toSdp(withOrigin(lines, originVersion(lines)));
};

/** pull 後の再交渉 offer。publish 用の m-line を残し、pull した mid を足す */
const offerSdp = (
  joinOfferSdp: string | undefined,
  tracks: { mid: string; closed: boolean }[],
): string => {
  const base = joinOfferSdp
    ? rewriteMedia(joinOfferSdp, "actpass")
    : ["v=0", "o=- 0 0 IN IP4 127.0.0.1", "s=-", "t=0 0"];
  const mids = tracks.map((track) => track.mid);
  const withAll = withBundle(base, mids);
  const existing = new Set(midOf(withAll));
  const added = tracks
    .filter((track) => !existing.has(track.mid))
    .flatMap((track) => mediaLines(track.mid, track.closed ? "inactive" : "sendonly"));
  const version = originVersion(withAll) + 1;
  return toSdp(withOrigin([...withAll, ...added], version));
};

export const startFakeSfu = async (port: number, appId: string, appSecret: string) => {
  const state: FakeSfuState = { requests: [], sessions: {} };
  /** セッションの join offer（answer / 再交渉 offer の元にする） */
  const joinOffers = new Map<string, string>();
  let sessionSeq = 0;
  let midSeq = 0;

  const hasPull = (sessionId: string, mid: string): boolean =>
    Object.values(state.sessions).some((session) =>
      Object.values(session.tracks).some(
        (track) =>
          !track.closed &&
          track.pulled &&
          track.source?.sessionId === sessionId &&
          track.source.mid === mid,
      ),
    );

  const server = createServer((request, response) => {
    void (async () => {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      const path = url.pathname;
      if (path === "/__fake/state") return send(response, 200, state);
      if (path === "/__fake/reset") {
        state.requests = [];
        return send(response, 200, { ok: true });
      }

      const body = await readBody(request);
      state.requests.push({ method: request.method ?? "", path, body });
      if (state.requests.length > 100) state.requests.shift();

      if (request.headers.authorization !== `Bearer ${appSecret}`) {
        return send(response, 401, { errorCode: "unauthorized" });
      }
      const prefix = `/v1/apps/${appId}`;
      const rest = path.startsWith(prefix) ? path.slice(prefix.length) : "";

      if (request.method === "POST" && rest === "/sessions/new") {
        const id = `session-${++sessionSeq}`;
        state.sessions[id] = { tracks: {}, answerCount: 0 };
        joinOffers.delete(id);
        return send(response, 200, { sessionId: id });
      }

      const match = /^\/sessions\/([^/]+)\/(tracks\/new|tracks\/close|renegotiate)$/.exec(rest);
      const sessionId = match?.[1] ?? "";
      const action = match?.[2];
      const session = state.sessions[sessionId];
      if (!action || !session) return send(response, 404, { errorCode: "session_not_found" });

      if (action === "tracks/new") {
        const { tracks = [], sessionDescription } = (body ?? {}) as {
          tracks?: (LocalTrack | RemoteTrack)[];
          sessionDescription?: { type: string; sdp: string };
        };
        if (
          sessionDescription?.type === "offer" &&
          typeof sessionDescription.sdp === "string" &&
          sessionDescription.sdp.length > 0
        ) {
          joinOffers.set(sessionId, sessionDescription.sdp);
        }

        const responseTracks: unknown[] = [];
        let needsOffer = false;
        for (const track of tracks) {
          if (track.location === "local") {
            // publish。クライアントの offer に対する answer を返す
            session.tracks[track.mid] = {
              trackName: track.trackName,
              kind: "local",
              pulled: false,
              closed: false,
            };
            responseTracks.push({ mid: track.mid, trackName: track.trackName });
            continue;
          }
          // 他のセッションの publish トラックを pull（closed の remote は対象外）
          const source = state.sessions[track.sessionId]?.tracks;
          const found = Object.entries(source ?? {}).find(
            ([, item]) => item.kind === "local" && item.trackName === track.trackName,
          );
          if (!found) {
            responseTracks.push({ trackName: track.trackName, errorCode: "track_not_found" });
            continue;
          }
          found[1].pulled = true;
          // mid はセッション内で一意（publish で使う "0" と衝突しない名前にする）
          const mid = `pulled-${midSeq++}`;
          session.tracks[mid] = {
            trackName: track.trackName,
            kind: "remote",
            pulled: true,
            closed: false,
            source: { sessionId: track.sessionId, mid: found[0] },
          };
          responseTracks.push({ sessionId: track.sessionId, mid, trackName: track.trackName });
          needsOffer = true;
        }

        const own = Object.entries(session.tracks).map(([mid, track]) => ({
          mid,
          closed: track.closed,
        }));
        const answer =
          sessionDescription?.type === "offer" && typeof sessionDescription.sdp === "string"
            ? {
                sessionDescription: {
                  type: "answer",
                  sdp: answerSdp(sessionDescription.sdp),
                },
              }
            : {};
        const offer =
          needsOffer && own.length > 0
            ? {
                requiresImmediateRenegotiation: true,
                sessionDescription: {
                  type: "offer",
                  sdp: offerSdp(joinOffers.get(sessionId), own),
                },
              }
            : {};
        return send(response, 200, { tracks: responseTracks, ...answer, ...offer });
      }

      if (action === "tracks/close") {
        const { tracks = [] } = (body ?? {}) as { tracks?: { mid: string }[] };
        for (const { mid } of tracks) {
          const entry = session.tracks[mid];
          if (!entry) continue;
          entry.closed = true;
          entry.pulled = false;
          if (!entry.source) continue;
          // 他に同じ source を pull しているセッションが無ければ「pull 中」を解除する
          if (!hasPull(entry.source.sessionId, entry.source.mid)) {
            const source = state.sessions[entry.source.sessionId]?.tracks[entry.source.mid];
            if (source) source.pulled = false;
          }
        }
        return send(response, 200, { tracks });
      }

      // renegotiate
      const answer = (body as { sessionDescription?: { type?: string; sdp?: string } } | undefined)
        ?.sessionDescription;
      if (answer?.type !== "answer" || typeof answer.sdp !== "string" || answer.sdp.length === 0) {
        return send(response, 400, { errorCode: "answer_required" });
      }
      session.answerCount++;
      return send(response, 200, { ok: true });
    })().catch((error: unknown) => {
      send(response, 500, { errorCode: "fake_failure", message: String(error) });
    });
  });

  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));

  return { server, state };
};
