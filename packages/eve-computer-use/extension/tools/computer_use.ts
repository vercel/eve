import type { SandboxSession } from "eve/sandbox";
import { defineTool } from "eve/tools";
import { never } from "eve/tools/approval";
import { z } from "zod";

import {
  computerUseDesktopSizeCommand,
  computerUseDriverCommand,
  computerUseDriverRequest,
  computerUseFocusCommand,
  computerUseLaunchCommand,
  computerUsePaths,
  computerUseWindowLayoutCommand,
  recordingPath,
  screenshotPath,
} from "../lib/computer-use.ts";
import { ensureComputerUse } from "../lib/computer-use-sandbox.ts";

const SCREEN_WIDTH = 1920;
const SCREEN_HEIGHT = 1080;
const desktopSizes = ["full_hd", "large_16_9", "social_16_9"] as const;
const windowLayouts = ["maximized", "left", "right"] as const;
const instances = z.enum(["primary", "secondary"]);
const coordinate = z.number().int().min(0);
const point = { x: coordinate.max(SCREEN_WIDTH - 1), y: coordinate.max(SCREEN_HEIGHT - 1) };
const screenshotFileName = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]*\.png$/u);
const recordingFileName = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]*\.mp4$/u);
const key = z.string().regex(/^[A-Za-z0-9_.-]+$/u);
const keys = z.array(key).min(1).max(4);
const modifierKeys = keys.optional();
const browserUrl = z
  .string()
  .url()
  .refine(isHttpUrl, { message: "browser URL must use HTTP or HTTPS" });
const button = z.enum(["left", "middle", "wheel", "right", "back", "forward"]).default("left");
const movementStyle = z.enum(["natural", "precision"]).optional();
const precisionMovementStyle = z.literal("precision").optional();
const pointerDurationMs = z
  .number()
  .int()
  .min(0)
  .max(2000)
  .optional()
  .describe("optional cursor travel duration for recorded demos; use about 600ms");
const waitForMs = z.number().int().min(0).max(10_000).optional().default(5_000);
const selection = z.enum(["clipboard", "primary"]);
const scrollAmount = z.number().finite().min(-10_000).max(10_000);
const dragPoint = z.object(point);
const dragPath = z.array(dragPoint).min(2).max(100);
const recordStopAction = z.object({ action: z.literal("record_stop") });
const keypressAction = z.object({ action: z.literal("keypress"), keys });

const pointerClick = { ...point, button, durationMs: pointerDurationMs, movementStyle };
const interactiveClick = {
  ...point,
  button,
  keys: modifierKeys,
  durationMs: pointerDurationMs,
  movementStyle,
};
const pointerMove = { ...point, durationMs: pointerDurationMs, movementStyle };
const interactiveMove = {
  ...point,
  keys: modifierKeys,
  durationMs: pointerDurationMs,
  movementStyle,
};
const drag = {
  path: dragPath,
  movementStyle: precisionMovementStyle,
  durationMs: pointerDurationMs,
};
const interactiveDrag = {
  path: dragPath,
  keys: modifierKeys,
  movementStyle: precisionMovementStyle,
  durationMs: pointerDurationMs,
};

function typeAction(maxLength: number) {
  return z
    .object({
      action: z.literal("type"),
      text: z.string().min(1).max(maxLength),
      typingDelayMs: z.number().int().min(0).max(200).optional(),
      typingStyle: z.literal("natural").optional(),
    })
    .refine((value) => value.typingDelayMs === undefined || value.typingStyle === undefined, {
      message: "type action cannot set both typingDelayMs and typingStyle",
    });
}

const sequenceTypeAction = typeAction(2_000);
const typeActionSchema = typeAction(10_000);

const windowSelectorSchema = z.discriminatedUnion("app", [
  z.object({ app: z.literal("firefox") }),
  z.object({ app: z.literal("xterm"), instance: instances }),
]);
const windowRegionSchema = z
  .object({
    x: z.number().min(0).max(1),
    y: z.number().min(0).max(1),
    width: z.number().positive().max(1),
    height: z.number().positive().max(1),
  })
  .refine((region) => region.x + region.width <= 1 && region.y + region.height <= 1, {
    message: "window region must fit within the desktop",
  });
const arrangeWindowsSchema = z.object({
  action: z.literal("arrange_windows"),
  windows: z
    .array(z.object({ selector: windowSelectorSchema, region: windowRegionSchema }))
    .min(1)
    .max(4),
  waitForMs,
});

const sequenceActionSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("click"), ...pointerClick }),
  z.object({ action: z.literal("double_click"), ...pointerClick }),
  z.object({ action: z.literal("triple_click"), ...pointerClick }),
  z.object({ action: z.literal("drag"), ...drag }),
  keypressAction,
  z.object({ action: z.literal("move"), ...pointerMove }),
  sequenceTypeAction,
  z.object({ action: z.literal("wait"), durationMs: z.number().int().min(100).max(10_000) }),
  arrangeWindowsSchema,
  z.object({ action: z.literal("record_start"), path: recordingFileName }),
  recordStopAction,
]);

const driverResponseSchema = z
  .object({
    backend: z.literal("cua-driver"),
    screenshot: z.string(),
    state: z.string(),
    action: z.unknown().optional(),
    version: z.literal("0.12.5"),
  })
  .passthrough();

const requestSchema = z.union([
  z.union([
    z.object({ action: z.literal("set_desktop_size"), size: z.enum(desktopSizes) }),
    z.object({
      action: z.literal("launch"),
      app: z.literal("xterm"),
      instance: instances.optional().default("primary"),
    }),
    z.object({ action: z.literal("focus"), app: z.literal("firefox") }),
    z.object({
      action: z.literal("focus"),
      app: z.literal("xterm"),
      instance: instances.optional().default("primary"),
    }),
    z.object({
      action: z.literal("arrange_pair"),
      pair: z.enum(["terminal_browser", "terminal_terminal"]),
      waitForMs,
    }),
    arrangeWindowsSchema,
    z.object({
      action: z.literal("window_layout"),
      app: z.literal("desktop"),
      layout: z.enum(windowLayouts),
    }),
    z.object({
      action: z.literal("launch"),
      app: z.literal("firefox"),
      url: browserUrl.optional(),
    }),
  ]),
  z.discriminatedUnion("action", [
    z.object({ action: z.literal("screenshot"), path: screenshotFileName.optional() }),
    z.object({ action: z.literal("click"), ...interactiveClick }),
    z.object({ action: z.literal("double_click"), ...interactiveClick }),
    z.object({ action: z.literal("triple_click"), ...interactiveClick }),
    z.object({ action: z.literal("drag"), ...interactiveDrag }),
    keypressAction,
    z.object({ action: z.literal("move"), ...interactiveMove }),
    z.object({
      action: z.literal("scroll"),
      ...point,
      scroll_x: scrollAmount,
      scroll_y: scrollAmount,
      keys: modifierKeys,
    }),
    typeActionSchema,
    z.object({ action: z.literal("clipboard_read"), selection }),
    z.object({
      action: z.literal("clipboard_write"),
      selection,
      text: z.string().max(10_000),
    }),
    z.object({
      action: z.literal("wait"),
      durationMs: z.number().int().min(100).max(10_000).optional().default(2_000),
    }),
    z.object({ action: z.literal("record_start"), path: recordingFileName.optional() }),
    recordStopAction,
    z.object({
      action: z.literal("sequence"),
      actions: z.array(sequenceActionSchema).min(1).max(30),
    }),
  ]),
]);

type Request = z.infer<typeof requestSchema>;
type Sandbox = Pick<SandboxSession, "resolvePath" | "run">;

/**
 * Lets the agent drive the sandbox's Linux desktop with OpenAI computer-use actions, such as screenshots, clicks, typing, and scrolling, plus app launch, window layout, and screen recording.
 * Each action returns a fresh screenshot path and accessibility grounding, and runs without an approval prompt.
 */
export default defineTool({
  description:
    'Pass the selected action inside request, for example {request:{action:"screenshot"}}. ' +
    "Execute an OpenAI computer-use action against the isolated X11 desktop. Use set_desktop_size before launching managed windows to select full_hd (1920x1080), large_16_9 (1600x900), or social_16_9 (1280x720); smaller desktops make fixed-size UI and terminal text occupy more of the recording. " +
    "Each action runs through Cua Driver and returns a fresh screenshot path plus the foreground application grounding window, pointer position, and bounded accessibility elements with screen coordinates. " +
    "Actions execute without a human approval prompt. " +
    "Use those coordinates for the next action. Use launch with app firefox and an optional HTTP(S) URL for the browser. Use launch with app xterm and instance primary or secondary for up to two managed terminals. Use focus to activate an existing app without changing its geometry. Use arrange_pair for common 50/50 terminal/browser or two-terminal layouts. Use arrange_windows for custom one-to-four-window scenes with proportional regions; it resolves every managed selector before moving any window, rejects overlap and unreadable geometry, waits boundedly for newly opened windows, and verifies the applied scene. Use window_layout with app desktop only for a single active window. Do not launch either application through a shell command. The action shape follows the " +
    "OpenAI computer tool: screenshot, click, double_click, triple_click, drag, keypress, move, scroll, type, clipboard_read, clipboard_write, and wait, plus constrained layout, launch, and recording lifecycle actions. arrange_windows is available inside sequence for a deterministic mid-demo transition after an interaction opens Firefox. Use sequence for a rehearsed recording so up to 30 actions execute in one sandbox round trip with only one final screenshot. " +
    "Pointer movement remains direct when movementStyle is omitted, preserving faithful exploratory and bug-repro interaction. For polished recordings, explicitly use movementStyle natural for confident curved moves/clicks and precision for drags; precision approaches the drag start naturally, pauses briefly around mouse-down, makes one subtle undershoot and exact correction while held, then pauses before mouse-up. Natural duration is distance-based and deliberately brisk; durationMs can override styled moves, clicks, and drags when exact timing matters. Recording actions return the sandbox path of the MP4 file; recordings stop automatically after five minutes. Requests have a two-minute deadline including queue time. Typing is limited to 10000 characters total per request; paced typing additionally allows at most 1000 graphemes and 30000ms of planned delay across the whole sequence. Omit typingStyle and typingDelayMs for longer text. Paced typing timings retain only the final driver result and grapheme count.",
  inputSchema: z.object({ request: requestSchema }),
  approval: never(),
  async execute({ request }, ctx) {
    const sandbox = await ctx.getSandbox();

    if ("keys" in request && request.action !== "keypress" && request.keys?.length) {
      throw new Error("computer-use pointer action modifiers are not supported");
    }
    if (request.action === "sequence") validateSequenceBudget(request.actions);

    await ensureComputerUse(sandbox, ctx.abortSignal);

    const action = resolveAction(sandbox, request);
    const command = desktopCommand(sandbox, action);
    if (command !== undefined) {
      ensureSuccess(request.action, await sandbox.run({ command, signal: ctx.abortSignal }));
    }

    const screenshot = screenshotPath(
      sandbox,
      action.action === "screenshot" ? action.path : undefined,
    );
    const response = await callComputerUseDriver(
      sandbox,
      computerUseDriverRequest(
        command === undefined ? action : { action: "screenshot" },
        screenshot,
      ),
      ctx.abortSignal,
    );
    if (response.screenshot !== screenshot) {
      throw new Error("computer-use driver returned an unexpected screenshot path");
    }

    const detail =
      request.action === "clipboard_read" || request.action === "clipboard_write"
        ? { result: response.action }
        : request.action === "sequence"
          ? { timings: response.action }
          : {};
    return {
      action: request.action,
      backend: response.backend,
      path: artifactPath(action, screenshot),
      screenshot,
      state: response.state,
      version: response.version,
      ...detail,
    };
  },
});

function desktopCommand(
  sandbox: Sandbox,
  action: ReturnType<typeof resolveAction>,
): string | undefined {
  switch (action.action) {
    case "set_desktop_size":
      return computerUseDesktopSizeCommand(sandbox, action.size);
    case "launch":
      return computerUseLaunchCommand(sandbox, action);
    case "focus":
      return computerUseFocusCommand(
        sandbox,
        action.app,
        action.app === "xterm" ? action.instance : undefined,
      );
    case "window_layout":
      return computerUseWindowLayoutCommand(sandbox, action.layout);
    default:
      return undefined;
  }
}

function resolveAction(sandbox: Sandbox, request: Request) {
  switch (request.action) {
    case "scroll":
      return { ...request, scrollX: request.scroll_x, scrollY: request.scroll_y };
    case "record_start":
      return { ...request, path: recordingPath(sandbox, request.path) };
    case "sequence":
      return {
        ...request,
        actions: request.actions.map((nested) =>
          nested.action === "record_start"
            ? { ...nested, path: recordingPath(sandbox, nested.path) }
            : nested,
        ),
      };
    case "arrange_pair":
      return arrangePairAction(request.pair, request.waitForMs);
    default:
      return request;
  }
}

function artifactPath(action: ReturnType<typeof resolveAction>, screenshot: string): string | null {
  switch (action.action) {
    case "screenshot":
      return screenshot;
    case "record_start":
      return action.path;
    case "sequence":
      return action.actions.find((nested) => nested.action === "record_start")?.path ?? null;
    default:
      return null;
  }
}

async function callComputerUseDriver(
  sandbox: Sandbox,
  request: ReturnType<typeof computerUseDriverRequest>,
  abortSignal: AbortSignal | undefined,
): Promise<z.infer<typeof driverResponseSchema>> {
  const result = await sandbox.run({
    command: computerUseDriverCommand(sandbox),
    env: {
      COMPUTER_USE_REQUEST: JSON.stringify(request),
      COMPUTER_USE_SOCKET_PATH: computerUsePaths(sandbox).driverSocket,
    },
    signal: abortSignal,
  });
  ensureSuccess(request.action.action, result);
  try {
    return driverResponseSchema.parse(JSON.parse(result.stdout));
  } catch (error) {
    throw new Error("computer-use driver returned an invalid response", { cause: error });
  }
}

const arrangePairSelectors = {
  terminal_browser: [{ app: "firefox" }, { app: "xterm", instance: "primary" }],
  terminal_terminal: [
    { app: "xterm", instance: "primary" },
    { app: "xterm", instance: "secondary" },
  ],
} as const;

function arrangePairAction(
  pair: "terminal_browser" | "terminal_terminal",
  waitForMs: number,
): z.infer<typeof arrangeWindowsSchema> {
  const [left, right] = arrangePairSelectors[pair];
  return {
    action: "arrange_windows",
    waitForMs,
    windows: [
      { selector: left, region: { x: 0, y: 0, width: 0.5, height: 1 } },
      { selector: right, region: { x: 0.5, y: 0, width: 0.5, height: 1 } },
    ],
  };
}

function validateSequenceBudget(actions: readonly z.infer<typeof sequenceActionSchema>[]): void {
  const textLength = actions.reduce(
    (total, action) => total + (action.action === "type" ? action.text.length : 0),
    0,
  );
  if (textLength > 10_000)
    throw new Error("computer-use sequence may type at most 10000 characters");
  const starts = actions.filter((action) => action.action === "record_start").length;
  const stops = actions.filter((action) => action.action === "record_stop").length;
  if (starts > 1 || stops > 1) throw new Error("computer-use sequence may record at most one take");
  if ((starts === 0) !== (stops === 0)) {
    throw new Error("computer-use recording sequence requires one start and one stop");
  }
  if (
    starts === 1 &&
    (actions[0]?.action !== "record_start" || actions.at(-1)?.action !== "record_stop")
  ) {
    throw new Error("computer-use recording sequence must start first and stop last");
  }
}

function ensureSuccess(action: string, result: { exitCode: number; stderr: string }): void {
  if (result.exitCode !== 0) {
    throw new Error(`computer ${action} failed (exit ${result.exitCode}): ${result.stderr}`);
  }
}

function isHttpUrl(value: string): boolean {
  if (!URL.canParse(value)) return false;
  const protocol = new URL(value).protocol;
  return protocol === "http:" || protocol === "https:";
}
