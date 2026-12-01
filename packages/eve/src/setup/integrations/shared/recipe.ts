import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { appendEnv } from "#setup/append-env.js";
import { select, text } from "#setup/ask.js";
import { writeTextFile } from "#setup/scaffold/files.js";
import { deriveSlackConnectorSlug } from "#setup/scaffold/index.js";

import type { SetupApplyContext, SetupPrepareContext } from "../types.js";

export async function askCredentialMode<
  C extends string = "connect",
  P extends string = "portable",
>(
  context: SetupPrepareContext,
  input: {
    key: string;
    integration: string;
    connectHint: string;
    portableHint: string;
    connectValue?: C;
    portableValue?: P;
    connectId?: string;
    portableId?: string;
    recommended?: C | P;
  },
): Promise<C | P> {
  const connectValue = (input.connectValue ?? "connect") as C;
  const portableValue = (input.portableValue ?? "portable") as P;
  return context.asker.ask(
    select({
      key: input.key,
      message: `How would you like to configure ${input.integration}?`,
      options: [
        {
          id: input.connectId ?? "connect",
          value: connectValue,
          label: "Set up Vercel Connect",
          hint: input.connectHint,
        },
        {
          id: input.portableId ?? "portable",
          value: portableValue,
          label: "Use portable credentials",
          hint: input.portableHint,
        },
      ],
      recommended:
        input.recommended ??
        (context.environment.vercel.kind === "available" ? connectValue : portableValue),
      required: true,
    }),
  );
}

export function requireVercelConnect(context: SetupPrepareContext, integration: string): void {
  if (context.environment.vercel.kind === "unavailable") {
    throw new Error(
      `Vercel Connect requires an authenticated Vercel CLI. Run \`vercel login\`, then retry ${integration} setup.`,
    );
  }
}

export async function askSecret(
  context: SetupPrepareContext,
  input: {
    key: string;
    message: string;
    environment: string;
    introduction?: string;
  },
): Promise<string> {
  if (input.introduction !== undefined) context.presenter.log.info(input.introduction);
  const value = await context.asker.ask(
    text({
      key: input.key,
      message: input.message,
      required: true,
      sensitive: true,
      environment: input.environment,
    }),
  );
  return value.trim();
}

export async function askConnectorSlug(
  context: SetupPrepareContext,
  input: {
    key: string;
    message: string;
    transform?: (slug: string) => string;
    validate?: (value: string) => string | null;
    required?: boolean;
    deriveSlug?: typeof deriveSlackConnectorSlug;
  },
): Promise<string> {
  const derive = input.deriveSlug ?? deriveSlackConnectorSlug;
  const transform = input.transform ?? ((s: string) => s.trim());
  const defaultSlug = transform(await derive(context.appRoot));
  const raw = await context.asker.ask(
    text({
      key: input.key,
      message: input.message,
      recommended: defaultSlug,
      required: input.required,
      validate: input.validate,
    }),
  );
  return transform(raw);
}

export function renderConnectChannel(input: {
  channelName: string;
  channelModule: string;
  credentialsFn: string;
  uid: string;
  extraImports?: string;
  extraFields?: readonly string[];
  appendFields?: readonly string[];
}): string {
  const fields = [
    ...(input.extraFields ?? []),
    `  credentials: ${input.credentialsFn}(${JSON.stringify(input.uid)}),`,
    ...(input.appendFields ?? []),
  ].join("\n");
  const extraImports = input.extraImports ? `, ${input.extraImports}` : "";
  return `import { ${input.credentialsFn} } from "@vercel/connect/eve";
import { ${input.channelName}${extraImports} } from "eve/channels/${input.channelModule}";

export default ${input.channelName}({
${fields}
});
`;
}

export async function readEnvFile(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

export function parseEnvValue(contents: string | undefined, key: string): string | undefined {
  for (const line of contents?.split("\n") ?? []) {
    const trimmed = line.trim();
    if (!trimmed.startsWith(`${key}=`)) continue;
    const raw = trimmed.slice(key.length + 1);
    return raw.length >= 2 && raw.startsWith('"') && raw.endsWith('"') ? raw.slice(1, -1) : raw;
  }
  return undefined;
}

export async function applyChannelScaffold(
  context: SetupApplyContext,
  input: {
    channelFile: string;
    content: string;
    env?: Record<string, string>;
    nextSteps?: readonly string[];
    successMessage?: string;
    writeFile?: typeof writeTextFile;
    writeEnv?: typeof appendEnv;
  },
): Promise<{ facts: []; deploymentRequired: true }> {
  if (input.env !== undefined) {
    await (input.writeEnv ?? appendEnv)(join(context.projectRoot, ".env.local"), input.env);
  }
  await (input.writeFile ?? writeTextFile)(
    join(context.appRoot, input.channelFile),
    input.content,
    {
      force: context.force,
    },
  );
  if (input.successMessage !== undefined) context.presenter.log.success(input.successMessage);
  if (input.nextSteps !== undefined) context.presenter.nextSteps(input.nextSteps);
  return { facts: [], deploymentRequired: true };
}
