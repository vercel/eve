export const traceStatusLabels = {
  cancelled: { label: "Cancelled", variant: "secondary" },
  error: { label: "Error", variant: "destructive" },
  failure: { label: "Failed", variant: "warning" },
  running: { label: "Running", variant: "information" },
  success: { label: "Succeeded", variant: "success" },
} as const;
