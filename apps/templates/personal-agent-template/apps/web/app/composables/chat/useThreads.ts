import type { ThreadSummary } from "#eve/types/thread";
import { THREAD_LIST_KEY, deleteThread, refreshThreadList } from "~/composables/chat/navigation";

interface ThreadListResponse {
  threads: ThreadSummary[];
}

export function useThreadList() {
  const { data, pending, refresh, error } = useFetch<ThreadListResponse>("/api/threads", {
    key: THREAD_LIST_KEY,
    ...payloadCacheOptions,
  });

  const threads = computed(() => data.value?.threads ?? []);

  return {
    threads,
    pending,
    error,
    refresh,
    refreshThreadList,
    deleteThread,
  };
}
