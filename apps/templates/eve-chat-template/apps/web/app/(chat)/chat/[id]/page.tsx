import { notFound } from "next/navigation";
import { ChatSession } from "@/app/_components/chat-session";
import { isProvisionalChatId } from "@/lib/chat/provisional-chat";
import { getChatForUser } from "@/lib/db/queries";
import { getServerViewer } from "@/lib/session";
import { getSetupStatus } from "@/lib/setup";

export default async function ChatPage({
  params,
}: {
  readonly params: Promise<{ readonly id: string }>;
}) {
  const { id: chatId } = await params;

  if (isProvisionalChatId(chatId)) {
    return <ChatSession chatId={chatId} initialChat={null} key={chatId} />;
  }

  const setupStatus = await getSetupStatus();
  const viewer = await getServerViewer(setupStatus);
  const usesDatabase = Boolean(
    viewer && setupStatus.appReady && setupStatus.storageMode === "database",
  );
  const initialChat = usesDatabase && viewer ? await getChatForUser(chatId, viewer.id) : null;

  if (usesDatabase && !initialChat) {
    notFound();
  }

  return <ChatSession chatId={chatId} initialChat={initialChat} key={chatId} />;
}
