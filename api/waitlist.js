// Stores a waitlist sign-up from the plans section of index.html.
// Needs two environment variables in Vercel:
//   WAITLIST_SUPABASE_URL  e.g. https://<project>.supabase.co
//   WAITLIST_SUPABASE_KEY  the project's publishable (anon) key, never the secret one
// The table and its permissions are in site/waitlist.sql: this key can add rows, not read them.

const PLANS = ['pro', 'business'];
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ error: 'method_not_allowed' });
  }

  const url = process.env.WAITLIST_SUPABASE_URL;
  const key = process.env.WAITLIST_SUPABASE_KEY;
  if (!url || !key) return res.status(503).json({ error: 'not_open' });

  let body;
  try { body = req.body; } catch { body = null; }
  if (!body || typeof body !== 'object') return res.status(400).json({ error: 'invalid' });

  // Hidden field that people never see; bots fill it in. Nothing is stored.
  if (body.website) return res.status(200).json({ ok: true });

  const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
  const use = typeof body.use === 'string' ? body.use.trim().slice(0, 300) : '';
  if (email.length > 254 || !EMAIL.test(email) || !PLANS.includes(body.plan)) {
    return res.status(400).json({ error: 'invalid' });
  }

  try {
    const stored = await fetch(`${url.replace(/\/+$/, '')}/rest/v1/vmmcp_waitlist`, {
      method: 'POST',
      headers: { apikey: key, 'Content-Type': 'application/json', Prefer: 'return=minimal' },
      body: JSON.stringify({ email, plan: body.plan, use_case: use || null }),
      signal: AbortSignal.timeout(8000),
    });
    // 409: this email already joined this plan, which is what the person wanted.
    if (stored.ok || stored.status === 409) return res.status(200).json({ ok: true });
    // The table takes a limited number of sign-ups per hour (site/waitlist.sql).
    if (stored.status === 429) return res.status(429).json({ error: 'too_many' });
    console.error('waitlist: storage answered', stored.status);
  } catch (err) {
    console.error('waitlist: storage unreachable', err.name);
  }
  return res.status(502).json({ error: 'not_saved' });
}
