import { kernel } from "@agent/subagents/browser-agent/lib/kernel";
import { z } from "zod";
import type { AutofillClaim } from "./service";
import {
  classifyNativeLoginControl,
  frameOriginExpression,
  nativeLoginAutofillTokens,
  nativeLoginControlInspectionExpression,
  nativeLoginFillFunctionDeclaration,
  selectNativeLoginFills,
} from "./login";

const targetListSchema = z.object({
  targetInfos: z.array(
    z.object({
      targetId: z.string(),
      parentId: z.string().optional(),
      parentFrameId: z.string().optional(),
      type: z.string(),
      url: z.string(),
    })
  ),
});
const frameTreeNodeSchema: z.ZodType<{
  childFrames?: z.infer<typeof frameTreeNodeSchema>[];
  frame: {
    id: string;
    url: string;
    urlFragment?: string;
    parentId?: string;
  };
}> = z.object({
  childFrames: z.array(z.lazy(() => frameTreeNodeSchema)).optional(),
  frame: z.object({
    id: z.string(),
    url: z.string(),
    urlFragment: z.string().optional(),
    parentId: z.string().optional(),
  }),
});
const cdpResponseSchema = z.object({
  error: z.object({ message: z.string() }).optional(),
  id: z.number().int().optional(),
  result: z.json().optional(),
});
const evaluatedValueSchema = z.object({
  result: z.object({ value: z.json() }),
});

const controlDescriptorSchema = z.object({
  autocomplete: z.string(),
  focused: z.boolean(),
  index: z.number().int().nonnegative(),
});
const loginControlDescriptorSchema = controlDescriptorSchema.extend({
  formIndex: z.number().int().nonnegative().nullable(),
  label: z.string(),
  name: z.string(),
  type: z.string(),
});
const billingZipStatusSchema = z.enum([
  "absent",
  "filled",
  "missing",
  "ambiguous",
  "changed",
]);
const cardFillStatusSchema = z
  .record(
    z.enum(["number", "expiry", "securityCode"]),
    z.enum(["absent", "empty", "filled"])
  )
  .nullable();

// A payment fill failure whose message describes only checkout state, never
// card values or page content, so callers may show it to the worker.
export class PaymentFillError extends Error {}

const addressTokenToChromiumField = {
  name: "NAME_FULL",
  "street-address": "ADDRESS_HOME_STREET_ADDRESS",
  "address-line1": "ADDRESS_HOME_LINE1",
  "address-line2": "ADDRESS_HOME_LINE2",
  "address-level2": "ADDRESS_HOME_CITY",
  "address-level1": "ADDRESS_HOME_STATE",
  "postal-code": "ADDRESS_HOME_ZIP",
  country: "ADDRESS_HOME_COUNTRY",
} as const;

const contactTokenToChromiumField = {
  name: "NAME_FULL",
  email: "EMAIL_ADDRESS",
  tel: "PHONE_HOME_WHOLE_NUMBER",
  "bday-day": "BIRTHDATE_DAY",
  "bday-month": "BIRTHDATE_MONTH",
  "bday-year": "BIRTHDATE_4_DIGIT_YEAR",
} as const;

export const nativeAutofillTokens = {
  address: Object.keys(addressTokenToChromiumField),
  contact: Object.keys(contactTokenToChromiumField),
  login: nativeLoginAutofillTokens,
  payment: [
    "cc-name",
    "cc-number",
    "cc-exp-month",
    "cc-exp-year",
    "cc-csc",
    "postal-code",
  ],
} as const;

type FormKind = "address" | "contact" | "payment";
type NativeControl = Awaited<ReturnType<typeof inspectControls>>[number];

interface KernelPageOptions {
  readonly browserSessionId: string;
  readonly signal?: AbortSignal;
  readonly pageUrl?: string;
}

interface KernelPage {
  readonly origin: string;
  readonly pageSession: CdpSession;
  readonly sessions: readonly CdpSession[];
  readonly rootFrameId: string;
  readonly frames: readonly {
    readonly id: string;
    readonly url: string;
    readonly session: CdpSession;
  }[];
  readonly frameParents: ReadonlyMap<string, string>;
  readonly frameSessions: ReadonlyMap<string, CdpSession>;
}

export async function currentKernelPageOrigin(options: KernelPageOptions) {
  return withKernelPage(options, async ({ origin }) => origin);
}

export async function fillWithKernelNativeAutofill({
  claims,
  expectedOrigin,
  kind,
  ...options
}: KernelPageOptions & {
  readonly claims: readonly AutofillClaim[];
  readonly expectedOrigin: string;
  readonly kind: FormKind | "login";
}) {
  const payload =
    kind === "login" ? undefined : buildNativeAutofillPayload(kind, claims);

  return withKernelPage(options, async ({ origin, sessions }) => {
    if (origin !== expectedOrigin) {
      throw new Error("The active tab no longer matches the approved origin.");
    }

    if (kind === "login") {
      const filledClaims = await fillNativeLoginControls(
        sessions,
        claims,
        expectedOrigin
      );
      return { filledClaims, origin };
    }

    const controls = await inspectControls(sessions, kind, expectedOrigin);
    if (controls.length === 0) {
      throw new Error("No visible form control is available for autofill.");
    }

    let lastError: unknown;
    /* oxlint-disable eslint/no-await-in-loop -- Autofill tries controls in priority order and stops after the first accepted target. */
    for (const control of controls) {
      try {
        await markNativeAutofilledControls(control);
        if (kind === "payment")
          await fillNativeBillingPostalCode(
            control,
            claims.find(({ token }) => token === "postal-code")?.value,
            expectedOrigin
          );
        await control.world.session.send("Autofill.trigger", {
          fieldId: control.backendNodeId,
          frameId: control.world.frameId,
          ...payload,
        });
      } catch (error) {
        // A payment fill may have written values before its response failed.
        // Reconcile the checkout instead of retrying another control.
        if (kind === "payment") throw error;
        lastError = error;
        continue;
      }
      if (kind === "payment") await confirmNativeCardFill(control);
      return { filledClaims: claims.length, origin };
    }
    /* oxlint-enable eslint/no-await-in-loop */

    throw new Error(
      "Chromium could not autofill any visible control. Focus a field in the intended card or address form and retry.",
      { cause: lastError }
    );
  });
}

async function withControlObject<T>(
  { world, backendNodeId }: NativeControl,
  operation: (objectId: string) => Promise<T>
) {
  const { object } = await world.session.request(
    z.object({ object: z.object({ objectId: z.string() }) }),
    "DOM.resolveNode",
    { backendNodeId, executionContextId: world.executionContextId }
  );
  return world.session.withObject(object.objectId, () =>
    operation(object.objectId)
  );
}

const billingZipFailures: Partial<
  Record<z.infer<typeof billingZipStatusSchema>, string>
> = {
  missing:
    "The checkout requires a billing ZIP that the payment credential has not supplied; do not substitute personal or shipping information.",
  ambiguous:
    "Billing ZIP is ambiguous; supply an explicit postal_code field binding.",
  changed:
    "The checkout changed before billing ZIP filling; inspect it before continuing.",
};

async function fillNativeBillingPostalCode(
  control: NativeControl,
  postalCode: string | undefined,
  expectedOrigin: string
) {
  await withControlObject(control, async (objectId) => {
    const status = await control.world.session.callOn(
      objectId,
      nativeBillingPostalCodeFunction,
      billingZipStatusSchema,
      [postalCode ?? null, expectedOrigin]
    );
    const failure = billingZipFailures[status];
    if (failure) throw new PaymentFillError(failure);
  });
}

const nativeBillingPostalCodeFunction = `function(postalCode, expectedOrigin) {
    if (!this.isConnected || location.origin !== expectedOrigin) return "changed";
    const root = this.form || this.closest("form") || this.ownerDocument;
    const candidates = Array.from(root.querySelectorAll("input")).filter((element) => {
      if (!(element instanceof HTMLInputElement) || element.matches(":disabled") || element.readOnly) return false;
      if (!["text", "tel", "number", "password"].includes(element.type)) return false;
      const style = getComputedStyle(element);
      if (style.display === "none" || style.visibility === "hidden" || element.getClientRects().length === 0) return false;
      const autocomplete = (element.autocomplete || "").toLowerCase().split(/\\s+/);
      if (autocomplete.includes("shipping")) return false;
      const metadata = [element.id, element.name, element.getAttribute("aria-label"), ...Array.from(element.labels || [], (label) => label.textContent)].filter(Boolean).map((value) => value.toLowerCase().replace(/[\\s_-]/g, ""));
      if (metadata.some((value) => /shipping/.test(value))) return false;
      return autocomplete.at(-1) === "postal-code" || metadata.some((value) => /billing.*(?:zip|postal|postcode)|^(?:zip(?:code)?|postal(?:code)?|postcode)$/.test(value));
    });
    if (candidates.length === 0) return "absent";
    if (candidates.length !== 1) return "ambiguous";
    if (!postalCode) return "missing";
    const element = candidates[0];
    element.dataset.vaultSecret = "true";
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
    setter.call(element, postalCode);
    element.dispatchEvent(new Event("input", { bubbles: true }));
    element.dispatchEvent(new Event("change", { bubbles: true }));
    return this.isConnected && element.isConnected && location.origin === expectedOrigin && element.value === postalCode ? "filled" : "changed";
  }`;

// Chromium applies an autofill asynchronously after Autofill.trigger returns.
// Wait briefly for the card form's annotated fields, then report any that
// stayed empty. Unannotated fields cannot be checked and are not required.
async function confirmNativeCardFill(control: NativeControl) {
  // Resolve the actual autofilled input, since input handlers may reorder forms.
  await withControlObject(control, async (objectId) => {
    let status: z.infer<typeof cardFillStatusSchema> | undefined;
    /* oxlint-disable eslint/no-await-in-loop -- Each check waits for Chromium to apply the fill before reading the next status. */
    for (let attempt = 0; attempt < 8; attempt += 1) {
      if (attempt > 0)
        await new Promise((resolve) => {
          setTimeout(resolve, 250);
        });
      status = await control.world.session.callOn(
        objectId,
        nativeCardFillStatusFunction,
        cardFillStatusSchema
      );
      if (status === null)
        throw new PaymentFillError(
          "The autofilled card input disappeared; inspect the existing checkout before continuing."
        );
      if (!Object.values(status).includes("empty")) return;
    }
    /* oxlint-enable eslint/no-await-in-loop */
    const empty = (
      [
        ["number", "card number"],
        ["expiry", "expiration"],
        ["securityCode", "security code"],
      ] as const
    ).flatMap(([field, label]) => (status?.[field] === "empty" ? [label] : []));
    throw new PaymentFillError(
      `Card autofill left required fields empty: ${empty.join(", ")}.`
    );
  });
}

const nativeCardFillStatusFunction = `function() {
    if (!this.isConnected) return null;
    const root = this.form || this.closest("form") || this.ownerDocument;
    const fields = Array.from(root.querySelectorAll("input, select")).flatMap((element) => {
      if (element.matches(":disabled") || ("readOnly" in element && element.readOnly)) return [];
      if (element instanceof HTMLInputElement && ["hidden", "submit", "button", "reset", "file", "image", "checkbox", "radio"].includes(element.type)) return [];
      const style = getComputedStyle(element);
      if (style.display === "none" || style.visibility === "hidden" || element.getClientRects().length === 0) return [];
      const token = (element.autocomplete || "").toLowerCase().split(/\\s+/).filter(Boolean).pop() || "";
      return token.startsWith("cc-") ? [{ token, filled: element.value.trim().length > 0 }] : [];
    });
    const state = (...tokens) => {
      const matches = fields.filter((field) => tokens.includes(field.token));
      if (matches.length === 0) return "absent";
      return matches.some((field) => field.filled) ? "filled" : "empty";
    };
    const parts = [state("cc-exp"), state("cc-exp-month"), state("cc-exp-year")].filter((part) => part !== "absent");
    const expiry = parts.length === 0 ? "absent" : parts.includes("empty") ? "empty" : "filled";
    return { number: state("cc-number"), expiry, securityCode: state("cc-csc") };
  }`;

const paymentFrameOrigins = new Set([
  "https://assets.braintreegateway.com",
  "https://checkout.pci.shopifyinc.com",
  "https://checkout.shopifycs.com",
  "https://checkout.shopify.com",
  "https://www.paypal.com",
  "https://www.sandbox.paypal.com",
  "https://js.stripe.com",
  "https://hooks.stripe.com",
]);

// Link's approved one-time card can be delivered to recognized payment frames.
// Saved vault credentials retain their existing same-origin policy above.
export async function fillKernelPaymentFields({
  expectedOrigin,
  pageUrl,
  fields,
  ...options
}: Omit<KernelPageOptions, "pageUrl"> & {
  readonly expectedOrigin: string;
  readonly pageUrl: string;
  readonly fields: readonly {
    readonly selector: string;
    readonly frameUrl?: string;
    readonly value: string;
    readonly token?: AutofillClaim["token"];
  }[];
}) {
  const page = new URL(pageUrl);
  if (
    page.protocol !== "https:" ||
    page.origin !== expectedOrigin ||
    page.username ||
    page.password
  ) {
    throw new PaymentFillError(
      "Payment field bindings require the approved HTTPS checkout."
    );
  }
  return withKernelPage({ ...options, pageUrl }, async (kernelPage) => {
    const { origin, pageSession, rootFrameId, frames } = kernelPage;
    if (origin !== expectedOrigin)
      throw new PaymentFillError(
        "The checkout no longer matches the approved merchant."
      );
    const topWorld = await pageSession.createWorld(
      rootFrameId,
      "open-instinct-link-checkout"
    );
    const matches = (
      await Promise.all(
        frames.map(async ({ id, url, session }) => {
          if (!(await isFrameVisible(kernelPage, id))) return [];
          const world = await session
            .createWorld(id, "open-instinct-link-fields")
            .catch(() => undefined);
          if (!world) return [];
          const frameOrigin = await world.evaluate(
            frameOriginExpression,
            z.string()
          );
          if (
            frameOrigin !== expectedOrigin &&
            !paymentFrameOrigins.has(frameOrigin)
          )
            return [];
          const bindingMatches = await world.evaluate(
            `(() => {
          const bindings = ${JSON.stringify(fields.map(({ selector, frameUrl }) => ({ selector, frameUrl })))};
          const inputs = Array.from(document.querySelectorAll("input, select"));
          return bindings.flatMap((binding, bindingIndex) => {
            if (binding.frameUrl && binding.frameUrl !== location.href) return [];
            return Array.from(document.querySelectorAll(binding.selector)).flatMap((element) => {
              if (!(element instanceof HTMLInputElement || element instanceof HTMLSelectElement)) return [];
              if (element.disabled || element.readOnly || element.getClientRects().length === 0) return [];
              if (element instanceof HTMLInputElement && !["text", "tel", "number", "password"].includes(element.type)) return [];
              const style = getComputedStyle(element);
              if (style.display === "none" || style.visibility === "hidden") return [];
              return [{ bindingIndex, inputIndex: inputs.indexOf(element) }];
            });
          });
        })()`,
            z.array(
              z.object({
                bindingIndex: z.number().int().nonnegative(),
                inputIndex: z.number().int().nonnegative(),
              })
            )
          );
          return Promise.all(
            bindingMatches.map(async ({ bindingIndex, inputIndex }) => {
              const objectId = await world.findElement(
                "input, select",
                inputIndex
              );
              if (!objectId)
                throw new PaymentFillError("A payment input disappeared.");
              const { node } = await session.request(
                z.object({
                  node: z.object({
                    backendNodeId: z.number().int().positive(),
                  }),
                }),
                "DOM.describeNode",
                { objectId }
              );
              return {
                bindingIndex,
                frameId: id,
                frameOrigin,
                frameUrl: url,
                session,
                objectId,
                backendNodeId: node.backendNodeId,
              };
            })
          );
        })
      )
    ).flat();
    try {
      const bound = fields.map((field, bindingIndex) => {
        const candidates = [
          ...new Map(
            matches
              .filter((match) => match.bindingIndex === bindingIndex)
              .map((match) => [nodeKey(match), match])
          ).values(),
        ];
        const [control] = candidates;
        if (!control || candidates.length !== 1)
          throw new PaymentFillError(
            `Each binding must identify one visible payment input in the approved checkout; binding ${String(bindingIndex + 1)} matched ${String(candidates.length)}.`
          );
        return { control, field };
      });
      if (
        new Set(bound.map(({ control }) => nodeKey(control))).size !==
        bound.length
      ) {
        throw new PaymentFillError(
          "Payment bindings must target distinct inputs."
        );
      }
      /* oxlint-disable eslint/no-await-in-loop -- Payment fields are written once in order; any uncertain field stops the operation. */
      for (const { control, field } of bound) {
        const topUrl = await topWorld.evaluate("location.href", z.string());
        if (topUrl !== pageUrl)
          throw new PaymentFillError(
            "The checkout changed before payment filling."
          );
        if (!(await isFrameVisible(kernelPage, control.frameId))) {
          throw new PaymentFillError(
            "A payment frame became hidden before filling."
          );
        }
        const accepted = await control.session.callOn(
          control.objectId,
          paymentFieldFunction,
          z.boolean(),
          [
            field.value,
            control.frameOrigin,
            control.frameUrl,
            field.selector,
            field.token ?? null,
          ]
        );
        if (!accepted)
          throw new PaymentFillError(
            "A payment field rejected filling; inspect the existing checkout before continuing."
          );
      }
      /* oxlint-enable eslint/no-await-in-loop */
      return { filledClaims: bound.length, origin };
    } finally {
      await Promise.all(
        matches.map(({ objectId, session }) => session.release(objectId))
      );
    }
  });
}

function nodeKey({
  frameId,
  backendNodeId,
}: {
  frameId: string;
  backendNodeId: number;
}) {
  return `${frameId}:${String(backendNodeId)}`;
}

async function isFrameVisible(
  { rootFrameId, frameParents, frameSessions }: KernelPage,
  frameId: string
) {
  const visited = new Set<string>();
  let current = frameId;
  /* oxlint-disable eslint/no-await-in-loop -- Each frame owner must be inspected in its parent document before moving up the ancestry chain. */
  while (current !== rootFrameId) {
    if (visited.has(current)) return false;
    visited.add(current);
    const parent = frameParents.get(current);
    const session = parent ? frameSessions.get(parent) : undefined;
    if (!parent || !session) return false;
    const owner = await session
      .request(
        z.object({ backendNodeId: z.number().int().positive() }),
        "DOM.getFrameOwner",
        { frameId: current }
      )
      .catch(() => undefined);
    const world =
      owner &&
      (await session
        .createWorld(parent, "open-instinct-link-frame-visibility")
        .catch(() => undefined));
    const resolved =
      world &&
      (await session
        .request(
          z.object({ object: z.object({ objectId: z.string() }) }),
          "DOM.resolveNode",
          {
            backendNodeId: owner.backendNodeId,
            executionContextId: world.executionContextId,
          }
        )
        .catch(() => undefined));
    if (!resolved) return false;
    const { objectId } = resolved.object;
    const visible = await session.withObject(objectId, () =>
      session.callOn(
        objectId,
        `function() {
          const style = getComputedStyle(this);
          return this.isConnected && this.getClientRects().length > 0 && style.display !== "none" && style.visibility === "visible";
        }`,
        z.boolean()
      )
    );
    if (!visible) return false;
    current = parent;
  }
  /* oxlint-enable eslint/no-await-in-loop */
  return true;
}

const paymentFieldFunction = `function(value, expectedOrigin, expectedUrl, selector, token) {
  const eligible = (element) => {
    if (!(element instanceof HTMLInputElement || element instanceof HTMLSelectElement) || element.disabled || element.readOnly || element.getClientRects().length === 0) return false;
    if (element instanceof HTMLInputElement && !["text", "tel", "number", "password"].includes(element.type)) return false;
    const style = getComputedStyle(element);
    return style.display !== "none" && style.visibility !== "hidden";
  };
  const valid = () => {
    if (self.origin !== expectedOrigin || location.href !== expectedUrl || !this.isConnected || !eligible(this)) return false;
    const candidates = Array.from(document.querySelectorAll(selector)).filter(eligible);
    return candidates.length === 1 && candidates[0] === this;
  };
  if (!valid()) return false;
  let fillValue = value;
  if (this instanceof HTMLSelectElement) {
    const options = Array.from(this.options).filter((option) => !option.disabled);
    if (!options.some((option) => option.value === value)) {
      const equivalent = token === "cc-exp-month" ? options.filter((option) => /^[0-9]{1,2}$/.test(option.value) && Number(option.value) === Number(value)) : [];
      if (equivalent.length !== 1) return false;
      fillValue = equivalent[0].value;
    }
  }
  this.dataset.vaultSecret = "true";
  this.style.setProperty("-webkit-text-security", "disc", "important");
  this.style.setProperty("color", "transparent", "important");
  this.style.setProperty("text-shadow", "0 0 8px black", "important");
  this.focus();
  if (!valid()) return false;
  const prototype = this instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(prototype, "value").set.call(this, fillValue);
  this.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertReplacementText", data: fillValue }));
  this.dispatchEvent(new Event("change", { bubbles: true }));
  this.blur();
  if (!this.isConnected) return false;
  if (this.value === fillValue) return true;
  return /^[0-9 /-]+$/.test(fillValue) && /^[0-9 /-]+$/.test(this.value) && this.value.replace(/[ /-]/g, "") === fillValue.replace(/[ /-]/g, "");
}`;

async function fillNativeLoginControls(
  sessions: readonly CdpSession[],
  claims: readonly AutofillClaim[],
  expectedOrigin: string
) {
  const controls = await inspectFrames(
    sessions,
    expectedOrigin,
    "open-instinct-login-autofill",
    async (world) =>
      (
        await world.evaluate(
          nativeLoginControlInspectionExpression,
          z.array(loginControlDescriptorSchema)
        )
      ).flatMap((descriptor) => {
        const classified = classifyNativeLoginControl(descriptor);
        return classified ? [{ ...classified, world }] : [];
      })
  );
  const focused = controls.find((control) => control.focused);
  if (!focused) {
    throw new Error(
      "Focus a visible username, email, phone, or current-password field and retry."
    );
  }
  const sameFrame = controls.filter(
    (control) =>
      control.world.frameId === focused.world.frameId &&
      control.world.session === focused.world.session
  );
  const fills = selectNativeLoginFills(sameFrame, claims);
  if (fills.length === 0) {
    throw new Error(
      "The focused login form does not accept a field available in this saved login."
    );
  }

  /* oxlint-disable eslint/no-await-in-loop -- Login fields must be filled in DOM order so page validation sees coherent intermediate state. */
  for (const { control, value } of fills) {
    const { session } = control.world;
    const objectId = await control.world.findElement("input", control.index);
    const accepted =
      objectId &&
      (await session.withObject(objectId, () =>
        session.callOn(
          objectId,
          nativeLoginFillFunctionDeclaration,
          z.boolean(),
          [value, expectedOrigin]
        )
      ));
    if (!accepted) {
      throw new Error(
        "The login form rejected secure credential autofill or is not served from the saved origin."
      );
    }
  }
  /* oxlint-enable eslint/no-await-in-loop */
  return fills.length;
}

export function buildNativeAutofillPayload(
  kind: FormKind,
  claims: readonly Pick<AutofillClaim, "token" | "value">[]
) {
  const values = new Map(claims.map(({ token, value }) => [token, value]));

  if (kind === "payment") {
    const required = (token: string) => {
      const value = values.get(token);
      if (!value)
        throw new Error("The saved payment card is incomplete or invalid.");
      return value;
    };
    return {
      card: {
        cvc: required("cc-csc"),
        expiryMonth: required("cc-exp-month"),
        expiryYear: required("cc-exp-year"),
        name: required("cc-name"),
        number: required("cc-number"),
      },
    };
  }

  const tokenMap =
    kind === "address"
      ? addressTokenToChromiumField
      : contactTokenToChromiumField;
  const fields = Object.entries(tokenMap).flatMap(([token, name]) => {
    const value = values.get(token);
    return value ? [{ name, value }] : [];
  });
  if (fields.length === 0) {
    throw new Error(`The saved ${kind} is incomplete or invalid.`);
  }
  return { address: { fields } };
}

async function inspectControls(
  sessions: readonly CdpSession[],
  kind: FormKind,
  expectedOrigin: string
) {
  const controls = await inspectFrames(
    sessions,
    expectedOrigin,
    "open-instinct-autofill",
    async (world) => {
      const descriptors = await world.evaluate(
        controlInspectionExpression,
        z.array(controlDescriptorSchema)
      );
      const described = await Promise.all(
        descriptors.map(async (descriptor, order) => {
          const objectId = await world.findElement(
            "input, select, textarea",
            descriptor.index
          );
          if (!objectId) return null;
          return world.session.withObject(objectId, async () => {
            const { node } = await world.session.request(
              z.object({
                node: z.object({ backendNodeId: z.number().int().positive() }),
              }),
              "DOM.describeNode",
              { objectId }
            );
            return {
              world,
              backendNodeId: node.backendNodeId,
              focused: descriptor.focused,
              index: descriptor.index,
              order,
              standard: standardAutocomplete(kind, descriptor.autocomplete),
            };
          });
        })
      );
      return described.filter((control) => control !== null);
    }
  );

  return controls.toSorted((left, right) => {
    if (left.focused !== right.focused) return left.focused ? -1 : 1;
    if (left.standard !== right.standard) return left.standard ? -1 : 1;
    return left.order - right.order;
  });
}

async function inspectFrames<T>(
  sessions: readonly CdpSession[],
  expectedOrigin: string,
  worldName: string,
  inspect: (world: FrameWorld) => Promise<T[]>
) {
  const inspected = await Promise.all(
    sessions.map(async (session) => {
      try {
        await session.send("Page.enable");
        const frames = flattenFrames(await session.frameTree());
        return (
          await Promise.all(
            frames.map(async ({ id }) => {
              try {
                const world = await session.createWorld(id, worldName);
                // Chromium's Autofill.trigger writes into whichever frame owns
                // the control, so only controls in documents served from the
                // saved origin are eligible.
                const frameOrigin = await world.evaluate(
                  frameOriginExpression,
                  z.string()
                );
                return frameOrigin === expectedOrigin
                  ? await inspect(world)
                  : [];
              } catch {
                return [];
              }
            })
          )
        ).flat();
      } catch {
        return [];
      }
    })
  );
  return inspected.flat();
}

const controlInspectionExpression = `(() => {
  const elements = Array.from(document.querySelectorAll("input, select, textarea"));
  return elements.flatMap((element, index) => {
    if (element.disabled || ("readOnly" in element && element.readOnly)) return [];
    if (element instanceof HTMLInputElement && ["hidden", "submit", "button", "reset", "file", "image", "checkbox", "radio"].includes(element.type)) return [];
    const style = getComputedStyle(element);
    if (style.display === "none" || style.visibility === "hidden" || element.getClientRects().length === 0) return [];
    return [{ autocomplete: element.autocomplete || "", focused: document.activeElement === element, index }];
  });
})()`;

export function nativeAutofillSecretMarkingExpression(index: number) {
  return `(() => {
    const controls = document.querySelectorAll("input, select, textarea");
    const anchor = controls.item(${String(index)});
    if (!anchor) return 0;
    const root = anchor.form || anchor.closest("form") || document;
    let marked = 0;
    for (const element of root.querySelectorAll("input, select, textarea")) {
      if (element.disabled || ("readOnly" in element && element.readOnly)) continue;
      if (element instanceof HTMLInputElement && ["hidden", "submit", "button", "reset", "file", "image", "checkbox", "radio"].includes(element.type)) continue;
      element.dataset.vaultSecret = "true";
      marked += 1;
    }
    return marked;
  })()`;
}

async function markNativeAutofilledControls({ world, index }: NativeControl) {
  const marked = await world.evaluate(
    nativeAutofillSecretMarkingExpression(index),
    z.number().int().nonnegative()
  );
  if (marked === 0) {
    throw new Error(
      "Vault-filled controls could not be marked for screenshot masking."
    );
  }
}

async function withKernelPage<T>(
  { browserSessionId, signal, pageUrl }: KernelPageOptions,
  operation: (page: KernelPage) => Promise<T>
) {
  const browser = await kernel.browsers.retrieve(
    browserSessionId,
    {},
    { signal }
  );
  const connection = await CdpConnection.connect(browser.cdp_ws_url, signal);

  try {
    const { targetInfos } = targetListSchema.parse(
      await connection.send("Target.getTargets")
    );
    const matchingPages = targetInfos.filter(
      ({ type, url }) =>
        type === "page" &&
        isWebUrl(url) &&
        (pageUrl === undefined || url === pageUrl)
    );
    if (pageUrl !== undefined && matchingPages.length !== 1) {
      throw new Error(
        "The exact checkout page is no longer uniquely available."
      );
    }
    const target = matchingPages.at(-1);
    if (!target) throw new Error("No active browser tab was found.");

    const pageSession = await connection.attach(target.targetId);
    const sessions = [pageSession];
    try {
      await pageSession.send("Page.enable");
      const attachedTargets = new Set([target.targetId]);
      const frames: { id: string; url: string; session: CdpSession }[] = [];
      const frameParents = new Map<string, string>();
      const frameSessions = new Map<string, CdpSession>();
      let rootFrameId = "";
      /* oxlint-disable eslint/no-await-in-loop -- Discover descendant iframe targets through each attached frame tree before operating on the page. */
      for (const session of sessions) {
        const tree = await session.frameTree();
        if (session === pageSession) rootFrameId = tree.frame.id;
        const frameEntries = flattenFrames(tree);
        const rootParent = targetInfos.find(
          ({ targetId }) => targetId === tree.frame.id
        )?.parentFrameId;
        for (const entry of frameEntries) {
          frames.push({ id: entry.id, url: entry.url, session });
          frameSessions.set(entry.id, session);
          const parent =
            entry.parentId ??
            (entry.id === tree.frame.id ? rootParent : undefined);
          if (parent) frameParents.set(entry.id, parent);
        }
        const frameIds = new Set(frameEntries.map(({ id }) => id));
        // Chromium omits out-of-process iframes, such as hosted card fields,
        // from the owning document's frame tree; match them by parent frame.
        for (const iframeTarget of targetInfos.filter(
          ({ targetId, parentId, parentFrameId, type }) =>
            type === "iframe" &&
            (frameIds.has(targetId) ||
              (parentFrameId !== undefined && frameIds.has(parentFrameId)) ||
              (parentId !== undefined && attachedTargets.has(parentId))) &&
            !attachedTargets.has(targetId)
        )) {
          const iframeSession = await connection
            .attach(iframeTarget.targetId)
            .catch(() => undefined);
          if (iframeSession) {
            attachedTargets.add(iframeTarget.targetId);
            sessions.push(iframeSession);
          }
        }
      }
      /* oxlint-enable eslint/no-await-in-loop */

      return await operation({
        origin: new URL(target.url).origin,
        pageSession,
        sessions,
        rootFrameId,
        frames,
        frameParents,
        frameSessions,
      });
    } finally {
      await Promise.all(sessions.map((session) => session.detach()));
    }
  } finally {
    connection.close();
  }
}

class CdpConnection {
  readonly #pending = new Map<
    number,
    (outcome: { error?: Error; result?: unknown }) => void
  >();
  #nextId = 1;

  private constructor(
    private readonly socket: WebSocket,
    signal: AbortSignal | undefined
  ) {
    socket.addEventListener("message", (event) => {
      this.#onMessage(event);
    });
    socket.addEventListener("close", () => {
      const error = new Error("The Kernel CDP connection closed.");
      for (const settle of this.#pending.values()) settle({ error });
      this.#pending.clear();
    });
    signal?.addEventListener(
      "abort",
      () => {
        this.close();
      },
      { once: true }
    );
  }

  static async connect(url: string, signal?: AbortSignal) {
    const socket = new WebSocket(url);
    await new Promise<void>((resolve, reject) => {
      socket.addEventListener("open", () => {
        resolve();
      });
      socket.addEventListener("error", () => {
        reject(new Error("Could not connect to the Kernel browser over CDP."));
      });
      signal?.addEventListener(
        "abort",
        () => {
          socket.close();
          reject(
            signal.reason instanceof Error
              ? signal.reason
              : new Error("The CDP connection was aborted.")
          );
        },
        { once: true }
      );
    });
    return new CdpConnection(socket, signal);
  }

  send(method: string, params?: Record<string, unknown>, sessionId?: string) {
    const id = this.#nextId++;
    return new Promise<unknown>((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.#pending.delete(id);
        reject(new Error(`Chromium did not respond to ${method}.`));
      }, 15_000);
      this.#pending.set(id, ({ error, result }) => {
        clearTimeout(timeout);
        if (error) reject(error);
        else resolve(result);
      });
      this.socket.send(JSON.stringify({ id, method, params, sessionId }));
    });
  }

  async attach(targetId: string) {
    const { sessionId } = z
      .object({ sessionId: z.string() })
      .parse(
        await this.send("Target.attachToTarget", { flatten: true, targetId })
      );
    return new CdpSession(this, sessionId);
  }

  close() {
    this.socket.close();
  }

  #onMessage(event: MessageEvent) {
    let message;
    try {
      message = cdpResponseSchema.safeParse(
        JSON.parse(z.string().parse(event.data))
      );
    } catch {
      return;
    }
    if (!message.success || message.data.id === undefined) return;
    const settle = this.#pending.get(message.data.id);
    if (!settle) return;
    this.#pending.delete(message.data.id);
    settle(
      message.data.error
        ? { error: new Error(message.data.error.message) }
        : { result: message.data.result }
    );
  }
}

class CdpSession {
  constructor(
    private readonly connection: CdpConnection,
    private readonly id: string
  ) {}

  send(method: string, params?: Record<string, unknown>) {
    return this.connection.send(method, params, this.id);
  }

  async request<T extends z.ZodType>(
    schema: T,
    method: string,
    params?: Record<string, unknown>
  ) {
    return schema.parse(await this.send(method, params));
  }

  frameTree() {
    return this.request(
      z.object({ frameTree: frameTreeNodeSchema }),
      "Page.getFrameTree"
    ).then(({ frameTree }) => frameTree);
  }

  async createWorld(frameId: string, worldName: string) {
    const { executionContextId } = await this.request(
      z.object({ executionContextId: z.number() }),
      "Page.createIsolatedWorld",
      { frameId, worldName }
    );
    return new FrameWorld(this, frameId, executionContextId);
  }

  async callOn<T extends z.ZodType>(
    objectId: string,
    functionDeclaration: string,
    schema: T,
    args?: readonly unknown[]
  ) {
    return this.value(schema, "Runtime.callFunctionOn", {
      objectId,
      arguments: args?.map((value) => ({ value })),
      functionDeclaration,
      returnByValue: true,
    });
  }

  async value<T extends z.ZodType>(
    schema: T,
    method: string,
    params: Record<string, unknown>
  ) {
    const { result } = await this.request(evaluatedValueSchema, method, params);
    return schema.parse(result.value);
  }

  async withObject<T>(objectId: string, operation: () => Promise<T>) {
    try {
      return await operation();
    } finally {
      await this.release(objectId);
    }
  }

  release(objectId: string) {
    return this.send("Runtime.releaseObject", { objectId }).catch(
      () => undefined
    );
  }

  detach() {
    return this.connection
      .send("Target.detachFromTarget", { sessionId: this.id })
      .catch(() => undefined);
  }
}

class FrameWorld {
  constructor(
    readonly session: CdpSession,
    readonly frameId: string,
    readonly executionContextId: number
  ) {}

  async evaluate<T extends z.ZodType>(expression: string, schema: T) {
    return this.session.value(schema, "Runtime.evaluate", {
      contextId: this.executionContextId,
      expression,
      returnByValue: true,
    });
  }

  async findElement(selector: string, index: number) {
    const { result } = await this.session.request(
      z.object({ result: z.object({ objectId: z.string().optional() }) }),
      "Runtime.evaluate",
      {
        contextId: this.executionContextId,
        expression: `document.querySelectorAll("${selector}").item(${String(index)})`,
      }
    );
    return result.objectId;
  }
}

function flattenFrames(
  node: z.infer<typeof frameTreeNodeSchema>,
  parentId?: string
): { readonly id: string; readonly url: string; readonly parentId?: string }[] {
  return [
    {
      id: node.frame.id,
      url: `${node.frame.url}${node.frame.urlFragment ?? ""}`,
      parentId: node.frame.parentId ?? parentId,
    },
    ...(node.childFrames ?? []).flatMap((child) =>
      flattenFrames(child, node.frame.id)
    ),
  ];
}

function standardAutocomplete(kind: FormKind, autocomplete: string) {
  const token = autocomplete
    .toLowerCase()
    .split(/\s+/u)
    .findLast((value) => Boolean(value));
  if (!token) return false;
  if (kind === "payment") return token.startsWith("cc-");
  if (kind === "contact") {
    return Object.keys(contactTokenToChromiumField).includes(token);
  }
  return [
    ...Object.keys(addressTokenToChromiumField),
    "address-line3",
    "country-name",
  ].includes(token);
}

function isWebUrl(value: string) {
  try {
    return ["http:", "https:"].includes(new URL(value).protocol);
  } catch {
    return false;
  }
}
