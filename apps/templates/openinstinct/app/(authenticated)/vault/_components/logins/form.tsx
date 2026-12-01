"use client";

import { z } from "zod";
import { Field, FieldLabel } from "@web/components/ui/field";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@web/components/ui/select";
import {
  loginIdentifierSchema,
  loginIdentifierTypeSchema,
  loginOriginSchema,
  serializeLoginVaultPayload,
} from "@shared/vault/schema";
import { FormField, useVaultForm, VaultForm } from "../form";

const loginFormSchema = z
  .object({
    identifier: z.string().trim(),
    identifierType: loginIdentifierTypeSchema,
    nickname: z.string().trim().min(1, "Enter a name for this login.").max(120),
    origin: z
      .string()
      .trim()
      .transform(normalizeLoginOrigin)
      .pipe(loginOriginSchema),
    password: z.string().max(20_000),
  })
  .superRefine((form, context) => {
    const identifier = loginIdentifierSchema.safeParse({
      type: form.identifierType,
      value: form.identifier,
    });
    if (!identifier.success) {
      for (const issue of identifier.error.issues) {
        context.addIssue({
          code: "custom",
          message: issue.message,
          path: ["identifier"],
        });
      }
    }
    if (form.identifierType === "username" && !form.password) {
      context.addIssue({
        code: "custom",
        message: "Username logins require a password.",
        path: ["password"],
      });
    }
  });

export function LoginForm({
  initialIdentifierType,
  initialLabel = "",
  initialOrigin = "",
  onSaved,
}: {
  readonly initialIdentifierType?: z.infer<typeof loginIdentifierTypeSchema>;
  readonly initialLabel?: string;
  readonly initialOrigin?: string;
  readonly onSaved: () => void;
}) {
  const form = useVaultForm({
    initial: {
      identifier: "",
      identifierType: initialIdentifierType ?? "email",
      nickname: initialLabel,
      origin: initialOrigin,
      password: "",
    },
    onSaved,
    schema: loginFormSchema,
    toItem: (login) => ({
      kind: "login",
      label: login.nickname,
      secret: serializeLoginVaultPayload({
        authentication: loginAuthentication(login),
        identifier: { type: login.identifierType, value: login.identifier },
        kind: "login",
        origin: login.origin,
        version: 2,
      }),
    }),
  });
  const { identifierType } = form.values;
  const passwordOptional = identifierType !== "username";

  return (
    <VaultForm form={form} submitLabel="Save login">
      {initialLabel ? null : (
        <FormField
          {...form.field("nickname")}
          id="vault-login-label"
          label="Name"
          placeholder="GitHub"
        />
      )}
      <FormField
        {...form.field("origin")}
        autoComplete="url"
        id="vault-login-origin"
        inputMode="url"
        label="Website"
        placeholder="https://www.ubereats.com"
        type="url"
      />
      <div
        className={
          initialIdentifierType
            ? undefined
            : "grid gap-3 sm:grid-cols-[0.8fr_1.4fr]"
        }
      >
        {initialIdentifierType ? null : (
          <Field>
            <FieldLabel htmlFor="vault-login-identifier-type">
              Sign in with
            </FieldLabel>
            <Select
              onValueChange={(value) => {
                if (value) form.field("identifierType").onChange(value);
              }}
              value={identifierType}
            >
              <SelectTrigger
                className="w-full"
                id="vault-login-identifier-type"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="email">Email</SelectItem>
                <SelectItem value="phone">Phone</SelectItem>
                <SelectItem value="username">Username</SelectItem>
              </SelectContent>
            </Select>
          </Field>
        )}
        <FormField
          {...form.field("identifier")}
          autoComplete="username"
          id="vault-login-identifier"
          label={identifierLabel(identifierType)}
          placeholder={identifierPlaceholder(identifierType)}
        />
      </div>
      <FormField
        {...form.field("password")}
        autoComplete="new-password"
        description={
          passwordOptional
            ? "Leave blank if you sign in with a one-time code."
            : undefined
        }
        id="vault-login-password"
        label={passwordOptional ? "Password (optional)" : "Password"}
        type="password"
      />
    </VaultForm>
  );
}

function identifierPlaceholder(
  type: z.infer<typeof loginIdentifierTypeSchema>
) {
  if (type === "email") return "name@example.com";
  if (type === "phone") return "+1 555 555 5555";
  return "username";
}

function identifierLabel(type: z.infer<typeof loginIdentifierTypeSchema>) {
  if (type === "email") return "Email";
  if (type === "phone") return "Phone number";
  return "Username";
}

function loginAuthentication(form: z.output<typeof loginFormSchema>) {
  if (form.password) {
    return { password: form.password, type: "password" as const };
  }
  if (form.identifierType === "email") return { type: "email_otp" as const };
  if (form.identifierType === "phone") return { type: "sms_otp" as const };
  throw new Error("Username logins require a password.");
}

function normalizeLoginOrigin(value: string) {
  const candidate = value.includes("://") ? value : `https://${value}`;
  try {
    return new URL(candidate).origin;
  } catch {
    return value;
  }
}
