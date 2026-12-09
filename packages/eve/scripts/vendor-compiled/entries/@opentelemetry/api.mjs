import * as vendored from "@opentelemetry/api";

function isSupportedMajorOneVersion(version) {
  const match = /^1\.(\d+)\.\d+(?:[-+].*)?$/u.exec(version);
  return match !== null && Number(match[1]) >= 3;
}

function findInstalledPackage(startDirectory, fs, path) {
  for (let directory = startDirectory; ; directory = path.dirname(directory)) {
    const packageRoot = path.join(directory, "node_modules", "@opentelemetry", "api");
    if (fs.existsSync(path.join(packageRoot, "package.json"))) {
      return { directory, packageRoot };
    }
    const parent = path.dirname(directory);
    if (parent === directory) return undefined;
  }
}

function readSupportedManifest(packageRoot, fs, path) {
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(packageRoot, "package.json"), "utf8"));
    return manifest !== null &&
      typeof manifest === "object" &&
      manifest.name === "@opentelemetry/api" &&
      typeof manifest.version === "string" &&
      isSupportedMajorOneVersion(manifest.version)
      ? manifest
      : undefined;
  } catch {
    return undefined;
  }
}

const IMPORT_CONDITIONS = new Set(["node", "import", "module-sync", "default"]);

function resolveConditionalTarget(target) {
  if (typeof target === "string") return target;
  if (Array.isArray(target)) {
    for (const entry of target) {
      const resolved = resolveConditionalTarget(entry);
      if (resolved !== undefined) return resolved;
    }
    return undefined;
  }
  if (target === null || typeof target !== "object") return undefined;
  for (const [condition, value] of Object.entries(target)) {
    if (!IMPORT_CONDITIONS.has(condition)) continue;
    const resolved = resolveConditionalTarget(value);
    if (resolved !== undefined) return resolved;
  }
  return undefined;
}

// Since 1.10 the package ships separate ESM and CommonJS builds. Requiring the
// specifier would load the CommonJS copy, whose tracer proxies never receive a
// provider registered through the ESM copy the app's own imports load.
function importEntryRequest(packageRoot, manifest, path) {
  const exportsField = manifest.exports;
  const rootTarget =
    exportsField !== null &&
    typeof exportsField === "object" &&
    !Array.isArray(exportsField) &&
    Object.keys(exportsField).some((key) => key.startsWith("."))
      ? exportsField["."]
      : exportsField;
  const target = resolveConditionalTarget(rootTarget);
  return typeof target === "string" && target.startsWith("./")
    ? path.join(packageRoot, target)
    : "@opentelemetry/api";
}

function isCompatibleApi(candidate) {
  return (
    candidate !== null &&
    typeof candidate === "object" &&
    typeof candidate.context?.active === "function" &&
    typeof candidate.context?.with === "function" &&
    typeof candidate.diag?.error === "function" &&
    typeof candidate.metrics?.getMeter === "function" &&
    typeof candidate.metrics?.getMeterProvider === "function" &&
    typeof candidate.propagation?.extract === "function" &&
    typeof candidate.propagation?.inject === "function" &&
    typeof candidate.trace?.getTracer === "function" &&
    typeof candidate.trace?.getTracerProvider === "function" &&
    typeof candidate.createContextKey === "function" &&
    typeof candidate.createTraceState === "function"
  );
}

function resolveInstalledApi() {
  if (
    typeof process !== "object" ||
    process === null ||
    typeof process.getBuiltinModule !== "function"
  ) {
    return undefined;
  }
  const moduleBuiltin = process.getBuiltinModule("node:module");
  const fsBuiltin = process.getBuiltinModule("node:fs");
  const pathBuiltin = process.getBuiltinModule("node:path");
  const urlBuiltin = process.getBuiltinModule("node:url");
  if (
    typeof moduleBuiltin?.createRequire !== "function" ||
    typeof fsBuiltin?.existsSync !== "function" ||
    typeof fsBuiltin?.readFileSync !== "function" ||
    typeof pathBuiltin?.dirname !== "function" ||
    typeof pathBuiltin?.join !== "function"
  ) {
    return undefined;
  }

  const startDirectories = [];
  const devAppRoot =
    typeof process.env === "object" && process.env !== null
      ? process.env.EVE_DEV_WORKER_APP_ROOT
      : undefined;
  if (typeof devAppRoot === "string" && devAppRoot.length > 0) {
    startDirectories.push(devAppRoot);
  }
  if (
    typeof import.meta.url === "string" &&
    import.meta.url.startsWith("file:") &&
    typeof urlBuiltin?.fileURLToPath === "function"
  ) {
    try {
      startDirectories.push(pathBuiltin.dirname(urlBuiltin.fileURLToPath(import.meta.url)));
    } catch {}
  }
  if (typeof process.cwd === "function") {
    try {
      startDirectories.push(process.cwd());
    } catch {}
  }

  for (const startDirectory of startDirectories) {
    try {
      const installed = findInstalledPackage(startDirectory, fsBuiltin, pathBuiltin);
      if (installed === undefined) continue;
      const manifest = readSupportedManifest(installed.packageRoot, fsBuiltin, pathBuiltin);
      if (manifest === undefined) continue;
      const candidate = moduleBuiltin.createRequire(
        pathBuiltin.join(installed.directory, "package.json"),
      )(importEntryRequest(installed.packageRoot, manifest, pathBuiltin));
      if (isCompatibleApi(candidate)) return candidate;
    } catch {}
  }
  return undefined;
}

const api = resolveInstalledApi() ?? vendored;

export const baggageEntryMetadataFromString =
  api.baggageEntryMetadataFromString ?? vendored.baggageEntryMetadataFromString;
export const createContextKey = api.createContextKey ?? vendored.createContextKey;
export const ROOT_CONTEXT = api.ROOT_CONTEXT ?? vendored.ROOT_CONTEXT;
export const DiagConsoleLogger = api.DiagConsoleLogger ?? vendored.DiagConsoleLogger;
export const DiagLogLevel = api.DiagLogLevel ?? vendored.DiagLogLevel;
export const createNoopMeter = api.createNoopMeter ?? vendored.createNoopMeter;
export const ValueType = api.ValueType ?? vendored.ValueType;
export const defaultTextMapGetter = api.defaultTextMapGetter ?? vendored.defaultTextMapGetter;
export const defaultTextMapSetter = api.defaultTextMapSetter ?? vendored.defaultTextMapSetter;
export const ProxyTracer = api.ProxyTracer ?? vendored.ProxyTracer;
export const ProxyTracerProvider = api.ProxyTracerProvider ?? vendored.ProxyTracerProvider;
export const SamplingDecision = api.SamplingDecision ?? vendored.SamplingDecision;
export const SpanKind = api.SpanKind ?? vendored.SpanKind;
export const SpanStatusCode = api.SpanStatusCode ?? vendored.SpanStatusCode;
export const TraceFlags = api.TraceFlags ?? vendored.TraceFlags;
export const createTraceState = api.createTraceState ?? vendored.createTraceState;
export const isSpanContextValid = api.isSpanContextValid ?? vendored.isSpanContextValid;
export const isValidTraceId = api.isValidTraceId ?? vendored.isValidTraceId;
export const isValidSpanId = api.isValidSpanId ?? vendored.isValidSpanId;
export const INVALID_SPANID = api.INVALID_SPANID ?? vendored.INVALID_SPANID;
export const INVALID_TRACEID = api.INVALID_TRACEID ?? vendored.INVALID_TRACEID;
export const INVALID_SPAN_CONTEXT = api.INVALID_SPAN_CONTEXT ?? vendored.INVALID_SPAN_CONTEXT;
export const context = api.context;
export const diag = api.diag;
export const metrics = api.metrics;
export const propagation = api.propagation;
export const trace = api.trace;

export default {
  context,
  diag,
  metrics,
  propagation,
  trace,
};
