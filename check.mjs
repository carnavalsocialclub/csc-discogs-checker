// CSC Grail Finder: Discogs sales checker.
// Discogs turns away requests from Cloudflare (Grail Finder's cloud), so this small script runs somewhere Discogs
// accepts (Dustin's PC every 5 minutes, and GitHub on a schedule), reads the newest Discogs orders and hands them to
// Grail Finder. Grail Finder then ends the eBay listing for anything that sold, marks it sold and pushes a notice.
// It also deletes Discogs listings for records that sold on eBay when Grail Finder couldn't.
// Needs Node 18+ and the Discogs token in the DISCOGS_TOKEN environment variable. No packages.
// Usage: node check.mjs --source pc|github
import { webcrypto } from "node:crypto";

const APP = "https://csc-grail-finder.pages.dev";
const UA = "CSCGrailFinder/1.0 +https://csc-grail-finder.pages.dev";
const token = (process.env.DISCOGS_TOKEN || "").trim();
const source = process.argv.includes("--source") ? process.argv[process.argv.indexOf("--source") + 1] : "pc";
const log = (...a) => console.log(new Date().toISOString(), ...a);

async function cronKey(t) {
  const buf = await webcrypto.subtle.digest("SHA-256", new TextEncoder().encode(t + "|csc-drops-cron"));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
async function discogs(path, method = "GET") {
  for (let attempt = 0; attempt < 3; attempt++) {
    const res = await fetch("https://api.discogs.com" + path, { method, headers: { Authorization: "Discogs token=" + token, "User-Agent": UA } });
    if (res.status === 429) { await new Promise((r) => setTimeout(r, 3000 * (attempt + 1))); continue; }
    return res;
  }
  throw new Error("Discogs busy (429) from here too");
}
async function app(body, key) {
  const res = await fetch(APP + "/api/xsynccron", { method: "POST", headers: { "content-type": "application/json", "x-csc-cron": key }, body: JSON.stringify(body) });
  const d = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(d.error || `Grail Finder error ${res.status}`);
  return d;
}

async function main() {
  if (!token) { log("No DISCOGS_TOKEN set. Run Setup_Discogs_Checker.bat (PC) or add the GitHub secret."); process.exit(1); }
  const key = await cronKey(token);
  const res = await discogs("/marketplace/orders?sort=created&sort_order=desc&per_page=25");
  if (res.status === 401) throw new Error("Discogs didn't accept the token");
  if (!res.ok) throw new Error(`Discogs orders error ${res.status}`);
  const orders = ((await res.json()).orders || []).map((o) => ({ id: o.id, status: o.status, created: o.created, items: (o.items || []).map((i) => ({ id: i.id, price: i.price })) }));
  let r = await app({ source, discogsOrders: orders }, key);
  const sold = r.sold || [];
  const done = [];
  for (const p of r.pendingDiscogs || []) {
    const d = await discogs(`/marketplace/listings/${p.listingId}`, "DELETE");
    if (d.ok || d.status === 404) { done.push(p.listingId); log("Deleted Discogs listing", p.listingId, p.item || ""); }
    else log("Couldn't delete Discogs listing", p.listingId, d.status);
  }
  if (done.length) r = await app({ source, discogsOrders: orders, doneDiscogs: done }, key);
  log(`${orders.length} Discogs orders read · ${sold.length} new sales handled · eBay: ${r.ebay || "?"}`);
  for (const s of sold) log("Sold on", s.site + ":", s.item, "→", s.other || "");
}
main().catch((e) => { log("Failed:", e.message); process.exit(1); });
