// functions/api/_webpush.js
var VAPID = "push:vapid";
var SUBS = "push:subs";
var SUBJECT = "mailto:carnavalsocialclub@gmail.com";
var enc = new TextEncoder();
var b64u = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
var unb64u = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4)), (c) => c.charCodeAt(0));
var cat = (...parts) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let i = 0;
  for (const p of parts) {
    out.set(p, i);
    i += p.length;
  }
  return out;
};
async function vapidKeys(env) {
  let v = await env.CSC_KV.get(VAPID, "json");
  if (!v?.privateJwk) {
    const kp = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
    v = { privateJwk: await crypto.subtle.exportKey("jwk", kp.privateKey), publicKey: b64u(await crypto.subtle.exportKey("raw", kp.publicKey)) };
    await env.CSC_KV.put(VAPID, JSON.stringify(v));
  }
  return v;
}
async function listSubs(env) {
  return await env.CSC_KV.get(SUBS, "json") || [];
}
async function vapidHeader(v, endpoint) {
  const key = await crypto.subtle.importKey("jwk", v.privateJwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const head = b64u(enc.encode(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const body = b64u(enc.encode(JSON.stringify({ aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1e3) + 12 * 3600, sub: SUBJECT })));
  const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, enc.encode(`${head}.${body}`));
  return `vapid t=${head}.${body}.${b64u(sig)}, k=${v.publicKey}`;
}
async function hkdf(salt, ikm, info, bytes) {
  const k = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, k, bytes * 8));
}
async function encryptPayload(sub, text) {
  const uaPublic = unb64u(sub.keys.p256dh), authSecret = unb64u(sub.keys.auth);
  const as = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  const asPublic = new Uint8Array(await crypto.subtle.exportKey("raw", as.publicKey));
  const uaKey = await crypto.subtle.importKey("raw", uaPublic, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const ecdh = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: uaKey }, as.privateKey, 256));
  const ikm = await hkdf(authSecret, ecdh, cat(enc.encode("WebPush: info\0"), uaPublic, asPublic), 32);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(salt, ikm, enc.encode("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdf(salt, ikm, enc.encode("Content-Encoding: nonce\0"), 12);
  const aes = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["encrypt"]);
  const cipher = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, aes, cat(enc.encode(text), new Uint8Array([2]))));
  const rs = new Uint8Array([0, 0, 16, 0]);
  return cat(salt, rs, new Uint8Array([asPublic.length]), asPublic, cipher);
}
async function pushAll(env, { title, message, click }, fetchImpl = fetch) {
  let subs;
  try {
    subs = await listSubs(env);
  } catch {
    return { sent: 0, error: "no access" };
  }
  if (!subs.length) return { sent: 0 };
  const v = await vapidKeys(env);
  const payload = JSON.stringify({ title: String(title || "Grail Finder").slice(0, 120), body: String(message || "").slice(0, 600), url: click || "/#notif" });
  let sent = 0;
  const gone = [];
  await Promise.all(subs.map(async (s) => {
    try {
      const res = await fetchImpl(s.endpoint, { method: "POST", body: await encryptPayload(s, payload), headers: {
        authorization: await vapidHeader(v, s.endpoint),
        "content-encoding": "aes128gcm",
        "content-type": "application/octet-stream",
        ttl: "86400",
        urgency: "high"
      } });
      if (res.ok) sent++;
      else if (res.status === 404 || res.status === 410) gone.push(s.endpoint);
    } catch {
    }
  }));
  if (gone.length) await env.CSC_KV.put(SUBS, JSON.stringify(subs.filter((s) => !gone.includes(s.endpoint))));
  return { sent, gone: gone.length };
}

// functions/api/_alerts.js
var K = {
  config: "alerts:config",
  status: "alerts:status",
  recent: "alerts:recent",
  watch: "watchlist:v1",
  watchState: "alerts:watchstate"
};
var GENRES = ["Reggaeton", "Salsa", "Hip-Hop", "R&B", "M\xFAsica"];
var DEFAULT_CONFIG = {
  topic: "",
  // private ntfy topic both phones subscribe to
  paused: false,
  grade: "Very Good Plus (VG+)",
  // price guide grade to compare with
  pct: 25,
  // alert when this % or more under the guide
  genres: [...GENRES],
  // hot lists to watch
  formats: ["Vinyl"],
  hotTop: 15,
  // top N records from each hot list
  dropsOn: true,
  // push new store drops (store watcher, every 15 minutes)
  pricing: null
  // the phone's pricing settings (fees, postage, packaging, sleeves, profit), sent by the app
};
var PRICING_DEFAULTS = { feeDiscogs: 12.49, feeEbay: 13.6, postage: 5.13, packOrder: 2, sleevesRec: 0.4, minProfit: 5, shipCharge: null };
var OVERSEAS_DEFAULTS = { EU: [22, 4], UK: [22, 4], JP: [25, 6], CA: [15, 3], OT: [28, 6] };
function pricingMath(p) {
  const s = { ...PRICING_DEFAULTS, ...p || {} };
  const pct = (ch) => (ch === "Discogs" ? s.feeDiscogs : s.feeEbay) / 100;
  const fixed = (ch, total) => ch === "Discogs" ? 0.49 : total <= 10 ? 0.3 : 0.4;
  const shipFor = (ch) => s.shipCharge != null ? s.shipCharge : Math.ceil((s.postage + s.packOrder + (ch === "Discogs" ? 0.49 : 0.4)) / (1 - pct(ch)) * 100) / 100;
  const net = (price, ch) => {
    const total = price + shipFor(ch);
    return total - total * pct(ch) - fixed(ch, total) - s.postage - s.packOrder - s.sleevesRec;
  };
  return {
    shipIn: shipFor("Discogs"),
    // assumed shipping when buying: roughly what a US seller charges for one record
    payUpTo: (resale) => Math.max(0, Math.max(net(resale, "Discogs"), net(resale, "eBay")) - s.minProfit),
    minProfit: s.minProfit,
    overseas: { ...OVERSEAS_DEFAULTS, ...s.overseas || {} }
  };
}
async function loadConfig(env) {
  const c = await env.CSC_KV.get(K.config, "json") || {};
  return { ...DEFAULT_CONFIG, ...c };
}
async function notify(env, topic, msg) {
  let err = null;
  try {
    await ntfy(topic, msg);
  } catch (e) {
    err = e;
  }
  try {
    if (env?.CSC_KV) await pushAll(env, msg);
  } catch {
  }
  if (err) throw err;
}
async function ntfy(topic, { title, message, click, tags = [], priority = 3 }) {
  const res = await fetch("https://ntfy.sh/", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ topic, title, message, click, tags, priority })
  });
  if (!res.ok) throw new Error(`ntfy error ${res.status}`);
}

// functions/api/dropscheck.js
async function cronKey(token) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(String(token || "") + "|csc-drops-cron"));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// alerts-worker/worker.js
var APP = "https://csc-grail-finder.pages.dev";
var HOT_QUERY = {
  Reggaeton: { style: "Reggaeton" },
  Salsa: { style: "Salsa" },
  "Hip-Hop": { genre: "Hip Hop" },
  "R&B": { style: "RnB/Swing" },
  "M\xFAsica": { genre: "Latin" }
};
var SHORT = { "Near Mint (NM or M-)": "NM", "Very Good Plus (VG+)": "VG+", "Very Good (VG)": "VG", "Good (G)": "G" };
var BUDGET = 42;
var MAX_WATCH_PER_RUN = 15;
var HOT_TTL = 24 * 36e5;
var GUIDE_TTL = 3 * 24 * 36e5;
var REALERT_AFTER = 7 * 24 * 36e5;
var sleep = (ms) => new Promise((r) => setTimeout(r, ms));
var Blocked = class extends Error {
};
async function run(env, { fetchImpl = fetch, wait = sleep, source = "cloud" } = {}) {
  const started = Date.now();
  const status = { lastRun: new Date(started).toISOString(), ok: true, checkedWatch: 0, checkedHot: 0, found: 0, sent: 0, error: "", source };
  let calls = 0;
  const spend = () => {
    if (calls >= BUDGET) throw new RangeError("budget");
    calls++;
  };
  async function dg(path) {
    for (let attempt = 0; attempt < 2; attempt++) {
      spend();
      const res = await fetchImpl("https://api.discogs.com" + path, {
        headers: { "User-Agent": "CSCGrailFinder/0.2 +alerts", Authorization: `Discogs token=${env.DISCOGS_TOKEN}`, Accept: "application/vnd.discogs.v2.discogs+json" }
      });
      await wait(1100);
      if (res.status === 429 && attempt === 0) {
        await wait(3e3);
        continue;
      }
      if (res.status === 401) throw new Blocked("Discogs didn't accept the token. Run Setup_Deal_Alerts.bat again.");
      if (res.status === 429 || res.status === 403) throw new Blocked(`Discogs refused the cloud checker (error ${res.status}). It will try again next hour.`);
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        const e = new Error(data.message || `Discogs error ${res.status}`);
        e.status = res.status;
        throw e;
      }
      return data;
    }
  }
  const fx = {};
  async function usd(value, cur) {
    if (!cur || cur === "USD") return value;
    if (!(cur in fx)) {
      const cached = await env.CSC_KV.get("alerts:fx:" + cur, "json");
      if (cached && started - cached.t < 24 * 36e5) fx[cur] = cached.r;
      else {
        try {
          spend();
          const r = await (await fetchImpl(`https://api.frankfurter.dev/v1/latest?from=${encodeURIComponent(cur)}&to=USD`)).json();
          fx[cur] = r?.rates?.USD || null;
          if (fx[cur]) await env.CSC_KV.put("alerts:fx:" + cur, JSON.stringify({ t: started, r: fx[cur] }));
        } catch (e) {
          if (e instanceof RangeError) throw e;
          fx[cur] = null;
        }
      }
    }
    return fx[cur] ? Math.round(value * fx[cur] * 100) / 100 : null;
  }
  async function guide(id) {
    const key = "alerts:pg2:" + id;
    const cached = await env.CSC_KV.get(key, "json");
    if (cached && started - cached.t < GUIDE_TTL) return cached.prices;
    let prices = {};
    try {
      const sg = await dg(`/marketplace/price_suggestions/${id}`);
      for (const g of Object.keys(SHORT)) prices[g] = sg?.[g]?.value ? await usd(sg[g].value, sg[g].currency) : null;
    } catch (e) {
      if (e instanceof RangeError || e instanceof Blocked) throw e;
      prices = {};
    }
    await env.CSC_KV.put(key, JSON.stringify({ t: started, prices }), { expirationTtl: 14 * 24 * 3600 });
    return prices;
  }
  const config = await loadConfig(env);
  const watch = (await env.CSC_KV.get(K.watch, "json"))?.items || [];
  const watchState = await env.CSC_KV.get(K.watchState, "json") || {};
  const cursor = await env.CSC_KV.get("alerts:cursor", "json") || { watch: 0, hot: 0 };
  const seen = await env.CSC_KV.get("alerts:seen", "json") || {};
  const recent = await env.CSC_KV.get(K.recent, "json") || [];
  const deals = [];
  if (!config.topic) {
    status.ok = false;
    status.error = "Phone alerts aren't turned on yet. Open \u2B50 Watchlist & alerts in the app.";
    return finish();
  }
  if (config.paused) {
    status.error = "Alerts are paused.";
    return finish();
  }
  if (!env.DISCOGS_TOKEN) {
    status.ok = false;
    status.error = "The checker has no Discogs token. Run Setup_Deal_Alerts.bat on the PC.";
    return finish();
  }
  const pm = pricingMath(config.pricing);
  function judge(id, st, prices, target) {
    const lowest = st.lowest_price?.value ?? null;
    if (lowest == null) return null;
    const total = lowest + pm.shipIn;
    if (target != null) return lowest <= target ? { lowest, total, rule: `at or under your $${target} target (about $${total.toFixed(2)} with US shipping)` } : null;
    const g = prices?.[config.grade];
    if (!g) return null;
    const good = prices?.["Good (G)"];
    const maybePoor = good ? lowest < good : lowest < g * 0.3;
    const off = 1 - total / g, payUp = pm.payUpTo(g);
    const euT = lowest + pm.overseas.EU[0], jpT = lowest + pm.overseas.JP[0];
    const os = ` If it ships from overseas: about $${euT.toFixed(2)} from Europe/UK (${euT <= payUp ? "still worth it" : "not worth it"}), $${jpT.toFixed(2)} from Japan (${jpT <= payUp ? "still worth it" : "not worth it"}), for one record.`;
    return off * 100 >= config.pct && total <= payUp ? { lowest, total, guide: g, payUp, maybePoor, os, rule: (maybePoor ? `could be a Poor/Fair copy (under the ${good ? "$" + good.toFixed(2) + " Good-copy guide" : "third of the guide"}), check condition; ` : "") + `about $${total.toFixed(2)} with US shipping, ${Math.round(off * 100)}% under the ${SHORT[config.grade]} guide ($${g.toFixed(2)}); pay up to $${payUp.toFixed(2)} keeps your $${pm.minProfit} profit` } : null;
  }
  try {
    const start = watch.length > MAX_WATCH_PER_RUN ? cursor.watch % watch.length : 0;
    const watchSlice = [...watch.slice(start), ...watch.slice(0, start)].slice(0, MAX_WATCH_PER_RUN);
    for (const w of watchSlice) {
      const st = await dg(`/marketplace/stats/${w.id}?curr_abbr=USD`);
      const prices = w.target == null && st.num_for_sale ? await guide(w.id) : null;
      const d = judge(w.id, st, prices, w.target);
      watchState[w.id] = { lowest: st.lowest_price?.value ?? null, forSale: st.num_for_sale || 0, t: Date.now(), deal: !!d };
      status.checkedWatch++;
      if (d) deals.push({ id: w.id, title: w.title, kind: "watch", forSale: st.num_for_sale || 0, ...d });
    }
    cursor.watch = (start + watchSlice.length) % Math.max(watch.length, 1);
    const watched = new Set(watch.map((w) => w.id));
    const hot = [];
    let refreshed = false;
    for (const g of config.genres) for (const f of config.formats) {
      const key = `alerts:hot:${g}:${f}`;
      let list = await env.CSC_KV.get(key, "json");
      if ((!list || started - list.t > HOT_TTL) && !refreshed && calls < BUDGET - 4) {
        refreshed = true;
        const p = new URLSearchParams({ type: "release", format: f, per_page: "50", sort: "want", sort_order: "desc", ...HOT_QUERY[g] });
        const r = await dg("/database/search?" + p);
        const dup = /* @__PURE__ */ new Set();
        const items = (r.results || []).map((x) => ({ id: x.id, master: x.master_id, title: x.title, have: x.community?.have || 0, want: x.community?.want || 0 })).filter((x) => x.want >= 20 && x.have > 0).map((x) => ({ ...x, score: x.want / x.have * Math.log10(x.want + 10) })).sort((a, b) => b.score - a.score).filter((x) => {
          const k = x.master || x.title;
          if (dup.has(k)) return false;
          dup.add(k);
          return true;
        }).slice(0, 30).map(({ id, title }) => ({ id, title }));
        list = { t: started, items };
        await env.CSC_KV.put(key, JSON.stringify(list));
      }
      for (const x of (list?.items || []).slice(0, config.hotTop)) if (!watched.has(x.id) && !hot.some((h) => h.id === x.id)) hot.push({ ...x, list: `${g} ${f}` });
    }
    if (hot.length) {
      let i = cursor.hot % hot.length, n = 0;
      while (n < hot.length && calls < BUDGET - 4) {
        const x = hot[i];
        const st = await dg(`/marketplace/stats/${x.id}?curr_abbr=USD`);
        const prices = st.num_for_sale ? await guide(x.id) : null;
        const d = judge(x.id, st, prices, null);
        status.checkedHot++;
        if (d) deals.push({ id: x.id, title: x.title, kind: "hot", list: x.list, forSale: st.num_for_sale || 0, ...d });
        i = (i + 1) % hot.length;
        n++;
      }
      cursor.hot = i;
      status.hotTotal = hot.length;
    }
  } catch (e) {
    if (e instanceof RangeError) {
    } else {
      status.ok = false;
      status.error = e.message || String(e);
    }
  }
  status.found = deals.length;
  const keyOf = (d) => `${d.id}@${d.lowest}`;
  const fresh = deals.filter((d) => !(seen[keyOf(d)] && started - seen[keyOf(d)] < REALERT_AFTER));
  for (const k of Object.keys(seen)) if (started - seen[k] > 2 * REALERT_AFTER) delete seen[k];
  for (const d of fresh.slice(4)) seen[keyOf(d)] = started;
  const sellUS = (id) => `https://www.discogs.com/sell/release/${id}?ships_from=United+States&sort=price%2Casc`;
  for (const d of fresh.slice(0, 4)) {
    try {
      await notify(env, config.topic, {
        title: `${d.maybePoor ? "\u26A0\uFE0F " : ""}${d.kind === "watch" ? "\u2B50 Watchlist" : "\u{1F4B8} Deal"}${d.maybePoor ? " (check condition)" : ""}: ${d.title}`.slice(0, 120),
        message: `$${d.lowest.toFixed(2)} listed, ${d.rule}. ${d.forSale} for sale${d.list ? ` \xB7 ${d.list} hot list` : ""}.${d.os || " Shipping, seller country and rating aren't shown until you open it."} Buying a few from the same seller spreads the shipping (\u{1F30D} Overseas lot finder).`,
        click: sellUS(d.id),
        tags: [d.kind === "watch" ? "star" : "moneybag"],
        priority: 4
      });
      status.sent++;
      seen[keyOf(d)] = started;
    } catch (e) {
      status.ok = false;
      status.error = "Couldn't send the alert: " + e.message;
    }
  }
  if (fresh.length > 4) {
    try {
      await notify(env, config.topic, { title: `\u{1F4B8} ${fresh.length - 4} more deals`, message: "Open \u2B50 Watchlist & alerts in Grail Finder to see them all.", click: APP + "/#watch", tags: ["moneybag"] });
      status.sent++;
    } catch {
    }
  }
  for (const d of fresh.slice().reverse()) if (seen[keyOf(d)] === started) recent.unshift({ ...d, t: new Date(started).toISOString(), url: sellUS(d.id) });
  return finish();
  async function finish() {
    status.calls = calls;
    status.ms = Date.now() - started;
    await Promise.all([
      env.CSC_KV.put(K.status, JSON.stringify(status)),
      env.CSC_KV.put(K.watchState, JSON.stringify(watchState)),
      env.CSC_KV.put("alerts:cursor", JSON.stringify(cursor)),
      env.CSC_KV.put("alerts:seen", JSON.stringify(seen)),
      env.CSC_KV.put(K.recent, JSON.stringify(recent.slice(0, 30)))
    ]);
    return status;
  }
}

// dealsrc/deals-entry.mjs
var APP2 = "https://csc-grail-finder.pages.dev";
function remoteKV(key) {
  async function call(ops) {
    const res = await fetch(APP2 + "/api/kvcron", { method: "POST", headers: { "content-type": "application/json", "x-csc-cron": key }, body: JSON.stringify({ ops }) });
    const d = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(d.error || `Grail Finder storage error ${res.status}`);
    return d.results;
  }
  return {
    async get(k, type) {
      const [r] = await call([{ op: "get", key: k }]);
      if (r?.error) throw new Error(r.error);
      const v = r?.value ?? null;
      if (v == null) return null;
      if (type === "json") {
        try {
          return JSON.parse(v);
        } catch {
          return null;
        }
      }
      return v;
    },
    async put(k, v, o) {
      const [r] = await call([{ op: "put", key: k, value: String(v), ttl: o?.expirationTtl }]);
      if (r?.error) throw new Error(r.error);
    },
    async delete(k) {
      await call([{ op: "delete", key: k }]);
    }
  };
}
async function runDeals(source, { force = false } = {}) {
  const token = (process.env.DISCOGS_TOKEN || "").trim();
  if (!token) throw new Error("No DISCOGS_TOKEN set");
  const kv = remoteKV(await cronKey(token));
  if (!force) {
    const st = await kv.get("alerts:status", "json");
    if (st && st.source && st.source !== "cloud" && st.ok !== false && Date.now() - Date.parse(st.lastRun || 0) < 50 * 6e4) return { skipped: true, by: st.source, lastRun: st.lastRun };
  }
  return run({ DISCOGS_TOKEN: token, CSC_KV: kv }, { source });
}
if (/deals\.mjs$/i.test(process.argv[1] || "")) {
  const i = process.argv.indexOf("--source");
  runDeals(i > 0 ? process.argv[i + 1] : "pc", { force: process.argv.includes("--force") }).then((s) => console.log((/* @__PURE__ */ new Date()).toISOString(), "Deal check:", JSON.stringify(s))).catch((e) => {
    console.log((/* @__PURE__ */ new Date()).toISOString(), "Deal check failed:", e.message);
    process.exit(1);
  });
}
export {
  remoteKV,
  runDeals
};
