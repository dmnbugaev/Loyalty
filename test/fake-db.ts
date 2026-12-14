import { Param, SQL, StringChunk } from "drizzle-orm";
import { importBatches, importedRecords, members } from "../src/database/schema.js";

export interface Extracted {
  texts: string[];
  columns: string[];
  params: unknown[];
}

/** Collects literal text, column names and bind values from a Drizzle SQL tree. */
function extractSql(node: unknown, out: Extracted): void {
  if (node instanceof SQL) {
    for (const chunk of node.queryChunks) extractSql(chunk, out);
  } else if (node instanceof StringChunk) {
    out.texts.push(...node.value);
  } else if (node instanceof Param) {
    out.params.push(node.value);
  } else if (typeof node === "string") {
    // Drizzle keeps interpolated raw strings as plain string chunks.
    out.params.push(node);
  } else if (node !== null && typeof node === "object" && "name" in node) {
    const name = (node as { name: unknown }).name;
    if (typeof name === "string") out.columns.push(name);
  }
}

export function extract(condition: unknown): Extracted {
  const out: Extracted = { texts: [], columns: [], params: [] };
  extractSql(condition, out);
  return out;
}

export interface FakeDbState {
  members: Record<string, unknown>[];
  accounts: Record<string, unknown>[];
  batches: Record<string, unknown>[];
  records: Record<string, unknown>[];
  cardSeq: number;
  /** Test hook simulating a concurrent transaction committing a link first. */
  onMemberUpdate: null | ((member: Record<string, unknown>) => void);
  /** Test hook: the next insert into this table throws the given error (e.g. 23505). */
  failNextInsert: null | { label: string; error: () => Error; once: boolean };
  /** Ordered operation log: lock:/select:/insert:/update: markers. */
  opLog: string[];
}

/**
 * Minimal in-memory stand-in for the Drizzle handle: supports the chained
 * calls the import/sync services make (insert/select/update/transaction,
 * guarded link update, onConflictDoNothing, advisory locks). Advisory locks
 * are modeled as a FIFO mutex per key, released when the fake transaction
 * ends, so concurrent-writer tests observe real serialization.
 */
export function createFakeDb() {
  const state: FakeDbState = {
    members: [],
    accounts: [],
    batches: [],
    records: [],
    cardSeq: 1000000,
    onMemberUpdate: null,
    failNextInsert: null,
    opLog: [],
  };

  const refsOf = (m: Record<string, unknown>): Record<string, unknown> =>
    (m.externalRefs ?? {}) as Record<string, unknown>;

  const lockTails = new Map<string, Promise<void>>();
  const acquireLock = async (key: string, releases: Array<() => void>): Promise<void> => {
    const tail = lockTails.get(key) ?? Promise.resolve();
    let release!: () => void;
    const mine = new Promise<void>((resolve) => {
      release = resolve;
    });
    lockTails.set(key, tail.then(() => mine));
    await tail;
    state.opLog.push(`lock:${key}`);
    releases.push(() => release());
  };

  const runExecute = async (query: unknown, releases: Array<() => void>) => {
    const c = extract(query);
    if (c.texts.some((t) => t.includes("pg_advisory_xact_lock"))) {
      const keyParam = c.params.find(
        (p): p is string => typeof p === "string" && p.includes("ms-counterparty"),
      );
      const key = keyParam ?? "unknown";
      await acquireLock(key, releases);
      return { rows: [] };
    }
    // nextCardNumber() issues a raw `execute` for max(card_number)+1.
    state.cardSeq += 1;
    return { rows: [{ next: state.cardSeq }] };
  };

  const insertInto = (store: Record<string, unknown>[], label: string) => ({
    values: (v: Record<string, unknown>) => {
      const exec = async () => {
        const failure = state.failNextInsert;
        if (failure && failure.label === label) {
          if (failure.once) state.failNextInsert = null;
          throw failure.error();
        }
        state.opLog.push(`insert:${label}`);
        const record = { id: crypto.randomUUID(), ...v };
        store.push(record);
        return record;
      };
      return {
        returning: async () => [await exec()],
        onConflictDoNothing: () => ({
          // oxlint-disable-next-line no-thenable
          then: (resolve: (v: unknown) => void, reject: (e: unknown) => void) =>
            exec().then(resolve, reject),
        }),
        // Drizzle query builders are awaitable; the fake mirrors that.
        // oxlint-disable-next-line no-thenable
        then: (resolve: (v: unknown) => void, reject: (e: unknown) => void) =>
          exec().then(resolve, reject),
      };
    },
  });

  const db = {
    transaction: async (cb: (tx: unknown) => Promise<unknown>) => {
      const releases: Array<() => void> = [];
      const tx = { ...db, execute: (q: unknown) => runExecute(q, releases) };
      // Rollback model: appended rows are truncated back on error (in-place
      // mutations of pre-existing rows are NOT restored — no test needs it).
      const snapshot = {
        members: state.members.length,
        accounts: state.accounts.length,
        records: state.records.length,
        cardSeq: state.cardSeq,
      };
      try {
        return await cb(tx);
      } catch (error) {
        state.members.length = snapshot.members;
        state.accounts.length = snapshot.accounts;
        state.records.length = snapshot.records;
        state.cardSeq = snapshot.cardSeq;
        throw error;
      } finally {
        for (const release of releases) release();
      }
    },
    execute: (q: unknown) => runExecute(q, []),
    insert: (table: unknown) => {
      if (table === members) return insertInto(state.members, "members");
      if (table === importBatches) return insertInto(state.batches, "importBatches");
      if (table === importedRecords) return insertInto(state.records, "importedRecords");
      return insertInto(state.accounts, "accounts");
    },
    select: (cols?: Record<string, unknown>) => ({
      from: (table: unknown) => {
        const make = (): Record<string, unknown> => ({
          innerJoin: () => make(),
          where: (condition: unknown) => {
            const run = async () => {
              if (table !== members) return [];
              const c = extract(condition);
              const isPending =
                c.texts.some((t) => t.includes("msCounterpartyId")) &&
                c.texts.some((t) => t.includes("is null"));
              const isMsOwner =
                !isPending && c.texts.some((t) => t.includes("msCounterpartyId"));
              let found: Record<string, unknown>[] = [];
              if (isPending) {
                state.opLog.push("select:pending-no-msid");
                const [tenantId] = c.params as [string];
                found = state.members.filter(
                  (m) => m.tenantId === tenantId && refsOf(m).msCounterpartyId == null,
                );
              } else if (isMsOwner) {
                state.opLog.push("select:msid-owner");
                const [tenantId, msId] = c.params as [string, string];
                const hit = state.members.find(
                  (m) => m.tenantId === tenantId && refsOf(m).msCounterpartyId === msId,
                );
                found = hit ? [hit] : [];
              } else if (c.columns.includes("phone")) {
                state.opLog.push("select:phone");
                const [tenantId, phone] = c.params as [string, string];
                const hit = state.members.find(
                  (m) => m.tenantId === tenantId && m.phone === phone,
                );
                found = hit ? [hit] : [];
              } else if (c.columns.includes("id")) {
                state.opLog.push("select:id");
                const hit = state.members.find((m) => m.id === c.params[0]);
                found = hit ? [hit] : [];
              }
              if (cols && "member" in cols) {
                return found.map((m) => ({ member: { ...m }, slug: "bunker" }));
              }
              return found.map((m) => ({ ...m, memberId: m.id }));
            };
            return {
              limit: async () => run(),
              // oxlint-disable-next-line no-thenable
              then: (resolve: (v: unknown) => void, reject: (e: unknown) => void) =>
                run().then(resolve, reject),
            };
          },
        });
        return make();
      },
    }),
    update: (table: unknown) => ({
      set: (v: Record<string, unknown>) => ({
        where: (condition: unknown) => {
          if (table === members) {
            // Guarded msCounterpartyId link: applies only while the slot is
            // still empty; onMemberUpdate simulates a lost race.
            const c = extract(condition);
            const target = state.members.find((m) => m.id === c.params[0]);
            const applied = (() => {
              if (!target) return [];
              state.onMemberUpdate?.(target);
              const refs = refsOf(target);
              if (refs.msCounterpartyId != null) return [];
              state.opLog.push("update:member-link");
              const link = extract(v.externalRefs);
              target.externalRefs = { ...refs, msCounterpartyId: link.params[0] };
              target.updatedAt = new Date();
              return [{ id: target.id }];
            })();
            return {
              returning: async () => applied,
              // oxlint-disable-next-line no-thenable
              then: (resolve: (v: unknown) => void, reject: (e: unknown) => void) =>
                Promise.resolve(applied).then(resolve, reject),
            };
          }
          state.batches[0] = { ...state.batches[0], ...v };
          // oxlint-disable-next-line no-thenable
          return { then: (resolve: () => void) => Promise.resolve().then(resolve) };
        },
      }),
    }),
  };
  return { db, state };
}
