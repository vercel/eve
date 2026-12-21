export const UPLOAD_REF_SCHEME = "eve-upload:";

const UPLOAD_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const UPLOAD_REF_PREFIX = /^\s*eve-upload:/i;

export function isValidUploadId(value: string): boolean {
  return UPLOAD_ID_PATTERN.test(value);
}

export function createUploadRef(id: string): string {
  if (!isValidUploadId(id)) {
    throw new RangeError(`Invalid upload id: ${JSON.stringify(id)}.`);
  }
  return `${UPLOAD_REF_SCHEME}${id}`;
}

export function hasUploadRefScheme(data: unknown): boolean {
  return typeof data === "string" && UPLOAD_REF_PREFIX.test(data);
}

export function parseUploadRef(data: unknown): string | undefined {
  if (typeof data !== "string" || !data.startsWith(UPLOAD_REF_SCHEME)) {
    return undefined;
  }
  const id = data.slice(UPLOAD_REF_SCHEME.length);
  return isValidUploadId(id) ? id : undefined;
}

export function uploadStreamNamespace(uploadId: string): string {
  if (!isValidUploadId(uploadId)) {
    throw new RangeError(`Invalid upload id: ${JSON.stringify(uploadId)}.`);
  }
  return `eve.upload.${uploadId}`;
}
