import { isDeepStrictEqual } from "node:util";

type JsonObject = { [key: string]: unknown };

type ToolRule = {
  input: JsonObject;
  output: JsonObject;
  unorderedArrayKeys?: string[];
};

export type Fixture = {
  schemaVersion: 3;
  taskId: string;
  customer?: string;
  tools: Record<string, ToolRule[]>;
};

function clone<T>(value: T): T {
  return structuredClone(value);
}

function normalizedInput(input: JsonObject, unorderedArrayKeys: string[] = []): JsonObject {
  const normalized = Object.fromEntries(
    Object.entries(clone(input)).filter(
      ([, value]) => value != null && !(Array.isArray(value) && value.length === 0),
    ),
  );
  for (const key of unorderedArrayKeys) {
    const value = normalized[key];
    if (Array.isArray(value)) value.sort();
  }
  return normalized;
}

function exactRule(rules: ToolRule[], input: JsonObject): ToolRule | undefined {
  return rules.find((rule) =>
    isDeepStrictEqual(
      normalizedInput(rule.input, rule.unorderedArrayKeys),
      normalizedInput(input, rule.unorderedArrayKeys),
    ),
  );
}

function normalizedText(value: unknown): string {
  return String(value ?? "")
    .normalize("NFKC")
    .toLocaleLowerCase("en-US")
    .replaceAll(/[^\p{L}\p{N}]+/gu, " ")
    .replaceAll(/\s+/gu, " ")
    .trim();
}

function textMatches(query: string, candidate: string): boolean {
  const normalizedQuery = normalizedText(query);
  const normalizedCandidate = normalizedText(candidate);
  if (!normalizedQuery || !normalizedCandidate) return false;
  if (
    normalizedCandidate.includes(normalizedQuery) ||
    normalizedQuery.includes(normalizedCandidate)
  ) {
    return true;
  }
  const queryTokens = normalizedQuery.split(" ").filter((token) => token.length > 1);
  const candidateTokens = new Set(normalizedCandidate.split(" "));
  return queryTokens.length > 0 && queryTokens.every((token) => candidateTokens.has(token));
}

function uniqueObjects(values: JsonObject[]): JsonObject[] {
  const seen = new Set<string>();
  return values.filter((value) => {
    const key = JSON.stringify(value);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function objectArray(value: unknown): JsonObject[] {
  return Array.isArray(value)
    ? value.filter(
        (entry): entry is JsonObject =>
          entry !== null && typeof entry === "object" && !Array.isArray(entry),
      )
    : [];
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === "string")
    : [];
}

function searchDocument(value: JsonObject): string {
  return [
    value.id,
    value.title,
    value.label,
    value.metricId,
    value.term,
    value.definition,
    ...stringArray(value.aliases),
    ...stringArray(value.semanticRefs),
  ]
    .filter((entry) => entry !== undefined)
    .join(" ");
}

function notReady(message: string): JsonObject {
  return {
    candidateFixes: [],
    readyForSql: false,
    sql: "",
    violations: [{ code: "fixture_coverage", message }],
  };
}

export class FixtureWorld {
  private readonly fixture: Fixture;

  constructor(fixture: Fixture) {
    if (fixture.schemaVersion !== 3) {
      throw new Error(`Unsupported fixture schema version: ${String(fixture.schemaVersion)}`);
    }
    this.fixture = fixture;
  }

  hasTool(name: string): boolean {
    return name in this.fixture.tools;
  }

  callTool(name: string, input: JsonObject): JsonObject {
    if (input === null || typeof input !== "object" || Array.isArray(input)) {
      throw new Error(`${name} rejected malformed input for ${this.fixture.taskId}`);
    }
    const rules = this.fixture.tools[name];
    if (!rules) {
      throw new Error(`${name} is not available for ${this.fixture.taskId}`);
    }

    switch (name) {
      case "lookup_metrics":
        return this.lookupMetrics(rules, input);
      case "search_context":
        return this.searchContext(rules, input);
      case "read_context":
        return this.readContext(rules, input);
      case "lookup_glossary_terms":
        return this.lookupGlossary(rules, input);
      case "search_semantic_catalog":
        return this.searchSemanticCatalog(rules, input);
      case "resolve_customer_identity":
        return this.resolveCustomerIdentity(rules, input);
      case "get_customer_summary":
        return this.getCustomerSummary(rules, input);
      case "resolve_semantic_sql":
        return this.resolveSemanticSql(rules, input);
      case "execute_sql":
        return this.executeSql(rules, input);
      default: {
        const rule = exactRule(rules, input);
        if (!rule) return { supported: false };
        return clone(rule.output);
      }
    }
  }

  private lookupMetrics(rules: ToolRule[], input: JsonObject): JsonObject {
    const queries = stringArray(input.queries);
    const catalog = uniqueObjects(
      rules.flatMap((rule) => [
        ...objectArray(rule.output.results),
        ...objectArray(rule.output.metrics),
      ]),
    );
    const matches = catalog.filter((metric) =>
      queries.some((query) => textMatches(query, searchDocument(metric))),
    );
    const limit = typeof input.limit === "number" ? input.limit : 10;
    return {
      results: matches.slice(0, limit).map((metric) => ({
        ...clone(metric),
        supportedQueries: (this.fixture.tools.resolve_semantic_sql ?? [])
          .filter((rule) => stringArray(rule.input.metricIds).includes(String(metric.metricId)))
          .map((rule) => {
            const query = clone(rule.input);
            if (this.fixture.customer) query.customer = this.fixture.customer;
            return query;
          }),
      })),
      truncated: matches.length > limit,
    };
  }

  private searchContext(rules: ToolRule[], input: JsonObject): JsonObject {
    const direct = exactRule(rules, input);
    if (direct) return clone(direct.output);
    const query = typeof input.query === "string" ? input.query : "";
    const terms = stringArray(input.terms);
    const catalog = uniqueObjects(rules.flatMap((rule) => objectArray(rule.output.matches)));
    const matches = catalog.filter((entry) =>
      [query, ...terms].some((term) => textMatches(term, searchDocument(entry))),
    );
    const limit = typeof input.limit === "number" ? input.limit : 5;
    return {
      matches: clone(matches.slice(0, limit)),
      nextStepHint:
        matches.length === 0
          ? "No context memory matched. Continue with other grounded fixture tools."
          : "Read selected context IDs before using their guidance.",
      queryTerms: [query, ...terms].map(normalizedText).filter(Boolean),
      truncated: matches.length > limit,
    };
  }

  private readContext(rules: ToolRule[], input: JsonObject): JsonObject {
    const direct = exactRule(rules, input);
    if (direct) return clone(direct.output);
    const ids = new Set(stringArray(input.ids));
    const memories = uniqueObjects(
      rules.flatMap((rule) => objectArray(rule.output.memories)),
    ).filter((memory) => typeof memory.id === "string" && ids.has(memory.id));
    return {
      contextMemoryReads: memories.map((memory) => ({
        id: memory.id,
        status: memory.status,
        title: memory.title,
      })),
      memories: clone(memories),
      nextStepHint: "Use executable fixture data for current values.",
      totalEstimatedTokens: Math.ceil(JSON.stringify({ memories }).length / 4),
    };
  }

  private lookupGlossary(rules: ToolRule[], input: JsonObject): JsonObject {
    const direct = exactRule(rules, input);
    if (direct) return clone(direct.output);
    const terms = stringArray(input.terms);
    const catalog = uniqueObjects(rules.flatMap((rule) => objectArray(rule.output.terms)));
    const matches = catalog.filter((entry) =>
      terms.some((term) => textMatches(term, searchDocument(entry))),
    );
    const limit = typeof input.limit === "number" ? input.limit : 12;
    return { terms: clone(matches.slice(0, limit)), truncated: matches.length > limit };
  }

  private searchSemanticCatalog(rules: ToolRule[], input: JsonObject): JsonObject {
    const direct = exactRule(rules, input);
    if (direct) return clone(direct.output);
    return {
      entities: [],
      queryCoverage: stringArray(input.queries).map((query) => ({ coverage: "none", query })),
      results: [],
      truncated: false,
    };
  }

  private resolveCustomerIdentity(rules: ToolRule[], input: JsonObject): JsonObject {
    const records = rules.flatMap((rule) => objectArray(rule.output.results));
    return {
      results: stringArray(input.queries).map((query) => {
        const record = records.find(
          (candidate) => normalizedText(candidate.query) === normalizedText(query),
        );
        return record
          ? { ...clone(record), query }
          : { query, candidates: [], needsClarification: false, selected: null };
      }),
    };
  }

  private getCustomerSummary(rules: ToolRule[], input: JsonObject): JsonObject {
    const records = uniqueObjects(
      rules.flatMap((rule) => {
        const customers = objectArray(rule.output.customers);
        return customers.length > 0 ? customers : [rule.output];
      }),
    );
    const customers = stringArray(input.customers).map((identifier) =>
      records.find((record) =>
        [record.vercelTeamId, record.sfdcAccountId, record.customer, record.companyName].some(
          (value) =>
            typeof value === "string" && normalizedText(value) === normalizedText(identifier),
        ),
      ),
    );
    return { customers: clone(customers.filter((record) => record !== undefined)) };
  }

  private resolveSemanticSql(rules: ToolRule[], input: JsonObject): JsonObject {
    const normalized = normalizedInput(input);
    const limit = normalized.limit;
    delete normalized.limit;
    const customer = normalized.customer;
    delete normalized.customer;
    if (customer !== undefined && customer !== this.fixture.customer)
      return notReady("Unknown customer scope for this fixture.");
    if (normalized.includeEmpty === false) delete normalized.includeEmpty;
    if (normalized.time && typeof normalized.time === "object")
      normalized.time = normalizedInput(normalized.time as JsonObject);
    const rule = exactRule(rules, normalized);
    if (rule) {
      const rows = this.fixture.tools.execute_sql.find(
        (query) => query.input.sql === rule.output.sql,
      )?.output.rows;
      if (typeof limit === "number" && Array.isArray(rows) && limit < rows.length)
        return notReady(
          "The requested limit would truncate the result. Increase limit or omit it.",
        );
      return clone(rule.output);
    }
    if (input.mode !== "metric_query") {
      return notReady(
        "This frozen task has no attribute-query fixture for the requested contract.",
      );
    }
    const requested = stringArray(input.metricIds);
    const known = new Set(rules.flatMap((candidate) => stringArray(candidate.input.metricIds)));
    const unknown = requested.filter((metricId) => !known.has(metricId));
    if (unknown.length > 0) {
      return notReady(`No frozen metric fixture exists for: ${unknown.join(", ")}.`);
    }
    return notReady(
      "The metric IDs exist, but this combined or differently shaped query is not represented in the frozen dataset. Read lookup_metrics.supportedQueries for the supported dates and scope; do not infer zero values from missing coverage.",
    );
  }

  private executeSql(rules: ToolRule[], input: JsonObject): JsonObject {
    const rule = exactRule(rules, input);
    if (rule) return clone(rule.output);
    return {
      error: "The SQL is well formed but has no result in this frozen fixture world.",
      errorCategory: "fixture_coverage",
      rows: [],
      success: false,
      truncated: false,
    };
  }
}
