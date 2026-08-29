// "What rate SHOULD this invoice line be?" — the customer rate catalog, resolved server-side.
//
// Why this exists here rather than only in the builder: the builder used to be the only
// thing that knew a customer's agreed rate, and it both read *and wrote* that rate. Every
// invoice save copied the typed rate straight back over the catalog, so a mistyped figure
// became the customer's standing rate, a one-off discount became permanent, and simply
// reprinting a six-month-old invoice pushed that invoice's old rates back over the current
// ones (printing and opening the invoice list both flush a save on their own). The browser
// is not a place to enforce a money rule — anyone can edit a readonly attribute — so the
// check that a billed rate matches the catalog lives on this side of the wire.

const norm = (s) => String(s ?? '').trim().toLowerCase();

// Invoices carry no customer_id (createInvoice has never set one), so the catalog is reached
// by name. customers has a UNIQUE index on lower(name), so this resolves to at most one
// customer's rates.
export async function loadCatalog(client, customerName) {
  const name = String(customerName ?? '').trim();
  if (!name) return [];
  const { rows } = await client.query(
    `SELECT p.grade, p.rate, p.site
       FROM customer_pricing p
       JOIN customers c ON c.id = p.customer_id
      WHERE lower(c.name) = lower($1)`,
    [name]
  );
  return rows.map(r => ({ grade: r.grade, rate: Number(r.rate), site: r.site || '' }));
}

// Site precedence, identical to the builder's autofill (findCatalogPricing in index.html):
// the rate for this exact site wins, then the blank-site default that applies everywhere,
// then whatever single entry is left — so a customer who only ever had one flat rate per
// grade still matches. Keep the two implementations in step.
//
// Returns null when the catalog says nothing about this grade. An unpriced grade is not an
// override; there is simply no agreed rate to compare against yet.
export function catalogRateFor(catalog, grade, site) {
  const candidates = catalog.filter(p => norm(p.grade) === norm(grade));
  if (!candidates.length) return null;
  const s = norm(site);
  const match =
    (s && candidates.find(p => norm(p.site) === s)) ||
    candidates.find(p => !norm(p.site)) ||
    candidates[0];
  return match ? match.rate : null;
}

// Rates are numeric(12,2); a difference under half a paisa is the same rate, not an override.
const RATE_TOLERANCE = 0.005;

function ratesDiffer(a, b) {
  return Math.abs(Number(a || 0) - Number(b || 0)) > RATE_TOLERANCE;
}

// Identity of a priced line, used to tell an edit apart from a re-save. Deliberately ignores
// position: reordering rows is not a rate change.
function rateKey(grade, rate) {
  return `${norm(grade)}|${Number(rate || 0).toFixed(2)}`;
}

export function previousRateKeys(storedRows) {
  return new Set((storedRows || []).map(r => rateKey(r.grade, r.rate)));
}

// Per-row verdict: the catalog rate to record alongside the billed one, and whether this
// particular row needs someone to stand behind it.
//
// `previousKeys` (updates only) is what the invoice already had on file. A row whose
// grade+rate pair was already stored is left alone even when it is off-catalog — otherwise
// correcting a vehicle number on an old invoice, or a reprint, would be blocked by a rate
// that was agreed and billed months ago. Only a rate this request actually *changes* is
// held to the current catalog.
export function auditRates(rows, catalog, site, previousKeys) {
  return (rows || []).map((r, i) => {
    const rate = Number(r.rate || 0);
    const catalogRate = catalogRateFor(catalog, r.grade, site);
    const offCatalog = catalogRate !== null && ratesDiffer(rate, catalogRate);
    const unchanged = previousKeys ? previousKeys.has(rateKey(r.grade, rate)) : false;
    return {
      position: i,
      grade: r.grade || '',
      rate,
      catalogRate,
      needsApproval: offCatalog && !unchanged,
    };
  });
}

const money = (n) => '₹' + Number(n || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

export function offCatalogMessage(blocked) {
  const lines = blocked.map(b =>
    `${b.grade || 'row ' + (b.position + 1)}: billed ${money(b.rate)}, agreed rate ${money(b.catalogRate)}`
  );
  return (
    `This invoice bills a rate the customer has not agreed to — ${lines.join('; ')}. ` +
    `Correct the rate, or tick "approved one-time rate" and give a reason.`
  );
}
