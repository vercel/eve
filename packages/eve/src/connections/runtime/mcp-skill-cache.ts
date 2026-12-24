import type { ConnectionSkillMetadata } from "#shared/connection-types.js";

const maxBytes = 256 * 1024;
export const maxSkillAgeMs = 300_000;

type Catalog = { entries: readonly ConnectionSkillMetadata[]; expiresAt: number };

export class McpSkillCache<Manifest extends { uri: string }> {
  #files = new Map<string, { manifest: Manifest; expiresAt: number; bytes: number }>();
  #bytes = 0;
  #catalog?: Catalog;
  #pending?: Promise<Catalog & { staged: McpSkillCache<Manifest> }>;

  get(uri: string): Manifest | undefined {
    const entry = this.#files.get(uri);
    return entry && entry.expiresAt > Date.now() ? entry.manifest : undefined;
  }

  store(manifest: Manifest, expiresAt: number): void {
    const prior = this.#files.get(manifest.uri);
    if (prior) {
      this.#files.delete(manifest.uri);
      this.#bytes -= prior.bytes;
    }
    if (expiresAt <= Date.now()) return;
    const bytes = Buffer.byteLength(JSON.stringify(manifest));
    if (bytes > maxBytes) return;
    while (this.#bytes + bytes > maxBytes || this.#files.size >= 512) {
      const oldest = this.#files.values().next().value;
      if (!oldest) break;
      this.#files.delete(oldest.manifest.uri);
      this.#bytes -= oldest.bytes;
    }
    this.#files.set(manifest.uri, { manifest, bytes, expiresAt });
    this.#bytes += bytes;
  }

  async list(load: () => Promise<Catalog & { staged: McpSkillCache<Manifest> }>) {
    if (this.#catalog && this.#catalog.expiresAt > Date.now()) return this.#catalog.entries;
    if (this.#pending) return (await this.#pending).entries;
    this.#pending = load();
    try {
      const { staged, ...catalog } = await this.#pending;
      for (const entry of staged.#files.values())
        entry.expiresAt = Math.min(entry.expiresAt, catalog.expiresAt);
      this.#files = staged.#files;
      this.#bytes = staged.#bytes;
      if (Buffer.byteLength(JSON.stringify(catalog.entries)) <= maxBytes) this.#catalog = catalog;
      return catalog.entries;
    } finally {
      this.#pending = undefined;
    }
  }

  async refresh(load: () => Promise<{ skill: Manifest; ttlMs?: number }>): Promise<Manifest> {
    const before = this.#files;
    const { skill, ttlMs } = await load();
    if (before === this.#files) this.store(skill, Date.now() + Math.min(ttlMs ?? 0, maxSkillAgeMs));
    return skill;
  }
}
