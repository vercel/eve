import { EmailMockup } from "./email";
import { IMessageMockup } from "./imessage";
import { TelegramMockup } from "./telegram";
import type { ChatMockupProps, ChatPlatform } from "./types";
import { WebChatMockup } from "./web-chat";

export type {
  BusinessLogoProps,
  ChatConversation,
  ChatLine,
  ChatMockupProps,
  ChatPlatform,
} from "./types";
export { FIELDMADE, FieldmadeLogo } from "./brands/fieldmade";
export { DEVICE } from "./shared";
export { EmailMockup, IMessageMockup, TelegramMockup, WebChatMockup };

const mockups = {
  imessage: IMessageMockup,
  telegram: TelegramMockup,
  email: EmailMockup,
  "web-chat": WebChatMockup,
} satisfies Record<ChatPlatform, (props: ChatMockupProps) => React.ReactNode>;

export const chatPlatforms = Object.keys(mockups) as ChatPlatform[];

/** Draws one conversation in the given platform's UI. */
export const ChatMockup = ({
  platform,
  ...props
}: ChatMockupProps & { platform: ChatPlatform }) => {
  const Mockup = mockups[platform];
  return <Mockup {...props} />;
};
