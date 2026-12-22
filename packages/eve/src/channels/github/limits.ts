import { splitMessageText } from "#channel/text.js";

const GITHUB_COMMENT_BODY_MAX_LENGTH = 65_536;

export function splitGitHubCommentBody(
  body: string,
  maxLength = GITHUB_COMMENT_BODY_MAX_LENGTH,
): readonly string[] {
  return splitMessageText(body, maxLength, { minSplitRatio: 0.5 });
}
