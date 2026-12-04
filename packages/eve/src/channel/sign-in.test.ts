import { describe, expect, it, vi } from "vitest";

import { postedIn, settleSignIn, showSignIn, type SignInSurface } from "#channel/sign-in.js";
import type { SessionEvent } from "#protocol/session-event.js";
import { emptySessionView, foldLine } from "#protocol/session-projection/fold.js";
import type { SessionView } from "#protocol/session-projection/tables.js";

const turnId = "turn_0";

function waitingOnGitHub(responseId?: string, waitsOn?: string): SessionView {
  const view = emptySessionView();
  const facts: SessionEvent[] = [
    { data: {}, type: "session.started" },
    { data: { deliveryId: "d_1" }, type: "delivery.admitted" },
    { data: { cause: { deliveryId: "d_1" }, follows: null, turnId }, type: "turn.started" },
    {
      data: {
        audience: { principalIds: ["alice"] },
        interactionId: "sign-in-1",
        request: {
          kind: "sign-in",
          prompt: "Sign in to GitHub to continue.",
          signIn: {
            name: "github",
            url: "https://github.test/login",
            userCode: "ABCD",
            ...(waitsOn !== undefined && { waitsOn }),
          },
        },
        subject: responseId === undefined ? { turnId } : { responseId },
      },
      type: "interaction.opened",
    } as SessionEvent,
  ];
  foldLine(view, { at: "2026-01-01T00:00:00.000Z", facts }, 0);
  return view;
}

function surface(options: { private: boolean; delivers?: boolean; edits?: boolean }) {
  const state: { pendingSignIns?: Record<string, string> } = {};
  const posts: string[] = [];
  const surface: SignInSurface = {
    private: options.private,
    postChallenge: vi.fn(async () => "challenge-1"),
    ...(options.delivers !== undefined && {
      deliverPrivately: vi.fn(async () => options.delivers!),
    }),
    post: vi.fn(async (text: string) => {
      posts.push(text);
      return `status-${posts.length}`;
    }),
    ...(options.edits === true && { edit: vi.fn(async () => {}) }),
    typing: vi.fn(async () => {}),
    posted: postedIn(state, "pendingSignIns"),
  };
  return { posts, state, surface };
}

describe("a sign-in on a channel", () => {
  it("posts its challenge in a conversation that is the person's, once", async () => {
    const { state, surface: dm } = surface({ private: true });
    await showSignIn(waitingOnGitHub(), "sign-in-1", dm);
    await showSignIn(waitingOnGitHub(), "sign-in-1", dm);

    expect(dm.postChallenge).toHaveBeenCalledTimes(1);
    expect(dm.postChallenge).toHaveBeenCalledWith(
      expect.objectContaining({ displayName: "Github", principalId: "alice", userCode: "ABCD" }),
    );
    expect(state.pendingSignIns).toEqual({ github: "challenge-1" });
  });

  it("keeps the challenge out of a group: sent privately, or a pointer to a DM", async () => {
    const delivered = surface({ delivers: true, private: false });
    await showSignIn(waitingOnGitHub(), "sign-in-1", delivered.surface);
    expect(delivered.surface.postChallenge).not.toHaveBeenCalled();
    expect(delivered.posts).toEqual([
      "Authorization required for Github. I sent you the sign-in details privately.",
    ]);

    const undelivered = surface({ private: false });
    await showSignIn(waitingOnGitHub(), "sign-in-1", undelivered.surface);
    expect(undelivered.posts).toEqual([
      "Authorization required for Github. Continue in a direct message with this agent.",
    ]);
    expect(undelivered.posts.join()).not.toContain("github.test");
  });

  it("edits what it posted when the sign-in ends, or posts the ending, and shows the turn resuming", async () => {
    const view = waitingOnGitHub();
    const editing = surface({ edits: true, private: false });
    await showSignIn(view, "sign-in-1", editing.surface);
    await settleSignIn(view, { interactionId: "sign-in-1", outcome: "accepted" }, editing.surface);
    expect(editing.surface.edit).toHaveBeenCalledWith("status-1", "Github connected.");
    expect(editing.surface.typing).toHaveBeenCalledWith("Connected. Resuming...");
    expect(editing.state.pendingSignIns).toEqual({});

    const posting = surface({ private: true });
    await showSignIn(view, "sign-in-1", posting.surface);
    await settleSignIn(
      view,
      { interactionId: "sign-in-1", outcome: "expired", reason: "no answer" },
      posting.surface,
    );
    expect(posting.posts).toEqual(["Github sign-in timed out (no answer)."]);
    expect(posting.surface.typing).not.toHaveBeenCalled();
  });

  it("ends the private challenge even when the shared status message is gone", async () => {
    const view = waitingOnGitHub();
    const editError = new Error("message_not_found");
    const endPrivately = vi.fn(async () => {});
    const group = {
      ...surface({ delivers: true, private: false }).surface,
      edit: vi.fn().mockRejectedValue(editError),
      endPrivately,
    };
    await showSignIn(view, "sign-in-1", group);

    await expect(
      settleSignIn(view, { interactionId: "sign-in-1", outcome: "accepted" }, group),
    ).rejects.toBe(editError);
    expect(endPrivately).toHaveBeenCalledWith(
      expect.objectContaining({ interactionId: "sign-in-1" }),
      "Github connected.",
    );
  });

  it("ends the private challenge even when the shared status message could not be posted", async () => {
    const view = waitingOnGitHub();
    const statusError = new Error("channel_not_found");
    const endPrivately = vi.fn(async () => {});
    const base = surface({ delivers: true, private: false });
    const group = {
      ...base.surface,
      postStatus: vi.fn().mockRejectedValue(statusError),
      endPrivately,
    };

    await expect(showSignIn(view, "sign-in-1", group)).rejects.toBe(statusError);
    await settleSignIn(view, { interactionId: "sign-in-1", outcome: "accepted" }, group);

    expect(base.posts).toEqual(["Github connected."]);
    expect(endPrivately).toHaveBeenCalledWith(
      expect.objectContaining({ interactionId: "sign-in-1" }),
      "Github connected.",
    );
  });

  it("does not record a sign-in whose status failed before anything was sent privately", async () => {
    const view = waitingOnGitHub();
    const statusError = new Error("channel_not_found");
    const base = surface({ delivers: false, private: false });
    const group = { ...base.surface, postStatus: vi.fn().mockRejectedValue(statusError) };

    await expect(showSignIn(view, "sign-in-1", group)).rejects.toBe(statusError);

    expect(base.state.pendingSignIns).toBeUndefined();
  });

  it("reports a sign-in the runtime withdrew as cancelled, without its reason code", async () => {
    const view = waitingOnGitHub();
    const posting = surface({ private: true });
    await showSignIn(view, "sign-in-1", posting.surface);
    await settleSignIn(
      view,
      { interactionId: "sign-in-1", outcome: "withdrawn", reason: "turn-cancelled" },
      posting.surface,
    );
    expect(posting.posts).toEqual(["Github sign-in cancelled."]);
  });

  it("shows no card for a sign-in that waits on a card already shown", async () => {
    for (const options of [{ private: true }, { delivers: true, private: false }]) {
      const { posts, state, surface: channel } = surface(options);
      await showSignIn(waitingOnGitHub(undefined, "sign-in-0"), "sign-in-1", channel);
      expect(channel.postChallenge).not.toHaveBeenCalled();
      expect(channel.deliverPrivately ?? vi.fn()).not.toHaveBeenCalled();
      expect(posts).toEqual([]);
      expect(state.pendingSignIns).toBeUndefined();
    }
  });

  it("leaves the shown card alone when a sign-in that waited on it ends", async () => {
    const shown = waitingOnGitHub();
    const waiting = waitingOnGitHub(undefined, "sign-in-0");
    for (const ending of [
      { interactionId: "sign-in-1", outcome: "accepted" as const },
      { interactionId: "sign-in-1", outcome: "failed" as const, reason: "access_denied" },
    ]) {
      const { posts, state, surface: channel } = surface({ edits: true, private: false });
      await showSignIn(shown, "sign-in-1", channel);
      await settleSignIn(waiting, ending, channel);
      expect(channel.edit).not.toHaveBeenCalled();
      expect(channel.typing).not.toHaveBeenCalled();
      expect(posts).toEqual([
        "Authorization required for Github. Continue in a direct message with this agent.",
      ]);
      expect(state.pendingSignIns).toEqual({ github: "status-1" });
    }
  });

  it("leaves an approver's sign-in to its approval's prompt", async () => {
    const { surface: dm } = surface({ private: true });
    await showSignIn(waitingOnGitHub("response-1"), "sign-in-1", dm);
    expect(dm.postChallenge).not.toHaveBeenCalled();
  });
});
