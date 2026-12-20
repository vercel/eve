import { z } from "#compiled/zod/index.js";

const EnvironmentSetSchema = z.union([
  z.object({
    slugs: z.array(z.string()),
    preset: z.literal("all-custom").optional(),
  }),
  z.object({
    slugs: z.array(z.string()).optional(),
    preset: z.literal("all-custom"),
  }),
]);

const CustomAllowSchema = z.object({
  from: EnvironmentSetSchema,
  to: EnvironmentSetSchema,
});

const TrustedSourcesSchema = z.object({
  enableVercelCiSameRepository: z.boolean().optional(),
  projects: z
    .record(
      z.string(),
      z.object({
        label: z.string().optional(),
        customAllow: z.array(CustomAllowSchema).optional(),
      }),
    )
    .optional(),
  oidcProviders: z
    .record(
      z.string(),
      z.array(
        z.object({
          to: EnvironmentSetSchema,
          label: z.string().optional(),
          claims: z.record(z.string(), z.array(z.string())),
        }),
      ),
    )
    .optional(),
});

export type UpdateProjectEnvironmentSet = z.output<typeof EnvironmentSetSchema>;
export type UpdateProjectCustomAllow = z.output<typeof CustomAllowSchema>;
export type UpdateProjectTrustedSources = z.output<typeof TrustedSourcesSchema>;

export function parseTrustedSources(value: unknown): UpdateProjectTrustedSources | undefined {
  const parsed = TrustedSourcesSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

export function trustedSourcesToJSON(trustedSources: UpdateProjectTrustedSources): string {
  return JSON.stringify(TrustedSourcesSchema.parse(trustedSources));
}

export type TrustedSourceEnvironmentRule = UpdateProjectCustomAllow;

export interface TrustedSourceProject {
  readonly projectId: string;
  readonly customEnvironmentSlugs: readonly string[];
}

type TrustedSourceAccessPlan =
  | { readonly kind: "unchanged" }
  | { readonly kind: "update"; readonly trustedSources: UpdateProjectTrustedSources };

const SYSTEM_ENVIRONMENTS = new Set(["development", "preview", "production"]);

function environmentSetIncludes(
  set: UpdateProjectCustomAllow["from"] | UpdateProjectCustomAllow["to"],
  environment: string,
): boolean {
  if (set.slugs?.includes(environment) === true) return true;
  return set.preset === "all-custom" && !SYSTEM_ENVIRONMENTS.has(environment);
}

function ruleIncludes(
  rule: UpdateProjectCustomAllow,
  sourceEnvironment: string,
  targetEnvironment: string,
): boolean {
  return (
    environmentSetIncludes(rule.from, sourceEnvironment) &&
    environmentSetIncludes(rule.to, targetEnvironment)
  );
}

function environmentRule(from: string, to: string): UpdateProjectCustomAllow {
  return { from: { slugs: [from] }, to: { slugs: [to] } };
}

function defaultRules(project: TrustedSourceProject): UpdateProjectCustomAllow[] {
  const rules = [
    environmentRule("production", "production"),
    environmentRule("preview", "preview"),
    environmentRule("development", "preview"),
  ];
  for (const environment of project.customEnvironmentSlugs) {
    rules.push(environmentRule(environment, environment));
  }
  return rules;
}

export function planTrustedSourceAccess(input: {
  readonly project: TrustedSourceProject;
  readonly targetEnvironment: string;
  readonly trustedSources?: UpdateProjectTrustedSources;
}): TrustedSourceAccessPlan {
  const projectRule = input.trustedSources?.projects?.[input.project.projectId];
  const explicitRules = projectRule?.customAllow;
  const existingRules = explicitRules ?? defaultRules(input.project);
  if (existingRules.some((rule) => ruleIncludes(rule, "development", input.targetEnvironment))) {
    return { kind: "unchanged" };
  }

  const customAllow = [...existingRules, environmentRule("development", input.targetEnvironment)];
  return {
    kind: "update",
    trustedSources: {
      ...input.trustedSources,
      projects: {
        ...input.trustedSources?.projects,
        [input.project.projectId]: {
          ...projectRule,
          customAllow,
        },
      },
    },
  };
}
