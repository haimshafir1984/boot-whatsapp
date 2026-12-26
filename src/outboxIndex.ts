import type { OutboxMessage } from './storage';

/**
 * In-memory accelerators over the live outbox array (the whole history of a client, tens of thousands of rows after one big campaign).
 * Before this, every lookup was a scan of the whole array, so the work per message grew with the size of the history: a campaign that runs
 * all day got slower all day. Every lookup here is O(1) or O(open rows), and returns exactly what the old scan returned:
 *   - by id / by idempotency key / by provider message id: the FIRST row in array order (what Array.find returned),
 *   - the "open" (non-terminal) rows, in array order (what filtering the array returned).
 *
 * The index never owns data. It revalidates against the array it indexed (same array object, rows only ever appended: new rows at the tail
 * are indexed incrementally; a replaced or shortened array rebuilds everything) and rebuilds completely every SAFETY_REBUILD_MS (5 minutes), so a row that
 * changed through a path that did not tell the index (a status set directly, a provider id assigned elsewhere) is never wrong for longer than
 * that. The write paths that matter tell the index immediately (markOpen / noteMessage).
 *
 * Kill switch: OUTBOX_INDEX=0 in the environment (restart/Deploy of that client) makes every method answer with the original linear scan, with no index state.
 */
export const OUTBOX_INDEX_SAFETY_REBUILD_MS = 300_000;

export class OutboxIndex {
  private source: OutboxMessage[] | null = null;
  private length = 0;
  private builtAt = 0;
  private idPos = new Map<string, number>();
  private idemPos = new Map<string, number>();
  private position = new Map<OutboxMessage, number>();
  private open = new Set<OutboxMessage>();
  private wamidOwner = new Map<string, OutboxMessage>();
  /** Test hook: how many full rebuilds happened. */
  rebuilds = 0;
  /** OUTBOX_INDEX=0: behave exactly like the original scans. */
  private readonly disabled = process.env.OUTBOX_INDEX === '0';
  private static announced = false;

  constructor(
    private readonly getRows: () => OutboxMessage[],
    private readonly isTerminal: (status: OutboxMessage['status']) => boolean,
    private readonly now: () => number = Date.now,
  ) {
    if (!OutboxIndex.announced && process.env.NODE_ENV !== 'test') {
      OutboxIndex.announced = true;
      console.log(`[OUTBOX_INDEX] mode=${this.disabled ? 'off (original scans, OUTBOX_INDEX=0)' : 'on'}`);
    }
  }

  private indexRow(row: OutboxMessage, pos: number): void {
    this.position.set(row, pos);
    if (!this.idPos.has(row.id)) this.idPos.set(row.id, pos);
    if (row.idempotencyKey && !this.idemPos.has(row.idempotencyKey)) this.idemPos.set(row.idempotencyKey, pos);
    if (!this.isTerminal(row.status)) this.open.add(row);
    this.indexWamids(row);
  }

  private indexWamids(row: OutboxMessage): void {
    const claim = (id: string): void => {
      const current = this.wamidOwner.get(id);
      // The owner is the FIRST row in array order, whichever row happened to be noted first.
      if (!current || current === row || (this.position.get(row) ?? Infinity) < (this.position.get(current) ?? Infinity)) this.wamidOwner.set(id, row);
    };
    if (row.providerMessageId) claim(row.providerMessageId);
    for (const entry of row.attemptLog ?? []) {
      if (entry.providerMessageId) claim(entry.providerMessageId);
      for (const extra of entry.providerMessageIds ?? []) claim(extra);
    }
  }

  private rebuild(rows: OutboxMessage[]): void {
    this.idPos = new Map(); this.idemPos = new Map(); this.position = new Map(); this.open = new Set(); this.wamidOwner = new Map();
    for (let i = 0; i < rows.length; i += 1) this.indexRow(rows[i], i);
    this.source = rows; this.length = rows.length; this.builtAt = this.now(); this.rebuilds += 1;
  }

  /** Brings the index up to date with the array. Cheap when nothing changed. */
  private sync(): OutboxMessage[] {
    const rows = this.getRows();
    if (this.source !== rows || rows.length < this.length || this.now() - this.builtAt >= OUTBOX_INDEX_SAFETY_REBUILD_MS) {
      this.rebuild(rows);
    } else if (rows.length > this.length) {
      for (let i = this.length; i < rows.length; i += 1) this.indexRow(rows[i], i);
      this.length = rows.length;
    }
    return rows;
  }

  /** The first row with this id (what rows.find(r => r.id === id) returned). */
  byId(id: string): OutboxMessage | undefined {
    if (this.disabled) return this.getRows().find((row) => row.id === id);
    let rows = this.sync();
    let pos = this.idPos.get(id);
    if (pos !== undefined && rows[pos]?.id !== id) { this.rebuild(rows); rows = this.source as OutboxMessage[]; pos = this.idPos.get(id); }
    return pos === undefined ? undefined : rows[pos];
  }

  /** The first row with this idempotency key. */
  byIdempotencyKey(key: string): OutboxMessage | undefined {
    if (this.disabled) return this.getRows().find((row) => row.idempotencyKey === key);
    let rows = this.sync();
    let pos = this.idemPos.get(key);
    if (pos !== undefined && rows[pos]?.idempotencyKey !== key) { this.rebuild(rows); rows = this.source as OutboxMessage[]; pos = this.idemPos.get(key); }
    return pos === undefined ? undefined : rows[pos];
  }

  /** The first row that carries this provider message id as its own or on any attempt (what the old linear scans found). */
  byWamid(wamid: string, matches: (row: OutboxMessage) => boolean): OutboxMessage | undefined {
    if (this.disabled) return this.getRows().find(matches);
    this.sync();
    const hit = this.wamidOwner.get(wamid);
    if (!hit) return undefined;
    if (matches(hit)) return hit;
    this.rebuild(this.getRows()); // the row no longer carries it: rebuild and look again
    const again = this.wamidOwner.get(wamid);
    return again && matches(again) ? again : undefined;
  }

  /** Position of a row in the array. */
  positionOf(row: OutboxMessage): number | undefined {
    if (this.disabled) return this.getRows().indexOf(row);
    this.sync();
    return this.position.get(row);
  }

  /** The non-terminal rows, in array order. Terminal rows found in the set are dropped from it. */
  openRows(): OutboxMessage[] {
    if (this.disabled) return this.getRows().filter((row) => !this.isTerminal(row.status));
    this.sync();
    const result: OutboxMessage[] = [];
    for (const row of this.open) {
      if (this.isTerminal(row.status)) { this.open.delete(row); continue; }
      result.push(row);
    }
    result.sort((a, b) => (this.position.get(a) ?? 0) - (this.position.get(b) ?? 0));
    return result;
  }

  /** The non-terminal rows that come BEFORE `row` in array order (what blocks it in the per-recipient FIFO). */
  openRowsBefore(row: OutboxMessage): OutboxMessage[] {
    if (this.disabled) {
      const rows = this.getRows();
      const before: OutboxMessage[] = [];
      for (let i = 0; i < rows.length && rows[i] !== row; i += 1) if (!this.isTerminal(rows[i].status)) before.push(rows[i]);
      return before;
    }
    const position = this.positionOf(row) ?? 0;
    return this.openRows().filter((open) => (this.position.get(open) ?? 0) < position);
  }

  /** A row became (or may have become) non-terminal. */
  markOpen(row: OutboxMessage): void {
    if (this.disabled) return;
    this.sync();
    if (this.position.has(row)) this.open.add(row);
  }

  /** A row's provider message ids may have changed. */
  noteMessage(row: OutboxMessage): void {
    if (this.disabled) return;
    this.sync();
    if (this.position.has(row)) this.indexWamids(row);
  }
}
