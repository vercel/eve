"use client";

import { z } from "zod";
import { serializeContactVaultPayload } from "@shared/vault/schema";
import { FormField, useVaultForm, VaultForm } from "../form";

const contactFormSchema = z
  .object({
    email: z.string().trim(),
    fullName: z.string().trim(),
    nickname: z
      .string()
      .trim()
      .min(1, "Enter a name for this contact.")
      .max(120),
    phone: z.string().trim(),
  })
  .superRefine((form, context) => {
    if (form.email && !z.email().safeParse(form.email).success) {
      context.addIssue({
        code: "custom",
        message: "Enter a valid email address.",
        path: ["email"],
      });
    }
  })
  .refine((form) => [form.email, form.fullName, form.phone].some(Boolean), {
    message: "Enter at least one contact value.",
    path: ["fullName"],
  });

export function ContactForm({
  initialLabel = "",
  onSaved,
}: {
  readonly initialLabel?: string;
  readonly onSaved: () => void;
}) {
  const form = useVaultForm({
    initial: { email: "", fullName: "", nickname: initialLabel, phone: "" },
    onSaved,
    schema: contactFormSchema,
    toItem: (contact) => ({
      kind: "contact",
      label: contact.nickname,
      secret: serializeContactVaultPayload({
        email: contact.email || undefined,
        fullName: contact.fullName || undefined,
        kind: "contact",
        phone: contact.phone || undefined,
        version: 1,
      }),
    }),
  });

  return (
    <VaultForm form={form} submitLabel="Save contact">
      <FormField
        {...form.field("nickname")}
        id="vault-contact-label"
        label="Name"
        placeholder="Checkout"
      />
      <FormField
        {...form.field("fullName")}
        autoComplete="name"
        id="vault-contact-name"
        label="Full name (optional)"
      />
      <FormField
        {...form.field("email")}
        autoComplete="email"
        id="vault-contact-email"
        label="Email (optional)"
        type="email"
      />
      <FormField
        {...form.field("phone")}
        autoComplete="tel"
        id="vault-contact-phone"
        label="Phone (optional)"
        type="tel"
      />
    </VaultForm>
  );
}
