"use client";

import { z } from "zod";
import {
  paymentCardBrand,
  paymentCardType,
  serializePaymentCard,
} from "@shared/vault/schema";
import { FormField, useVaultForm, VaultForm } from "../form";

const paymentCardFormSchema = z.object({
  billingPostalCode: z.string().trim().min(1, "Enter the billing postal code."),
  cardNumber: z
    .string()
    .transform((value) => value.replaceAll(/\D/gu, ""))
    .pipe(z.string().regex(/^\d{12,19}$/u, "Enter a valid card number."))
    .refine(passesLuhnCheck, "Check the card number."),
  cardholderName: z.string().trim().min(1, "Enter the name on the card."),
  cvc: z
    .string()
    .transform((value) => value.replaceAll(/\D/gu, ""))
    .pipe(z.string().regex(/^\d{3,4}$/u, "Enter a valid CVC.")),
  expiration: z
    .string()
    .regex(/^(0[1-9]|1[0-2]) \/ \d{2}$/u, "Use MM / YY.")
    .refine(isCurrentExpiration, "Use a current expiration date."),
  nickname: z.string().trim().max(120),
});

export function CardForm({
  initialLabel = "",
  onSaved,
}: {
  readonly initialLabel?: string;
  readonly onSaved: () => void;
}) {
  const form = useVaultForm({
    initial: {
      billingPostalCode: "",
      cardNumber: "",
      cardholderName: "",
      cvc: "",
      expiration: "",
      nickname: initialLabel,
    },
    onSaved,
    schema: paymentCardFormSchema,
    toItem: (card) => {
      const brand = paymentCardBrand(card.cardNumber);
      const lastFour = card.cardNumber.slice(-4);
      return {
        account: `${brand} · •••• ${lastFour}`,
        kind: "payment",
        label: card.nickname || `${brand} ${lastFour}`,
        secret: serializePaymentCard({
          billingPostalCode: card.billingPostalCode,
          cardholderName: card.cardholderName,
          expirationMonth: Number(card.expiration.slice(0, 2)),
          expirationYear: 2000 + Number(card.expiration.slice(5)),
          kind: "payment-card",
          number: card.cardNumber,
          securityCode: card.cvc,
          version: 1,
        }),
      };
    },
  });

  return (
    <VaultForm form={form} submitLabel="Save card">
      <div className="grid gap-3 sm:grid-cols-2">
        <FormField
          {...form.field("cardholderName")}
          autoComplete="cc-name"
          id="vault-payment-cardholder"
          label="Name on card"
          name="cc-name"
        />
        <FormField
          {...form.field("nickname")}
          autoComplete="off"
          id="vault-payment-nickname"
          label="Nickname (optional)"
          name="card-nickname"
          placeholder="Personal"
        />
      </div>

      <FormField
        {...form.field("cardNumber", formatCardNumber)}
        autoComplete="cc-number"
        badge={paymentCardType(form.values.cardNumber)?.niceType}
        id="vault-payment-number"
        inputMode="numeric"
        label="Card number"
        maxLength={23}
        name="cc-number"
        placeholder="1234 5678 9012 3456"
      />

      <div className="grid grid-cols-2 gap-3 sm:grid-cols-[1fr_1fr_1.4fr]">
        <FormField
          {...form.field("expiration", formatExpiration)}
          autoComplete="cc-exp"
          id="vault-payment-expiration"
          inputMode="numeric"
          label="Expiration"
          maxLength={7}
          name="cc-exp"
          placeholder="MM / YY"
        />
        <FormField
          {...form.field("cvc", (value) =>
            value.replaceAll(/\D/gu, "").slice(0, 4)
          )}
          autoComplete="cc-csc"
          id="vault-payment-cvc"
          inputMode="numeric"
          label="CVC"
          maxLength={4}
          name="cc-csc"
          placeholder="123"
        />
        <FormField
          {...form.field("billingPostalCode")}
          autoComplete="postal-code"
          className="col-span-2 sm:col-span-1"
          id="vault-payment-postal-code"
          label="Billing ZIP / postal"
          maxLength={20}
          name="postal-code"
        />
      </div>
    </VaultForm>
  );
}

function formatCardNumber(value: string) {
  const digits = value.replaceAll(/\D/gu, "").slice(0, 19);
  const gaps = new Set(paymentCardType(digits)?.gaps ?? [4, 8, 12]);

  return digits
    .split("")
    .map((digit, index) => (gaps.has(index) ? ` ${digit}` : digit))
    .join("");
}

function formatExpiration(value: string) {
  const digits = value.replaceAll(/\D/gu, "").slice(0, 4);
  return digits.length <= 2
    ? digits
    : `${digits.slice(0, 2)} / ${digits.slice(2)}`;
}

function passesLuhnCheck(number: string) {
  let sum = 0;
  let doubleDigit = false;

  for (const character of number.split("").toReversed()) {
    let digit = Number(character);
    if (doubleDigit) {
      digit *= 2;
      if (digit > 9) digit -= 9;
    }
    sum += digit;
    doubleDigit = !doubleDigit;
  }

  return sum % 10 === 0;
}

function isCurrentExpiration(value: string) {
  const [month, shortYear] = value.split(" / ");
  if (month === undefined || shortYear === undefined) return false;

  const expirationYear = 2000 + Number(shortYear);
  const today = new Date();
  return (
    expirationYear > today.getFullYear() ||
    (expirationYear === today.getFullYear() &&
      Number(month) >= today.getMonth() + 1)
  );
}
