// Server-side GSTIN lookup proxy.
//
// Runs as a Vercel serverless function so the browser calls this same-origin endpoint
// instead of routing customer GSTINs (and the appyflow.in API key) through public,
// unauthenticated CORS proxies like corsproxy.io / api.allorigins.win.
//
// REQUIRES GST_LOOKUP_API_KEY in the Vercel project's environment variables. appyflow.in
// used to accept a shared free-tier key called "allkey" passed as `key=`; both are gone.
// The parameter is now `key_secret=` and only a real per-account secret is accepted —
// `key=allkey` answers "key_secret required" and `key_secret=allkey` answers "Invalid Key
// Secret", which is why every lookup was failing. Get a key from appyflow.in and set it in
// Vercel → Settings → Environment Variables.
import { requireAuth } from './_lib/auth.js';

export default async function handler(req, res) {
  if (!requireAuth(req, res)) return;
  const gstin = (req.query.gstin || '').toString().trim().toUpperCase();
  if (!/^[0-9A-Z]{15}$/.test(gstin)) {
    res.status(400).json({ error: 'Invalid GSTIN format' });
    return;
  }

  const apiKey = process.env.GST_LOOKUP_API_KEY;
  if (!apiKey) {
    // Say what's actually wrong. Falling back to a dead public key just produced a generic
    // "lookup unavailable" that gave no hint the app was missing a setting.
    res.status(503).json({ error: 'GST lookup is not set up — add GST_LOOKUP_API_KEY in the Vercel project settings.' });
    return;
  }

  const target = `https://appyflow.in/api/verifyGST?gstNo=${encodeURIComponent(gstin)}&key_secret=${encodeURIComponent(apiKey)}`;

  try {
    const upstream = await fetch(target, {
      headers: { 'Accept': 'application/json' },
      signal: AbortSignal.timeout(8000),
    });
    const data = await upstream.json();

    // appyflow reports failures as HTTP 200 with { error: true, message } — passing the
    // status straight through made a rejected key look like a successful lookup that simply
    // contained no business name.
    if (!upstream.ok || data?.error) {
      res.status(upstream.ok ? 502 : upstream.status).json({
        error: data?.message || `GST lookup failed (${upstream.status})`,
      });
      return;
    }

    res.status(200).json(data);
  } catch (e) {
    res.status(502).json({ error: 'GST lookup upstream did not respond' });
  }
}
