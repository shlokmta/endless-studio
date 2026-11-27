// ═══════════════════════════════════════════════════════
//  ENDLESS STUDIO — Graduation Studio checkout
//  Vercel serverless function  →  POST /api/studio-checkout
//
//  Two actions, both checked on the SERVER:
//    { action:"verify", productId, code }
//        → { ok:true, price, sizes }      if the class code is right
//    { action:"pay", productId, code, name, email, sizes:["S","M"] }
//        (one size per hoodie; older clients may send size + quantity)
//        → { checkoutUrl, orderRef }      Mollie hosted checkout
//
//  • Class codes are NOT in this file (the GitHub repo is public).
//    They live in the Vercel environment variable CLASS_CODES, e.g.
//        {"BSA":"BSA27-XXXXXX","ISA":"ISA27-XXXXXX"}
//  • Prices are set HERE, never taken from the browser.
//  • Paid orders are fulfilled by the existing /api/webhook
//    (Google Sheet log + confirmation email) — unchanged.
// ═══════════════════════════════════════════════════════

const BASE = "https://www.endless-studio.eu";
const MAX_QTY = 5;

// Products that can be ordered. id must match graduation-studio.html.
const CATALOG = {
  "bsa-zip": {
    school: "BSA", schoolName: "British School of Amsterdam",
    name: "BSA 2027 Zip Up", colour: "Navy",
    price: 45.00, sizes: ["XS", "S", "M", "L", "XL"],
  },
  "isa-zip27": {
    school: "ISA", schoolName: "International School Almere",
    name: "ISA 2027 Zip Up", colour: "Navy",
    price: 45.00, sizes: ["XS", "S", "M", "L", "XL"],
  },
};

function classCodes() {
  try { return JSON.parse(process.env.CLASS_CODES || "{}"); } catch (_) { return {}; }
}

// constant-time-ish comparison, case-insensitive, ignores spaces
function sameCode(a, b) {
  a = String(a || "").replace(/\s+/g, "").toUpperCase();
  b = String(b || "").replace(/\s+/g, "").toUpperCase();
  if (!a || !b || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function makeRef(school) {
  const t = Date.now().toString(36).toUpperCase().slice(-5);
  const r = Math.random().toString(36).toUpperCase().slice(2, 5);
  return `ES-${school}27-${t}${r}`;
}

module.exports = async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  if (req.method === "OPTIONS") { res.status(200).end(); return; }
  if (req.method !== "POST") { res.status(405).json({ error: "Method not allowed" }); return; }

  let body;
  try { body = typeof req.body === "string" ? JSON.parse(req.body) : (req.body || {}); }
  catch (_) { res.status(400).json({ error: "Invalid request" }); return; }

  // setup check: which settings exist (true/false only — never the values)
  if (body.action === "status") {
    res.status(200).json({
      MOLLIE_API_KEY: !!process.env.MOLLIE_API_KEY,
      CLASS_CODES: Object.keys(classCodes()),
      GOOGLE_SHEET_URL: /^https:\/\/script\.google\.com\/macros\/s\/.+\/exec$/.test(process.env.GOOGLE_SHEET_URL || "") ? "set (Apps Script /exec)" : (process.env.GOOGLE_SHEET_URL ? "set but not an Apps Script /exec URL" : "missing"),
      RESEND_API_KEY: !!process.env.RESEND_API_KEY,
    });
    return;
  }

  const product = CATALOG[body.productId];
  if (!product) { res.status(404).json({ error: "This piece is not open for orders." }); return; }

  const expected = classCodes()[product.school];
  if (!expected) { res.status(503).json({ error: "Ordering for this class has not opened yet." }); return; }
  if (!sameCode(body.code, expected)) { res.status(401).json({ error: "Invalid or expired code — check with your class rep." }); return; }

  // ── verify: code is right, unlock the order form ──
  if (body.action === "verify") {
    res.status(200).json({ ok: true, price: product.price.toFixed(2), sizes: product.sizes, maxQty: MAX_QTY });
    return;
  }
  if (body.action !== "pay") { res.status(400).json({ error: "Unknown action" }); return; }

  // ── pay: validate everything server-side ──
  const name = String(body.name || "").trim().slice(0, 80);
  const email = String(body.email || "").trim().slice(0, 120);
  // one size per hoodie, e.g. ["S","M","M"]; fall back to size × quantity
  let sizes = Array.isArray(body.sizes) ? body.sizes
            : Array(Math.max(0, parseInt(body.quantity, 10) || 0)).fill(body.size);
  sizes = sizes.map(s => String(s || "").trim().toUpperCase());
  const quantity = sizes.length;

  if (name.length < 2) { res.status(400).json({ error: "Please enter your full name." }); return; }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) { res.status(400).json({ error: "Please enter a valid email address." }); return; }
  if (!(quantity >= 1 && quantity <= MAX_QTY)) { res.status(400).json({ error: `Quantity must be between 1 and ${MAX_QTY}.` }); return; }
  if (!sizes.every(s => product.sizes.includes(s))) { res.status(400).json({ error: "Please choose a size for each hoodie." }); return; }
  // sorted like the size chart, e.g. "S, M, M"
  const size = sizes.slice().sort((a, b) => product.sizes.indexOf(a) - product.sizes.indexOf(b)).join(", ");
  if (!process.env.MOLLIE_API_KEY) { res.status(500).json({ error: "Payments are not configured." }); return; }

  const value = (product.price * quantity).toFixed(2);
  const orderRef = makeRef(product.school);

  try {
    const mollieRes = await fetch("https://api.mollie.com/v2/payments", {
      method: "POST",
      headers: { Authorization: `Bearer ${process.env.MOLLIE_API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        amount: { currency: "EUR", value },
        description: `${product.name} ×${quantity} — ${product.schoolName} (${orderRef})`,
        redirectUrl: `${BASE}/thank-you.html?ref=${encodeURIComponent(orderRef)}`,
        webhookUrl: `${BASE}/api/webhook`,
        method: "ideal",
        // field names match what /api/webhook already reads (Sheet + email)
        metadata: {
          orderRef,
          studentName: name,
          email,
          school: `${product.schoolName} · ${product.name}`,
          product: product.name,
          colour: product.colour,
          size,
          quantity: String(quantity),
          amount: value,
        },
      }),
    });
    const payment = await mollieRes.json();
    if (!mollieRes.ok) {
      console.error("[studio-checkout] Mollie error:", payment);
      res.status(502).json({ error: "Payment could not be started. Please try again." });
      return;
    }
    console.log(`[studio-checkout] created ${payment.id} ${orderRef} €${value}`);
    res.status(200).json({ checkoutUrl: payment._links.checkout.href, orderRef });
  } catch (err) {
    console.error("[studio-checkout] error:", err);
    res.status(500).json({ error: "Payment service unreachable. Please try again." });
  }
};
