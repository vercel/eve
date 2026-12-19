import * as core from "#compiled/@workflow/core/index.js";
import { activeInProcessWorkflowShim } from "#hosts/in-process-workflow-shim.js";
import { lock } from "#hosts/workflow/runtime/lock.js";

export * from "#compiled/@workflow/core/index.js";

export const createHook = ((...args: Parameters<typeof core.createHook>) => {
  const shim = activeInProcessWorkflowShim();
  return shim !== undefined ? shim.createHook(...args) : core.createHook(...args);
}) as typeof core.createHook;

export const createWebhook = ((...args: Parameters<typeof core.createWebhook>) => {
  const shim = activeInProcessWorkflowShim();
  return shim !== undefined ? shim.createWebhook(...args) : core.createWebhook(...args);
}) as typeof core.createWebhook;

export const experimental_lock = ((...args: Parameters<typeof core.experimental_lock>) =>
  lock(...(args as Parameters<typeof lock>))) as typeof core.experimental_lock;

export const getWorkflowMetadata = (() => {
  const shim = activeInProcessWorkflowShim();
  return shim !== undefined ? shim.getWorkflowMetadata() : core.getWorkflowMetadata();
}) as typeof core.getWorkflowMetadata;

export const sleep = ((...args: Parameters<typeof core.sleep>) => {
  const shim = activeInProcessWorkflowShim();
  return shim !== undefined ? shim.sleep(...args) : core.sleep(...args);
}) as typeof core.sleep;
