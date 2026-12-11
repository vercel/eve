"use client";

import { cn } from "@vercel/geistdocs/utils";
import { Maximize2, X } from "lucide-react";
import { type JSX, type PointerEvent, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  type ArchitectureDiagramConfig,
  type ArchitectureEdge,
  type ArchitectureLegendItem,
  type ArchitectureZone,
  selfHostedArchitecture,
  vercelCloudArchitecture,
} from "@/lib/geistdocs/software-factory-diagrams";

const FOCUS_RING =
  "focus-visible:outline-2 focus-visible:outline-blue-700 focus-visible:outline-offset-2";

const TONE_COLOR: Record<Exclude<ArchitectureLegendItem["tone"], "stack"> | "default", string> = {
  default: "var(--ds-gray-700)",
  accent: "var(--ds-blue-700)",
  sandbox: "var(--ds-amber-700)",
  done: "var(--ds-green-700)",
  hitl: "var(--ds-purple-700)",
  pg: "var(--ds-teal-700)",
};

const ZONE_STYLE: Record<
  ArchitectureZone["tone"],
  { fill: string; fillOpacity: number; stroke: string; labelFill: string; dash: string }
> = {
  outer: {
    fill: "var(--ds-background-200)",
    fillOpacity: 0.6,
    stroke: "var(--ds-gray-alpha-500)",
    labelFill: "var(--ds-gray-900)",
    dash: "4 3",
  },
  compute: {
    fill: "var(--ds-background-200)",
    fillOpacity: 0.85,
    stroke: "var(--ds-gray-alpha-500)",
    labelFill: "var(--ds-gray-900)",
    dash: "4 3",
  },
  workflows: {
    fill: "var(--ds-blue-100)",
    fillOpacity: 0.55,
    stroke: "var(--ds-blue-400)",
    labelFill: "var(--ds-blue-900)",
    dash: "4 3",
  },
  sandbox: {
    fill: "var(--ds-amber-100)",
    fillOpacity: 0.55,
    stroke: "var(--ds-amber-400)",
    labelFill: "var(--ds-amber-900)",
    dash: "4 3",
  },
  pg: {
    fill: "var(--ds-teal-100)",
    fillOpacity: 0.55,
    stroke: "var(--ds-teal-400)",
    labelFill: "var(--ds-teal-900)",
    dash: "4 3",
  },
  hitl: {
    fill: "var(--ds-purple-100)",
    fillOpacity: 0.45,
    stroke: "var(--ds-purple-400)",
    labelFill: "var(--ds-purple-900)",
    dash: "4 3",
  },
  done: {
    fill: "var(--ds-green-100)",
    fillOpacity: 0.48,
    stroke: "var(--ds-green-400)",
    labelFill: "var(--ds-green-900)",
    dash: "4 3",
  },
  diy: {
    fill: "var(--ds-background-200)",
    fillOpacity: 0.75,
    stroke: "var(--ds-gray-alpha-500)",
    labelFill: "var(--ds-gray-900)",
    dash: "2 3",
  },
};

function edgeStroke(edge: ArchitectureEdge): string {
  return TONE_COLOR[edge.tone];
}

function DiagramSvg({
  config,
  selectedId,
  onSelect,
  idSalt,
}: {
  config: ArchitectureDiagramConfig;
  selectedId: string;
  onSelect: (id: string) => void;
  idSalt: string;
}): JSX.Element {
  const prefix = `${config.idPrefix}-${idSalt}`;

  return (
    <svg
      aria-label={config.ariaLabel}
      className="block h-auto w-full select-none font-mono"
      viewBox={config.viewBox}
    >
      <defs>
        {(["default", "accent", "done", "hitl", "pg", "sandbox"] as const).map((tone) => (
          <marker
            key={tone}
            id={`${prefix}-arrow-${tone}`}
            markerHeight="6"
            markerWidth="6"
            orient="auto-start-reverse"
            refX="9"
            refY="5"
            viewBox="0 0 10 10"
          >
            <path d="M 0 1 L 10 5 L 0 9 z" fill={TONE_COLOR[tone]} />
          </marker>
        ))}
      </defs>

      {config.zones.map((zone) => {
        const style = ZONE_STYLE[zone.tone];
        return (
          <g key={`${zone.label}-${zone.x}-${zone.y}`}>
            <rect
              fill={style.fill}
              fillOpacity={style.fillOpacity}
              height={zone.h}
              rx={4}
              stroke={style.stroke}
              strokeDasharray={style.dash}
              strokeWidth={1}
              width={zone.w}
              x={zone.x}
              y={zone.y}
            />
            <text
              fill={style.labelFill}
              fontSize={10}
              fontWeight={600}
              letterSpacing="0.06em"
              style={{ textTransform: "uppercase" }}
              x={zone.x + 12}
              y={zone.y + 18}
            >
              {zone.label}
            </text>
          </g>
        );
      })}

      {config.edges.map((edge, idx) => {
        const markerUrl = `url(#${prefix}-arrow-${edge.tone})`;
        return (
          <path
            key={`${edge.path}-${idx}`}
            d={edge.path}
            fill="none"
            markerEnd={markerUrl}
            markerStart={edge.both ? markerUrl : undefined}
            stroke={edgeStroke(edge)}
            strokeDasharray={edge.dashed ? "4 3" : undefined}
            strokeWidth={1.6}
          />
        );
      })}

      {config.nodes.map((node) => {
        const isSelected = node.id === selectedId;
        const boxStroke = isSelected ? "var(--ds-blue-700)" : "var(--ds-gray-alpha-500)";
        const boxFill = isSelected ? "var(--ds-blue-100)" : "var(--ds-background-100)";

        return (
          <g
            key={node.id}
            aria-label={`${node.title} — ${node.sub}`}
            aria-pressed={isSelected}
            className="group cursor-pointer outline-none"
            onClick={() => onSelect(node.id)}
            onKeyDown={(event) => {
              if (event.key === "Enter" || event.key === " ") {
                event.preventDefault();
                onSelect(node.id);
              }
            }}
            role="button"
            tabIndex={0}
          >
            {node.stacked ? (
              <>
                <rect
                  fill="var(--ds-background-200)"
                  height={node.h}
                  rx={4}
                  stroke="var(--ds-gray-alpha-500)"
                  strokeWidth={1}
                  width={node.w}
                  x={node.x + 8}
                  y={node.y + 8}
                />
                <rect
                  fill="var(--ds-background-200)"
                  height={node.h}
                  rx={4}
                  stroke="var(--ds-gray-alpha-500)"
                  strokeWidth={1}
                  width={node.w}
                  x={node.x + 4}
                  y={node.y + 4}
                />
              </>
            ) : null}
            <rect
              className="pointer-events-none opacity-0 group-focus-visible:opacity-100"
              fill="none"
              height={node.h + 6}
              rx={7}
              stroke="var(--ds-blue-700)"
              strokeWidth={2}
              width={node.w + 6}
              x={node.x - 3}
              y={node.y - 3}
            />
            <rect
              fill={boxFill}
              height={node.h}
              rx={4}
              stroke={boxStroke}
              strokeWidth={isSelected ? 2 : 1.4}
              width={node.w}
              x={node.x}
              y={node.y}
            />
            <text
              fill="var(--ds-gray-1000)"
              fontSize={13}
              fontWeight={600}
              x={node.x + 13}
              y={node.y + 24}
            >
              {node.title}
            </text>
            <text fill="var(--ds-gray-900)" fontSize={11} x={node.x + 13} y={node.y + 42}>
              {node.sub}
            </text>
            <text fill="var(--ds-gray-700)" fontSize={10.5} x={node.x + 13} y={node.y + 58}>
              {node.badge}
            </text>
          </g>
        );
      })}

      {config.edges.map((edge, idx) => {
        if (!edge.label) return null;
        if (edge.hitlLabel) {
          const pillW = Math.ceil(edge.label.length * 6.5) + 18;
          return (
            <g key={`lbl-${idx}`}>
              <rect
                fill="var(--ds-purple-100)"
                height={18}
                rx={3}
                stroke="var(--ds-purple-400)"
                strokeWidth={1}
                width={pillW}
                x={edge.lx - pillW / 2}
                y={edge.ly - 12}
              />
              <text
                fill="var(--ds-purple-900)"
                fontSize={9.5}
                fontWeight={600}
                letterSpacing="0.04em"
                textAnchor="middle"
                x={edge.lx}
                y={edge.ly}
              >
                {edge.label}
              </text>
            </g>
          );
        }
        return (
          <text
            key={`lbl-${idx}`}
            fill={edge.tone === "hitl" ? "var(--ds-purple-900)" : "var(--ds-gray-900)"}
            fontSize={11.5}
            paintOrder="stroke"
            stroke="var(--ds-background-100)"
            strokeLinejoin="round"
            strokeWidth={4}
            textAnchor="middle"
            x={edge.lx}
            y={edge.ly}
          >
            {edge.label}
          </text>
        );
      })}
    </svg>
  );
}

function LegendItems({ items }: { items: readonly ArchitectureLegendItem[] }): JSX.Element {
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-[11px] text-gray-900">
      {items.map((item) => (
        <span key={item.label} className="inline-flex items-center gap-1.5">
          {item.tone === "stack" ? (
            <span
              aria-hidden
              className="inline-block size-2.5 rounded-[1px] border border-gray-alpha-500 bg-background-100 shadow-[2px_2px_0_var(--ds-gray-alpha-500)]"
            />
          ) : (
            <span
              aria-hidden
              className={cn(
                "inline-block w-3.5 border-t-2",
                item.dashed ? "border-dashed" : "border-solid",
              )}
              style={{ borderColor: TONE_COLOR[item.tone] }}
            />
          )}
          <span>{item.label}</span>
        </span>
      ))}
    </div>
  );
}

function PannableStage({
  ariaLabel,
  pannable,
  minWidthPx,
  className,
  children,
}: {
  ariaLabel: string;
  pannable: boolean;
  minWidthPx?: number;
  className?: string;
  children: JSX.Element;
}): JSX.Element {
  const containerRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    scrollLeft: number;
    scrollTop: number;
    moved: boolean;
  } | null>(null);
  const suppressClickRef = useRef(false);
  const [dragging, setDragging] = useState(false);

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (!pannable || event.button !== 0) return;
    const el = containerRef.current;
    if (!el) return;
    dragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      scrollLeft: el.scrollLeft,
      scrollTop: el.scrollTop,
      moved: false,
    };
  };

  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    const el = containerRef.current;
    if (!drag || !el || drag.pointerId !== event.pointerId) return;
    const dx = event.clientX - drag.startX;
    const dy = event.clientY - drag.startY;
    if (!drag.moved && Math.hypot(dx, dy) > 5) {
      drag.moved = true;
      setDragging(true);
      el.setPointerCapture(event.pointerId);
    }
    if (drag.moved) {
      el.scrollLeft = drag.scrollLeft - dx;
      el.scrollTop = drag.scrollTop - dy;
    }
  };

  const endDrag = (event: PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    if (drag.moved) {
      suppressClickRef.current = true;
      containerRef.current?.releasePointerCapture(event.pointerId);
      setTimeout(() => {
        suppressClickRef.current = false;
      }, 0);
    }
    dragRef.current = null;
    setDragging(false);
  };

  return (
    <div
      ref={containerRef}
      aria-label={ariaLabel}
      className={cn(
        "w-0 min-w-full overflow-auto bg-background-100 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden",
        pannable && (dragging ? "cursor-grabbing" : "cursor-grab"),
        className,
      )}
      onClickCapture={(event) => {
        if (suppressClickRef.current) {
          event.preventDefault();
          event.stopPropagation();
        }
      }}
      onPointerCancel={endDrag}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={endDrag}
      role="region"
      tabIndex={0}
    >
      <div style={minWidthPx ? { minWidth: `${minWidthPx}px` } : undefined}>{children}</div>
    </div>
  );
}

const FOCUSABLE_SELECTOR =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

function InteractiveDiagramCard({ config }: { config: ArchitectureDiagramConfig }): JSX.Element {
  const [selectedId, setSelectedId] = useState(config.defaultSelected);
  const [expanded, setExpanded] = useState(false);
  const [zoomed, setZoomed] = useState(false);
  const expandButtonRef = useRef<HTMLButtonElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const wasExpandedRef = useRef(false);

  useEffect(() => {
    if (!expanded) {
      if (wasExpandedRef.current) {
        wasExpandedRef.current = false;
        expandButtonRef.current?.focus();
      }
      return;
    }

    wasExpandedRef.current = true;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    closeButtonRef.current?.focus();

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        setExpanded(false);
        return;
      }

      if (event.key !== "Tab") return;
      const dialog = dialogRef.current;
      if (!dialog) return;

      const focusables = Array.from(dialog.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR));
      if (focusables.length === 0) {
        event.preventDefault();
        dialog.focus();
        return;
      }

      const first = focusables[0]!;
      const last = focusables[focusables.length - 1]!;
      const active = document.activeElement as HTMLElement | null;

      if (event.shiftKey) {
        if (!active || !dialog.contains(active) || active === first) {
          event.preventDefault();
          last.focus();
        }
      } else if (!active || !dialog.contains(active) || active === last) {
        event.preventDefault();
        first.focus();
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => {
      document.body.style.overflow = prevOverflow;
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [expanded]);

  const selected = config.nodes.find((node) => node.id === selectedId) ?? config.nodes[0]!;
  const viewBoxWidth = Number(config.viewBox.split(" ")[2] ?? 1396);
  const zoomedWidth = Math.round(viewBoxWidth * 0.92);

  const renderInspector = (live: boolean) => (
    <div
      aria-live={live ? "polite" : undefined}
      className="flex flex-wrap items-baseline justify-between gap-x-5 gap-y-1.5 border-t border-gray-alpha-400 bg-background-200 px-4 py-3"
    >
      <div className="min-w-0 max-w-2xl">
        <div className="font-mono text-[12.5px] font-semibold text-gray-1000">
          {selected.title} · {selected.sub}
        </div>
        <p className="mt-1 mb-0 text-[12.5px] leading-relaxed text-gray-900">{selected.summary}</p>
      </div>
      <div className="font-mono text-[11px] text-gray-700">{selected.meta}</div>
    </div>
  );

  const modal =
    expanded && typeof document !== "undefined"
      ? createPortal(
          <div
            ref={dialogRef}
            aria-label={config.ariaLabel}
            aria-modal="true"
            className="not-prose fixed inset-0 z-[9999] flex items-center justify-center bg-black/65 p-3 backdrop-blur-[2px] sm:p-6"
            onClick={() => setExpanded(false)}
            role="dialog"
            tabIndex={-1}
          >
            <div
              className="flex max-h-[92vh] w-full max-w-[1440px] flex-col overflow-hidden rounded-xl border border-gray-alpha-500 bg-background-100 shadow-2xl"
              onClick={(event) => event.stopPropagation()}
            >
              <div className="flex flex-wrap items-center justify-between gap-3 border-b border-gray-alpha-400 bg-background-200 px-4 py-2.5">
                <LegendItems items={config.legend} />
                <button
                  ref={closeButtonRef}
                  aria-label="Close expanded diagram"
                  className={cn(
                    "inline-flex shrink-0 items-center gap-1.5 rounded-md border border-gray-alpha-400 bg-background-100 px-2.5 py-1 font-mono text-[11px] text-gray-1000 hover:bg-gray-100",
                    FOCUS_RING,
                  )}
                  onClick={() => setExpanded(false)}
                  type="button"
                >
                  <X aria-hidden className="size-3.5" />
                  <span>Close</span>
                </button>
              </div>
              <PannableStage
                ariaLabel={config.ariaLabel}
                className="flex-1 p-4 sm:p-6"
                minWidthPx={Math.min(1280, viewBoxWidth)}
                pannable={true}
              >
                <DiagramSvg
                  config={config}
                  idSalt="modal"
                  onSelect={setSelectedId}
                  selectedId={selected.id}
                />
              </PannableStage>
              {renderInspector(true)}
            </div>
          </div>,
          document.body,
        )
      : null;

  return (
    <>
      <figure
        aria-hidden={expanded || undefined}
        aria-label={config.ariaLabel}
        className="not-prose my-6 w-full max-w-full min-w-0 overflow-hidden rounded-xl border border-gray-alpha-400 bg-background-100 xl:-mx-10 xl:w-[calc(100%+5rem)] xl:max-w-none"
      >
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-gray-alpha-400 bg-background-200 px-4 py-2.5">
          <LegendItems items={config.legend} />
          <div className="inline-flex items-center gap-1.5">
            {zoomed ? (
              <span className="hidden font-mono text-[10.5px] text-gray-700 sm:inline">
                Drag to pan
              </span>
            ) : null}
            <button
              aria-pressed={zoomed}
              className={cn(
                "inline-flex items-center rounded-md border border-gray-alpha-400 bg-background-100 px-2 py-1 font-mono text-[11px] text-gray-900 transition-colors hover:bg-gray-100 hover:text-gray-1000",
                zoomed &&
                  "border-gray-1000 bg-gray-1000 text-background-100 hover:bg-gray-1000 hover:text-background-100",
                FOCUS_RING,
              )}
              onClick={() => setZoomed((value) => !value)}
              type="button"
            >
              {zoomed ? "Fit width" : "Zoom"}
            </button>
            <button
              ref={expandButtonRef}
              aria-label="Expand diagram"
              className={cn(
                "inline-flex items-center gap-1.5 rounded-md border border-gray-alpha-400 bg-background-100 px-2 py-1 font-mono text-[11px] text-gray-900 transition-colors hover:bg-gray-100 hover:text-gray-1000",
                FOCUS_RING,
              )}
              onClick={() => setExpanded(true)}
              type="button"
            >
              <Maximize2 aria-hidden className="size-3" />
              <span>Expand</span>
            </button>
          </div>
        </div>
        <PannableStage
          ariaLabel={config.ariaLabel}
          className="px-3 py-3 sm:px-4 sm:py-4"
          minWidthPx={zoomed ? zoomedWidth : undefined}
          pannable={zoomed}
        >
          <DiagramSvg
            config={config}
            idSalt="inline"
            onSelect={setSelectedId}
            selectedId={selected.id}
          />
        </PannableStage>
        {renderInspector(!expanded)}
      </figure>
      {modal}
    </>
  );
}

export function VercelCloudArchitectureDiagram(): JSX.Element {
  return <InteractiveDiagramCard config={vercelCloudArchitecture} />;
}

export function SelfHostedArchitectureDiagram(): JSX.Element {
  return <InteractiveDiagramCard config={selfHostedArchitecture} />;
}
