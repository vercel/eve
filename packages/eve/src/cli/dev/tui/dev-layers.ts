import { defineTui, type TuiDefinition } from "./core/define-tui.js";

export const localDevLayer: TuiDefinition = /*#__PURE__*/ defineTui({});

export const remoteDevLayer: TuiDefinition = /*#__PURE__*/ defineTui({
  commands: {
    model: undefined,
    login: undefined,
    add: undefined,
    deploy: undefined,
    traces: undefined,
    info: undefined,
  },
});

export function devTuiForTarget(target: "local" | "remote", custom?: TuiDefinition): TuiDefinition {
  const base = target === "remote" ? remoteDevLayer : localDevLayer;
  return custom === undefined ? base : defineTui({ use: [base, custom] });
}
