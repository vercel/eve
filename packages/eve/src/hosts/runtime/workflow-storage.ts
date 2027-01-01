const loadRunStorage = () => import("#hosts/workflow/run-storage.js");

export async function getWorldDeploymentId(): Promise<string> {
  return await (await loadRunStorage()).getWorldDeploymentId();
}

export const workflowStorage = {
  async assertSessionAnchorKeyAvailable(sessionId: string): Promise<void> {
    await (await loadRunStorage()).assertSessionAnchorKeyAvailable(sessionId);
  },
  async readFirstRunNamespaceValue(runId: string, namespace: string): Promise<unknown> {
    return await (await loadRunStorage()).readFirstRunNamespaceValue(runId, namespace);
  },
  async readLatestRunNamespaceValue(runId: string, namespace: string): Promise<unknown> {
    return await (await loadRunStorage()).readLatestRunNamespaceValue(runId, namespace);
  },
  async writeRunNamespaceValue(runId: string, namespace: string, value: unknown): Promise<void> {
    await (await loadRunStorage()).writeRunNamespaceValue(runId, namespace, value);
  },
};
