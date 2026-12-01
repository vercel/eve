"use client";

import { type ReactNode, type SubmitEvent, useState } from "react";
import { useRouter } from "next/navigation";
import { z } from "zod";
import { Badge } from "@web/components/ui/badge";
import { Button } from "@web/components/ui/button";
import { DialogFooter } from "@web/components/ui/dialog";
import {
  Field,
  FieldDescription,
  FieldError,
  FieldGroup,
  FieldLabel,
} from "@web/components/ui/field";
import { Input } from "@web/components/ui/input";
import type { vaultCreateItemSchema } from "@shared/vault/schema";
import { api } from "@web/trpc/client";

export function useVaultForm<Values extends Record<string, string>, Output>({
  initial,
  onSaved,
  schema,
  toItem,
}: {
  readonly initial: Values;
  readonly onSaved: () => void;
  readonly schema: z.ZodType<Output, Values>;
  readonly toItem: (data: Output) => z.input<typeof vaultCreateItemSchema>;
}) {
  const router = useRouter();
  const create = api.vault.create.useMutation({
    onSuccess: () => {
      router.refresh();
      onSaved();
    },
  });
  const [attempted, setAttempted] = useState(false);
  const [values, setValues] = useState(initial);
  const result = schema.safeParse(values);
  const errors: Partial<Record<string, string[]>> =
    attempted && !result.success
      ? z.flattenError(result.error).fieldErrors
      : {};

  return {
    field: (
      name: keyof Values & string,
      format = (value: string) => value
    ) => ({
      error: errors[name]?.[0],
      onChange: (value: string) => {
        setValues((current) => ({ ...current, [name]: format(value) }));
      },
      value: values[name],
    }),
    pending: create.isPending,
    submit: (event: SubmitEvent<HTMLFormElement>) => {
      event.preventDefault();
      setAttempted(true);
      if (result.success) create.mutate(toItem(result.data));
    },
    values,
  };
}

export function VaultForm({
  children,
  form,
  submitLabel,
}: {
  readonly children: ReactNode;
  readonly form: {
    readonly pending: boolean;
    readonly submit: (event: SubmitEvent<HTMLFormElement>) => void;
  };
  readonly submitLabel: string;
}) {
  return (
    <form noValidate onSubmit={form.submit}>
      <FieldGroup>{children}</FieldGroup>
      <DialogFooter>
        <Button disabled={form.pending} type="submit">
          {submitLabel}
        </Button>
      </DialogFooter>
    </form>
  );
}

export function FormField({
  badge,
  className,
  description,
  error,
  id,
  label,
  onChange,
  ...inputProps
}: Omit<React.ComponentProps<typeof Input>, "onChange"> & {
  readonly badge?: string;
  readonly description?: string;
  readonly error?: string;
  readonly label: string;
  readonly onChange: (value: string) => void;
}) {
  const labelElement = <FieldLabel htmlFor={id}>{label}</FieldLabel>;

  return (
    <Field className={className} data-invalid={error ? true : undefined}>
      {badge ? (
        <div className="flex items-center justify-between gap-2">
          {labelElement}
          <Badge aria-live="polite" variant="outline">
            {badge}
          </Badge>
        </div>
      ) : (
        labelElement
      )}
      <Input
        {...inputProps}
        aria-invalid={error ? true : undefined}
        id={id}
        onChange={(event) => {
          onChange(event.target.value);
        }}
      />
      {description ? <FieldDescription>{description}</FieldDescription> : null}
      <FieldError errors={error ? [{ message: error }] : undefined} />
    </Field>
  );
}
