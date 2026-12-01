import { z } from "zod";
import {
  browserImageArtifactReferenceSchema,
  maximumBrowserResultImages,
} from "@/lib/browser/artifact";

export const taskCompletionSchema = z.object({
  images: z.array(browserImageArtifactReferenceSchema).max(maximumBrowserResultImages),
  status: z.enum(["success", "failure"]),
  message: z.string().trim().min(1),
});
