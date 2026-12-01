import { ChevronRightIcon } from "lucide-react";
import type { SubagentSession } from "@app/_lib/subagent-sessions";
import { formatChatUsage } from "@app/(authenticated)/chat/_lib/chat-usage";
import { Button } from "@web/components/ui/button";
import { Card, CardContent } from "@web/components/ui/card";
import { Field } from "@web/components/ui/field";
import { Switch } from "@web/components/ui/switch";
import type { ChatUsage } from "@shared/chat/schema";
import type { TraceView } from "../../_lib/trace-view";
import { agentLabel, StatusIndicator } from "./presentation";

export function ActivityCard({
  onSelect,
  onTraceViewChange,
  sessions,
  traceView,
  usage,
  usageLabel,
}: {
  readonly onSelect: (sessionId: string) => void;
  readonly onTraceViewChange: (view: TraceView) => void;
  readonly sessions: readonly SubagentSession[];
  readonly traceView: TraceView;
  readonly usage: ChatUsage;
  readonly usageLabel: string;
}) {
  const workingCount = sessions.filter(
    (session) => session.parentStatus === undefined
  ).length;
  return (
    <Card className="max-h-full w-full gap-0 overflow-hidden" size="sm">
      <CardContent className="min-h-0 overflow-y-auto">
        <p className="type-caption text-muted-foreground">Activity</p>
        <div className="mt-3 space-y-2">
          <Field orientation="horizontal">
            <label
              className="flex-1 type-supporting-body"
              htmlFor="show-full-trace"
            >
              <span className="font-[300]">Show full trace</span>
            </label>
            <Switch
              checked={traceView === "trace"}
              id="show-full-trace"
              onCheckedChange={(checked) => {
                onTraceViewChange(checked ? "trace" : "imessage");
              }}
            />
          </Field>
          <div className="flex items-center gap-4">
            <span className="type-supporting-body">
              <span className="font-[300]">{usageLabel}</span>
            </span>
            <span className="ml-auto type-caption text-muted-foreground tabular-nums">
              {formatChatUsage(usage)}
            </span>
          </div>
        </div>

        <section className="mt-4 border-t pt-4">
          <h2 className="type-caption text-muted-foreground">Tasks</h2>
          {sessions.length === 0 ? (
            <p className="mt-2 type-supporting-body text-muted-foreground">
              No tasks yet
            </p>
          ) : (
            <>
              <div className="mt-2 flex items-center gap-3 pb-2 type-supporting-body tabular-nums">
                <span>{workingCount} working</span>
                <span className="ml-auto text-muted-foreground">
                  {sessions.length - workingCount} done
                </span>
              </div>
              <div>
                {sessions.map((session) => {
                  const status = session.parentStatus ?? "starting";
                  return (
                    <Button
                      aria-label={`${agentLabel(session.name)} task, ${status}`}
                      className="rounded-lg p-3"
                      data-task-session={session.childSessionId}
                      key={session.childSessionId}
                      onClick={() => {
                        onSelect(session.childSessionId);
                      }}
                      type="button"
                      variant="surface"
                    >
                      <span className="min-w-0 flex-1">
                        <span className="block truncate type-supporting-body">
                          {agentLabel(session.name)}
                        </span>
                        <span className="block truncate type-caption text-muted-foreground">
                          {session.task ?? "Open to load task details"}
                        </span>
                      </span>
                      <StatusIndicator status={status} />
                      <ChevronRightIcon
                        aria-hidden="true"
                        className="text-muted-foreground"
                      />
                    </Button>
                  );
                })}
              </div>
            </>
          )}
        </section>
      </CardContent>
    </Card>
  );
}
