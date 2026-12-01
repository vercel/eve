"use client";

import { z } from "zod";
import { serializeAddressVaultPayload } from "@shared/vault/schema";
import { FormField, useVaultForm, VaultForm } from "../form";

const addressFormSchema = z.object({
  city: z.string().trim().min(1, "Enter the city."),
  countryCode: z.string().trim().length(2, "Use a two-letter country code."),
  line1: z.string().trim().min(1, "Enter the street address."),
  line2: z.string().trim(),
  nickname: z.string().trim().min(1, "Enter a name for this address.").max(120),
  postalCode: z.string().trim().min(1, "Enter the postal code."),
  recipientName: z.string().trim().min(1, "Enter the recipient name."),
  region: z.string().trim().min(1, "Enter the state, province, or region."),
});

export function AddressForm({
  initialLabel = "",
  onSaved,
}: {
  readonly initialLabel?: string;
  readonly onSaved: () => void;
}) {
  const form = useVaultForm({
    initial: {
      city: "",
      countryCode: "US",
      line1: "",
      line2: "",
      nickname: initialLabel,
      postalCode: "",
      recipientName: "",
      region: "",
    },
    onSaved,
    schema: addressFormSchema,
    toItem: (address) => ({
      kind: "address",
      label: address.nickname,
      secret: serializeAddressVaultPayload({
        ...address,
        kind: "address",
        version: 1,
      }),
    }),
  });

  return (
    <VaultForm form={form} submitLabel="Save address">
      <div className="grid gap-3 sm:grid-cols-2">
        <FormField
          {...form.field("nickname")}
          id="vault-address-label"
          label="Name"
          placeholder="Home"
        />
        <FormField
          {...form.field("recipientName")}
          autoComplete="name"
          id="vault-address-recipient"
          label="Recipient name"
        />
      </div>
      <FormField
        {...form.field("line1")}
        autoComplete="address-line1"
        id="vault-address-line1"
        label="Address line 1"
      />
      <FormField
        {...form.field("line2")}
        autoComplete="address-line2"
        id="vault-address-line2"
        label="Address line 2 (optional)"
      />
      <div className="grid gap-3 sm:grid-cols-2">
        <FormField
          {...form.field("city")}
          autoComplete="address-level2"
          id="vault-address-city"
          label="City"
        />
        <FormField
          {...form.field("region")}
          autoComplete="address-level1"
          id="vault-address-region"
          label="State / province / region"
        />
      </div>
      <div className="grid grid-cols-[1fr_0.6fr] gap-3">
        <FormField
          {...form.field("postalCode")}
          autoComplete="postal-code"
          id="vault-address-postal"
          label="ZIP / postal code"
        />
        <FormField
          {...form.field("countryCode", (value) => value.toUpperCase())}
          autoComplete="country"
          id="vault-address-country"
          label="Country"
          maxLength={2}
        />
      </div>
    </VaultForm>
  );
}
