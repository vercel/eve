"use client";

import { useSearchParams } from "next/navigation";
import type { VaultItem } from "@shared/vault/schema";
import { AddressForm } from "./addresses/form";
import { CardForm } from "./cards/form";
import { VaultCategory } from "./category";
import { ContactForm } from "./contacts/form";
import { LoginForm } from "./logins/form";
import { ChromeImportPanel } from "./logins/import";

interface VaultCategoryProps {
  readonly items: readonly VaultItem[];
}

export function VaultLogins({ items }: VaultCategoryProps) {
  const searchParams = useSearchParams();

  return (
    <VaultCategory
      addDescription="Enter the credentials you use to sign in."
      addTitle={(setup) =>
        setup?.kind === "login" ? `Add ${setup.label}` : "Add login"
      }
      initialView={
        searchParams.get("import") === "chrome" ? "import" : undefined
      }
      items={items}
      kind="login"
      renderForm={({ done, setup }) => {
        const login = setup?.kind === "login" ? setup : undefined;
        return (
          <LoginForm
            initialIdentifierType={login?.identifierType}
            initialLabel={login?.label}
            initialOrigin={login?.origin}
            onSaved={done}
          />
        );
      }}
      renderImport={(done) => <ChromeImportPanel onDone={done} />}
      singular="login"
      slug="logins"
      title="Logins"
    />
  );
}

export function VaultCards({ items }: VaultCategoryProps) {
  return (
    <VaultCategory
      items={items}
      kind="payment"
      renderForm={({ done, setup }) => (
        <CardForm initialLabel={setup?.label} onSaved={done} />
      )}
      singular="card"
      slug="cards"
      title="Cards"
    />
  );
}

export function VaultAddresses({ items }: VaultCategoryProps) {
  return (
    <VaultCategory
      items={items}
      kind="address"
      renderForm={({ done, setup }) => (
        <AddressForm initialLabel={setup?.label} onSaved={done} />
      )}
      singular="address"
      slug="addresses"
      title="Addresses"
    />
  );
}

export function VaultContacts({ items }: VaultCategoryProps) {
  return (
    <VaultCategory
      items={items}
      kind="contact"
      renderForm={({ done, setup }) => (
        <ContactForm initialLabel={setup?.label} onSaved={done} />
      )}
      singular="contact"
      slug="contacts"
      title="Contact info"
    />
  );
}
