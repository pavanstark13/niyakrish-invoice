// Invoice routes, dispatched by method + ?no= / ?action= (see api/auth.js for why not a
// path segment).
//
//   GET    /api/invoices                  list
//   POST   /api/invoices                  create — server assigns invoice_no atomically,
//                                         unless body.manualNumber is true, in which case
//                                         body.invoiceNo is used verbatim (409 if taken)
//   GET    /api/invoices?no=779           get one
//   PUT    /api/invoices?no=779           update (content only — paid_amount/status untouched)
//   DELETE /api/invoices?no=779           delete
//   POST   /api/invoices?action=mark-paid body: { invoiceNo } — mark fully paid + record payment
import { query, withTransaction, nextSeq, syncSeqToMax } from './_lib/db.js';
import { requireAuth } from './_lib/auth.js';
import { invoiceRowToJson } from './_lib/serialize.js';
import { loadCatalog, auditRates, previousRateKeys, offCatalogMessage } from './_lib/pricing.js';

async function listInvoices(req, res) {
  // Ordered by the NUMBER in invoice_no, not the text. invoice_no is text (it has to be —
  // manual numbers like "779-A" exist), and text ordering puts '999' above '1678', so once
  // numbering crossed 1000 the newest invoices stopped being the newest rows in every list
  // built from this response. Anything with no digits at all sorts last, by its own text.
  const { rows: invoices } = await query(
    `SELECT * FROM invoices
     ORDER BY NULLIF(regexp_replace(invoice_no, '\\D', '', 'g'), '')::bigint NULLS LAST, invoice_no`
  );
  if (!invoices.length) return res.status(200).json([]);
  const { rows: allRows } = await query(
    'SELECT * FROM invoice_rows WHERE invoice_id = ANY($1) ORDER BY invoice_id, position',
    [invoices.map(i => i.id)]
  );
  const rowsByInvoice = new Map();
  for (const r of allRows) {
    if (!rowsByInvoice.has(r.invoice_id)) rowsByInvoice.set(r.invoice_id, []);
    rowsByInvoice.get(r.invoice_id).push(r);
  }
  res.status(200).json(invoices.map(inv => invoiceRowToJson(inv, rowsByInvoice.get(inv.id) || [])));
}

// A number typed in the builder's MANUAL mode. Digits get the same 3-wide zero padding the
// auto sequence produces, so "80" and "080" can't end up as two different invoices; anything
// else (e.g. "779-A") is kept verbatim.
function normalizeManualNo(raw) {
  const no = String(raw ?? '').trim();
  return /^\d+$/.test(no) ? no.padStart(3, '0') : no;
}

// Checks every row against the customer's agreed rate catalog and returns the per-row audit
// to persist. Throws a 409 when a row bills something other than the agreed rate and nobody
// has taken responsibility for it.
//
// The rule is deliberately strict — *any* difference from the agreed rate needs approval, not
// just a large one. Percentage thresholds sound safer than they are: the mistakes that cost
// real money here were single mistyped digits, and a digit can land anywhere. A genuine
// discount belongs in the Disc % column, which this does not touch.
async function guardRates(client, body, cust, rows, storedRows) {
  const catalog = await loadCatalog(client, cust.name);
  const audit = auditRates(rows, catalog, cust.site || '', storedRows ? previousRateKeys(storedRows) : null);
  const blocked = audit.filter(a => a.needsApproval);
  if (!blocked.length) return { audit, overrideReason: '' };

  const override = body.rateOverride || {};
  const reason = String(override.reason ?? '').trim();
  if (override.approved !== true) {
    throw Object.assign(new Error(offCatalogMessage(blocked)), { statusCode: 409 });
  }
  // An approval with no reason is not an approval — the point of recording it is that someone
  // can later ask why this customer was billed differently and get an answer.
  if (reason.length < 3) {
    throw Object.assign(
      new Error("A reason is required to bill a rate other than the customer's agreed rate."),
      { statusCode: 409 }
    );
  }
  return { audit, overrideReason: reason };
}

async function createInvoice(req, res) {
  const body = req.body || {};
  const cust = body.customer || {};
  const product = body.product || {};
  const rows = Array.isArray(body.rows) ? body.rows : [];
  const totals = body.totals || {};
  if (!cust.name) return res.status(400).json({ error: 'Customer name is required' });

  // MANUAL mode: the number the user typed is the number the invoice gets. Previously the
  // body's invoiceNo was ignored here and every create consumed the auto sequence, so a
  // manually numbered invoice was either filed under a different number or — when the
  // sequence had fallen behind the invoices actually issued — rejected outright by the
  // UNIQUE index, which is why manual invoices appeared not to register at all.
  const manualNumber = body.manualNumber === true;
  const rawManualNo = String(body.invoiceNo ?? '').trim();
  const manualNo = manualNumber ? normalizeManualNo(rawManualNo) : '';
  if (manualNumber && !manualNo) {
    return res.status(400).json({ error: 'Invoice number is required in manual mode' });
  }

  let result;
  try {
    result = await withTransaction(async (client) => {
      let invoiceNo;
      if (manualNumber) {
        // Check the padded and the as-typed form: any legacy record stored unpadded ("80"
        // rather than "080") still counts as the same invoice to the person typing it.
        const { rows: [clash] } = await client.query(
          'SELECT invoice_no FROM invoices WHERE invoice_no = $1 OR invoice_no = $2',
          [manualNo, rawManualNo]
        );
        if (clash) {
          throw Object.assign(
            new Error(`Invoice ${clash.invoice_no} already exists — open it from All Invoices to edit it, or use a different number.`),
            { statusCode: 409 }
          );
        }
        invoiceNo = manualNo;
        // Keep AUTO mode past anything issued by hand, so the next automatic number doesn't
        // land on one the user already used.
        const digits = parseInt(manualNo.replace(/\D/g, ''), 10);
        if (Number.isFinite(digits)) {
          await client.query('UPDATE sequences SET value = GREATEST(value, $1) WHERE key = $2', [digits, 'invoice_seq']);
        }
      } else {
        // Heal any drift between the counter and the invoices actually on file before
        // claiming, so the claimed number can never be one that already exists.
        await syncSeqToMax(client, 'invoice_seq', 'invoices', 'invoice_no');
        const seq = await nextSeq(client, 'invoice_seq');
        invoiceNo = String(seq).padStart(3, '0');
      }

      const { audit, overrideReason } = await guardRates(client, body, cust, rows, null);

      const { rows: [inv] } = await client.query(
        `INSERT INTO invoices (
           invoice_no, invoice_date, po_number,
           customer_name, customer_phone, customer_gstin, customer_addr, customer_site, customer_pin,
           hsn_code, hsn_desc, product_name, driver_name, vehicle_no,
           sub_total, cgst_total, sgst_total, tcs_amount, net_amount,
           amount_words, remarks, rate_override_reason
         ) VALUES ($1,$2,$3, $4,$5,$6,$7,$8,$9, $10,$11,$12,$13,$14, $15,$16,$17,$18,$19, $20,$21,$22)
         RETURNING *`,
        [
          invoiceNo, body.invoiceDate, body.poNumber || '',
          cust.name, cust.phone || '', cust.gstin || '', cust.address || '', cust.site || '', cust.pin || '',
          product.hsnCode || '38245010', product.hsnDesc || 'READY MIX CONCRETE', product.productName || 'Ready Mix Concrete',
          product.driverName || '', product.vehicleNo || '',
          totals.subTotal || 0, totals.cgstTotal || 0, totals.sgstTotal || 0, totals.tcsAmount || 0, totals.netAmount || 0,
          body.amountWords || '', body.remarks || '', overrideReason,
        ]
      );

      for (let i = 0; i < rows.length; i++) {
        const r = rows[i];
        await client.query(
          `INSERT INTO invoice_rows (invoice_id, position, grade, qty, rate, disc_pct, cgst_pct, sgst_pct, catalog_rate)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
          [inv.id, i, r.grade || '', r.qty || 0, r.rate || 0, r.disc_pct || 0, r.cgst_pct ?? 9, r.sgst_pct ?? 9, audit[i].catalogRate]
        );
      }

      // Auto-registering a first-time customer is handled client-side (autoSaveCustomerFromInvoice
      // in index.html) so it lives in one place rather than racing the client's own create call on
      // the unique customer-name index. It registers a *new* customer only — an existing
      // customer's rate catalog is never written from an invoice any more; that is the loop
      // guardRates() above exists to close.
      //
      // Re-select the rows just inserted rather than reusing the request body: the DB has
      // already applied the real defaults (cgst_pct/sgst_pct etc.) for any field the client
      // omitted, so this is what actually got persisted — not a second, possibly-inconsistent
      // (and previously NaN-prone) copy of them.
      const { rows: savedRows } = await client.query('SELECT * FROM invoice_rows WHERE invoice_id = $1 ORDER BY position', [inv.id]);
      return invoiceRowToJson(inv, savedRows);
    });
  } catch (e) {
    // 23505 = unique_violation on invoices.invoice_no. Reachable only if another request
    // claimed the same number between this transaction's sync and its insert; report it as
    // the conflict it is rather than as a generic 500 the user can't act on.
    const status = e.statusCode || (e.code === '23505' ? 409 : 500);
    return res.status(status).json({ error: status === 500 ? 'Could not save invoice' : e.message });
  }

  res.status(201).json(result);
}

async function getInvoice(invoiceNo, res) {
  const { rows: [inv] } = await query('SELECT * FROM invoices WHERE invoice_no = $1', [invoiceNo]);
  if (!inv) return res.status(404).json({ error: 'Invoice not found' });
  const { rows } = await query('SELECT * FROM invoice_rows WHERE invoice_id = $1 ORDER BY position', [inv.id]);
  res.status(200).json(invoiceRowToJson(inv, rows));
}

async function updateInvoice(invoiceNo, req, res) {
  const body = req.body || {};
  const cust = body.customer || {};
  const product = body.product || {};
  const rows = Array.isArray(body.rows) ? body.rows : [];
  const totals = body.totals || {};
  // Same guard as create. Without it an empty builder form could PUT a blank customer over a
  // real invoice and wipe it — create rejected that shape, update quietly accepted it.
  if (!cust.name) return res.status(400).json({ error: 'Customer name is required' });

  let result;
  try {
    result = await withTransaction(async (client) => {
      // Read the rows as they stand before anything is replaced: a row this edit does not
      // change is not held to today's catalog. Reprinting a March invoice, or correcting its
      // vehicle number, must not be blocked by a rate that was agreed and billed in March.
      const { rows: existing } = await client.query(
        `SELECT r.grade, r.rate FROM invoice_rows r
           JOIN invoices i ON i.id = r.invoice_id
          WHERE i.invoice_no = $1`,
        [invoiceNo]
      );
      const { audit, overrideReason } = await guardRates(client, body, cust, rows, existing);

      const { rows: [inv] } = await client.query(
        // invoice_date keeps whatever is already stored when the request sends nothing — an
        // invoice's own date is not something a save should be able to blank out. (invoice_date
        // is NOT NULL, so a bare $1 would have failed outright on a null date anyway.)
        //
        // rate_override_reason is likewise only written when this save actually carries one, so
        // a later ordinary edit doesn't erase the record of why an earlier one went off-catalog.
        `UPDATE invoices SET
           invoice_date=COALESCE(NULLIF($1,''), invoice_date), po_number=$2,
           customer_name=$3, customer_phone=$4, customer_gstin=$5, customer_addr=$6, customer_site=$7, customer_pin=$8,
           hsn_code=$9, hsn_desc=$10, product_name=$11, driver_name=$12, vehicle_no=$13,
           sub_total=$14, cgst_total=$15, sgst_total=$16, tcs_amount=$17, net_amount=$18,
           amount_words=$19, remarks=$20,
           rate_override_reason=COALESCE(NULLIF($21,''), rate_override_reason),
           updated_at=now()
         WHERE invoice_no = $22
         RETURNING *`,
        [
          body.invoiceDate || '', body.poNumber || '',
          cust.name, cust.phone || '', cust.gstin || '', cust.address || '', cust.site || '', cust.pin || '',
          product.hsnCode || '38245010', product.hsnDesc || 'READY MIX CONCRETE', product.productName || 'Ready Mix Concrete',
          product.driverName || '', product.vehicleNo || '',
          totals.subTotal || 0, totals.cgstTotal || 0, totals.sgstTotal || 0, totals.tcsAmount || 0, totals.netAmount || 0,
          body.amountWords || '', body.remarks || '', overrideReason,
          invoiceNo,
        ]
      );
      if (!inv) return null;

      await client.query('DELETE FROM invoice_rows WHERE invoice_id = $1', [inv.id]);
      for (let i = 0; i < rows.length; i++) {
        const r = rows[i];
        await client.query(
          `INSERT INTO invoice_rows (invoice_id, position, grade, qty, rate, disc_pct, cgst_pct, sgst_pct, catalog_rate)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
          [inv.id, i, r.grade || '', r.qty || 0, r.rate || 0, r.disc_pct || 0, r.cgst_pct ?? 9, r.sgst_pct ?? 9, audit[i].catalogRate]
        );
      }
      const { rows: savedRows } = await client.query('SELECT * FROM invoice_rows WHERE invoice_id = $1 ORDER BY position', [inv.id]);
      return invoiceRowToJson(inv, savedRows);
    });
  } catch (e) {
    // Previously uncaught, so anything thrown in here surfaced as a bare 500 with no message.
    // The rate guard's 409 has to reach the person saving intact — "save failed" tells them
    // nothing, "M30 is billed at ₹2,900, agreed rate ₹4,400" tells them exactly what to fix.
    const status = e.statusCode || 500;
    return res.status(status).json({ error: status === 500 ? 'Could not save invoice' : e.message });
  }

  if (!result) return res.status(404).json({ error: 'Invoice not found' });
  res.status(200).json(result);
}

async function deleteInvoice(invoiceNo, res) {
  const { rowCount } = await query('DELETE FROM invoices WHERE invoice_no = $1', [invoiceNo]);
  if (!rowCount) return res.status(404).json({ error: 'Invoice not found' });
  res.status(200).json({ ok: true });
}

async function markPaid(req, res) {
  const { invoiceNo } = req.body || {};
  if (!invoiceNo) return res.status(400).json({ error: 'invoiceNo is required' });

  let result;
  try {
    result = await withTransaction(async (client) => {
      const { rows: [inv] } = await client.query('SELECT * FROM invoices WHERE invoice_no = $1', [invoiceNo]);
      if (!inv) return null;
      if (Number(inv.net_amount) <= 0) throw Object.assign(new Error('Invoice has zero amount'), { statusCode: 400 });

      const amount = Number(inv.net_amount);
      const { rows: [updated] } = await client.query(
        `UPDATE invoices SET paid_amount = $1, status = 'Paid', updated_at = now() WHERE invoice_no = $2 RETURNING *`,
        [amount, invoiceNo]
      );
      const { rows: [pay] } = await client.query(
        `INSERT INTO payments (customer_name, linked_invoice, date, amount, payment_mode, notes)
         VALUES ($1,$2, to_char(now(),'YYYY-MM-DD'), $3, 'Cash', 'Marked as paid from invoice builder')
         RETURNING id`,
        [inv.customer_name, invoiceNo, amount]
      );
      await client.query('INSERT INTO payment_allocations (payment_id, invoice_no, amount) VALUES ($1,$2,$3)', [pay.id, invoiceNo, amount]);
      return updated;
    });
  } catch (e) {
    return res.status(e.statusCode || 500).json({ error: e.message || 'Failed to mark invoice paid' });
  }

  if (!result) return res.status(404).json({ error: 'Invoice not found' });
  res.status(200).json({ ok: true, invoiceNo, paidAmount: Number(result.paid_amount), status: result.status });
}

export default async function handler(req, res) {
  if (!requireAuth(req, res)) return;
  const invoiceNo = req.query.no;
  const action = req.query.action;

  if (action === 'mark-paid' && req.method === 'POST') return markPaid(req, res);
  if (invoiceNo) {
    if (req.method === 'GET') return getInvoice(invoiceNo, res);
    if (req.method === 'PUT') return updateInvoice(invoiceNo, req, res);
    if (req.method === 'DELETE') return deleteInvoice(invoiceNo, res);
  } else {
    if (req.method === 'GET') return listInvoices(req, res);
    if (req.method === 'POST') return createInvoice(req, res);
  }
  res.status(404).json({ error: 'Not found' });
}
