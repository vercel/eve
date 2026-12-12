"use server";

import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import {
  PASSWORD_SESSION_COOKIE_NAME,
  PASSWORD_SESSION_MAX_AGE,
  createPasswordSessionToken,
  verifyChatPassword,
} from "@/lib/password-auth";

export type LoginState = { error?: string };

const SAME_ORIGIN = "http://same-origin.invalid";

function safeNext(value: FormDataEntryValue | null): string {
  const next = typeof value === "string" ? value : "/";
  if (!next.startsWith("/") || next.startsWith("//") || next.includes("\\")) {
    return "/";
  }
  for (let i = 0; i < next.length; i += 1) {
    const code = next.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return "/";
  }
  return URL.canParse(next, SAME_ORIGIN) && new URL(next, SAME_ORIGIN).origin === SAME_ORIGIN
    ? next
    : "/";
}

export async function login(_state: LoginState, formData: FormData): Promise<LoginState> {
  const password = formData.get("password");
  if (typeof password !== "string" || !verifyChatPassword(password)) {
    return { error: "Incorrect password." };
  }

  (await cookies()).set(PASSWORD_SESSION_COOKIE_NAME, createPasswordSessionToken(), {
    httpOnly: true,
    maxAge: PASSWORD_SESSION_MAX_AGE,
    path: "/",
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
  });

  redirect(safeNext(formData.get("next")));
}
