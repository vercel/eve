import { createHook } from "#public/workflow/index.js";

async function echoStep(value: string): Promise<string> {
  "use step";
  return value;
}

export async function speculativeDecisionsWorkflow(token: string): Promise<readonly string[]> {
  "use workflow";
  using hook = createHook<string>({ token });
  const received: string[] = [];
  void hook.then(
    (value) => {
      received.push(value);
    },
    () => {},
  );
  const first = await echoStep("one");
  const second = await echoStep("two");
  return [first, second, ...received];
}
