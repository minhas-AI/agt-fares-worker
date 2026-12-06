// All Good Travels live fares proxy, Cloudflare Workers, free tier.
// Primary provider: Travelpayouts Data API, Aviasales v3 prices_for_dates.
// Docs: https://support.travelpayouts.com/hc/en-us/articles/203956163-Aviasales-Data-API
// The token lives ONLY here, as a Worker secret named TRAVELPAYOUTS_TOKEN.
// The frontend never sees the token. It calls this proxy, never Travelpayouts directly.
// No em dashes in this file. Prices from Travelpayouts are CACHED, not live bookable
// fares. The frontend must label them as cached and send booking to WhatsApp.

const TP_URL = "https://api.travelpayouts.com/aviasales/v3/prices_for_dates";
const DUFFEL_URL = "https://api.duffel.com/air/offer_requests?return_offers=true";

const AIRLINES = {
  EK: "Emirates", EY: "Etihad Airways", SQ: "Singapore Airlines",
  MH: "Malaysia Airlines", UL: "SriLankan Airlines", QR: "Qatar Airways",
  TK: "Turkish Airlines", CZ: "China Southern", SV: "Saudia",
  PK: "Pakistan International Airlines", WY: "Oman Air", GF: "Gulf Air",
  BA: "British Airways", AI: "Air India", TG: "Thai Airways",
  CX: "Cathay Pacific", AK: "AirAsia", D7: "AirAsia X", OD: "Batik Air",
  FZ: "flydubai", JQ: "Jetstar", QF: "Qantas", VA: "Virgin Australia",
  BG: "Biman Bangladesh Airlines", "6E": "IndiGo", UK: "Vistara"
};

function json(body, status) {
  return new Response(JSON.stringify(body), {
    status: status || 200,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "access-control-allow-origin": "*",
      "access-control-allow-methods": "GET, OPTIONS",
      "access-control-allow-headers": "content-type"
    }
  });
}

function isIata(v) { return typeof v === "string" && /^[A-Z]{3}$/.test(v.toUpperCase()); }
function isDate(v) { return typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v); }
function aud(n) { return Math.round(Number(n) || 0); }

function tpResult(item, passengers) {
  const price = aud(item.price);
  return {
    airline: item.airline || null,
    airlineName: AIRLINES[item.airline] || item.airline || "Airline to confirm",
    flightNumber: item.flight_number ? String(item.airline || "") + String(item.flight_number) : null,
    departureAt: item.departure_at || null,
    returnAt: item.return_at || null,
    transfers: typeof item.transfers === "number" ? item.transfers : null,
    returnTransfers: typeof item.return_transfers === "number" ? item.return_transfers : null,
    durationMinutes: typeof item.duration === "number" ? item.duration : null,
    durationToMinutes: typeof item.duration_to === "number" ? item.duration_to : null,
    durationBackMinutes: typeof item.duration_back === "number" ? item.duration_back : null,
    pricePerPerson: price,
    totalPrice: price * passengers,
    currency: "AUD",
    foundAt: item.found_at || null,
    expiresAt: item.expires_at || null,
    baggage: null,
    test: false
  };
}

async function travelpayouts(env, q) {
  const token = env.TRAVELPAYOUTS_TOKEN;
  if (!token) {
    return json({ ok: false, provider: "travelpayouts", error: "not_configured",
      message: "TRAVELPAYOUTS_TOKEN is not set on the proxy. Use the built-in indicative search." });
  }
  async function fetchTP(departure_at, return_at) {
    const params = new URLSearchParams({
      origin: q.origin, destination: q.destination,
      departure_at: departure_at, one_way: q.oneWay ? "true" : "false",
      currency: "aud", sorting: "price", direct: "false", limit: "30", page: "1"
    });
    if (!q.oneWay && return_at) params.set("return_at", return_at);
    if (env.TRAVELPAYOUTS_MARKET) params.set("market", env.TRAVELPAYOUTS_MARKET);
    let res;
    try {
      res = await fetch(TP_URL + "?" + params.toString(), {
        headers: { "X-Access-Token": token, "Accept-Encoding": "gzip" }
      });
    } catch (e) {
      return { error: "upstream_error" };
    }
    let body = null;
    try { body = await res.json(); } catch (e) { body = null; }
    if (!res.ok || !body || body.success !== true || !Array.isArray(body.data)) {
      return { error: "upstream_error" };
    }
    return { data: body.data.filter((d) => d && typeof d.price === "number" && d.price > 0) };
  }
  let first = await fetchTP(q.departure_at, q.return_at);
  if (first.error) {
    return json({ ok: false, provider: "travelpayouts", error: "upstream_error",
      message: "Travelpayouts returned no usable fare data. Use the built-in indicative search." });
  }
  let items = first.data;
  let flexibleMonth = false;
  if (items.length === 0) {
    const depMonth = q.departure_at.slice(0, 7);
    const retMonth = q.return_at ? q.return_at.slice(0, 7) : "";
    let second = await fetchTP(depMonth, retMonth);
    if (!second.error && second.data.length > 0) {
      items = second.data;
      flexibleMonth = true;
    }
  }
  const results = items
    .filter((d) => d.actual !== false)
    .map((d) => tpResult(d, q.passengers))
    .sort((a, b) => a.pricePerPerson - b.pricePerPerson)
    .slice(0, 10);
  return json({
    ok: true, provider: "travelpayouts", source: "travelpayouts-cache",
    sourceLabel: flexibleMonth
      ? "Cached fare, cheapest in the same month, confirm live price on WhatsApp before payment"
      : "Cached fare, found in the last 48 hours, confirm live price on WhatsApp before payment",
    flexibleMonth: flexibleMonth,
    configured: true, origin: q.origin, destination: q.destination,
    departureAt: q.departure_at, returnAt: q.oneWay ? null : q.return_at,
    oneWay: q.oneWay, currency: "AUD", passengers: q.passengers,
    results: results, fetchedAt: new Date().toISOString(),
    note: "Cached Aviasales prices, stored up to 7 days. Not a live seat check and not a guaranteed price."
  });
}

async function duffel(env, q) {
  const token = env.DUFFEL_TOKEN;
  if (!token) {
    return json({ ok: false, provider: "duffel", error: "not_configured",
      message: "DUFFEL_TOKEN is not set on the proxy. Duffel is test structure only." });
  }
  if (!String(token).startsWith("duffel_test_")) {
    return json({ ok: false, provider: "duffel", error: "duffel_live_not_enabled",
      message: "Live Duffel is not enabled. A live token needs company and IATA or Managed Content checks first. Do not enable without Talha approval." });
  }
  const slices = [{ origin: q.origin, destination: q.destination, departure_date: q.departure_at }];
  if (!q.oneWay && q.return_at) {
    slices.push({ origin: q.destination, destination: q.origin, departure_date: q.return_at });
  }
  const passengers = [];
  for (let i = 0; i < q.passengers; i++) passengers.push({ type: "adult" });
  let res;
  try {
    res = await fetch(DUFFEL_URL, {
      method: "POST",
      headers: { "Authorization": "Bearer " + token, "Duffel-Version": "v2", "Content-Type": "application/json" },
      body: JSON.stringify({ data: { cabin_class: q.cabin || "economy", slices: slices, passengers: passengers } })
    });
  } catch (e) {
    return json({ ok: false, provider: "duffel", error: "upstream_error",
      message: "Could not reach Duffel test mode." });
  }
  let body = null;
  try { body = await res.json(); } catch (e) { body = null; }
  if (!res.ok || !body || !body.data || !Array.isArray(body.data.offers)) {
    return json({ ok: false, provider: "duffel", error: "upstream_error",
      message: "Duffel test mode returned no usable offers." });
  }
  const results = body.data.offers.slice(0, 10).map((o) => {
    const first = (o.slices && o.slices[0] && o.slices[0].segments && o.slices[0].segments[0]) || {};
    const carrier = first.operating_carrier || {};
    return {
      airline: carrier.iata_code || null,
      airlineName: carrier.name || "Duffel Airways (test)",
      flightNumber: first.operating_carrier_flight_number || null,
      departureAt: first.departing_at || null,
      returnAt: (o.slices && o.slices[1] && o.slices[1].segments && o.slices[1].segments[0] && o.slices[1].segments[0].departing_at) || null,
      transfers: first ? Math.max(0, ((o.slices[0].segments || []).length - 1)) : null,
      returnTransfers: o.slices && o.slices[1] ? Math.max(0, ((o.slices[1].segments || []).length - 1)) : null,
      durationMinutes: null,
      durationToMinutes: null,
      durationBackMinutes: null,
      pricePerPerson: o.total_amount ? aud(Number(o.total_amount) / q.passengers) : null,
      totalPrice: o.total_amount ? aud(Number(o.total_amount)) : null,
      currency: o.total_currency || "AUD",
      foundAt: null, expiresAt: o.expires_at || null,
      baggage: null, test: true
    };
  });
  return json({
    ok: true, provider: "duffel", source: "duffel-test",
    sourceLabel: "TEST ONLY, Duffel Airways synthetic test data, not a live fare, not for visitors",
    configured: true, origin: q.origin, destination: q.destination,
    departureAt: q.departure_at, returnAt: q.oneWay ? null : q.return_at,
    oneWay: q.oneWay, currency: "AUD", passengers: q.passengers,
    results: results, fetchedAt: new Date().toISOString(),
    note: "Duffel test mode returns synthetic Duffel Airways offers with no realistic schedules or prices. Never show these to visitors as live fares."
  });
}

function sabreSlot(env) {
  const missing = [];
  if (!env.SABRE_PCC) missing.push("SABRE_PCC");
  if (!env.SABRE_EPR) missing.push("SABRE_EPR");
  if (!env.SABRE_CLIENT_ID) missing.push("SABRE_CLIENT_ID");
  if (!env.SABRE_CLIENT_SECRET) missing.push("SABRE_CLIENT_SECRET");
  if (env.SABRE_ENABLED !== "true") missing.push("SABRE_ENABLED=true");
  return json({ ok: false, provider: "sabre", error: "sabre_not_configured",
    message: "Sabre is a slot only. No Sabre call is made without real production credentials, Bargain Finder Max activation and certification.",
    missing: missing,
    neededFrom: "All Good Travels Sabre account manager: PCC, EPR, client ID and secret, Bargain Finder Max activation, contract and certification, 4 to 8 weeks in AltexSoft experience." });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === "OPTIONS") return json({ ok: true });
    if (url.pathname === "/health") {
      return json({ ok: true, travelpayoutsConfigured: Boolean(env.TRAVELPAYOUTS_TOKEN),
        duffelConfigured: Boolean(env.DUFFEL_TOKEN), sabreConfigured: false });
    }
    if (url.pathname === "/" || url.pathname === "/fares" || url.pathname === "/api/fares") {
      if (url.pathname === "/") {
        return json({ ok: true, service: "all-good-travels-fares-proxy",
          usage: "GET /fares?origin=PER&destination=LHE&departure_at=2027-02-15&return_at=2027-03-15&currency=aud&passengers=2" });
      }
      const p = url.searchParams;
      const origin = (p.get("origin") || "").toUpperCase();
      const destination = (p.get("destination") || "").toUpperCase();
      const departure_at = p.get("departure_at") || "";
      const return_at = p.get("return_at") || "";
      const oneWay = p.get("one_way") === "true" || !return_at;
      const passengers = Math.min(9, Math.max(1, parseInt(p.get("passengers") || "1", 10) || 1));
      const cabin = (p.get("cabin") || "economy").toLowerCase();
      const provider = (p.get("provider") || "travelpayouts").toLowerCase();
      if (!isIata(origin) || !isIata(destination)) {
        return json({ ok: false, error: "bad_request", message: "origin and destination must be 3 letter IATA codes." }, 400);
      }
      if (!isDate(departure_at) || (!oneWay && return_at && !isDate(return_at))) {
        return json({ ok: false, error: "bad_request", message: "departure_at and return_at must be YYYY-MM-DD dates." }, 400);
      }
      const q = { origin, destination, departure_at, return_at, oneWay, passengers, cabin };
      if (provider === "duffel") return duffel(env, q);
      if (provider === "sabre") return sabreSlot(env);
      return travelpayouts(env, q);
    }
    return json({ ok: false, error: "not_found", message: "Use GET /fares or GET /health." }, 404);
  }
};
