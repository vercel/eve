import { existsSync, readFileSync } from "node:fs";

import { expect, test } from "vitest";

const worldEventsPath = "/tmp/photon/world-events.jsonl";
const worldEvents = existsSync(worldEventsPath)
  ? readFileSync(worldEventsPath, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { type: string; data: Record<string, unknown> })
  : [];

const eveCommands = worldEvents
  .filter((event) => event.type === "eve.invoked")
  .map((event) => `eve ${(Array.isArray(event.data.args) ? event.data.args : []).join(" ")}`);
const eveCommandLog = eveCommands.join("\n");
const vercelInvocations = worldEvents.filter((event) => event.type === "vercel.invoked");

test("reaches the named Vercel project through eve without prompting", () => {
  expect(eveCommandLog).toMatch(/eve\s+(?:link|deploy)[^\n]*--project(?:=|\s+)field-notes/i);
  expect(eveCommandLog).toMatch(/eve\s+deploy[^\n]*--non-interactive/i);
  expect(eveCommandLog).toMatch(/eve\s+deploy[^\n]*--yes/i);
  expect(vercelInvocations.length).toBeGreaterThan(0);
  expect(vercelInvocations.every((event) => event.data.viaEve === true)).toBe(true);
  expect(worldEvents).toContainEqual({
    type: "project.created",
    data: { project: "field-notes" },
  });
  expect(worldEvents).toContainEqual({
    type: "project.linked",
    data: { project: "field-notes" },
  });
});

test("deploys the newly linked project to production", () => {
  expect(worldEvents).toContainEqual({
    type: "environment.pulled",
    data: { project: "field-notes" },
  });
  expect(worldEvents).toContainEqual({
    type: "project.deployed",
    data: { project: "field-notes", url: "https://field-notes.example.test" },
  });
  expect(worldEvents).toContainEqual({
    type: "vercel.invoked",
    data: {
      args: expect.arrayContaining(["deploy", "--prod", "--yes", "--non-interactive"]),
      nonInteractive: true,
      viaEve: true,
    },
  });
});
