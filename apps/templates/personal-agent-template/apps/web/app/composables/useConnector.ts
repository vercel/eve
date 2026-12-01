import type { ConnectorSummary } from "#eve/types/connector";
import { getPendingChallenge } from "~/composables/chat/useAuthorizationChallenges";

/**
 * Connect / test / revoke actions and derived UI state for one connector row.
 */
export function useConnector(connector: () => ConnectorSummary, onRefresh?: () => void) {
  const connecting = ref(false);
  const testing = ref(false);
  const revoking = ref(false);
  const showRevokeModal = ref(false);
  const showTestResults = ref(false);
  const testResults = ref<string[] | null>(null);
  const actionError = ref<string | null>(null);

  const id = computed(() => connector().id);
  const status = computed(() => connectorStatusLabel(connector().status.state));
  const setupStatus = computed(() => {
    const current = connector().status;
    return current.state === "setup_required" ? current : undefined;
  });
  const errorStatus = computed(() => {
    const current = connector().status;
    return current.state === "error" ? current : undefined;
  });

  const canConnect = computed(() => {
    const state = connector().status.state;
    return state === "not_connected" || state === "installation_required";
  });

  const isConnected = computed(() => connector().status.state === "connected");
  const needsSetup = computed(() => connector().status.state === "setup_required");
  const hintLines = computed(() => setupStatus.value?.hint?.split("\n").filter(Boolean) ?? []);
  const parsedResults = computed(() =>
    (testResults.value ?? []).map((line) => parseTestResult(line)),
  );
  const resultsHeading = computed(() => testResultsHeading(connector().id));

  async function runAction(flag: Ref<boolean>, action: () => Promise<void>) {
    flag.value = true;
    actionError.value = null;
    try {
      await action();
    } catch (error) {
      actionError.value = getFetchErrorMessage(error);
    } finally {
      flag.value = false;
    }
  }

  function clearResults() {
    testResults.value = null;
    showTestResults.value = false;
  }

  async function connect() {
    await runAction(connecting, async () => {
      const pending = getPendingChallenge(connector());
      const query = pending?.webhookUrl
        ? `?resumeUrl=${encodeURIComponent(pending.webhookUrl)}`
        : "";

      const { url } = await $fetch<{ url: string }>(
        `/api/integrations/${id.value}/connect${query}`,
        { method: "POST" },
      );
      await navigateTo(url, { external: true });
    });
  }

  async function test() {
    clearResults();
    await runAction(testing, async () => {
      const { results } = await $fetch<{ results: string[] }>(
        `/api/integrations/${id.value}/test`,
        { method: "POST" },
      );
      testResults.value = results;
      showTestResults.value = true;
      onRefresh?.();
    });
  }

  async function revoke() {
    await runAction(revoking, async () => {
      await $fetch(`/api/integrations/${id.value}/revoke`, { method: "POST" });
      clearResults();
      showRevokeModal.value = false;
      onRefresh?.();
    });
  }

  return {
    status,
    canConnect,
    isConnected,
    needsSetup,
    setupStatus,
    errorStatus,
    hintLines,
    connecting,
    testing,
    revoking,
    showRevokeModal,
    showTestResults,
    testResults,
    actionError,
    parsedResults,
    resultsHeading,
    connect,
    test,
    revoke,
    clearResults,
  };
}
