import { LogoEveSvg } from "@vercel/geistdocs/assets/logos/logo-eve-svg";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { ImageResponse } from "next/og";
import { resolveLogo } from "../og-logo";
import {
  formatPercent,
  isReferenceHarness,
  modelFamilyLabel,
  modelShortName,
  rankedHarnesses,
} from "./eve-format";
import type { EveModelResults } from "./eve-results";
import type { BenchmarkRow } from "./results";

const evalsOgImageSize = {
  width: 1200,
  height: 628,
};

const fontDirectory = join(process.cwd(), "app/[lang]/og/[...slug]");
const fonts = Promise.all([
  readFile(join(fontDirectory, "geist-sans-regular.ttf")),
  readFile(join(fontDirectory, "geist-sans-semibold.ttf")),
]);

const formatRate = (rate: number | null): string => (rate === null ? "—" : `${Math.round(rate)}%`);

const latestResults = (rows: BenchmarkRow[]): BenchmarkRow[] =>
  [...rows].sort(
    (left, right) =>
      (right.guidedSuccessRate ?? -1) - (left.guidedSuccessRate ?? -1) ||
      (right.baselineSuccessRate ?? -1) - (left.baselineSuccessRate ?? -1) ||
      left.modelDisplayName.localeCompare(right.modelDisplayName),
  );

export const createEvalsOgImage = async (rows: BenchmarkRow[]): Promise<ImageResponse> => {
  const [regularFont, semiboldFont] = await fonts;
  const results = latestResults(rows);

  return new ImageResponse(
    <div
      style={{
        background: "black",
        color: "white",
        display: "flex",
        fontFamily: "Geist",
        height: "100%",
        position: "relative",
        width: "100%",
      }}
    >
      <div
        style={{
          color: "white",
          display: "flex",
          left: 60,
          position: "absolute",
          top: 60,
        }}
      >
        {resolveLogo(<LogoEveSvg height={30} />)}
      </div>

      <div
        style={{
          display: "flex",
          flexDirection: "column",
          fontSize: 76,
          fontWeight: 400,
          left: 60,
          letterSpacing: "-0.06em",
          lineHeight: 0.95,
          position: "absolute",
          top: 241,
        }}
      >
        <div style={{ display: "flex" }}>Agent</div>
        <div style={{ display: "flex" }}>Benchmarks</div>
      </div>

      <div
        style={{
          display: "flex",
          flexDirection: "column",
          left: 600,
          position: "absolute",
          top: 163,
          width: 540,
        }}
      >
        <div
          style={{
            borderBottom: "1px solid #333333",
            color: "#777777",
            display: "flex",
            fontSize: 18,
            fontWeight: 500,
            paddingBottom: 12,
            width: "100%",
          }}
        >
          <div style={{ display: "flex", flex: 1 }}>Model</div>
          <div style={{ display: "flex", justifyContent: "flex-end", width: 84 }}>Base</div>
          <div style={{ display: "flex", justifyContent: "flex-end", width: 104 }}>Guided</div>
        </div>
        {results.map((row) => (
          <div
            key={row.groupId}
            style={{
              alignItems: "center",
              borderBottom: "1px solid #222222",
              display: "flex",
              fontSize: 24,
              height: 52,
              letterSpacing: "-0.025em",
              width: "100%",
            }}
          >
            <div
              style={{
                display: "flex",
                flex: 1,
                overflow: "hidden",
                whiteSpace: "nowrap",
              }}
            >
              {row.modelDisplayName}
            </div>
            <div
              style={{
                color: "#888888",
                display: "flex",
                justifyContent: "flex-end",
                width: 84,
              }}
            >
              {formatRate(row.baselineSuccessRate)}
            </div>
            <div
              style={{
                display: "flex",
                fontWeight: 500,
                justifyContent: "flex-end",
                width: 104,
              }}
            >
              {formatRate(row.guidedSuccessRate)}
            </div>
          </div>
        ))}
      </div>

      <div
        style={{
          background: "linear-gradient(to bottom, transparent 0%, black 100%)",
          bottom: 0,
          display: "flex",
          height: 230,
          position: "absolute",
          right: 0,
          width: 600,
        }}
      />
    </div>,
    {
      ...evalsOgImageSize,
      fonts: [
        {
          name: "Geist",
          data: regularFont,
          weight: 400,
        },
        {
          name: "Geist",
          data: semiboldFont,
          weight: 500,
        },
      ],
    },
  );
};

const benchmarksOgImageSize = {
  width: 2400,
  height: 1260,
};

const PLOT_TICKS = [0, 0.25, 0.5, 0.75, 1] as const;
const CANVAS_PAD_X = 128;
const HARNESS_COL_WIDTH = 340;
const PLOT_TRACK_WIDTH = 1380;
const SCORE_COL_WIDTH = 328;
const PLOT_ROW_HEIGHT = 158;

const clampUnit = (value: number): number => Math.min(1, Math.max(0, value));

export const createBenchmarksOgImage = async (
  models: EveModelResults[],
): Promise<ImageResponse> => {
  const [regularFont, semiboldFont] = await fonts;
  const primaryModel = models.find((entry) => entry.family === "openai") ?? models[0];
  const ranked = primaryModel ? rankedHarnesses(primaryModel) : [];

  return new ImageResponse(
    <div
      style={{
        background: "#000000",
        color: "#ffffff",
        display: "flex",
        flexDirection: "column",
        fontFamily: "Geist",
        height: "100%",
        justifyContent: "space-between",
        padding: `120px ${CANVAS_PAD_X}px`,
        width: "100%",
      }}
    >
      <div
        style={{
          alignItems: "center",
          display: "flex",
          justifyContent: "space-between",
          width: "100%",
        }}
      >
        <div
          style={{
            display: "flex",
            fontSize: 124,
            fontWeight: 400,
            letterSpacing: "-0.05em",
            lineHeight: 1,
          }}
        >
          Benchmarks
        </div>
        <div
          style={{
            color: "#ffffff",
            display: "flex",
          }}
        >
          {resolveLogo(<LogoEveSvg height={68} />)}
        </div>
      </div>

      {primaryModel ? (
        <div
          style={{
            display: "flex",
            flexDirection: "column",
            width: "100%",
          }}
        >
          <div
            style={{
              alignItems: "baseline",
              display: "flex",
              gap: 24,
              marginBottom: 40,
              width: "100%",
            }}
          >
            <div
              style={{
                color: "#888888",
                display: "flex",
                fontSize: 30,
                fontWeight: 500,
                letterSpacing: "0.08em",
                textTransform: "uppercase",
              }}
            >
              {modelFamilyLabel(primaryModel.family)}
            </div>
            <div
              style={{
                color: "#f5f5f5",
                display: "flex",
                fontSize: 44,
                fontWeight: 400,
                letterSpacing: "-0.02em",
              }}
            >
              {modelShortName(primaryModel.model.id)}
            </div>
          </div>

          <div
            style={{
              alignItems: "flex-end",
              borderBottom: "2px solid #333333",
              color: "#888888",
              display: "flex",
              fontSize: 28,
              height: 62,
              paddingBottom: 22,
              width: "100%",
            }}
          >
            <div
              style={{
                display: "flex",
                fontWeight: 500,
                letterSpacing: "0.06em",
                textTransform: "uppercase",
                width: HARNESS_COL_WIDTH,
              }}
            >
              Harness
            </div>
            <div
              style={{
                display: "flex",
                height: 36,
                marginLeft: 48,
                marginRight: 48,
                position: "relative",
                width: PLOT_TRACK_WIDTH,
              }}
            >
              {PLOT_TICKS.map((tick, index) => {
                const x = Math.round(tick * PLOT_TRACK_WIDTH);
                const label = `${Math.round(tick * 100)}%`;
                if (index === 0) {
                  return (
                    <div
                      key={tick}
                      style={{
                        display: "flex",
                        left: 0,
                        position: "absolute",
                        top: 0,
                      }}
                    >
                      {label}
                    </div>
                  );
                }
                if (index === PLOT_TICKS.length - 1) {
                  return (
                    <div
                      key={tick}
                      style={{
                        display: "flex",
                        position: "absolute",
                        right: 0,
                        top: 0,
                      }}
                    >
                      {label}
                    </div>
                  );
                }
                return (
                  <div
                    key={tick}
                    style={{
                      display: "flex",
                      justifyContent: "center",
                      left: x - 44,
                      position: "absolute",
                      top: 0,
                      width: 88,
                    }}
                  >
                    {label}
                  </div>
                );
              })}
            </div>
            <div
              style={{
                display: "flex",
                fontWeight: 500,
                justifyContent: "flex-end",
                letterSpacing: "0.06em",
                textTransform: "uppercase",
                width: SCORE_COL_WIDTH,
              }}
            >
              Resolved
            </div>
          </div>

          <div
            style={{
              borderBottom: "2px solid #2a2a2a",
              display: "flex",
              flexDirection: "column",
              width: "100%",
            }}
          >
            {ranked.map((row, rowIndex) => {
              const isEve = isReferenceHarness(row.harness);
              const lowX = Math.round(clampUnit(row.resolveRate.low) * PLOT_TRACK_WIDTH);
              const highX = Math.round(clampUnit(row.resolveRate.high) * PLOT_TRACK_WIDTH);
              const estX = Math.round(clampUnit(row.resolveRate.estimate) * PLOT_TRACK_WIDTH);
              const whiskerWidth = Math.max(4, highX - lowX);
              const whiskerHeight = isEve ? 6 : 4;
              const dotSize = isEve ? 40 : 30;

              return (
                <div
                  key={row.harness}
                  style={{
                    alignItems: "center",
                    borderTop: rowIndex === 0 ? "none" : "2px solid #1c1c1c",
                    display: "flex",
                    height: PLOT_ROW_HEIGHT,
                    width: "100%",
                  }}
                >
                  <div
                    style={{
                      alignItems: "center",
                      display: "flex",
                      gap: 24,
                      width: HARNESS_COL_WIDTH,
                    }}
                  >
                    <div
                      style={{
                        background: isEve ? "#ffffff" : "#5c5c5c",
                        borderRadius: 999,
                        display: "flex",
                        height: 18,
                        width: 18,
                      }}
                    />
                    <div
                      style={{
                        color: isEve ? "#ffffff" : "#a3a3a3",
                        display: "flex",
                        fontSize: 48,
                        fontWeight: isEve ? 500 : 400,
                        letterSpacing: "-0.02em",
                      }}
                    >
                      {row.harness}
                    </div>
                  </div>

                  <div
                    style={{
                      display: "flex",
                      height: PLOT_ROW_HEIGHT,
                      marginLeft: 48,
                      marginRight: 48,
                      position: "relative",
                      width: PLOT_TRACK_WIDTH,
                    }}
                  >
                    {PLOT_TICKS.map((tick) => {
                      const x = Math.round(tick * PLOT_TRACK_WIDTH);
                      return (
                        <div
                          key={tick}
                          style={{
                            background: "#222222",
                            bottom: 22,
                            display: "flex",
                            left: tick === 1 ? PLOT_TRACK_WIDTH - 2 : x,
                            position: "absolute",
                            top: 22,
                            width: 2,
                          }}
                        />
                      );
                    })}
                    <div
                      style={{
                        background: isEve ? "#ffffff" : "#666666",
                        display: "flex",
                        height: whiskerHeight,
                        left: lowX,
                        position: "absolute",
                        top: Math.round((PLOT_ROW_HEIGHT - whiskerHeight) / 2),
                        width: whiskerWidth,
                      }}
                    />
                    <div
                      style={{
                        background: isEve ? "#ffffff" : "#a3a3a3",
                        border: "6px solid #000000",
                        borderRadius: 999,
                        display: "flex",
                        height: dotSize,
                        left: Math.min(
                          PLOT_TRACK_WIDTH - dotSize,
                          Math.max(0, estX - Math.round(dotSize / 2)),
                        ),
                        position: "absolute",
                        top: Math.round((PLOT_ROW_HEIGHT - dotSize) / 2),
                        width: dotSize,
                      }}
                    />
                  </div>

                  <div
                    style={{
                      alignItems: "baseline",
                      display: "flex",
                      gap: 20,
                      justifyContent: "flex-end",
                      width: SCORE_COL_WIDTH,
                    }}
                  >
                    <div
                      style={{
                        color: isEve ? "#ffffff" : "#c2c2c2",
                        display: "flex",
                        fontSize: 48,
                        fontWeight: isEve ? 500 : 400,
                        letterSpacing: "-0.02em",
                      }}
                    >
                      {formatPercent(row.resolveRate.estimate)}
                    </div>
                    <div
                      style={{
                        color: isEve ? "#8f8f8f" : "#6e6e6e",
                        display: "flex",
                        fontSize: 34,
                        fontWeight: 400,
                      }}
                    >
                      {row.resolved}/{row.attempts}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      ) : null}
    </div>,
    {
      ...benchmarksOgImageSize,
      fonts: [
        {
          name: "Geist",
          data: regularFont,
          weight: 400,
        },
        {
          name: "Geist",
          data: semiboldFont,
          weight: 500,
        },
      ],
    },
  );
};
