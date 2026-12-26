import { LockIcon } from "lucide-react";
import { redirect } from "next/navigation";
import { Suspense } from "react";
import { getAuthMode } from "@/lib/auth-mode";
import { LoginForm } from "./login-form";

export default function LoginPage({
  searchParams,
}: {
  readonly searchParams: Promise<{ next?: string }>;
}) {
  return (
    <main className="flex min-h-dvh items-center justify-center bg-background px-4 py-12 text-foreground">
      <Suspense fallback={null}>
        <LoginCard searchParams={searchParams} />
      </Suspense>
    </main>
  );
}

async function LoginCard({ searchParams }: { readonly searchParams: Promise<{ next?: string }> }) {
  const { next = "/" } = await searchParams;
  const mode = getAuthMode();
  if (mode === "local-dev") {
    redirect("/");
  }

  return (
    <section className="w-full max-w-sm rounded-xl border bg-card p-6 text-card-foreground shadow-xs">
      <div className="mb-5 flex flex-col items-center gap-2 text-center">
        <div className="flex size-10 items-center justify-center rounded-full bg-muted">
          <LockIcon className="size-4 text-muted-foreground" />
        </div>
        <h1 className="font-semibold text-xl tracking-tight">Fieldmade Support</h1>
        <p className="text-muted-foreground text-sm">
          {mode === "password"
            ? "Enter the password to start a support chat."
            : "This support app has no chat password configured yet."}
        </p>
      </div>
      {mode === "password" ? (
        <LoginForm next={next} />
      ) : (
        <div className="rounded-lg border border-dashed bg-muted/50 p-4 text-muted-foreground text-sm">
          Set <code className="font-mono text-foreground text-xs">EVE_CHAT_PASSWORD</code> in your
          Vercel project&apos;s environment variables (16+ characters recommended), then redeploy.
        </div>
      )}
    </section>
  );
}
