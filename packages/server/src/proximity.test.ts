import { describe, expect, it } from "vitest";
import {
  CLOSE_DISTANCE,
  PULL_DISTANCE,
  distance,
  isValidPosition,
  pairKey,
  planPairs,
  type PairKey,
  type PeerTrack,
  type Vec3,
} from "./proximity.ts";

const track = (name: string): PeerTrack => ({
  sessionId: `session-${name}`,
  trackName: `mic-${name}`,
});

const avatars = (...names: string[]) =>
  new Map<string, PeerTrack>(names.map((name) => [name, track(name)]));

const positions = (entries: Record<string, Vec3>) => new Map(Object.entries(entries));

const plan = (input: { positions: Record<string, Vec3>; names: string[]; active?: PairKey[] }) =>
  planPairs({
    positions: positions(input.positions),
    avatars: avatars(...input.names),
    active: new Set(input.active ?? []),
  });

const pairs = (decisions: { listener: string; speaker: string }[]) =>
  decisions.map((d) => `${d.listener}->${d.speaker}`).sort();

describe("distance", () => {
  it("3D ユークリッド距離を返す", () => {
    expect(distance([0, 0, 0], [3, 4, 12])).toBe(13);
  });
});

describe("isValidPosition", () => {
  it("3 要素の有限数の配列だけを受け入れる", () => {
    expect(isValidPosition([1, 2, 3])).toBe(true);
    expect(isValidPosition([1, 2])).toBe(false);
    expect(isValidPosition([1, 2, Number.NaN])).toBe(false);
    expect(isValidPosition([1, 2, Number.POSITIVE_INFINITY])).toBe(false);
    expect(isValidPosition(["1", 2, 3])).toBe(false);
    expect(isValidPosition(null)).toBe(false);
  });
});

describe("planPairs", () => {
  it("PULL_DISTANCE 以内なら双方向に pull する", () => {
    const result = plan({ positions: { a: [0, 0, 0], b: [30, 0, 0] }, names: ["a", "b"] });
    expect(pairs(result.pull)).toEqual(["a->b", "b->a"]);
    expect(result.close).toEqual([]);
  });

  it("ちょうど PULL_DISTANCE は pull する", () => {
    const result = plan({
      positions: { a: [0, 0, 0], b: [PULL_DISTANCE, 0, 0] },
      names: ["a", "b"],
    });
    expect(result.pull).toHaveLength(2);
  });

  it("PULL_DISTANCE を少し超えると pull しない", () => {
    const result = plan({
      positions: { a: [0, 0, 0], b: [PULL_DISTANCE + 0.01, 0, 0] },
      names: ["a", "b"],
    });
    expect(result.pull).toEqual([]);
  });

  it("pull 済みなら CLOSE_DISTANCE まで維持する（ヒステリシス）", () => {
    const active = [pairKey("a", "b"), pairKey("b", "a")];
    const between = plan({
      positions: { a: [0, 0, 0], b: [PULL_DISTANCE + 2, 0, 0] },
      names: ["a", "b"],
      active,
    });
    expect(between.pull).toEqual([]);
    expect(between.close).toEqual([]);

    const tooFar = plan({
      positions: { a: [0, 0, 0], b: [CLOSE_DISTANCE + 0.01, 0, 0] },
      names: ["a", "b"],
      active,
    });
    expect(pairs(tooFar.close)).toEqual(["a->b", "b->a"]);
  });

  it("ちょうど CLOSE_DISTANCE では閉じない", () => {
    const result = plan({
      positions: { a: [0, 0, 0], b: [CLOSE_DISTANCE, 0, 0] },
      names: ["a", "b"],
      active: [pairKey("a", "b"), pairKey("b", "a")],
    });
    expect(result.close).toEqual([]);
  });

  it("座標が届いていないユーザーは誰も購読しないし、誰からも購読されない", () => {
    const result = plan({ positions: { a: [0, 0, 0], c: [1, 0, 0] }, names: ["a", "b", "c"] });
    // b は座標なし → a↔b, b↔c は対象外。a↔c だけ
    expect(pairs(result.pull)).toEqual(["a->c", "c->a"]);
  });

  it("座標が消えたら、購読中のペアも閉じる", () => {
    const result = plan({
      positions: { a: [0, 0, 0] },
      names: ["a", "b"],
      active: [pairKey("a", "b"), pairKey("b", "a")],
    });
    expect(result.pull).toEqual([]);
    expect(pairs(result.close)).toEqual(["a->b", "b->a"]);
  });

  it("自分自身は対象外", () => {
    const result = plan({ positions: { a: [0, 0, 0] }, names: ["a"] });
    expect(result.pull).toEqual([]);
  });

  it("座標が無い人同士も対象外", () => {
    const result = plan({ positions: {}, names: ["a", "b"] });
    expect(result.pull).toEqual([]);
    expect(result.close).toEqual([]);
  });
});
