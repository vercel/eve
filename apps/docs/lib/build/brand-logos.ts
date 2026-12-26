import { type ChatMockupProps, FieldmadeLogo } from "@/components/chat-mockups";

/** Logos of the demo businesses a use case's conversations come from, keyed by brand. */
export const brandLogos: Record<string, NonNullable<ChatMockupProps["logo"]>> = {
  fieldmade: FieldmadeLogo,
};
