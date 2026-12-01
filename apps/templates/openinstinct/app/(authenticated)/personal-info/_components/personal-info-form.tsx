"use client";

import { type SubmitEvent, useState } from "react";
import { z } from "zod";
import { Alert, AlertDescription, AlertTitle } from "@web/components/ui/alert";
import { Button } from "@web/components/ui/button";
import { Input } from "@web/components/ui/input";
import { Label } from "@web/components/ui/label";
import {
  userProfileSchema,
  type UserProfile,
} from "@shared/user-profile/schema";
import { api } from "@web/trpc/client";

export function PersonalInfoForm({
  initialProfile,
}: {
  readonly initialProfile: UserProfile;
}) {
  const updateProfile = api.userProfile.update.useMutation();
  const [status, setStatus] = useState<"error" | "saved">();

  const submit = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    setStatus(undefined);
    const values = Object.fromEntries(new FormData(event.currentTarget));
    const parsed = userProfileSchema.safeParse(
      Object.fromEntries(
        profileFields.map(({ name }) => [name, nullableFormValue(values[name])])
      )
    );
    if (!parsed.success) {
      setStatus("error");
      return;
    }

    updateProfile.mutate(parsed.data, {
      onError: () => {
        setStatus("error");
      },
      onSuccess: () => {
        setStatus("saved");
      },
    });
  };

  return (
    <div className="mx-auto flex w-full max-w-4xl min-w-0 flex-col gap-8 px-4 py-6 sm:px-6 sm:py-8">
      <div className="space-y-2">
        <h1 className="type-page-title">Personal info</h1>
        <p className="max-w-2xl type-body text-muted-foreground">
          Your agent and browser worker can use these values directly when
          completing forms. Keep passwords and payment details in Vault.
        </p>
      </div>

      {status === "error" ? (
        <Alert variant="destructive">
          <AlertTitle>Couldn&apos;t save personal info</AlertTitle>
          <AlertDescription>
            Check the email, birth date, and two-letter country code, then try
            again.
          </AlertDescription>
        </Alert>
      ) : null}

      <form className="space-y-10" onSubmit={submit}>
        <ProfileSection
          fields={identityFields}
          headingId="identity-heading"
          initialProfile={initialProfile}
          title="Identity and contact"
        />
        <ProfileSection
          fields={addressFields}
          headingId="address-heading"
          initialProfile={initialProfile}
          title="Mailing address"
        />

        <div className="flex items-center gap-3 border-t border-border/50 pt-6">
          <Button disabled={updateProfile.isPending} type="submit">
            {updateProfile.isPending ? "Saving…" : "Save personal info"}
          </Button>
          <p
            aria-live="polite"
            className="type-supporting-body text-muted-foreground"
          >
            {status === "saved" ? "Saved." : null}
          </p>
        </div>
      </form>
    </div>
  );
}

interface ProfileFieldConfig {
  readonly autoComplete: string;
  readonly className?: string;
  readonly label: string;
  readonly maxLength?: number;
  readonly name: keyof UserProfile;
  readonly placeholder?: string;
  readonly type?: string;
}

const identityFields: readonly ProfileFieldConfig[] = [
  { autoComplete: "given-name", label: "First name", name: "firstName" },
  { autoComplete: "family-name", label: "Last name", name: "lastName" },
  { autoComplete: "email", label: "Email", name: "email", type: "email" },
  { autoComplete: "tel", label: "Phone", name: "phone", type: "tel" },
  {
    autoComplete: "bday",
    label: "Date of birth",
    name: "dateOfBirth",
    type: "date",
  },
];

const addressFields: readonly ProfileFieldConfig[] = [
  {
    autoComplete: "address-line1",
    className: "sm:col-span-2",
    label: "Address line 1",
    name: "addressLine1",
  },
  {
    autoComplete: "address-line2",
    className: "sm:col-span-2",
    label: "Address line 2",
    name: "addressLine2",
  },
  { autoComplete: "address-level2", label: "City", name: "city" },
  { autoComplete: "address-level1", label: "State / region", name: "region" },
  { autoComplete: "postal-code", label: "Postal code", name: "postalCode" },
  {
    autoComplete: "country",
    label: "Country code",
    maxLength: 2,
    name: "countryCode",
    placeholder: "US",
  },
];

const profileFields = [...identityFields, ...addressFields];

function ProfileSection({
  fields,
  headingId,
  initialProfile,
  title,
}: {
  readonly fields: readonly ProfileFieldConfig[];
  readonly headingId: string;
  readonly initialProfile: UserProfile;
  readonly title: string;
}) {
  return (
    <section aria-labelledby={headingId} className="space-y-4">
      <h2 className="type-label" id={headingId}>
        {title}
      </h2>
      <div className="grid gap-5 sm:grid-cols-2">
        {fields.map(({ className, label, name, ...inputProps }) => (
          <div
            className={className ? `space-y-2 ${className}` : "space-y-2"}
            key={name}
          >
            <Label htmlFor={`personal-info-${name}`}>{label}</Label>
            <Input
              defaultValue={initialProfile[name] ?? ""}
              id={`personal-info-${name}`}
              name={name}
              {...inputProps}
            />
          </div>
        ))}
      </div>
    </section>
  );
}

function nullableFormValue(value: FormDataEntryValue | undefined) {
  const parsed = z.string().trim().min(1).safeParse(value);
  return parsed.success ? parsed.data : null;
}
