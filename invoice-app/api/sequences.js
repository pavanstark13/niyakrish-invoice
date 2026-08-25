// Non-mutating preview of "what the next number would currently be" — for display in the
// builder forms' number field before the record is actually saved. The real, collision-safe
// number is only assigned at save time via nextSeq() inside each create endpoint's
// transaction; this is purely cosmetic and can be stale by the time of save if another device
// saves in between (expected and harmless — the create response carries the real number).
//   GET /api/sequences?key=invoice_seq
//
// The preview is the greater of the stored counter and the highest number already issued,
// plus one. Reading the counter alone was wrong whenever the two had drifted apart (see
// syncSeqToMax in _lib/db.js): the builder would show a number that already belonged to a
// saved invoice, and saving over it overwrote that invoice instead of creating a new one.
import { query } from './_lib/db.js';
import { requireAuth } from './_lib/auth.js';

// key -> the table/column it numbers, so the preview can account for records whose numbers
// never went through the counter (imports, restores, manually typed numbers).
const ISSUED_BY_KEY = {
  invoice_seq: { table: 'invoices', column: 'invoice_no' },
  quote_seq:   { table: 'quotations', column: 'quote_no' },
  po_seq:      { table: 'purchase_orders', column: 'po_no' },
  gp_seq:      { table: 'gate_passes', column: 'gp_no' },
};

export default async function handler(req, res) {
  if (!requireAuth(req, res)) return;
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });

  const key = req.query.key;
  const issued = ISSUED_BY_KEY[key];
  if (!issued) return res.status(400).json({ error: 'Unknown sequence key' });

  const { rows: [row] } = await query(
    `SELECT GREATEST(
       (SELECT value FROM sequences WHERE key = $1),
       COALESCE((
         SELECT MAX(NULLIF(regexp_replace(${issued.column}, '\\D', '', 'g'), '')::bigint)
         FROM ${issued.table}
       ), 0)
     ) AS value`,
    [key]
  );
  res.status(200).json({ next: Number(row?.value || 0) + 1 });
}
