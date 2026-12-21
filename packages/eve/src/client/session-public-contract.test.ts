import { expect, expectTypeOf, it } from "vitest";
import * as client from "#client/index.js";
import type {
  ClientSession,
  MessageFilePart,
  UploadedFile,
  UploadFileInput,
  UploadFileOptions,
} from "#client/index.js";
import type { SessionInfo, SessionSchedule } from "#public/context/index.js";
import type {
  PrewarmSessionResult,
  Session,
  SessionReader,
  SessionStreamOptions,
} from "#public/sessions/index.js";

it("exposes client-created handles as types, not public constructors", () => {
  expect(client).not.toHaveProperty("ClientSession");
  expect(client).not.toHaveProperty("ClientAgentSession");
  expect(client).not.toHaveProperty("ClientSessions");
  expectTypeOf<ClientSession>().toExtend<SessionReader>();
});

it("lets client and server readers accept one line-cursor options type", () => {
  expectTypeOf<Parameters<ClientSession["stream"]>[0]>().toEqualTypeOf<
    SessionStreamOptions | undefined
  >();
  expectTypeOf<Parameters<SessionReader["stream"]>[0]>().toEqualTypeOf<
    SessionStreamOptions | undefined
  >();
});

it("names the metadata callbacks receive, not the internal session record", () => {
  expectTypeOf<SessionInfo["id"]>().toEqualTypeOf<string>();
  expectTypeOf<SessionInfo["schedule"]>().toEqualTypeOf<SessionSchedule | undefined>();
  expectTypeOf<SessionInfo>().not.toHaveProperty("sessionId");
});

it("keeps preparation on command-capable handles with one shared result type", () => {
  expectTypeOf<ReturnType<ClientSession["prewarm"]>>().toEqualTypeOf<
    Promise<PrewarmSessionResult>
  >();
  expectTypeOf<ReturnType<Session["prewarm"]>>().toEqualTypeOf<Promise<PrewarmSessionResult>>();
  expectTypeOf<SessionReader>().not.toHaveProperty("prewarm");
});

it("exposes upload inputs and results as types, not values", () => {
  expect(client).not.toHaveProperty("UploadedFile");
  expect(client).not.toHaveProperty("UploadFileInput");
  expect(client).not.toHaveProperty("UploadFileOptions");
  expectTypeOf<UploadFileInput>().toEqualTypeOf<File | Blob | Uint8Array | ArrayBuffer>();
  expectTypeOf<UploadFileOptions>().toEqualTypeOf<{
    readonly filename?: string;
    readonly mediaType?: string;
    readonly headers?: Readonly<Record<string, string>>;
    readonly signal?: AbortSignal;
  }>();
});

it("types an upload as a sendable file part carrying the server's reference", () => {
  expectTypeOf<UploadedFile>().toExtend<MessageFilePart<string>>();
  expectTypeOf<readonly [UploadedFile]>().toExtend<
    Extract<Parameters<ClientSession["send"]>[0], readonly unknown[]>
  >();
  expectTypeOf<UploadedFile["data"]>().toEqualTypeOf<string>();
  expectTypeOf<UploadedFile["id"]>().toEqualTypeOf<string>();
  expectTypeOf<UploadedFile["size"]>().toEqualTypeOf<number>();
});

it("types uploadFile with one input and options pair on the session handle", () => {
  expectTypeOf<ClientSession["uploadFile"]>().toEqualTypeOf<
    (file: UploadFileInput, options?: UploadFileOptions) => Promise<UploadedFile>
  >();
});
