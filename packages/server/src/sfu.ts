/**
 * Cloudflare Realtime SFU（旧 Cloudflare Calls）の Connection API クライアント。
 *
 * 仕様: https://developers.cloudflare.com/realtime/sfu/api
 *       OpenAPI: https://developers.cloudflare.com/realtime/static/realtime-api-2024-05-21.yaml
 *
 * - App Secret はサーバープロセスのメモリ内だけで使い、クライアントには渡さない
 * - HTTP ステータスだけでなく各 tracks[] の errorCode も確認する
 *   （HTTP 200 でも一部のトラックだけ失敗することがある）
 */

import type { SessionDescription } from "./protocol.ts";

export type { SessionDescription };

export const SFU_BASE_URL = "https://rtc.live.cloudflare.com/v1";

const REQUEST_TIMEOUT_MS = 10_000;

/** tracks/new のローカル（publish）エントリ。現行仕様: location / mid / trackName */
export type LocalTrack = { location: "local"; mid: string; trackName: string };

/** tracks/new のリモート（pull）エントリ。現行仕様: location / sessionId / trackName */
export type RemoteTrack = { location: "remote"; sessionId: string; trackName: string };

export type PullEntry = { sessionId: string; trackName: string };

export type TrackResult = {
  location?: unknown;
  mid?: unknown;
  sessionId?: unknown;
  trackName?: unknown;
  errorCode?: unknown;
  errorDescription?: unknown;
};

export type TracksResponse = {
  requiresImmediateRenegotiation?: boolean;
  sessionDescription?: SessionDescription;
  tracks?: TrackResult[];
  errorCode?: string;
  errorDescription?: string;
};

export type PulledTrack = {
  sessionId: string;
  trackName: string;
  /** 聞き手セッション側の mid */
  mid?: string;
  /** このトラックだけの失敗理由 */
  error?: string;
};

export type PullResult = { response: TracksResponse; tracks: PulledTrack[] };

export const trackError = (track: TrackResult | undefined): string | undefined =>
  typeof track?.errorCode === "string" ? track.errorCode : undefined;

/** SFU の応答は型が保証されないので、文字列以外は JSON にしてログ / エラーへ載せる */
const asText = (value: unknown): string => {
  if (typeof value === "string") return value;
  if (value === undefined || value === null) return "";
  return JSON.stringify(value) ?? "";
};

/**
 * close の「すでに閉じている」エラーは成功と同じ扱いにする。
 * OpenAPI の例は close_track_error / "Track doesn't exist or was already closed"。
 * 版によってコード名が変わる可能性があるので説明文も見る（不確かな箇所）。
 */
export const isAlreadyClosed = (track: TrackResult | undefined): boolean => {
  if (trackError(track) === "close_track_error") return true;
  const description = track?.errorDescription;
  return typeof description === "string" && /already closed|doesn't exist/i.test(description);
};

export class SfuRequestError extends Error {
  readonly status: number;
  readonly errorCode: string;

  constructor(
    message: string,
    details: { status: number; errorCode: string; errorDescription: string },
    options?: ErrorOptions,
  ) {
    super(`${message} [${details.errorCode}] ${details.errorDescription}`.trim(), options);
    this.name = "SfuRequestError";
    this.status = details.status;
    this.errorCode = details.errorCode;
  }
}

export class SfuClient {
  readonly appId: string;
  readonly #appSecret: string;
  readonly #baseUrl: string;
  readonly #fetch: typeof fetch;

  constructor({
    appId,
    appSecret,
    baseUrl = SFU_BASE_URL,
    fetch: fetchImpl = globalThis.fetch,
  }: {
    appId: string;
    appSecret: string;
    baseUrl?: string;
    fetch?: typeof globalThis.fetch;
  }) {
    this.appId = appId;
    this.#appSecret = appSecret;
    this.#baseUrl = baseUrl.replace(/\/+$/, "");
    this.#fetch = fetchImpl.bind(globalThis);
  }

  /** POST /apps/{appId}/sessions/new（本文なし） */
  async createSession(): Promise<string> {
    const response = await this.#request<{ sessionId?: unknown }>(
      "POST",
      `/apps/${encodeURIComponent(this.appId)}/sessions/new`,
    );
    if (typeof response.sessionId !== "string" || response.sessionId.length === 0) {
      throw new SfuRequestError("sessions/new の応答に sessionId がありません", {
        status: 200,
        errorCode: "invalid_response",
        errorDescription: JSON.stringify(response).slice(0, 300),
      });
    }
    return response.sessionId;
  }

  /** POST .../sessions/{id}/tracks/new（local）。ブラウザの offer とマイクの mid / trackName */
  async addLocalTrack(
    sessionId: string,
    track: LocalTrack,
    offer: SessionDescription,
  ): Promise<TracksResponse> {
    const response = await this.#request<TracksResponse>(
      "POST",
      this.#path(sessionId, "tracks/new"),
      { sessionDescription: offer, tracks: [track] },
    );
    const result = response.tracks?.[0];
    const error = trackError(result);
    if (error !== undefined) {
      throw new SfuRequestError("tracks/new(local) に失敗", {
        status: 200,
        errorCode: error,
        errorDescription: asText(result?.errorDescription),
      });
    }
    return response;
  }

  /** POST .../sessions/{id}/tracks/new（remote）。複数の相手のトラックを 1 回で pull する */
  async pullTracks(sessionId: string, entries: readonly PullEntry[]): Promise<PullResult> {
    const response = await this.#request<TracksResponse>(
      "POST",
      this.#path(sessionId, "tracks/new"),
      { tracks: entries.map<RemoteTrack>((e) => ({ location: "remote", ...e })) },
    );

    // 応答の tracks[] は要求順（OpenAPI の例）。念のため sessionId + trackName でも照合する
    const unused = [...(response.tracks ?? [])];
    return {
      response,
      tracks: entries.map((entry) => {
        // sessionId を返さない版もあるようなので、無い場合は trackName だけで照合する
        const index = unused.findIndex(
          (t) =>
            t.trackName === entry.trackName &&
            (t.sessionId === undefined || t.sessionId === entry.sessionId),
        );
        const track = index >= 0 ? unused.splice(index, 1)[0] : undefined;
        return {
          ...entry,
          mid: typeof track?.mid === "string" ? track.mid : undefined,
          error: trackError(track),
        };
      }),
    };
  }

  /** PUT .../sessions/{id}/tracks/close（force: true = SDP 交換なしで転送を止める） */
  async closeTracks(sessionId: string, mids: readonly string[]): Promise<void> {
    if (mids.length === 0) return;
    const response = await this.#request<TracksResponse>(
      "PUT",
      this.#path(sessionId, "tracks/close"),
      { tracks: mids.map((mid) => ({ mid })), force: true },
    );
    const byMid = new Map<string, TrackResult>();
    for (const track of response.tracks ?? []) byMid.set(String(track.mid), track);

    const errors: string[] = [];
    for (const mid of mids) {
      const track = byMid.get(mid);
      if (isAlreadyClosed(track)) continue;
      const error = trackError(track);
      // 応答に該当 mid が無い場合は閉じた扱い（OpenAPI の forced close の例でも分は省略される）
      if (error !== undefined)
        errors.push(`mid ${mid}: ${error} ${asText(track?.errorDescription)}`);
    }
    if (errors.length > 0) {
      throw new SfuRequestError("tracks/close で一部が失敗", {
        status: 200,
        errorCode: "per_track_error",
        errorDescription: errors.join("; "),
      });
    }
  }

  /** PUT .../sessions/{id}/renegotiate */
  async renegotiate(sessionId: string, answer: SessionDescription): Promise<void> {
    await this.#request("PUT", this.#path(sessionId, "renegotiate"), {
      sessionDescription: answer,
    });
  }

  #path(sessionId: string, operation: string): string {
    return `/apps/${encodeURIComponent(this.appId)}/sessions/${encodeURIComponent(sessionId)}/${operation}`;
  }

  async #request<T = unknown>(method: "POST" | "PUT", path: string, body?: unknown): Promise<T> {
    // secret はここだけで使い、エラーメッセージにも含めない
    const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    let response: Response;
    try {
      response = await this.#fetch(`${this.#baseUrl}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${this.#appSecret}`,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: timeout,
      });
    } catch (cause) {
      throw new SfuRequestError(
        `${method} ${path} に失敗`,
        {
          status: 0,
          errorCode: "network_error",
          errorDescription: timeout.aborted ? "タイムアウト" : String(cause),
        },
        { cause },
      );
    }

    const text = await response.text();
    let json: Record<string, unknown> | undefined;
    try {
      const parsed: unknown = text.length > 0 ? JSON.parse(text) : {};
      if (parsed !== null && typeof parsed === "object") json = parsed as Record<string, unknown>;
    } catch {
      json = undefined;
    }

    if (!response.ok) {
      throw new SfuRequestError(`${method} ${path} → HTTP ${response.status}`, {
        status: response.status,
        errorCode: asText(json?.errorCode),
        errorDescription: asText(json?.errorDescription) || text.slice(0, 300),
      });
    }
    if (json === undefined) {
      throw new SfuRequestError(`${method} ${path}: 応答が JSON オブジェクトではありません`, {
        status: response.status,
        errorCode: "invalid_response",
        errorDescription: text.slice(0, 300),
      });
    }
    return json as T;
  }
}
