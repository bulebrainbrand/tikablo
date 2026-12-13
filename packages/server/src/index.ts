import { chromium } from "playwright";
import { updatePositions } from "./server.ts"
const browser = await chromium.launch({ headless: false });
const context = await browser.newContext();

const page = await context.newPage();

await page.goto("https://bloxd.io/play/worlds?lobby=stark_ridge_686032", { waitUntil: "domcontentloaded" });
for(;;){
    const data = await page.locator(".RightInfoDivInner > .IndividualText").textContent();
    if(data === null)continue;
    updatePositions(JSON.parse(data) as Record<string,[number,number,number]>)

}
await page.close();
await browser.close();
