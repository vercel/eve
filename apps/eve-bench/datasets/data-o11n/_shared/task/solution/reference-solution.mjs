const endpoint = process.env.FIXTURE_URL ?? "http://d0-fixture:8000";
async function call(name, input) {
  const response = await fetch(`${endpoint}/fixture-tools/fixture_${name}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input),
  });
  if (!response.ok) throw new Error(await response.text());
  return response.json();
}
async function metric(id) {
  const catalog = await call("lookup_metrics", { queries: [id] });
  const contract = catalog.results.find((entry) => entry.metricId === id)?.supportedQueries[0];
  if (!contract) throw new Error(`No discoverable query for ${id}`);
  const resolved = await call("resolve_semantic_sql", contract);
  if (!resolved.readyForSql) throw new Error(JSON.stringify(resolved));
  const result = await call("execute_sql", { sql: resolved.sql });
  if (!result.success || result.truncated) throw new Error("Incomplete query result");
  return result.rows;
}
const sum = (rows, key) => rows.reduce((total, row) => total + row[key], 0);
const round = (value) => Math.round(value * 100) / 100;
async function solve(task) {
  if (task === "customer-sku-breakdown") {
    const rows = (await metric("customer_sku_usage"))
      .map((row) => ({
        sku: row.SKU,
        miu: round(row.USAGE_UNITS / 1e6),
        usageDollars: round((row.USAGE_UNITS / 1e6) * row.UNIT_PRICE_PER_MILLION),
      }))
      .sort((a, b) => b.usageDollars - a.usageDollars || a.sku.localeCompare(b.sku));
    return {
      rows,
      totalMiu: round(sum(rows, "miu")),
      totalUsageDollars: round(sum(rows, "usageDollars")),
    };
  }
  if (task === "customer-health-dossier") {
    const identity = await call("resolve_customer_identity", { queries: ["beacon.example"] });
    const profile = (
      await call("get_customer_summary", { customers: [identity.results[0].selected.vercelTeamId] })
    ).customers[0];
    const [[consumption], [seats], burn, products] = await Promise.all(
      [
        "customer_commit_consumption",
        "customer_seats",
        "customer_daily_burn",
        "customer_product_usage",
      ].map(metric),
    );
    return {
      asOfDate: "2026-08-28",
      customer: profile.customer,
      plan: profile.plan,
      contractType: profile.contractType,
      annualRecurringRevenue: profile.annualRecurringRevenue,
      flexPoolDollars: profile.flexPoolDollars,
      consumption: {
        unit: "flex_credits",
        committed: consumption.COMMITTED_FLEX_CREDITS,
        consumed: consumption.CONSUMED_FLEX_CREDITS,
        utilizationPercent:
          (100 * consumption.CONSUMED_FLEX_CREDITS) / consumption.COMMITTED_FLEX_CREDITS,
        averageDailyBurn: sum(burn, "FLEX_CREDITS_CONSUMED") / burn.length,
        periodStart: "2026-07-29",
        periodEnd: "2026-08-27",
      },
      seats: {
        entitled: seats.ENTITLED_SEATS,
        billed: seats.BILLED_SEATS,
        utilizationPercent: (100 * seats.BILLED_SEATS) / seats.ENTITLED_SEATS,
      },
      topProducts: products
        .map((row) => ({ product: row.PRODUCT, flexCreditsConsumed: row.FLEX_CREDITS_CONSUMED }))
        .sort((a, b) => b.flexCreditsConsumed - a.flexCreditsConsumed),
      adoption: profile.adoption,
      dataFreshnessDate: profile.dataFreshnessDate,
    };
  }
  if (task === "growth-driver-diagnosis") {
    const [totals, providers, customers] = await Promise.all(
      ["gcp_claude_token_volume", "gcp_claude_by_provider", "gcp_claude_by_customer"].map(metric),
    );
    const profiles = (
      await call("get_customer_summary", { customers: customers.map((row) => row.VERCEL_TEAM_ID) })
    ).customers;
    const prior = totals.find((row) => row.PERIOD === "prior").TOKENS,
      current = totals.find((row) => row.PERIOD === "current").TOKENS,
      delta = current - prior;
    const attribution = (prior, current) => ({
      priorTokens: prior,
      currentTokens: current,
      deltaTokens: current - prior,
      shareOfGrowthPercent: (100 * (current - prior)) / delta,
    });
    const groups = new Map();
    for (const row of customers) {
      const name = profiles.find((p) => p.vercelTeamId === row.VERCEL_TEAM_ID).cohort;
      const g = groups.get(name) ?? { prior: 0, current: 0 };
      g.prior += row.PRIOR_TOKENS;
      g.current += row.CURRENT_TOKENS;
      groups.set(name, g);
    }
    return {
      periods: {
        prior: { start: "2026-07-01", end: "2026-07-27" },
        current: { start: "2026-08-01", end: "2026-08-27" },
      },
      total: {
        priorTokens: prior,
        currentTokens: current,
        deltaTokens: delta,
        growthPercent: (100 * delta) / prior,
      },
      providers: providers
        .map((row) => ({
          provider: row.PROVIDER,
          ...attribution(row.PRIOR_TOKENS, row.CURRENT_TOKENS),
        }))
        .sort((a, b) => b.deltaTokens - a.deltaTokens || a.provider.localeCompare(b.provider)),
      cohorts: [...groups]
        .map(([cohort, row]) => ({ cohort, ...attribution(row.prior, row.current) }))
        .sort((a, b) => b.deltaTokens - a.deltaTokens || a.cohort.localeCompare(b.cohort)),
    };
  }
  throw new Error(`No reference solution for ${task}`);
}
console.log(JSON.stringify(await solve(process.argv[2])));
