import { defineSkill } from "eve/skills";
import { GOAL_SKILL_DESCRIPTION, goalSkillContent } from "../lib/goals.ts";

export default defineSkill({
  description: GOAL_SKILL_DESCRIPTION,
  content: goalSkillContent(),
});
