/**
 * Bloxd のロビー画面から座標を読み取り、50ms ごとに updatePositions へ渡す。
 *
 * 座標は `.RightInfoDivInner > .IndividualText` の textContent に
 * `{"<ユーザー名>": [x, y, z], ...}` の形の JSON で出ている想定。
 */

import { setTimeout as sleep } from "node:timers/promises";
import { chromium } from "playwright";
import { updatePositions } from "./server.ts";
console.log("load");
/** 座標の読み取り間隔（PoC の要件：50ms） */
const POLL_INTERVAL_MS = 50;
const LOBBY_URL = "https://bloxd.io/play/worlds?lobby=stark_ridge_686032";
const POSITION_SELECTOR = ".RightInfoDivInner > .IndividualText";

const browser = await chromium.launch({ headless: false });
const context = await browser.newContext();
const page = await context.newPage();

await page.goto(LOBBY_URL, { waitUntil: "domcontentloaded" });

const locator = page.locator(POSITION_SELECTOR);

try {
  for (;;) {
    const startedAt = Date.now();
    try {
      // まだ要素が出ていない（null）ときは、この周期では何もしない
      if ((await locator.count()) > 0) {
        const data = await locator.first().textContent({ timeout: 0 });
        if (data !== null) {
          const parsed: unknown = JSON.parse(data);
          if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
            // 同じ内容でも必ず渡す。サーバーはこれで「座標が届いている」ことを
            // 判断する（変化が無いと heartbeat 切れになる）
            updatePositions(parsed as Record<string, [number, number, number]>);
          }
        }
      }
    } catch (error) {
      // 位置が取れない / JSON が壊れている（画面遷移中など）はログだけ出して次の周期へ
      console.error("座標の取得に失敗しました", error);
    }
    await sleep(Math.max(0, POLL_INTERVAL_MS - (Date.now() - startedAt)));
  }
} finally {
  await page.close();
  await browser.close();
}
