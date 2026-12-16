export async function loadNodeAgentModules() {
  const [{ loadAgent }, { resolveRuntimeModelReference }] = await Promise.all([
    import("#embed/load-agent.js"),
    import("#runtime/agent/resolve-model.js"),
  ]);
  return { loadAgent, resolveRuntimeModelReference };
}
