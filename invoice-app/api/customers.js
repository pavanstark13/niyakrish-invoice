// Customer routes, dispatched by method + ?id= (see api/auth.js for why not a path segment).
//   GET/POST /api/customers        list / create
//   PUT/DELETE /api/customers?id=<uuid>  update / delete
//   GET /api/customers?action=pricing-history[&id=<uuid>]  rate change trail
import { query, withTransaction } from './_lib/db.js';
import { requireAuth, getSession } from './_lib/auth.js';
import { diffPricing, recordPricingHistory } from './_lib/pricing.js';

// Where a rate change came from. Free text from the client, so it is a label for a human
// reading the trail, not something any decision is made on.
function changeSource(body) {
  const s = String(body?.pricingChangeSource ?? '').trim();
  return s.slice(0, 40) || 'Customers tab';
}

function toJson(c, pricing) {
  return {
    id: c.id, name: c.name, phone: c.phone, gstin: c.gstin, address: c.address,
    site: c.site, pincode: c.pincode, autoCreated: c.auto_created, createdAt: c.created_at,
    pricing: (pricing || []).map(p => ({
      grade: p.grade, rate: Number(p.rate),
      productName: p.product_name, hsnCode: p.hsn_code, hsnDesc: p.hsn_desc,
      site: p.site || '',
    })),
  };
}

async function listCustomers(req, res) {
  const { rows: customers } = await query('SELECT * FROM customers ORDER BY name');
  if (!customers.length) return res.status(200).json([]);
  const { rows: pricing } = await query('SELECT * FROM customer_pricing WHERE customer_id = ANY($1)', [customers.map(c => c.id)]);
  const byCustomer = new Map();
  for (const p of pricing) {
    if (!byCustomer.has(p.customer_id)) byCustomer.set(p.customer_id, []);
    byCustomer.get(p.customer_id).push(p);
  }
  res.status(200).json(customers.map(c => toJson(c, byCustomer.get(c.id))));
}

async function createCustomer(req, res) {
  const body = req.body || {};
  if (!body.name) return res.status(400).json({ error: 'Customer name is required' });
  const username = getSession(req)?.sub || '';

  const result = await withTransaction(async (client) => {
    const { rows: [c] } = await client.query(
      `INSERT INTO customers (name, phone, gstin, address, site, pincode) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
      [body.name, body.phone || '', body.gstin || '', body.address || '', body.site || '', body.pincode || '']
    );
    for (const p of (body.pricing || [])) {
      await client.query(
        `INSERT INTO customer_pricing (customer_id, grade, rate, product_name, hsn_code, hsn_desc, site) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [c.id, p.grade, p.rate || 0, p.productName || 'Ready Mix Concrete', p.hsnCode || '38245010', p.hsnDesc || 'READY MIX CONCRETE', p.site || '']
      );
    }
    // A new customer's opening rates are the first entries in their trail, so the history
    // answers "what was this rate originally?" rather than starting at the first later edit.
    await recordPricingHistory(client, {
      customerId: c.id,
      customerName: c.name,
      changes: diffPricing([], body.pricing || []),
      source: changeSource(body),
      changedBy: username,
    });
    // Re-select the just-inserted rows rather than the request body — the DB has already
    // applied defaults (product_name/hsn_code/hsn_desc) for anything the client omitted, and
    // the request body's camelCase field names don't match what toJson()'s pricing mapper
    // expects anyway (it reads p.product_name etc., not p.productName).
    const { rows: savedPricing } = await client.query('SELECT * FROM customer_pricing WHERE customer_id = $1', [c.id]);
    return toJson(c, savedPricing);
  });

  res.status(201).json(result);
}

async function updateCustomer(id, req, res) {
  const body = req.body || {};
  const username = getSession(req)?.sub || '';
  const result = await withTransaction(async (client) => {
    const { rows: [c] } = await client.query(
      `UPDATE customers SET name=$1, phone=$2, gstin=$3, address=$4, site=$5, pincode=$6 WHERE id = $7 RETURNING *`,
      [body.name, body.phone || '', body.gstin || '', body.address || '', body.site || '', body.pincode || '', id]
    );
    if (!c) return null;
    if (Array.isArray(body.pricing)) {
      // Read the rates on file before replacing them. Every route that can change an agreed
      // rate — the Customers tab, the builder's "add to the catalog" button, anything added
      // later — comes through this one PUT, so diffing here catches all of them rather than
      // relying on each caller to remember to log.
      const { rows: before } = await client.query('SELECT grade, rate, site FROM customer_pricing WHERE customer_id = $1', [id]);
      const changes = diffPricing(before, body.pricing);

      await client.query('DELETE FROM customer_pricing WHERE customer_id = $1', [id]);
      for (const p of body.pricing) {
        await client.query(
          `INSERT INTO customer_pricing (customer_id, grade, rate, product_name, hsn_code, hsn_desc, site) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
          [id, p.grade, p.rate || 0, p.productName || 'Ready Mix Concrete', p.hsnCode || '38245010', p.hsnDesc || 'READY MIX CONCRETE', p.site || '']
        );
      }

      await recordPricingHistory(client, {
        customerId: id,
        customerName: c.name,
        changes,
        source: changeSource(body),
        changedBy: username,
      });
    }
    // Return the saved record in the same shape as create/list rather than a bare
    // { ok: true }, so callers can patch their one cached customer from the response instead
    // of re-listing every customer just to observe a single change.
    const { rows: savedPricing } = await client.query('SELECT * FROM customer_pricing WHERE customer_id = $1', [id]);
    return toJson(c, savedPricing);
  });
  if (!result) return res.status(404).json({ error: 'Customer not found' });
  res.status(200).json(result);
}

async function deleteCustomer(id, req, res) {
  const username = getSession(req)?.sub || '';
  const found = await withTransaction(async (client) => {
    const { rows: [c] } = await client.query('SELECT id, name FROM customers WHERE id = $1', [id]);
    if (!c) return false;

    // Deleting the customer cascades their rates away. Record that as the removal it is —
    // an audit trail with a silent hole in it is not one worth reading. The history rows
    // themselves survive: customer_id goes NULL, customer_name keeps them legible.
    const { rows: before } = await client.query('SELECT grade, rate, site FROM customer_pricing WHERE customer_id = $1', [id]);
    await recordPricingHistory(client, {
      customerId: id,
      customerName: c.name,
      changes: diffPricing(before, []),
      source: 'Customer deleted',
      changedBy: username,
    });

    await client.query('DELETE FROM customers WHERE id = $1', [id]);
    return true;
  });
  if (!found) return res.status(404).json({ error: 'Customer not found' });
  res.status(200).json({ ok: true });
}

// The rate trail, newest first — for one customer with ?id=, or across all of them without.
// Capped rather than paginated: this is something a person reads, and the answer to "what
// happened to this rate" is always near the top.
async function pricingHistory(req, res) {
  const id = req.query.id;
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 200, 1), 1000);
  const { rows } = id
    ? await query(
        `SELECT * FROM customer_pricing_history WHERE customer_id = $1 ORDER BY changed_at DESC LIMIT $2`,
        [id, limit]
      )
    : await query(`SELECT * FROM customer_pricing_history ORDER BY changed_at DESC LIMIT $1`, [limit]);

  res.status(200).json(rows.map(r => ({
    id: r.id,
    customerId: r.customer_id,
    customerName: r.customer_name,
    grade: r.grade,
    site: r.site || '',
    action: r.action,
    oldRate: r.old_rate == null ? null : Number(r.old_rate),
    newRate: r.new_rate == null ? null : Number(r.new_rate),
    source: r.source,
    changedBy: r.changed_by,
    changedAt: r.changed_at,
  })));
}

export default async function handler(req, res) {
  if (!requireAuth(req, res)) return;
  const id = req.query.id;

  if (req.query.action === 'pricing-history' && req.method === 'GET') return pricingHistory(req, res);

  if (id) {
    if (req.method === 'PUT') return updateCustomer(id, req, res);
    if (req.method === 'DELETE') return deleteCustomer(id, req, res);
  } else {
    if (req.method === 'GET') return listCustomers(req, res);
    if (req.method === 'POST') return createCustomer(req, res);
  }
  res.status(404).json({ error: 'Not found' });
}
