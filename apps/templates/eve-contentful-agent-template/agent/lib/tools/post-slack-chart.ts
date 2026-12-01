import { defineTool } from "eve/tools";
import { z } from "zod";

import {
  postVisualization,
  visualizationOutputSchema,
} from "../integrations/slack/visualizations/post";

const labelSchema = z.string().trim().min(1).max(20);
const axisLabelSchema = z.string().trim().min(1).max(50).nullable();

/* Escape the three characters Slack mrkdwn reads as control sequences. */
const escapeText = (value: string): string =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");

const seriesSchema = z.strictObject({
  name: labelSchema.describe("Unique series name, at most 20 characters."),
  values: z
    .array(z.number())
    .min(1)
    .max(20)
    .describe(
      "One finite number per category, in the same order. Negative values are allowed. Do not substitute zero for missing data."
    ),
});

const cartesianSchema = z
  .strictObject({
    categories: z
      .array(labelSchema)
      .min(1)
      .max(20)
      .describe(
        "Unique category labels in display order, at most 20 characters each. Order time periods chronologically."
      ),
    series: z.array(seriesSchema).min(1).max(12),
    type: z.enum(["bar", "line", "area"]),
    xLabel: axisLabelSchema.describe(
      "X-axis title including units where relevant. Null omits it."
    ),
    yLabel: axisLabelSchema.describe(
      "Y-axis title including units where relevant. Null omits it."
    ),
  })
  .superRefine((chart, ctx) => {
    if (new Set(chart.categories).size !== chart.categories.length) {
      ctx.addIssue({
        code: "custom",
        message: "Category labels must be unique.",
        path: ["categories"],
      });
    }
    if (
      new Set(chart.series.map(({ name }) => name)).size !== chart.series.length
    ) {
      ctx.addIssue({
        code: "custom",
        message: "Series names must be unique.",
        path: ["series"],
      });
    }
    for (const [index, series] of chart.series.entries()) {
      if (series.values.length !== chart.categories.length) {
        ctx.addIssue({
          code: "custom",
          message: "Each series must have exactly one value per category.",
          path: ["series", index, "values"],
        });
      }
    }
  });

const pieSchema = z.strictObject({
  segments: z
    .array(
      z.strictObject({
        label: labelSchema,
        value: z
          .number()
          .positive()
          .describe(
            "Positive weight for this slice; Slack computes percentages from all weights."
          ),
      })
    )
    .min(1)
    .max(12),
  type: z.literal("pie"),
});

const chartSchema = z.discriminatedUnion("type", [cartesianSchema, pieSchema]);

type Chart = z.infer<typeof chartSchema>;

/* Maps series values to category labels by index and omits null axis titles. */
const chartBlock = (title: string, chart: Chart) => ({
  chart:
    chart.type === "pie"
      ? chart
      : {
          axis_config: {
            categories: chart.categories,
            ...(chart.xLabel !== null && { x_label: chart.xLabel }),
            ...(chart.yLabel !== null && { y_label: chart.yLabel }),
          },
          series: chart.series.map(({ name, values }) => ({
            data: chart.categories.map((label, index) => ({
              label,
              value: values[index],
            })),
            name,
          })),
          type: chart.type,
        },
  title,
  type: "data_visualization" as const,
});

/* Readable alternative with every label, weight, and axis title, which Slack block rejection falls back to. */
const chartText = (
  title: string,
  summary: string | null,
  chart: Chart
): string => {
  const lines =
    chart.type === "pie"
      ? chart.segments.map(({ label, value }) => `${label}: ${value}`)
      : [
          ...(chart.xLabel ? [`X-axis: ${chart.xLabel}`] : []),
          ...(chart.yLabel ? [`Y-axis: ${chart.yLabel}`] : []),
          ...chart.categories.map(
            (label, index) =>
              `${label}: ${chart.series.map(({ name, values }) => `${name}=${values[index]}`).join("; ")}`
          ),
        ];
  return [summary, title, ...lines]
    .filter((line): line is string => Boolean(line))
    .map(escapeText)
    .join("\n");
};

/**
 * Posts one native Slack chart using data already retrieved or supplied by the user.
 *
 * @remarks Posts a native block and its text alternative through {@link postVisualization};
 * an explicit block rejection gets one text-only fallback. Successful delivery ends the turn.
 */
export default defineTool({
  description:
    "Post a bar, line, area, or pie chart in the current Slack thread to show comparisons, trends, or proportions. Use retrieved or user-supplied data. Keep accompanying text brief and let the chart carry the answer; put any needed commentary in summary. Bar compares categories; line shows trends; area series overlap rather than stack; pie shows positive parts of a whole. Use a table when individual records or links matter. If posting fails, explain the failure.",
  endsTurn: (output) => output.posted,
  execute({ chart, summary, title }, ctx) {
    return postVisualization(ctx, {
      blocks: [
        ...(summary
          ? [
              {
                text: {
                  text: summary,
                  type: "mrkdwn" as const,
                  verbatim: true,
                },
                type: "section" as const,
              },
            ]
          : []),
        chartBlock(title, chart),
      ],
      text: chartText(title, summary, chart),
    });
  },
  inputSchema: z.strictObject({
    chart: chartSchema.describe(
      "One chart. Maximum 12 series and 20 categories, or 12 pie segments. Every series must have one value per category. Shorten labels without making them ambiguous; do not silently omit data to fit limits."
    ),
    summary: z
      .string()
      .trim()
      .min(1)
      .max(1000)
      .nullable()
      .describe(
        "Optional brief takeaway or clarification, usually one sentence. Explain methodology only when requested or when a limitation materially affects interpretation. Null omits it. Put any needed commentary here."
      ),
    title: z
      .string()
      .trim()
      .min(1)
      .max(50)
      .describe(
        "Visible chart title, at most 50 characters. Make the measure and relevant time window clear, such as MRR by plan for September 2026."
      ),
  }),
  outputSchema: visualizationOutputSchema,
});
