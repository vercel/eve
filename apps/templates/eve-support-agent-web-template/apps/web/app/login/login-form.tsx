"use client";

import { AlertCircleIcon } from "lucide-react";
import { useActionState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { login, type LoginState } from "./actions";

export function LoginForm({ next }: { readonly next: string }) {
  const [state, action, pending] = useActionState<LoginState, FormData>(login, {});

  return (
    <form action={action} className="flex flex-col gap-4">
      <input name="next" type="hidden" value={next} />
      <div className="grid gap-2">
        <label className="font-medium text-sm leading-none" htmlFor="password">
          Password
        </label>
        <Input
          aria-invalid={state.error ? true : undefined}
          autoComplete="current-password"
          autoFocus
          id="password"
          name="password"
          required
          type="password"
        />
      </div>
      {state.error ? (
        <p className="flex items-center gap-2 text-destructive text-sm" role="alert">
          <AlertCircleIcon className="size-4 shrink-0" />
          {state.error}
        </p>
      ) : null}
      <Button className="w-full" disabled={pending} type="submit">
        {pending ? "Signing in…" : "Sign in"}
      </Button>
    </form>
  );
}
