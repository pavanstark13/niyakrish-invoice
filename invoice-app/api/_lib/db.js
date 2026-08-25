// Shared Postgres access for all API routes.
//
// Uses @neondatabase/serverless's Pool (WebSocket-based) rather than the simpler `neon()`
// HTTP tagged-template client, because several endpoints need real interactive transactions
// (e.g. atomically claim the next invoice number *and* insert the invoice in one commit) —
// not just a batch of independent queries.
import { Pool } from '@neondatabase/serverless';

let pool;
function getPool() {
  if (!pool) {
    if (!process.env.DATABASE_URL) {
      throw new Error('DATABASE_URL is not set — connect a database in the Vercel Storage tab.');
    }
    pool = new Pool({ connectionString: process.env.DATABASE_URL });
  }
  return pool;
}

// One-off query outside a transaction.
export async function query(text, params) {
  const client = await getPool().connect();
  try {
    return await client.query(text, params);
  } finally {
    client.release();
  }
}

// Runs `fn(client)` inside BEGIN/COMMIT, rolling back on any thrown error. `fn` should use
// the passed `client` for every query so they all share the same transaction.
export async function withTransaction(fn) {
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch {}
    throw e;
  } finally {
    client.release();
  }
}

// Raises a sequence counter to at least the highest number already present in the table it
// numbers, so the next claim cannot collide with a row that already exists.
//
// The counter and the table drift apart easily — a record imported or restored under its
// original number, a number typed in by hand, a counter reset. Once `sequences.value` sits
// below `MAX(invoice_no)`, nextSeq() hands back a number that is already taken: the INSERT
// dies on the UNIQUE index (the save appears to do nothing), or the client sees that number
// already in its list and issues an UPDATE instead — silently overwriting a real invoice.
// Calling this first, inside the same transaction, closes that gap permanently.
//
// `table`/`column` are SQL identifiers, so they are interpolated rather than parameterised;
// callers pass string literals only, never anything derived from a request.
export async function syncSeqToMax(client, key, table, column) {
  await client.query(
    `UPDATE sequences SET value = GREATEST(value, COALESCE((
       SELECT MAX(NULLIF(regexp_replace(${column}, '\\D', '', 'g'), '')::bigint)
       FROM ${table}
     ), 0)) WHERE key = $1`,
    [key]
  );
}

// Atomically claims the next value for a sequence key (invoice_seq/quote_seq/po_seq/gp_seq)
// inside an existing transaction client — call this from within withTransaction() alongside
// the record insert so the claim and the insert commit together.
export async function nextSeq(client, key) {
  const { rows } = await client.query(
    'UPDATE sequences SET value = value + 1 WHERE key = $1 RETURNING value',
    [key]
  );
  if (!rows.length) throw new Error(`Unknown sequence key: ${key}`);
  return rows[0].value;
}
