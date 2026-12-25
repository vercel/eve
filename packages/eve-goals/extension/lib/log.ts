export function log(event: string, fields: Record<string, unknown> = {}): void {
  console.log(
    JSON.stringify({
      event,
      deployment: process.env.VERCEL_DEPLOYMENT_ID,
      at: new Date().toISOString(),
      ...fields,
    }),
  );
}
