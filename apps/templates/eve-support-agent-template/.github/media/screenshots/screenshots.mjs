// Regenerates the README's dashboard screenshots (light and dark) into
// ../.. (the template's .github/ directory): the full dashboard, the FM-1042
// status dropdown crop, and the SUP-1049 takeover drawer.
import { spawn } from "node:child_process";
import { rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { chromium } from "playwright";
import sharp from "sharp";

const here = dirname(fileURLToPath(import.meta.url));
const out = join(here, "..", "..");
const PORT = 4100;
const BASE = `http://127.0.0.1:${PORT}`;

await import("./seed.mjs");
const { STORE_PATH } = await import("./store-path.mjs");
const server = spawn(process.execPath, ["--import", "tsx", join(here, "server.ts")], {
  cwd: here,
  env: { ...process.env, PORT: String(PORT) },
  stdio: "inherit",
});
for (let i = 0; i < 50; i++) {
  try {
    if ((await fetch(`${BASE}/dashboard`)).ok) break;
  } catch {}
  await sleep(200);
}

/** README PNGs are palette-quantized to keep the repo light. */
const save = (buffer, name) =>
  sharp(buffer)
    .resize({ width: 2400, withoutEnlargement: true })
    .png({ palette: true, quality: 90, effort: 10 })
    .toFile(join(out, name));

const browser = await chromium.launch();
try {
  for (const scheme of ["light", "dark"]) {
    const page = await browser.newPage({
      viewport: { width: 1440, height: 900 },
      deviceScaleFactor: 2,
      colorScheme: scheme,
    });

    // The whole dashboard, cropped below the escalation queue.
    await page.goto(`${BASE}/dashboard`);
    await page.waitForTimeout(1200);
    const bottom = await page.evaluate(() =>
      Math.ceil(
        document.getElementById("tickets-table-wrap").getBoundingClientRect().bottom +
          window.scrollY,
      ),
    );
    await save(
      await page.screenshot({
        fullPage: true,
        clip: { x: 0, y: 0, width: 1440, height: bottom + 40 },
      }),
      `dashboard-${scheme}.png`,
    );

    // Step 1: FM-1042's status select shown as a listbox (so its options
    // render in a screenshot) with Delivered picked, zoomed for README size.
    await page.evaluate(() => (document.body.style.zoom = "1.25"));
    await page.waitForTimeout(200);
    const clip = await page.evaluate(() => {
      const row = [...document.querySelectorAll("#orders-body tr")].find((r) =>
        r.textContent.includes("FM-1042"),
      );
      const select = row.querySelector("select");
      select.size = 4;
      const css = document.createElement("style");
      css.textContent = `select[size] { height: auto !important; border-radius: 10px !important; padding: 4px !important; overflow: hidden; }
        select[size] option { padding: 3px 8px; border-radius: 6px; }
        select[size] option:checked { background: var(--green-text) linear-gradient(0deg, var(--green-text) 0%, var(--green-text) 100%); color: var(--surface); }`;
      document.head.append(css);
      select.focus();
      const head = row.closest("table").querySelector("thead").getBoundingClientRect();
      const rect = row.getBoundingClientRect();
      const right = row.querySelectorAll("td")[3].getBoundingClientRect().right;
      return {
        x: head.left - 1,
        y: head.top - 1,
        width: right - head.left + 8,
        height: rect.bottom - head.top + 2,
      };
    });
    await page.waitForTimeout(200);
    await save(await page.screenshot({ clip }), `step-status-${scheme}.png`);

    // Step 3: the SUP-1049 drawer alone, at a height that fits its conversation.
    await page.setViewportSize({ width: 1440, height: 500 });
    await page.reload();
    await page.waitForTimeout(1200);
    await page.locator("#tickets-body tr", { hasText: "SUP-1049" }).first().click();
    await page.waitForTimeout(1500);
    await save(await page.locator(".drawer").screenshot(), `step-takeover-${scheme}.png`);
    await page.close();
  }
} finally {
  await browser.close();
  server.kill();
  rmSync(dirname(STORE_PATH), { recursive: true, force: true });
}
