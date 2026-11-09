export const INLINE_CURSOR_BYTES = 1536;
export const CURSOR_TTL_MS = 60 * 60 * 1000;
export const MAX_CURSOR_BYTES = 2 * 1024 * 1024;
const MAX_STORED_BYTES = 64 * 1024 * 1024;
const MAX_STORED_CURSORS = 128;
const CHUNK_BYTES = 128 * 1024;
export const CURSOR_SCHEMA = `CREATE TABLE read_cursors(id TEXT PRIMARY KEY,binding TEXT NOT NULL,resolved TEXT NOT NULL,expires INTEGER NOT NULL,bytes INTEGER NOT NULL);
CREATE INDEX read_cursor_expiry ON read_cursors(expires);
CREATE TABLE read_cursor_chunks(id TEXT NOT NULL,part INTEGER NOT NULL,data BLOB NOT NULL,PRIMARY KEY(id,part));`;

/** Derived read state only: no refs, object registrations, or version stamps. */
export class ReadCursorState {
  constructor(private readonly storage: DurableObjectStorage) {}
  prune(now = Date.now()) {
    this.storage.transactionSync(() => {
      this.storage.sql.exec(
        "DELETE FROM read_cursor_chunks WHERE id IN (SELECT id FROM read_cursors WHERE expires<=?)",
        now,
      );
      this.storage.sql.exec("DELETE FROM read_cursors WHERE expires<=?", now);
    });
  }
  nextExpiry() {
    return this.storage.sql
      .exec<{ at: number | null }>(
        "SELECT MIN(expires) AS at FROM read_cursors",
      )
      .one().at;
  }
  put(
    binding: string,
    resolved: string,
    bytes: Uint8Array,
  ): { token: string } | { limit: string } {
    if (
      !/^[0-9a-f]{64}$/.test(binding) ||
      !/^[0-9a-f]{40}$/.test(resolved) ||
      !bytes.length ||
      bytes.length > MAX_CURSOR_BYTES
    )
      return { limit: "max_cursor_bytes" };
    this.prune();
    return this.storage.transactionSync(() => {
      const used = this.storage.sql
        .exec<{ count: number; bytes: number }>(
          "SELECT COUNT(*) AS count,COALESCE(SUM(bytes),0) AS bytes FROM read_cursors",
        )
        .one();
      if (used.count >= MAX_STORED_CURSORS)
        return { limit: "max_stored_cursors" };
      if (used.bytes + bytes.length > MAX_STORED_BYTES)
        return { limit: "max_cursor_storage_bytes" };
      const token = crypto.randomUUID().replaceAll("-", "");
      this.storage.sql.exec(
        "INSERT INTO read_cursors VALUES(?,?,?,?,?)",
        token,
        binding,
        resolved,
        Date.now() + CURSOR_TTL_MS,
        bytes.length,
      );
      for (
        let offset = 0, part = 0;
        offset < bytes.length;
        offset += CHUNK_BYTES, part++
      )
        this.storage.sql.exec(
          "INSERT INTO read_cursor_chunks VALUES(?,?,?)",
          token,
          part,
          bytes.slice(offset, offset + CHUNK_BYTES).buffer,
        );
      return { token };
    });
  }
  get(
    token: string,
  ): { binding: string; resolved: string; bytes: Uint8Array } | null {
    if (!/^[0-9a-f]{32}$/.test(token)) return null;
    this.prune();
    const row = this.storage.sql
      .exec<{ binding: string; resolved: string; bytes: number }>(
        "SELECT binding,resolved,bytes FROM read_cursors WHERE id=?",
        token,
      )
      .toArray()[0];
    if (!row || row.bytes > MAX_CURSOR_BYTES) return null;
    const bytes = new Uint8Array(row.bytes);
    let offset = 0,
      part = 0;
    for (const chunk of this.storage.sql.exec<{
      part: number;
      data: ArrayBuffer;
    }>(
      "SELECT part,data FROM read_cursor_chunks WHERE id=? ORDER BY part",
      token,
    )) {
      const value = new Uint8Array(chunk.data);
      if (chunk.part !== part++ || offset + value.length > bytes.length)
        return null;
      bytes.set(value, offset);
      offset += value.length;
    }
    return offset === bytes.length
      ? { binding: row.binding, resolved: row.resolved, bytes }
      : null;
  }
}
