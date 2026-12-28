import {
  EVE_DIRECT_REPLY_ATTRIBUTE,
  EVE_SESSION_ATTRIBUTE,
  EVE_VERSION_ATTRIBUTE,
} from "#execution/eve-workflow-attributes.js";
import { resolveInstalledPackageInfo } from "#internal/application/package.js";

export async function recordSessionOwnerStep(input: { readonly sessionId: string }): Promise<void> {
  "use step";
  const { setAttributes } = await import("@workflow/core");
  await setAttributes(
    {
      [EVE_SESSION_ATTRIBUTE]: input.sessionId,
      [EVE_DIRECT_REPLY_ATTRIBUTE]: "1",
      [EVE_VERSION_ATTRIBUTE]: resolveInstalledPackageInfo().version,
    },
    { allowReservedAttributes: true },
  );
}
