import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { performance } from "node:perf_hooks";
import { Client } from "../packages/eve/dist/src/client/index.js";

const WF_URL = process.env.WF_URL ?? "https://eve-e2e-84t8fhw8b-curated-tests.vercel.app";
const WA_URL = process.env.WA_URL ?? "https://eve-e2e-k9oqgyntj-curated-tests.vercel.app";
const N = Number(process.env.N ?? 20);
const OUT_PATH = process.env.OUT_PATH ?? ".artifacts/ttft-probe.json";

let bypass = process.env.VERCEL_AUTOMATION_BYPASS_SECRET;
if (!bypass && process.env.VERCEL_TOKEN && process.env.VERCEL_PROJECT_ID) {
  const q = process.env.VERCEL_ORG_ID
    ? `?teamId=${encodeURIComponent(process.env.VERCEL_ORG_ID)}`
    : "";
  const proj = await fetch(
    `https://api.vercel.com/v9/projects/${process.env.VERCEL_PROJECT_ID}${q}`,
    { headers: { authorization: `Bearer ${process.env.VERCEL_TOKEN}` } },
  ).then((r) => r.json());
  const entries = Object.entries(proj.protectionBypass ?? {});
  bypass = entries.find(([, v]) => v?.scope === "automation-bypass")?.[0] ?? entries[0]?.[0];
}

const headers = {
  ...(process.env.VERCEL_OIDC_TOKEN && {
    authorization: `Bearer ${process.env.VERCEL_OIDC_TOKEN}`,
  }),
  ...(bypass && { "x-vercel-protection-bypass": bypass }),
};

const wf = new Client({ baseUrl: WF_URL, headers });
const wa = new Client({ baseUrl: WA_URL, headers });

function stats(values) {
  const clean = values.filter((v) => typeof v === "number" && Number.isFinite(v));
  if (clean.length === 0) return { n: 0 };
  const s = [...clean].sort((a, b) => a - b);
  const pct = (p) => s[Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1))];
  const mean = s.reduce((a, b) => a + b, 0) / s.length;
  return {
    n: s.length,
    min: +s[0].toFixed(1),
    mean: +mean.toFixed(1),
    p50: +pct(50).toFixed(1),
    p90: +pct(90).toFixed(1),
    p95: +pct(95).toFixed(1),
    p99: +pct(99).toFixed(1),
    max: +s[s.length - 1].toFixed(1),
    iqr: +(pct(75) - pct(25)).toFixed(1),
  };
}

async function measureDelivery(startMs, delivery) {
  let tModelStarted;
  let tFirstDelta;
  let tSettled;
  const seenTypes = [];
  for await (const ev of delivery.stream()) {
    const dt = performance.now() - startMs;
    if (seenTypes.length < 10) seenTypes.push(ev.type);
    if (ev.type === "model.started" && tModelStarted === undefined) tModelStarted = dt;
    if (
      (ev.type === "content.delta" || ev.type === "message.delta") &&
      tFirstDelta === undefined
    ) {
      tFirstDelta = dt;
    }
    if (ev.type === "turn.settled") {
      tSettled = dt;
      break;
    }
  }
  return { tModelStarted, tFirstDelta, tSettled, seenTypes };
}

async function runCold(client, label) {
  const t0 = performance.now();
  const { delivery } = await client.sessions.create({ message: `ttft-cold-${label}` });
  const tPost = performance.now() - t0;
  return { tPost, ...(await measureDelivery(t0, delivery)) };
}

async function runPrewarmed(client, label) {
  const tCreate0 = performance.now();
  const { session } = await client.sessions.create({});
  const tCreate = performance.now() - tCreate0;
  const t0 = performance.now();
  const delivery = await session.send(`ttft-prewarmed-${label}`);
  const tPost = performance.now() - t0;
  return { tCreate, tPost, ...(await measureDelivery(t0, delivery)) };
}

await runCold(wf, "warmup");
await runCold(wa, "warmup");

const raw = { wfCold: [], waCold: [], wfPre: [], waPre: [] };
for (let i = 1; i <= N; i++) {
  raw.wfCold.push(await runCold(wf, i));
  raw.waCold.push(await runCold(wa, i));
  raw.wfPre.push(await runPrewarmed(wf, i));
  raw.waPre.push(await runPrewarmed(wa, i));
}

const summarize = (rows) => ({
  ...(rows[0]?.tCreate !== undefined && { createEmpty: stats(rows.map((r) => r.tCreate)) }),
  post202: stats(rows.map((r) => r.tPost)),
  modelStarted: stats(rows.map((r) => r.tModelStarted)),
  firstDelta: stats(rows.map((r) => r.tFirstDelta)),
  turnSettled: stats(rows.map((r) => r.tSettled)),
  sampleEventTypes: rows[0]?.seenTypes ?? [],
});

const report = {
  commit: "ef7fa6125f7f45a2ff540ed2c208bf20800e7812",
  n: N,
  wfUrl: WF_URL,
  waUrl: WA_URL,
  summary: {
    wfCold: summarize(raw.wfCold),
    waCold: summarize(raw.waCold),
    wfPre: summarize(raw.wfPre),
    waPre: summarize(raw.waPre),
  },
  raw,
};

await mkdir(dirname(OUT_PATH), { recursive: true });
await writeFile(OUT_PATH, `${JSON.stringify(report, null, 2)}\n`, "utf8");
console.log(JSON.stringify(report.summary, null, 2));
