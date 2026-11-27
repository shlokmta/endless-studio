// ═══════════════════════════════════════════════════════
//  ENDLESS STUDIO — Mollie: payment webhook
//  Vercel serverless function  →  POST /api/webhook
//
//  Mollie POSTs a payment id here on every status change.
//  We fetch the payment, and ONLY when status === "paid" do we
//  fulfil: log the order to Google Sheets + send a confirmation
//  email. Idempotent — the Sheet dedupes by payment id, and the
//  email is only sent when a NEW row was inserted, so repeated
//  Mollie calls never double-send.
//
//  Abandoned checkout: when a Graduation Studio payment ends as
//  expired / canceled / failed, ONE reminder ("Still in your bag")
//  is scheduled REMIND_DELAY_MIN minutes later — unless that person has since
//  paid or started a newer checkout. If they pay before it goes
//  out, the scheduled reminder is cancelled.
//
//  Environment variables (Vercel → Settings → Environment Variables):
//    MOLLIE_API_KEY    Mollie live/test key
//    GOOGLE_SHEET_URL  Apps Script web app URL (…/exec)
//    RESEND_API_KEY    Resend key; endless-studio.eu verified in Resend
// ═══════════════════════════════════════════════════════

const FROM = "Endless Studio <orders@endless-studio.eu>";
const REPLY_TO = "info@endless-studio.eu";

const BASE = "https://www.endless-studio.eu";
const REMIND_SUBJECT = "Still in your bag";      // used to find our own reminders again
const REMIND_DELAY_MIN = 15;
// product name (as stored in Mollie metadata) → id on graduation-studio.html
const PRODUCT_IDS = { "BSA 2027 Zip Up": "bsa-zip", "ISA 2027 Zip Up": "isa-zip27" };

async function resend(path, opts = {}) {
  const r = await fetch("https://api.resend.com" + path, {
    ...opts,
    headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, "Content-Type": "application/json" },
  });
  const txt = await r.text();
  let j = null; try { j = JSON.parse(txt); } catch (_) {}
  if (!r.ok) throw new Error(`Resend ${path} ${r.status}: ${txt.slice(0, 200)}`);
  return j;
}

// our reminder emails to this address (scheduled or already sent), newest first
async function remindersTo(email) {
  const j = await resend("/emails?limit=100");
  return (j && j.data || []).filter(e =>
    String(e.subject || "").startsWith(REMIND_SUBJECT) &&
    [].concat(e.to || []).some(t => String(t).toLowerCase() === email));
}

async function cancelReminders(email) {
  try {
    const list = await remindersTo(email);
    for (const e of list) {
      if (e.last_event === "scheduled") {
        await resend(`/emails/${e.id}/cancel`, { method: "POST" });
        console.log(`[webhook] cancelled reminder ${e.id} — ${email} has paid`);
      }
    }
  } catch (e) { console.error("[webhook] could not check reminders:", e.message); }
}

function reminderEmail(m) {
  const link = `${BASE}/graduation-studio#${PRODUCT_IDS[m.product] || ""}`;
  const first = String(m.studentName || "").trim().split(/\s+/)[0] || "there";
  const school = String(m.school || "").split(" · ")[0];
  const html = `
  <div style="background:#ece8df;padding:28px 12px;font-family:Arial,Helvetica,sans-serif;color:#161513">
    <div style="max-width:520px;margin:0 auto;background:#f6f3ec;border:1.5px solid #161513">
      <div style="padding:18px 24px;border-bottom:1.5px solid #161513;font-size:11px;letter-spacing:.16em;text-transform:uppercase">
        Endless Studio &nbsp;·&nbsp; Graduation Studio
      </div>
      <div style="padding:26px 24px 10px">
        <h1 style="margin:0 0 10px;font-size:26px;letter-spacing:-.02em;text-transform:uppercase">Still in your bag.</h1>
        <p style="margin:0 0 16px;font-size:15px;line-height:1.6;color:#3a3732">
          Hi ${esc(first)} — you picked out the <b>${esc(m.product)}</b>${school ? " for " + esc(school) : ""}, but the payment didn't go through.
          Your class code still works, so you can finish it in a minute.
        </p>
        <table style="width:100%;border-collapse:collapse;margin:0 0 20px">
          <tr><td style="padding:8px 0;border-bottom:1px solid #e4dfd3;color:#7a7264;font-size:12px;letter-spacing:.06em;text-transform:uppercase;width:42%">Size${String(m.size || "").includes(",") ? "s" : ""}</td><td style="padding:8px 0;border-bottom:1px solid #e4dfd3;font-size:14px">${esc(m.size || "—")}</td></tr>
          <tr><td style="padding:8px 0;border-bottom:1px solid #e4dfd3;color:#7a7264;font-size:12px;letter-spacing:.06em;text-transform:uppercase">Quantity</td><td style="padding:8px 0;border-bottom:1px solid #e4dfd3;font-size:14px">${esc(m.quantity || "1")}</td></tr>
          <tr><td style="padding:8px 0;border-bottom:1px solid #e4dfd3;color:#7a7264;font-size:12px;letter-spacing:.06em;text-transform:uppercase">Total</td><td style="padding:8px 0;border-bottom:1px solid #e4dfd3;font-size:14px;font-weight:700">€${esc(m.amount || "")}</td></tr>
        </table>
        <a href="${link}" style="display:inline-block;background:#161513;color:#f6f3ec;text-decoration:none;padding:14px 22px;font-size:13px;letter-spacing:.12em;text-transform:uppercase;font-weight:700">Finish my order &rarr;</a>
        <p style="margin:20px 0 6px;font-size:13px;line-height:1.6;color:#3a3732">
          Changed your mind? No problem — just ignore this, it's the only reminder we'll send.
          Questions? Reply to this email.
        </p>
      </div>
      <div style="padding:16px 24px;border-top:1.5px solid #161513;font-size:11px;color:#7a7264;letter-spacing:.06em">
        Endless Studio Amsterdam · endless-studio.eu · Always grateful
      </div>
    </div>
  </div>`;
  const text =
    `Still in your bag.\n\nHi ${first}, you picked out the ${m.product}${school ? " for " + school : ""}, but the payment didn't go through. ` +
    `Your class code still works.\n\nSize: ${m.size || "—"}\nQuantity: ${m.quantity || "1"}\nTotal: €${m.amount || ""}\n\n` +
    `Finish your order: ${link}\n\nChanged your mind? Just ignore this, it's the only reminder we'll send.\n— Endless Studio Amsterdam`;
  return { subject: `${REMIND_SUBJECT} — ${m.product}`, html, text };
}

// One reminder per person, scheduled REMIND_DELAY_MIN minutes out, only if they haven't
// paid for it since and haven't started a newer checkout.
async function maybeRemind(payment) {
  const m = payment.metadata || {};
  const email = String(m.email || "").trim().toLowerCase();
  if (!email || !m.product || !PRODUCT_IDS[m.product]) return;          // Graduation Studio orders only
  if (!process.env.RESEND_API_KEY) { console.error("[webhook] RESEND_API_KEY not set — no reminder"); return; }

  // what else has this person done? (recent Mollie payments)
  const lr = await fetch("https://api.mollie.com/v2/payments?limit=250", {
    headers: { Authorization: `Bearer ${process.env.MOLLIE_API_KEY}` },
  });
  const list = ((await lr.json())._embedded || {}).payments || [];
  const mine = list.filter(p => String((p.metadata || {}).email || "").trim().toLowerCase() === email);
  if (mine.some(p => p.status === "paid" && (p.metadata || {}).product === m.product)) {
    console.log(`[webhook] no reminder — ${email} already paid for ${m.product}`); return;
  }
  if (mine.some(p => p.id !== payment.id && new Date(p.createdAt) > new Date(payment.createdAt))) {
    console.log(`[webhook] no reminder for ${payment.id} — ${email} started a newer checkout`); return;
  }
  // never more than one reminder per person per week
  try {
    const week = Date.now() - 7 * 864e5;
    if ((await remindersTo(email)).some(e => new Date(e.created_at).getTime() > week)) {
      console.log(`[webhook] no reminder — ${email} already got one`); return;
    }
  } catch (e) { console.error("[webhook] could not list reminders, sending anyway:", e.message); }

  const mail = reminderEmail(m);
  const r = await resend("/emails", {
    method: "POST",
    body: JSON.stringify({
      from: FROM, to: [email], reply_to: REPLY_TO,
      subject: mail.subject, html: mail.html, text: mail.text,
      scheduled_at: new Date(Date.now() + REMIND_DELAY_MIN * 60e3).toISOString(),
    }),
  });
  console.log(`[webhook] reminder ${r && r.id} scheduled for ${email} (${payment.id} ${payment.status})`);
}

const esc = (v) => String(v == null ? "" : v)
  .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

function confirmationEmail(m, payment) {
  const total = m.amount || payment.amount.value;
  const item = m.product || m.school || "Endless Studio order";
  const school = m.product ? String(m.school || "").split(" · ")[0] : "";
  const paidAt = new Date(payment.paidAt || Date.now())
    .toLocaleString("en-GB", { timeZone: "Europe/Amsterdam", day: "numeric", month: "long", year: "numeric", hour: "2-digit", minute: "2-digit" });
  const row = (k, v, strong) =>
    `<tr><td style="padding:9px 0;border-bottom:1px solid #e4dfd3;color:#7a7264;font-size:12px;letter-spacing:.06em;text-transform:uppercase;width:42%">${k}</td>` +
    `<td style="padding:9px 0;border-bottom:1px solid #e4dfd3;font-size:14px;${strong ? "font-weight:700" : ""}">${v}</td></tr>`;

  const html = `
  <div style="background:#ece8df;padding:28px 12px;font-family:Arial,Helvetica,sans-serif;color:#161513">
    <div style="max-width:520px;margin:0 auto;background:#f6f3ec;border:1.5px solid #161513">
      <div style="padding:18px 24px;border-bottom:1.5px solid #161513;font-size:11px;letter-spacing:.16em;text-transform:uppercase">
        Endless Studio &nbsp;·&nbsp; Order confirmation
      </div>
      <div style="padding:26px 24px 8px">
        <h1 style="margin:0 0 8px;font-size:26px;letter-spacing:-.02em;text-transform:uppercase">Order confirmed.</h1>
        <p style="margin:0 0 18px;font-size:15px;line-height:1.6;color:#3a3732">
          Thanks ${esc(m.studentName || "")} — your payment has been received and your order is recorded.
          We'll be in touch about delivery.
        </p>
        <table style="width:100%;border-collapse:collapse">
          ${row("Order number", esc(m.orderRef || "—"), true)}
          ${row("Item", esc(item))}
          ${school ? row("School", esc(school)) : ""}
          ${row("Size" + (String(m.size || "").includes(",") ? "s" : ""), esc(m.size || "—"))}
          ${row("Quantity", esc(m.quantity || "1"))}
          ${row("Total charged", "€" + esc(total), true)}
          ${row("Paid", esc(paidAt))}
          ${row("Payment reference", esc(payment.id))}
        </table>
        <p style="margin:20px 0 6px;font-size:13px;line-height:1.6;color:#3a3732">
          Keep this email as your receipt. Questions? Just reply, or write to
          <a href="mailto:info@endless-studio.eu" style="color:#161513">info@endless-studio.eu</a> and quote your order number.
        </p>
      </div>
      <div style="padding:16px 24px;border-top:1.5px solid #161513;font-size:11px;color:#7a7264;letter-spacing:.06em">
        Endless Studio Amsterdam · endless-studio.eu · Always grateful
      </div>
    </div>
  </div>`;

  const text =
    `Order confirmed.\n\nThanks ${m.studentName || ""}, your payment has been received and your order is recorded.\n\n` +
    `Order number: ${m.orderRef || "—"}\nItem: ${item}\n${school ? "School: " + school + "\n" : ""}` +
    `Size: ${m.size || "—"}\nQuantity: ${m.quantity || "1"}\nTotal charged: €${total}\nPaid: ${paidAt}\n` +
    `Payment reference: ${payment.id}\n\nQuestions? Reply to this email or write to info@endless-studio.eu.\n— Endless Studio Amsterdam`;

  return { subject: `Order confirmed — ${m.orderRef || "Endless Studio"}`, html, text };
}

module.exports = async (req, res) => {
  // Always answer POSTs with 200 quickly so Mollie doesn't retry-storm.
  if (req.method !== "POST") { res.status(200).send("OK"); return; }

  try {
    // Mollie sends application/x-www-form-urlencoded: id=tr_xxxx
    let id;
    if (req.body && typeof req.body === "object") id = req.body.id;
    else if (typeof req.body === "string") id = new URLSearchParams(req.body).get("id");
    if (!id) { res.status(400).send("Missing payment id"); return; }

    const payRes = await fetch(`https://api.mollie.com/v2/payments/${id}`, {
      headers: { Authorization: `Bearer ${process.env.MOLLIE_API_KEY}` },
    });
    const payment = await payRes.json();

    if (payment.status === "paid") {
      const m = payment.metadata || {};
      let inserted = true;

      // ── 1) Log the confirmed order to Google Sheets ──
      if (process.env.GOOGLE_SHEET_URL) {
        try {
          const sheetRes = await fetch(process.env.GOOGLE_SHEET_URL, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              timestamp:    payment.paidAt || new Date().toISOString(),
              order_ref:    m.orderRef,
              student_name: m.studentName,
              email:        m.email,
              school:       m.school,
              size:         m.size,
              quantity:     m.quantity,
              amount:       "€" + (m.amount || payment.amount.value),
              payment_id:   payment.id,
              status:       "PAID",
              colour:       m.colour,
            }),
          });
          const txt = await sheetRes.text();
          try { const j = JSON.parse(txt); if (j && j.inserted === false) inserted = false;
                if (j && j.success === false) console.error("[webhook] sheet script error:", j.error); }
          catch (_) { console.error("[webhook] sheet returned non-JSON (check the web app deployment):", txt.slice(0, 200)); }
        } catch (e) { console.error("[webhook] sheet log error:", e.message); }
      } else {
        console.error("[webhook] GOOGLE_SHEET_URL is not set — order not logged to the sheet");
      }

      // ── 2) Confirmation email (only once, only after paid) ──
      if (inserted && m.email) {
        if (!process.env.RESEND_API_KEY) {
          console.error("[webhook] RESEND_API_KEY is not set — no confirmation email sent");
        } else {
          try {
            const mail = confirmationEmail(m, payment);
            const r = await fetch("https://api.resend.com/emails", {
              method: "POST",
              headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, "Content-Type": "application/json" },
              body: JSON.stringify({
                from: FROM, to: [m.email], bcc: [REPLY_TO], reply_to: REPLY_TO,
                subject: mail.subject, html: mail.html, text: mail.text,
              }),
            });
            if (!r.ok) console.error("[webhook] email rejected:", r.status, (await r.text()).slice(0, 300));
          } catch (e) { console.error("[webhook] email error:", e.message); }
        }
      }

      // ── 3) They paid — cancel any "still in your bag" reminder still waiting ──
      if (m.email && process.env.RESEND_API_KEY) await cancelReminders(String(m.email).trim().toLowerCase());

      console.log(`[webhook] PAID ${payment.id} — ${m.school} (${m.orderRef}) — logged:${inserted}`);
    } else if (["expired", "canceled", "failed"].includes(payment.status)) {
      console.log(`[webhook] ${id} status: ${payment.status}`);
      try { await maybeRemind(payment); } catch (e) { console.error("[webhook] reminder error:", e.message); }
    } else {
      console.log(`[webhook] ${id} status: ${payment.status}`);
    }

    res.status(200).send("OK");
  } catch (err) {
    console.error("[webhook] error:", err);
    res.status(200).send("OK"); // still 200 — avoid Mollie retry storms
  }
};
