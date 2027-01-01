export const URL_GRANTS_METADATA_KEY = "eve.urlGrants";

export interface UrlGrant {
  readonly url: string;
  readonly tool?: string;
}
