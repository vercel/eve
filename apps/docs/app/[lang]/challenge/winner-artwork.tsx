import { GlyphField } from "./glyph-field";

export type WinnerArtworkId =
  | "eve-bot"
  | "diffcast"
  | "forging-spoons"
  | "8090-interview"
  | "reels-editor"
  | "eve-tui"
  | "vatson-office"
  | "sales-research"
  | "belongs-to"
  | "breachwatch";

const seeds: Record<WinnerArtworkId, number> = {
  "eve-bot": 11,
  diffcast: 17,
  "forging-spoons": 23,
  "8090-interview": 29,
  "reels-editor": 37,
  "eve-tui": 43,
  "vatson-office": 53,
  "sales-research": 61,
  "belongs-to": 71,
  breachwatch: 79,
};

const surface =
  "relative z-10 rounded-lg border border-gray-400/80 bg-background-100/95 shadow-xs transition-transform duration-300 group-hover:-translate-y-0.5";

function Vignette({ id }: { id: WinnerArtworkId }) {
  switch (id) {
    case "eve-bot": {
      const bars = [6, 12, 20, 26, 18, 10, 14];
      return (
        <div className="relative z-10 flex items-center gap-4 transition-transform duration-300 group-hover:-translate-y-0.5">
          <div className="relative flex flex-col items-center">
            <div className="-mb-1.5 h-3.5 w-6 rounded-t-full border-2 border-b-0 border-gray-500/80" />
            <div className="relative w-[104px] rounded-[24px] border border-gray-400 bg-background-100 p-2 shadow-xs">
              <span className="absolute top-8 -right-[4px] h-5 w-[3px] rounded-r-sm bg-gray-500/80" />
              <div className="rounded-[14px] border border-gray-700/60 bg-[#0b0b0c] px-2.5 py-2 text-white">
                <div className="flex items-center justify-between font-mono text-[8px] text-white/55">
                  <span>15:34</span>
                  <span className="size-1.5 rounded-full bg-emerald-400" />
                </div>
                <div className="my-2 flex h-8 items-center justify-center gap-1">
                  {bars.map((height, index) => (
                    <span
                      className="w-1 rounded-full bg-white"
                      key={index}
                      style={{ height, opacity: 0.4 + (height / 26) * 0.6 }}
                    />
                  ))}
                </div>
                <div className="text-center font-mono text-[7px] tracking-wider text-white/60 uppercase">
                  listening
                </div>
              </div>
              <div className="mt-2 flex items-center justify-center gap-2">
                <span className="size-2 rounded-full border border-gray-400 bg-background-200" />
                <span className="size-2.5 rounded-full border border-gray-500 bg-gray-900" />
                <span className="size-2 rounded-full border border-gray-400 bg-background-200" />
              </div>
            </div>
          </div>
          <div className="flex flex-col gap-1.5">
            <div className="rounded-xl rounded-bl-sm border border-gray-400/80 bg-background-100/95 px-2.5 py-1.5 font-mono text-[10px] text-gray-1000 shadow-xs">
              &ldquo;take notes&rdquo;
            </div>
            <div className="inline-flex items-center gap-1.5 self-start rounded-full border border-gray-400/80 bg-background-100/95 px-2.5 py-1 font-mono text-[9px] text-gray-900 shadow-xs">
              <span className="size-1.5 rounded-full bg-gray-1000" />
              Tap to approve
            </div>
          </div>
        </div>
      );
    }

    case "diffcast": {
      const wave = [6, 14, 22, 12, 18, 26, 16, 10, 20, 24, 14, 8, 18, 12];
      return (
        <div className={`${surface} w-68 px-3.5 py-3`}>
          <div className="flex items-center justify-between font-mono text-[10px] text-gray-900">
            <span className="inline-flex items-center gap-1.5 text-gray-1000">
              <span className="size-1.5 rounded-full bg-red-500" />
              DAILY BRIEF · 2 HOSTS
            </span>
            <span>08:14</span>
          </div>
          <div className="mt-2.5 flex h-7 items-center justify-between gap-1">
            {wave.map((height, index) => (
              <span
                className="w-1.5 rounded-full bg-gray-1000"
                key={index}
                style={{ height, opacity: index % 2 === 0 ? 0.85 : 0.35 }}
              />
            ))}
          </div>
          <div className="mt-2.5 flex items-center justify-between border-t border-gray-400/50 pt-2 font-mono text-[10px] text-gray-900">
            <span>Host A / Host B</span>
            <span className="rounded-full border border-gray-400 px-2 py-0.5 text-gray-1000">
              Call in live
            </span>
          </div>
        </div>
      );
    }

    case "forging-spoons":
      return (
        <div className="relative z-10 flex w-68 flex-col gap-2 transition-transform duration-300 group-hover:-translate-y-0.5">
          <div className="self-end rounded-xl rounded-br-sm border border-gray-400 bg-gray-1000 px-3 py-1.5 text-[11px] text-background-100">
            Track flight drops &amp; text me deals
          </div>
          <div className="flex items-center gap-2 self-start rounded-xl rounded-bl-sm border border-gray-400/80 bg-background-100/95 px-3 py-2 shadow-xs">
            <span className="size-2 rounded-full bg-emerald-500" />
            <div className="font-mono text-[10px] leading-tight">
              <div className="font-medium text-gray-1000">flight-watcher.agent</div>
              <div className="text-gray-900">forged in 2.4s · ready</div>
            </div>
          </div>
        </div>
      );

    case "8090-interview":
      return (
        <div
          className={`${surface} grid w-72 grid-cols-2 divide-x divide-gray-400/60 overflow-hidden`}
        >
          <div className="p-3">
            <div className="font-mono text-[9px] text-gray-900 uppercase">Design partner</div>
            <p className="mt-1.5 text-[11px] leading-snug text-gray-1000">
              What happens if the webhook retries twice?
            </p>
            <div className="mt-2 h-1.5 w-12 rounded-full bg-gray-300" />
          </div>
          <div className="bg-background-200/70 p-3">
            <div className="flex items-center justify-between font-mono text-[9px] text-gray-900">
              <span>SANDBOX</span>
              <span className="text-emerald-600 dark:text-emerald-400">LIVE</span>
            </div>
            <div className="mt-2 space-y-1.5">
              <div className="h-2 w-full rounded bg-gray-400/50" />
              <div className="h-2 w-4/5 rounded bg-gray-400/40" />
              <div className="h-6 w-full rounded border border-gray-400/60 bg-background-100" />
            </div>
          </div>
        </div>
      );

    case "reels-editor":
      return (
        <div className={`${surface} w-72 px-3.5 py-3`}>
          <div className="flex items-center justify-between font-mono text-[10px] text-gray-900">
            <span>REEL_FINAL.MP4</span>
            <span>00:28 · 9:16</span>
          </div>
          <div className="relative mt-2.5 space-y-1.5">
            <div className="grid grid-cols-[1.2fr_0.9fr_1.4fr] gap-1">
              <div className="h-4 rounded-sm bg-gray-1000/85" />
              <div className="h-4 rounded-sm bg-gray-400/70" />
              <div className="h-4 rounded-sm bg-gray-1000/70" />
            </div>
            <div className="grid grid-cols-[0.6fr_1.6fr_0.8fr] gap-1">
              <div className="h-3 rounded-sm bg-gray-300" />
              <div className="h-3 rounded-sm bg-gray-500/60" />
              <div className="h-3 rounded-sm bg-gray-300" />
            </div>
            <div className="pointer-events-none absolute inset-y-0 left-[54%] w-px bg-red-500">
              <span className="absolute -top-1 -left-1 size-2 rounded-full bg-red-500" />
            </div>
          </div>
        </div>
      );

    case "eve-tui":
      return (
        <div className={`${surface} w-72 overflow-hidden font-mono`}>
          <div className="flex items-center gap-1.5 border-b border-gray-400/60 bg-background-200/70 px-3 py-1.5 text-[9px] text-gray-900">
            <span className="size-1.5 rounded-full bg-gray-500" />
            <span className="size-1.5 rounded-full bg-gray-500" />
            <span className="ml-1">eve-tui</span>
          </div>
          <div className="grid grid-cols-[1.2fr_1fr] gap-2.5 p-3">
            <div>
              <div className="text-[9px] text-gray-900">NVDA +3.4%</div>
              <svg className="mt-1 h-8 w-full text-gray-1000" viewBox="0 0 80 28">
                <path
                  d="M2 23 L14 19 L24 21 L38 12 L50 15 L64 7 L78 4"
                  fill="none"
                  stroke="currentColor"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  strokeWidth="1.75"
                />
              </svg>
            </div>
            <div className="rounded border border-gray-400/60 bg-background-200/50 p-2 text-[9px]">
              <div className="text-gray-900">NYC</div>
              <div className="mt-0.5 text-xs font-semibold text-gray-1000">68°F</div>
              <div className="text-gray-900">Clear</div>
            </div>
          </div>
        </div>
      );

    case "vatson-office":
      return (
        <div className={`${surface} w-72 overflow-hidden font-mono text-[10px]`}>
          <div className="flex items-center gap-2 border-b border-gray-400/60 bg-background-200/70 px-3 py-1.5 text-gray-900">
            <span className="rounded bg-gray-200 px-1 text-[9px] text-gray-1000">fx</span>
            <span className="truncate text-gray-1000">=SUM(B2:B4)</span>
          </div>
          <div className="grid grid-cols-3 divide-x divide-y divide-gray-400/50 text-center">
            <div className="bg-background-200/40 py-1 text-gray-900">Q1</div>
            <div className="bg-background-200/40 py-1 text-gray-900">Q2</div>
            <div className="bg-background-200/40 py-1 text-gray-900">Total</div>
            <div className="py-1.5 text-gray-900">$42k</div>
            <div className="py-1.5 text-gray-900">$58k</div>
            <div className="py-1.5 font-semibold text-gray-1000">$100k</div>
          </div>
          <div className="flex items-center gap-1.5 border-t border-gray-400/50 px-3 py-1.5 text-[9px] text-gray-900">
            <span className="rounded border border-gray-400/70 px-1.5 py-0.5">.xlsx</span>
            <span className="rounded border border-gray-400/70 px-1.5 py-0.5">.docx</span>
            <span className="rounded border border-gray-400/70 px-1.5 py-0.5">.pptx</span>
          </div>
        </div>
      );

    case "sales-research":
      return (
        <div className={`${surface} w-72 px-3.5 py-3`}>
          <div className="flex items-center justify-between font-mono text-[9px] text-gray-900">
            <span>STAGEHAND → NOTION</span>
            <span className="text-gray-1000">3 ACCOUNTS</span>
          </div>
          <div className="mt-2 space-y-1.5 text-[11px]">
            {[
              ["Acme Corp", "Series B"],
              ["Northstar AI", "Hiring"],
              ["Kite Labs", "Synced"],
            ].map(([account, tag]) => (
              <div
                className="flex items-center justify-between rounded border border-gray-400/50 bg-background-200/50 px-2.5 py-1"
                key={account}
              >
                <span className="font-medium text-gray-1000">{account}</span>
                <span className="font-mono text-[9px] text-gray-900">{tag}</span>
              </div>
            ))}
          </div>
        </div>
      );

    case "belongs-to":
      return (
        <div className={`${surface} w-72 px-3.5 py-3`}>
          <div className="flex items-center justify-between font-mono text-[9px] text-gray-900">
            <span>ESTATE MAP · 14 DOCS</span>
            <span>CITED</span>
          </div>
          <div className="mt-2 space-y-1.5 text-[11px]">
            <div className="flex items-center justify-between rounded border border-gray-400/50 px-2.5 py-1">
              <span className="text-gray-1000">Deed · 412 Oak St</span>
              <span className="font-mono text-[9px] text-gray-900">p. 4</span>
            </div>
            <div className="flex items-center justify-between rounded border border-red-500/50 bg-red-500/8 px-2.5 py-1">
              <span className="font-medium text-red-600 dark:text-red-400">
                Missing beneficiary form
              </span>
              <span className="font-mono text-[9px] text-red-600 dark:text-red-400">GAP</span>
            </div>
          </div>
        </div>
      );

    case "breachwatch":
      return (
        <div className={`${surface} w-72 px-3.5 py-3`}>
          <div className="flex items-center justify-between font-mono text-[9px] text-gray-900">
            <span className="inline-flex items-center gap-1.5 text-gray-1000">
              <span className="size-1.5 rounded-full bg-emerald-500" />
              WEEKLY SCAN
            </span>
            <span>0 EXPOSED</span>
          </div>
          <div className="mt-2.5 flex items-center gap-1.5 font-mono text-[10px]">
            {["Slack", "WhatsApp", "TUI"].map((channel) => (
              <span
                className="flex-1 rounded border border-gray-400/70 bg-background-200/70 py-1 text-center text-gray-1000"
                key={channel}
              >
                {channel}
              </span>
            ))}
          </div>
          <div className="mt-2 font-mono text-[9px] text-gray-900">Next digest · Mon 09:00 UTC</div>
        </div>
      );
  }
}

export function WinnerArtwork({ id }: { id: WinnerArtworkId }) {
  return (
    <div
      aria-hidden="true"
      className="relative flex h-40 w-full items-center justify-center overflow-hidden border-b border-gray-400/60 bg-background-200/70 px-4 sm:h-44"
    >
      <GlyphField
        brightness={0.14}
        className="pointer-events-none absolute inset-0 h-full w-full text-gray-500 opacity-45"
        clearing={{ x: 0.5, y: 0.5, radiusX: 0.34, radiusY: 0.42 }}
        columns={36}
        density={0.22}
        fit="slice"
        rows={14}
        seed={seeds[id]}
      />
      <Vignette id={id} />
    </div>
  );
}
