import { GAIN_FULL_DISTANCE, GAIN_SILENT_DISTANCE } from "./constants.ts";

/**
 * 距離から音量（0〜1）を求める。距離 <= 2 で 1、距離 32 で 0 の線形補間。
 * 範囲外は 0〜1 に丸める。
 */
export const gainForDistance = (distance: number): number => {
  if (!Number.isFinite(distance)) return 0;
  if (distance <= GAIN_FULL_DISTANCE) return 1;
  if (distance >= GAIN_SILENT_DISTANCE) return 0;
  return (GAIN_SILENT_DISTANCE - distance) / (GAIN_SILENT_DISTANCE - GAIN_FULL_DISTANCE);
};
