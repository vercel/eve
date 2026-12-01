import { defineTool, type ToolModelOutput, type ToolContext } from "eve/tools";
import { z } from "zod";

import extension from "../extension";
import { withDesktopCall, type DesktopCall } from "./desktop";
import { inlineScreenshot, screenshotModelOutput, screenshotPath } from "./screenshot";

const ref = z
  .string()
  .describe(
    'Qualified element ref from the latest snapshot or find, like "@s8f3k2p9:e12". Refs expire when the UI changes.',
  );

const XY = /^-?\d+,-?\d+$/;

const xy = z
  .string()
  .regex(XY, 'Screen coordinates as "x,y", such as "640,400".')
  .describe('Screen coordinates as "x,y", such as "640,400".');

const point = z
  .string()
  .refine((value) => value.startsWith("@") || XY.test(value), {
    message: 'Expected an element ref like "@s8f3k2p9:e12" or screen coordinates as "x,y".',
  })
  .describe('An element ref like "@s8f3k2p9:e12", or screen coordinates as "x,y".');

const timeoutMs = z
  .number()
  .int()
  .nonnegative()
  .optional()
  .describe(
    "Maximum wait in milliseconds for the ref to resolve and become actionable (default 5000).",
  );

const app = z
  .string()
  .optional()
  .describe(
    "Application name as list_apps prints it, such as gnome-calculator. Not a window title.",
  );

const windowId = z
  .string()
  .optional()
  .describe("Window id from list_windows; use it when an app has several windows.");

const surface = z
  .enum(["window", "focused", "menu", "menubar", "sheet", "popover", "alert"])
  .optional()
  .describe("Surface to read instead of the main window, such as an open menu or dialog.");

type ArgValue = string | number | boolean | undefined | null;

function flag(name: string, value: ArgValue): string[] {
  if (value === undefined || value === null || value === false) return [];
  if (value === true) return [`--${name}`];
  return [`--${name}=${value}`];
}

function kebab(key: string): string {
  return key.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);
}

function kebabFlags(shape: z.ZodRawShape, input: object): string[] {
  const values = input as Readonly<Record<string, ArgValue>>;
  return Object.keys(shape).flatMap((key) => flag(kebab(key), values[key]));
}

function repeated(name: string, values: readonly string[] | undefined): string[] {
  return (values ?? []).map((value) => `--${name}=${value}`);
}

function pointArgs(target: string, refFlag: string | undefined, xyFlag: string): string[] {
  if (target.startsWith("@")) return refFlag ? [`--${refFlag}=${target}`] : [target];
  return [`--${xyFlag}=${target}`];
}

interface ToolSpec<TInput extends z.ZodRawShape = z.ZodRawShape, TOutput = unknown> {
  readonly description: string;
  readonly input: TInput;
  args(input: z.infer<z.ZodObject<TInput>>): readonly string[];
  refine?(input: z.infer<z.ZodObject<TInput>>, ctx: z.RefinementCtx): void;
  output?(
    data: unknown,
    call: DesktopCall,
    input: z.infer<z.ZodObject<TInput>>,
  ): Promise<TOutput> | TOutput;
  toModelOutput?(output: TOutput): ToolModelOutput | Promise<ToolModelOutput>;
}

function command<TInput extends z.ZodRawShape, TOutput = unknown>(
  description: string,
  input: TInput,
  args: (values: z.infer<z.ZodObject<TInput>>) => readonly string[] = (values) =>
    kebabFlags(input, values),
  options: {
    readonly refine?: (input: z.infer<z.ZodObject<TInput>>, ctx: z.RefinementCtx) => void;
    readonly output?: (
      data: unknown,
      call: DesktopCall,
      input: z.infer<z.ZodObject<TInput>>,
    ) => Promise<TOutput> | TOutput;
    readonly toModelOutput?: (output: TOutput) => ToolModelOutput | Promise<ToolModelOutput>;
  } = {},
): ToolSpec<TInput, TOutput> {
  return { description, input, args, ...options };
}

const refInput = { ref, timeoutMs };
const windowInput = { app, windowId };

function refAction(description: string): ToolSpec<typeof refInput> {
  return command(description, refInput, ({ ref, timeoutMs }) => [
    ref,
    ...flag("timeout-ms", timeoutMs),
  ]);
}

function windowAction(description: string): ToolSpec<typeof windowInput> {
  return command(description, windowInput);
}

const TARGET_FLAG = { window: "window", text: "text", element: "element" } as const;

const waitInput = {
  condition: z
    .enum(["window", "text", "element", "menu", "menu_closed", "time"])
    .describe(
      "time needs ms; window, text, and element need target; menu and menu_closed take neither.",
    ),
  target: z
    .string()
    .optional()
    .describe(
      "Required for window (a title or part of one), text (the text), and element (a ref). Not allowed otherwise.",
    ),
  ms: z
    .number()
    .int()
    .positive()
    .max(60_000)
    .optional()
    .describe("Required for time, and only for time: milliseconds to pause."),
  predicate: z
    .enum(["exists", "enabled", "visible", "actionable", "value"])
    .optional()
    .describe("For element: what to wait for (default exists)."),
  value: z.string().optional().describe("For element with predicate value: the expected value."),
  app: z.string().optional().describe("Scope the wait to this app."),
  timeout: z
    .number()
    .int()
    .positive()
    .max(120_000)
    .optional()
    .describe("Timeout for condition waits (default 30000)."),
};

const TOOLS = {
  check: refAction("Set a checkbox or switch to checked (idempotent)."),
  clear: refAction("Clear a text field's value."),
  click: refAction(
    "Click an element through its accessibility press action, without moving the pointer.",
  ),
  clipboard_clear: command("Clear the desktop clipboard.", {}),
  clipboard_get: command("Read the desktop clipboard as text.", {}),
  clipboard_set: command(
    "Write text to the desktop clipboard.",
    { text: z.string() },
    ({ text }) => ["--", text],
  ),
  close_app: command(
    "Quit an application gracefully, or terminate it with force.",
    {
      app: z.string().describe("Application name as list_apps prints it."),
      force: z
        .boolean()
        .optional()
        .describe("Terminate instead of quitting gracefully. Unsaved work is lost."),
    },
    ({ app, force }) => [app, ...flag("force", force)],
  ),
  collapse: refAction("Collapse a disclosure triangle or tree item."),
  double_click: refAction(
    "Physically double-click an element. Requires the extension to run headed.",
  ),
  drag: command(
    "Drag from one element or point to another. Requires the extension to run headed.",
    { from: point, to: point },
    ({ from, to }) => [...pointArgs(from, "from", "from-xy"), ...pointArgs(to, "to", "to-xy")],
  ),
  expand: refAction("Expand a disclosure triangle or tree item."),
  find: command(
    "Find elements by role, name, value, or text without a full snapshot. Returns matches with fresh refs. Use when you know what the element is called.",
    {
      app,
      windowId,
      surface,
      role: z
        .string()
        .optional()
        .describe("Accessibility role: button, textfield, checkbox, menuitem ..."),
      name: z.string().optional().describe("Accessible name or label."),
      value: z.string().optional().describe("Current value."),
      text: z.string().optional().describe("Text in the name, value, title, or description."),
      exact: z.boolean().optional().describe("Require exact (case-insensitive) matches."),
      root: z.string().optional().describe("Search only inside this ref's subtree."),
      first: z.boolean().optional().describe("Return only the first match."),
      limit: z
        .number()
        .int()
        .nonnegative()
        .optional()
        .describe("Return at most N matches (default 50)."),
    },
    ({ app, windowId, surface, role, name, value, text, exact, root, first, limit }) => [
      ...flag("app", app),
      ...flag("window-id", windowId),
      ...flag("surface", surface),
      ...flag("role", role),
      ...flag("name", name),
      ...flag("value", value),
      ...flag("text", text),
      ...flag("exact", exact),
      ...flag("root", root),
      ...(first === true ? ["--first"] : flag("limit", limit)),
    ],
  ),
  focus: refAction("Give an element keyboard focus. Requires the extension to run headed."),
  focus_window: command("Bring a window to the front and confirm it has focus.", {
    windowId,
    app,
    title: z.string().optional().describe("Window title (partial match)."),
  }),
  get: command(
    "Read one property of an element: text (what a person reads), value, title, bounds, role, or states.",
    {
      ref,
      property: z.enum(["text", "value", "title", "bounds", "role", "states"]).default("text"),
    },
    ({ ref, property }) => [ref, ...flag("property", property)],
  ),
  hover: command(
    "Move the pointer over an element or to screen coordinates. Requires the extension to run headed.",
    { target: point },
    ({ target }) => pointArgs(target, undefined, "xy"),
  ),
  is: command(
    "Check one element state: visible, enabled, checked, focused, expanded, or selected.",
    {
      ref,
      property: z
        .enum(["visible", "enabled", "checked", "focused", "expanded", "selected"])
        .default("visible"),
    },
    ({ ref, property }) => [ref, ...flag("property", property)],
  ),
  launch: command(
    "Launch an application on the desktop and wait for its window. Attaches to an already running instance.",
    {
      app: z
        .string()
        .describe("Executable or desktop-entry name, such as gnome-calculator or mousepad."),
      args: z
        .array(z.string())
        .optional()
        .describe("Command-line arguments for the app, in order."),
      activate: z.boolean().default(true).describe("Wait for the app to present a window."),
      timeout: z
        .number()
        .int()
        .positive()
        .optional()
        .describe("Upper bound for the launch in ms (default 30000)."),
    },
    ({ app, args: appArgs, activate, timeout }) => [
      app,
      ...repeated("arg", appArgs),
      ...flag("activate", activate),
      ...flag("timeout", timeout),
    ],
  ),
  list_apps: command(
    "List running GUI applications with the names the other tools accept for app.",
    {
      app: z.string().optional().describe("Filter by name substring."),
    },
  ),
  list_displays: command("List connected displays with bounds and scale factor.", {}),
  list_surfaces: command(
    "List an app's accessibility surfaces: windows, open menus, sheets, and alerts.",
    {
      app: z.string().optional(),
    },
  ),
  list_windows: command(
    "List visible windows with their ids, titles, apps, bounds, and focus state.",
    { app: z.string().optional().describe("Filter by exact app name.") },
  ),
  maximize: windowAction("Maximize an app window."),
  minimize: windowAction("Minimize an app window."),
  mouse_click: command(
    "Click at absolute screen coordinates. Requires the extension to run headed. Prefer click on a ref.",
    {
      xy,
      button: z.enum(["left", "right", "middle"]).default("left"),
      count: z.number().int().positive().max(3).default(1),
    },
  ),
  mouse_move: command(
    "Move the pointer to absolute screen coordinates. Requires the extension to run headed.",
    {
      xy,
    },
  ),
  mouse_wheel: command(
    "Scroll the mouse wheel at screen coordinates. Positive dy scrolls up. Requires the extension to run headed.",
    {
      xy,
      dy: z
        .number()
        .optional()
        .describe("Vertical lines; positive up, negative down (default -3)."),
      dx: z.number().optional().describe("Horizontal lines; positive right."),
    },
    ({ xy, dy, dx }) => {
      const [x, y] = xy.split(",");
      return [...flag("x", x), ...flag("y", y), ...flag("dy", dy), ...flag("dx", dx)];
    },
  ),
  move_window: command("Move an app window to a screen position.", {
    app,
    windowId,
    x: z.number(),
    y: z.number(),
  }),
  press: command(
    "Send a key or key combo, such as return, escape, ctrl+s, or shift+tab, to an app or the focused window.",
    {
      combo: z.string().describe("Key combo: return, escape, ctrl+c, shift+tab ..."),
      app,
      windowId,
    },
    ({ combo, app, windowId }) => [
      ...flag("app", app),
      ...flag("window-id", windowId),
      "--",
      combo,
    ],
  ),
  resize_window: command("Resize an app window in pixels.", {
    app,
    windowId,
    width: z.number().positive(),
    height: z.number().positive(),
  }),
  restore: windowAction("Restore a minimized or maximized app window."),
  right_click: refAction(
    "Open an element's context menu. The result lists the menu in data.surfaces; snapshot that surface next.",
  ),
  screenshot: command(
    "Take a PNG screenshot of one app window (app or windowId) or of the whole screen. A covered window fails with reason covered: focus it first.",
    {
      app,
      windowId,
      screen: z
        .number()
        .int()
        .nonnegative()
        .optional()
        .describe("Display index from list_displays; omit app and windowId to capture it."),
    },
    ({ app, windowId, screen }) => [
      ...flag("app", app),
      ...flag("window-id", windowId),
      ...flag("screen", screen),
      screenshotPath(),
    ],
    { output: inlineScreenshot, toModelOutput: screenshotModelOutput },
  ),
  scroll: command(
    "Scroll a scrollable element. On Linux this sends wheel input and needs the extension to run headed; prefer scroll_to.",
    {
      ref,
      direction: z.enum(["up", "down", "left", "right"]).default("down"),
      amount: z.number().int().positive().default(3).describe("Scroll units."),
      timeoutMs,
    },
    ({ ref, direction, amount, timeoutMs }) => [
      ref,
      ...flag("direction", direction),
      ...flag("amount", amount),
      ...flag("timeout-ms", timeoutMs),
    ],
  ),
  scroll_to: refAction("Scroll an element into view."),
  select: command(
    "Select an option in a list, combo box, or dropdown by its visible text.",
    { ref, value: z.string().describe("The option to select."), timeoutMs },
    ({ ref, value, timeoutMs }) => [...flag("timeout-ms", timeoutMs), ref, "--", value],
  ),
  set_value: command(
    "Replace an element's value directly through its accessibility value, such as a field, slider, or spin button.",
    { ref, value: z.string(), timeoutMs },
    ({ ref, value, timeoutMs }) => [...flag("timeout-ms", timeoutMs), ref, "--", value],
  ),
  snapshot: command(
    "Read an app window's accessibility tree as JSON. Actionable elements carry qualified refs (@<snapshot>:eN) for the other tools. Interactive-only and compact by default.",
    {
      app,
      windowId,
      surface,
      root: z
        .string()
        .optional()
        .describe(
          "Drill into this ref's subtree from an earlier snapshot instead of the whole window.",
        ),
      skeleton: z
        .boolean()
        .optional()
        .describe(
          "Shallow map of a dense app, with children_count on cut branches. Never use on a menu or dialog surface.",
        ),
      interactiveOnly: z.boolean().default(true).describe("Only include elements you can act on."),
      compact: z.boolean().default(true).describe("Collapse single-child unnamed wrappers."),
      maxDepth: z
        .number()
        .int()
        .positive()
        .max(50)
        .optional()
        .describe("Maximum tree depth (default 10)."),
      includeBounds: z.boolean().optional().describe("Include element bounds."),
      timeoutMs: z
        .number()
        .int()
        .positive()
        .optional()
        .describe("Observation deadline (default 3000)."),
    },
  ),
  status: command(
    "Report the desktop adapter's health, platform, and accessibility state. An empty supported_surfaces means the accessibility bus did not answer.",
    {},
  ),
  toggle: refAction(
    "Toggle a checkbox or switch. Not idempotent: prefer check or uncheck when you know the target state.",
  ),
  triple_click: refAction(
    "Physically triple-click an element. Requires the extension to run headed.",
  ),
  type: command(
    "Insert text into a text field or editor.",
    { ref, text: z.string(), timeoutMs },
    ({ ref, text, timeoutMs }) => [...flag("timeout-ms", timeoutMs), ref, "--", text],
  ),
  uncheck: refAction("Set a checkbox or switch to unchecked (idempotent)."),
  wait: command(
    "Wait for a window, text, or element to appear, for a menu to open or close, or for a fixed time. Prefer a condition over a fixed time.",
    waitInput,
    ({ condition, target, ms, predicate, value, app, timeout }) => {
      let mode: string[];
      if (condition === "time") {
        if (ms === undefined) throw new Error("wait with condition time needs ms.");
        mode = [String(ms)];
      } else if (condition === "menu" || condition === "menu_closed") {
        mode = [condition === "menu" ? "--menu" : "--menu-closed"];
      } else {
        if (target === undefined) throw new Error(`wait with condition ${condition} needs target.`);
        mode = flag(TARGET_FLAG[condition], target);
      }
      return [
        ...mode,
        ...flag("predicate", predicate),
        ...flag("value", value),
        ...flag("app", app),
        ...flag("timeout", timeout),
      ];
    },
    {
      refine: (input, ctx) => {
        const needsTarget = input.condition in TARGET_FLAG;
        const needsMs = input.condition === "time";
        if (needsTarget !== (input.target !== undefined)) {
          ctx.addIssue({
            code: "custom",
            path: ["target"],
            message: needsTarget
              ? `condition ${input.condition} needs target.`
              : `condition ${input.condition} takes no target.`,
          });
        }
        if (needsMs !== (input.ms !== undefined)) {
          ctx.addIssue({
            code: "custom",
            path: ["ms"],
            message: needsMs
              ? "condition time needs ms."
              : `condition ${input.condition} takes no ms.`,
          });
        }
        if (
          (input.predicate !== undefined || input.value !== undefined) &&
          input.condition !== "element"
        ) {
          ctx.addIssue({
            code: "custom",
            path: [input.predicate !== undefined ? "predicate" : "value"],
            message: "predicate and value apply only to condition element.",
          });
        }
      },
    },
  ),
};

type ToolName = keyof typeof TOOLS;

const DEFERRED: readonly ToolName[] = [
  "clipboard_clear",
  "clipboard_get",
  "clipboard_set",
  "double_click",
  "drag",
  "focus",
  "hover",
  "list_displays",
  "list_surfaces",
  "maximize",
  "minimize",
  "mouse_click",
  "mouse_move",
  "mouse_wheel",
  "move_window",
  "resize_window",
  "restore",
  "scroll",
  "status",
  "triple_click",
];

const HEADED: readonly ToolName[] = [
  "double_click",
  "drag",
  "focus",
  "hover",
  "mouse_click",
  "mouse_move",
  "mouse_wheel",
  "scroll",
  "triple_click",
];

type SpecOf<Name extends ToolName> = (typeof TOOLS)[Name];
type InputOf<Name extends ToolName> = SpecOf<Name>["input"] extends z.ZodRawShape
  ? z.infer<z.ZodObject<SpecOf<Name>["input"]>>
  : never;
type OutputOf<Name extends ToolName> =
  SpecOf<Name> extends ToolSpec<infer _Input, infer TOutput> ? TOutput : unknown;

/** An eve tool for one agent-desktop command, described by the {@link ToolName} entry it names. */
export function catalogTool<Name extends ToolName>(name: Name) {
  const spec: ToolSpec = TOOLS[name];
  const schema = z.object(spec.input);
  return defineTool<InputOf<Name>, OutputOf<Name>>({
    description: spec.description,
    inputSchema: (spec.refine === undefined ? schema : schema.superRefine(spec.refine)) as never,
    async execute(input: InputOf<Name>, ctx: ToolContext) {
      if (HEADED.includes(name) && !extension.config.headed) {
        throw new Error(
          "This tool sends physical input and needs the extension mounted with headed: true. In headless mode, use the ref tools such as click and scroll_to.",
        );
      }
      const args = [name.replaceAll("_", "-"), ...spec.args(input as never)];
      return await withDesktopCall(ctx, async (call) => {
        const data = await call.run(args);
        return (
          spec.output ? await spec.output(data, call, input as never) : data
        ) as OutputOf<Name>;
      });
    },
    deferred: DEFERRED.includes(name),
    toModelOutput: spec.toModelOutput as never,
  });
}
