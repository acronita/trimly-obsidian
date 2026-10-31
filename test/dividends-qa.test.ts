// QA of the upcoming-dividends feature. Fixed payloads only: no network, no real token.
// Tests marked "BUG" fail on purpose: they document a real defect (expected behaviour asserted).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { buildSync } from "esbuild";
import { defaultLedger, newId, parseLedger } from "../src/ledger.ts";
import type { Asset, DividendEvent } from "../src/ledger.ts";
import { applyDividends, dividendTickers, groupByMonth, normalizeFiiDividends, normalizeStockDividends, upcomingDividends } from "../src/dividends.ts";

const TODAY = "2026-10-31";
const asset = (extra: Partial<Asset>): Asset => ({ id: newId(), name: "x", assetClass: "stock", value: 0, updatedAt: TODAY, ...extra });
const ledgerWith = (...assets: Asset[]) => {
  const l = defaultLedger();
  l.investments.assets.push(...assets);
  return l;
};
const stockPayload = (symbol: string, cash: unknown[]) => ({ results: [{ requestedSymbol: symbol, symbol, data: { cashDividends: cash, stockDividends: [], subscriptions: [] } }] });
const cashDiv = (extra: Record<string, unknown>) => ({ paymentDate: "2026-12-21T03:00:00.000Z", paymentDateIsDeadline: false, rate: 0.5, label: "JCP", lastDatePrior: "2026-08-21T03:00:00.000Z", ...extra });
const one = (extra: Record<string, unknown>) => normalizeStockDividends(stockPayload("VALE3", [cashDiv(extra)])).VALE3;

// ---------- payload normalisation ----------

test("payment date null: kept with lastDatePrior only, no payment fields", () => {
  assert.deepEqual(one({ paymentDate: null }), [{ label: "jcp", rate: 500_000, lastDatePrior: "2026-08-21" }]);
});

test("paymentDateIsDeadline true with a null payment date: flag is not carried", () => {
  assert.deepEqual(one({ paymentDate: null, paymentDateIsDeadline: true }), [{ label: "jcp", rate: 500_000, lastDatePrior: "2026-08-21" }]);
});

test("no payment date and no lastDatePrior: dropped", () => {
  assert.deepEqual(one({ paymentDate: null, lastDatePrior: null }), []);
});

test("rate 0, negative, string, NaN, Infinity, null, missing: dropped", () => {
  for (const rate of [0, -1, -0.0000001, "0.5", NaN, Infinity, -Infinity, null, undefined, {}, [1]]) {
    assert.deepEqual(one({ rate }), [], `rate ${String(rate)}`);
  }
});

test("rate too small to survive micro-reais rounding is dropped (no 0-value event)", () => {
  assert.deepEqual(one({ rate: 0.0000004 }), []);
  assert.equal(one({ rate: 0.0000005 })[0].rate, 1);
});

test("unknown labels (AMORTIZACAO, RESTITUICAO...) are not income; accents/case/spaces tolerated", () => {
  for (const label of ["AMORTIZACAO", "AMORTIZAÇÃO", "RESTITUICAO DE CAPITAL", "", null, undefined, 5, "JCPX"]) {
    assert.deepEqual(one({ label }), [], `label ${String(label)}`);
  }
  assert.equal(one({ label: " jcp " })[0].label, "jcp");
  assert.equal(one({ label: "Dividendos" })[0].label, "dividend");
  assert.equal(one({ label: "rendimento" })[0].label, "income");
});

test("T03:00Z dates keep the Brazilian calendar day, also across month and year ends", () => {
  assert.equal(one({ paymentDate: "2026-12-31T03:00:00.000Z" })[0].paymentDate, "2026-12-31");
  assert.equal(one({ paymentDate: "2027-01-01T03:00:00.000Z" })[0].paymentDate, "2027-01-01");
  assert.equal(one({ paymentDate: "2026-03-01T03:00:00.000Z" })[0].paymentDate, "2026-03-01");
  assert.equal(one({ paymentDate: "2026-12-21" })[0].paymentDate, "2026-12-21", "date-only string");
  assert.equal(one({ paymentDate: "2026-12-21T00:00:00-03:00" })[0].paymentDate, "2026-12-21", "explicit offset");
});

test("midnight-UTC timestamps are read by their UTC date (documented limitation: 00:00Z is 21:00 the day before in Brazil)", () => {
  // Not asserting a verdict; pins current behaviour so a change is noticed.
  assert.equal(one({ paymentDate: "2026-12-01T00:00:00.000Z" })[0].paymentDate, "2026-12-01");
});

test("BUG: impossible calendar dates are accepted and produce a bogus month group", () => {
  // input paymentDate "2026-13-45T03:00:00.000Z" -> stored "2026-13-45" -> month "2026-13"; expected: event dropped (or date discarded)
  const ev = one({ paymentDate: "2026-13-45T03:00:00.000Z", lastDatePrior: "2026-08-21T03:00:00.000Z" });
  assert.ok(ev.length === 0 || ev[0].paymentDate === undefined, `got paymentDate ${ev[0]?.paymentDate}`);
});

test("malformed responses never throw", () => {
  const bad: unknown[] = [undefined, null, 0, "x", [], {}, { results: null }, { results: "x" }, { results: [null, 1, "a", []] }, { results: [{ symbol: "VALE3" }] }, { results: [{ symbol: "VALE3", data: null }] }, { results: [{ symbol: "VALE3", data: { cashDividends: "x" } }] }, { results: [{ symbol: 5, data: { cashDividends: [cashDiv({})] } }] }, { results: [{ symbol: "VALE3", data: { cashDividends: [null, 1, "x", [], cashDiv({})] } }] }];
  for (const p of bad) {
    assert.doesNotThrow(() => normalizeStockDividends(p));
    assert.doesNotThrow(() => normalizeFiiDividends(p));
  }
  assert.equal(normalizeStockDividends(bad[bad.length - 1]).VALE3.length, 1, "bad items skipped, good one kept");
  assert.deepEqual(normalizeFiiDividends({ dividends: [null, { symbol: 3 }, { rate: 1, label: "RENDIMENTO", paymentDate: "2026-11-16T03:00:00.000Z" }] }), {}, "FII entries without a string symbol are ignored");
});

test("FII payload from the brief: income, relatedTo ignored, symbol case normalised", () => {
  const out = normalizeFiiDividends({ dividends: [{ symbol: "hglg11", label: "RENDIMENTO", lastDatePrior: "2026-10-31T03:00:00.000Z", paymentDate: "2026-11-16T03:00:00.000Z", rate: 1.17, relatedTo: "OUTUBRO" }] });
  assert.deepEqual(out, { HGLG11: [{ label: "income", rate: 1_170_000, lastDatePrior: "2026-10-31", paymentDate: "2026-11-16" }] });
});

test("stock payload: symbol falls back when requestedSymbol is absent; bonus/subscriptions ignored", () => {
  const out = normalizeStockDividends({ results: [{ symbol: "vale3", data: { cashDividends: [cashDiv({})], stockDividends: [{ factor: 10, label: "BONIFICACAO" }], subscriptions: [{ label: "SUBSCRICAO" }] } }] });
  assert.equal(out.VALE3.length, 1);
});

// ---------- storing / reading ----------

const ev = (extra: Partial<DividendEvent> = {}): DividendEvent => ({ label: "dividend", rate: 1_000_000, paymentDate: "2026-11-20", ...extra });

test("same ticker in two lots: both get the events, each with its own quantity", () => {
  const l = ledgerWith(asset({ code: "VALE3", quantity: 10, name: "a" }), asset({ code: "VALE3", quantity: 5, name: "b", pluggyId: "p" }));
  assert.equal(applyDividends(l, { VALE3: [ev()] }, TODAY), 2);
  assert.deepEqual(upcomingDividends(l, TODAY).map((u) => u.total as number).sort((x, y) => x - y), [500, 1000]);
  assert.deepEqual(dividendTickers(l), { stocks: ["VALE3"], fiis: [] });
});

test("fractional-share code (VALE3F) maps to VALE3 events", () => {
  const l = ledgerWith(asset({ code: "VALE3F", quantity: 4 }));
  applyDividends(l, { VALE3: [ev()] }, TODAY);
  assert.equal(upcomingDividends(l, TODAY)[0].total, 400);
});

test("duplicates collapse, including across a lot split; order is stable regardless of input order", () => {
  const a = ev({ rate: 100, paymentDate: "2026-11-02" });
  const b = ev({ rate: 200, paymentDate: "2026-11-03", label: "jcp" });
  const l1 = ledgerWith(asset({ code: "VALE3" }));
  const l2 = ledgerWith(asset({ code: "VALE3" }));
  applyDividends(l1, { VALE3: [a, b, { ...a }, { ...b }] }, TODAY);
  applyDividends(l2, { VALE3: [b, a] }, TODAY);
  assert.deepEqual(l1.investments.assets[0].dividends, l2.investments.assets[0].dividends);
  assert.equal(l1.investments.assets[0].dividends?.length, 2);
});

test("BUG: same event reported once as exact and once as deadline is not told apart (flag lost depending on order)", () => {
  // events differing only by paymentIsDeadline share the same dedupe key; whichever comes first wins.
  // expected: result independent of input order (e.g. prefer the exact, non-deadline one).
  const exact = ev({ paymentDate: "2026-11-20" });
  const deadline = ev({ paymentDate: "2026-11-20", paymentIsDeadline: true });
  const l1 = ledgerWith(asset({ code: "VALE3" }));
  const l2 = ledgerWith(asset({ code: "VALE3" }));
  applyDividends(l1, { VALE3: [exact, deadline] }, TODAY);
  applyDividends(l2, { VALE3: [deadline, exact] }, TODAY);
  assert.deepEqual(l1.investments.assets[0].dividends, l2.investments.assets[0].dividends);
});

test("quantity 0 / negative / absent / NaN: no total; fractional quantity rounds to cents", () => {
  const l = ledgerWith(asset({ code: "VALE3", quantity: 0, name: "z" }), asset({ code: "ITUB4", quantity: -3 }), asset({ code: "PETR4" }), asset({ code: "BBAS3", quantity: NaN }), asset({ code: "BBDC4", quantity: 0.5 }), asset({ code: "WEGE3", quantity: 2.5 }));
  applyDividends(l, { VALE3: [ev()], ITUB4: [ev()], PETR4: [ev()], BBAS3: [ev()], BBDC4: [ev({ rate: 333_333 })], WEGE3: [ev({ rate: 333_333 })] }, TODAY);
  const by = Object.fromEntries(upcomingDividends(l, TODAY).map((u) => [u.ticker, u]));
  for (const t of ["VALE3", "ITUB4", "PETR4", "BBAS3"]) assert.equal(by[t].total, undefined, t);
  assert.equal(by.BBDC4.total, 17, "0.5 x 0.333333 = 0.1666665 -> 17 cents");
  assert.equal(by.WEGE3.total, 83, "2.5 x 0.333333 = 0.8333325 -> 83 cents");
  assert.ok(Number.isInteger(by.WEGE3.total!));
});

test("hundreds of shares x tiny rate: rounding is applied once on the total, not per share", () => {
  const l = ledgerWith(asset({ code: "ITUB4", quantity: 300 }));
  applyDividends(l, { ITUB4: [ev({ rate: 4_000 /* R$ 0,004 */ })] }, TODAY);
  assert.equal(upcomingDividends(l, TODAY)[0].total, 120, "300 x 0.004 = 1.20 (per-share rounding to 0 cents would give 0)");
  const l2 = ledgerWith(asset({ code: "ITUB4", quantity: 100 }));
  applyDividends(l2, { ITUB4: [ev({ rate: 1 })] }, TODAY);
  assert.equal(upcomingDividends(l2, TODAY)[0].total, 0, "100 x R$0,000001 = 0.01 cent -> 0, shown, not hidden");
});

test("rate x quantity stays exact for large positions (no float drift beyond a cent)", () => {
  const l = ledgerWith(asset({ code: "VALE3", quantity: 9_999_999 }));
  applyDividends(l, { VALE3: [ev({ rate: 202_504 })] }, TODAY);
  assert.equal(upcomingDividends(l, TODAY)[0].total, Math.round((202_504 * 9_999_999) / 10_000));
});

test("asset without a ticker (CDB code, no code, empty code) and closed positions are ignored", () => {
  const l = ledgerWith(asset({ code: "CDB224AXYZ1" }), asset({}), asset({ code: "" }), asset({ code: "VALE3", closed: true }), asset({ code: "ITUB4" }));
  assert.deepEqual(dividendTickers(l), { stocks: ["ITUB4"], fiis: [] });
  assert.equal(applyDividends(l, { VALE3: [ev()], ITUB4: [ev()], CDB224AXYZ1: [ev()] }, TODAY), 1);
  assert.equal(l.investments.assets[3].dividends, undefined, "closed position gets nothing");
  assert.equal(upcomingDividends(l, TODAY).length, 1);
});

test("closed AFTER events were stored: gone from the agenda, and reopening does not resurrect past payments", () => {
  const l = ledgerWith(asset({ code: "VALE3", quantity: 1 }));
  applyDividends(l, { VALE3: [ev({ paymentDate: "2026-11-05" })] }, TODAY);
  l.investments.assets[0].closed = true;
  assert.deepEqual(upcomingDividends(l, TODAY), []);
  l.investments.assets[0].closed = undefined;
  assert.deepEqual(upcomingDividends(l, "2026-11-06"), []);
});

test("same ticker in different classes (reit + stock): FII endpoint wins, one fetch, both assets get the events", () => {
  const l = ledgerWith(asset({ code: "HGLG11", assetClass: "reit", quantity: 10 }), asset({ code: "HGLG11", assetClass: "etf", quantity: 5 }));
  assert.deepEqual(dividendTickers(l), { stocks: [], fiis: ["HGLG11"] });
  applyDividends(l, { HGLG11: [ev()] }, TODAY);
  assert.equal(upcomingDividends(l, TODAY).length, 2);
});

test("ledger saved before the dividends fields: round-trips through parseLedger untouched; with data it survives a save/load", () => {
  const l = ledgerWith(asset({ code: "VALE3", quantity: 5 }));
  l.brapi = { token: "TEST" };
  const old = parseLedger(JSON.stringify(l));
  assert.equal(old.investments.assets[0].dividends, undefined);
  assert.equal(old.brapi?.dividendsUpdate, undefined);
  assert.deepEqual(upcomingDividends(old, TODAY), []);
  applyDividends(old, { VALE3: [ev()] }, TODAY);
  old.brapi!.dividendsUpdate = "2026-10-31T10:00:00.000Z";
  old.brapi!.dividendsUnavailable = true;
  const back = parseLedger(JSON.stringify(old));
  assert.deepEqual(back.investments.assets[0].dividends, old.investments.assets[0].dividends);
  assert.equal(back.brapi?.dividendsUpdate, "2026-10-31T10:00:00.000Z");
  assert.equal(back.brapi?.dividendsUnavailable, true);
});

test("event with only lastDatePrior in the past (>30d) is dropped; <=30d is kept as unscheduled", () => {
  const l = ledgerWith(asset({ code: "VALE3" }));
  applyDividends(l, { VALE3: [{ label: "dividend", rate: 1, lastDatePrior: "2026-09-30" }, { label: "dividend", rate: 2, lastDatePrior: "2026-10-01" }] }, TODAY);
  assert.deepEqual(l.investments.assets[0].dividends?.map((e) => e.rate), [2]);
});

test("month boundaries: payment on the last day of the year/month groups correctly and stays in order", () => {
  const l = ledgerWith(asset({ code: "VALE3", quantity: 100 }));
  applyDividends(l, { VALE3: [ev({ paymentDate: "2027-01-01", rate: 10_000 }), ev({ paymentDate: "2026-12-31", rate: 20_000 }), ev({ paymentDate: "2026-11-30", rate: 30_000 })] }, TODAY);
  assert.deepEqual(groupByMonth(upcomingDividends(l, TODAY)).map((m) => m.month), ["2026-11", "2026-12", "2027-01"]);
});

test("a ticker mapped to events whose key fields differ only in rate are kept separate", () => {
  const l = ledgerWith(asset({ code: "VALE3" }));
  applyDividends(l, { VALE3: [ev({ rate: 1 }), ev({ rate: 2 })] }, TODAY);
  assert.equal(l.investments.assets[0].dividends?.length, 2);
});

// ---------- fetchDividends (brapi.ts bundled with a stubbed `obsidian`; no network) ----------

type Call = { url: string; headers?: Record<string, string> };
type Reply = { status: number; json?: unknown; throwOnJson?: boolean };
const dir = mkdtempSync(join(tmpdir(), "trimly-qa-"));
writeFileSync(join(dir, "obsidian-stub.js"), "export const requestUrl = (o) => globalThis.__qaRequest(o);\n");
buildSync({ entryPoints: ["src/brapi.ts"], bundle: true, format: "esm", platform: "node", outfile: join(dir, "brapi.mjs"), alias: { obsidian: join(dir, "obsidian-stub.js") }, logLevel: "silent" });
const { fetchDividends } = (await import(pathToFileURL(join(dir, "brapi.mjs")).href)) as typeof import("../src/brapi.ts");

async function run(replies: Reply[] | ((c: Call) => Reply), stocks: string[], fiis: string[]) {
  const calls: Call[] = [];
  (globalThis as any).__qaRequest = async (o: Call) => {
    calls.push(o);
    const r = typeof replies === "function" ? replies(o) : replies[calls.length - 1];
    if (!r) throw new Error("unexpected extra request: " + o.url);
    return { status: r.status, get json() { if (r.throwOnJson) throw new Error("not json"); return r.json; } };
  };
  const out = await fetchDividends("TEST-TOKEN", stocks, fiis, "2026-10-01").then((value) => ({ value }), (error) => ({ error: error as Error }));
  return { calls, ...out };
}
const ok = (json: unknown): Reply => ({ status: 200, json });

test("fetch: stocks and FIIs use their own endpoints, startDate and token header, symbols encoded", async () => {
  const r = await run((c) => (c.url.includes("/fii/") ? ok({ dividends: [{ symbol: "HGLG11", label: "RENDIMENTO", rate: 1.17, paymentDate: "2026-11-16T03:00:00.000Z", lastDatePrior: "2026-10-31T03:00:00.000Z" }] }) : ok(stockPayload("VALE3", [cashDiv({})]))), ["VALE3"], ["HGLG11"]);
  assert.equal(r.calls.length, 2);
  assert.equal(r.calls[0].url, "https://brapi.dev/api/v2/fii/dividends?symbols=HGLG11&startDate=2026-10-01");
  assert.equal(r.calls[1].url, "https://brapi.dev/api/v2/stocks/dividends?symbols=VALE3&startDate=2026-10-01");
  assert.equal(r.calls[0].headers?.Authorization, "Bearer TEST-TOKEN");
  assert.ok(!r.calls.some((c) => c.url.includes("TEST-TOKEN")), "token only in the header");
  assert.equal(r.value!.byTicker.HGLG11.length, 1);
  assert.equal(r.value!.byTicker.VALE3.length, 1);
  assert.deepEqual(r.value!.errors, []);
});

test("fetch: 25 stocks -> 3 batches of at most 10", async () => {
  const tickers = Array.from({ length: 25 }, (_, i) => `AAAA${i + 1}`);
  const r = await run(() => ok({ results: [] }), tickers, []);
  assert.deepEqual(r.calls.map((c) => new URL(c.url).searchParams.get("symbols")!.split(",").length), [10, 10, 5]);
});

test("fetch: 401 and 429 stop the round with the Trimly message, as transient failures, no further requests", async () => {
  const a = await run([{ status: 401 }], ["VALE3", "ITUB4"], []);
  assert.match(a.value!.stopped!, /recusou o token|rejected the token/);
  assert.equal(a.value!.transient, true);
  assert.equal(a.calls.length, 1);
  const b = await run([{ status: 429 }], ["VALE3"], []);
  assert.match(b.value!.stopped!, /limite|limit/);
  assert.equal(b.value!.transient, true);
});

test("fetch: a 429 or a network error midway returns what was already served instead of throwing it away", async () => {
  const tickers = Array.from({ length: 15 }, (_, i) => `CCCC${i + 1}`);
  const first = (c: Call) => ok({ results: new URL(c.url).searchParams.get("symbols")!.split(",").map((s) => ({ requestedSymbol: s, data: { cashDividends: [cashDiv({})] } })) });
  const a = await run([first({ url: "https://x.test/?symbols=" + tickers.slice(0, 10).join(",") }), { status: 429 }], tickers, []);
  assert.equal(Object.keys(a.value!.byTicker).length, 10, "first batch kept");
  assert.equal(a.value!.transient, true);
  assert.match(a.value!.stopped!, /limite|limit/);
  (globalThis as any).__qaRequest = undefined;
  let n = 0;
  (globalThis as any).__qaRequest = async (o: Call) => {
    if (n++ === 0) return { status: 200, json: first(o).json };
    throw new Error("socket hang up");
  };
  const b = await fetchDividends("T", tickers, [], "2026-10-01");
  assert.equal(Object.keys(b.byTicker).length, 10);
  assert.equal(b.transient, true);
  assert.equal(b.stopped, "socket hang up");
});

test("fetch: a 404 for a ticker is permanent: not transient, the other tickers are still served", async () => {
  const good = Array.from({ length: 10 }, (_, i) => `EEEE${i + 1}`);
  const r = await run([ok({ results: good.map((s) => ({ requestedSymbol: s, data: { cashDividends: [cashDiv({})] } })) }), { status: 404 }], [...good, "BAD1"], []);
  assert.equal(r.value!.transient, false, "a round with only permanent errors is stamped, so it retries tomorrow, not on every unlock");
  assert.equal(Object.keys(r.value!.byTicker).length, 10);
  assert.deepEqual(r.value!.errors.map((e) => [e.tickers, e.status]), [[["BAD1"], 404]]);
});

test("fetch: a 5xx is transient", async () => {
  const r = await run([{ status: 503, throwOnJson: true }], ["VALE3"], []);
  assert.equal(r.value!.transient, true);
});

test("fetch: a 500 followed by a 403 is not proof that the plan lacks dividends", async () => {
  const tickers = Array.from({ length: 11 }, (_, i) => `DDDD${i + 1}`);
  const r = await run([{ status: 500, throwOnJson: true }, { status: 403 }], tickers, []);
  assert.equal(r.value!.unavailable, false);
  assert.equal(r.value!.transient, true);
});

test("fetch: an unreadable 200 is permanent, not transient", async () => {
  const r = await run([ok({ message: "maintenance" })], ["VALE3"], []);
  assert.equal(r.value!.transient, false);
  assert.equal(r.value!.errors.length, 1);
});

test("fetch: a 403 after some tickers were served keeps them, is not 'plan unavailable', and reports the rest", async () => {
  const r = await run((c) => (c.url.includes("/fii/") ? ok({ dividends: [{ symbol: "HGLG11", label: "RENDIMENTO", rate: 1.17, paymentDate: "2026-11-16T03:00:00.000Z", lastDatePrior: "2026-10-31T03:00:00.000Z" }] }) : { status: 403 }), ["VALE3"], ["HGLG11"]);
  assert.equal(r.value!.unavailable, false);
  assert.equal(r.value!.byTicker.HGLG11.length, 1);
  assert.deepEqual(r.value!.errors.map((e) => [e.tickers, e.status]), [[["VALE3"], 403]], "reported, so the round is not recorded as done");
});

test("fetch: 403 -> unavailable, stops without touching the stock endpoint", async () => {
  const r = await run([{ status: 403, json: { message: "plan" } }], ["VALE3"], ["HGLG11"]);
  assert.equal(r.value!.unavailable, true);
  assert.equal(r.calls.length, 1);
  assert.deepEqual(r.value!.byTicker, {});
});

test("fetch: 400 FII_DIVIDENDS_MISUSE redoes the batch ticker by ticker and falls back to the FII endpoint", async () => {
  const misuse: Reply = { status: 400, json: { code: "FII_DIVIDENDS_MISUSE", message: "use /fii" } };
  const r = await run((c) => {
    const u = new URL(c.url);
    const syms = u.searchParams.get("symbols")!;
    if (u.pathname.includes("/fii/")) return ok({ dividends: [{ symbol: "KNRI11", label: "RENDIMENTO", rate: 1, paymentDate: "2026-11-16T03:00:00.000Z" }] });
    if (syms === "VALE3") return ok(stockPayload("VALE3", [cashDiv({})]));
    return misuse; // batch and KNRI11 alone
  }, ["VALE3", "KNRI11"], []);
  assert.deepEqual(r.calls.map((c) => c.url.replace("https://brapi.dev/api/v2/", "").replace("&startDate=2026-10-01", "")), ["stocks/dividends?symbols=VALE3,KNRI11", "stocks/dividends?symbols=VALE3", "stocks/dividends?symbols=KNRI11", "fii/dividends?symbols=KNRI11"]);
  assert.equal(r.value!.byTicker.VALE3.length, 1);
  assert.equal(r.value!.byTicker.KNRI11.length, 1);
});

test("fetch: 400 with another code, and 500, are recorded as errors and leave the tickers out of byTicker", async () => {
  const r = await run([{ status: 400, json: { code: "OTHER", message: "bad" } }, { status: 500, throwOnJson: true }], Array.from({ length: 11 }, (_, i) => `BBBB${i + 1}`), []);
  assert.equal(r.value!.errors.length, 2);
  assert.deepEqual(r.value!.errors.map((e) => e.status), [400, 500]);
  assert.deepEqual(r.value!.byTicker, {}, "failed tickers must not look like 'nothing announced'");
});

test("fetch: non-JSON bodies on error statuses do not throw", async () => {
  const r = await run([{ status: 502, throwOnJson: true }], ["VALE3"], []);
  assert.equal(r.error, undefined);
  assert.equal(r.value!.errors[0].status, 502);
});

test("fetch: ticker absent from a good response maps to [] (nothing announced)", async () => {
  const r = await run(() => ok(stockPayload("VALE3", [])), ["VALE3", "ITUB4"], []);
  assert.deepEqual(r.value!.byTicker, { VALE3: [], ITUB4: [] });
});

test("BUG: a 200 with a malformed/empty body is treated as 'nothing announced' and would wipe stored events", async () => {
  // input: 200 + {} (or non-JSON, or results missing) for VALE3 -> byTicker {VALE3: []} -> applyDividends deletes stored dividends
  // expected: byTicker has no VALE3 key (left alone, ideally reported in errors)
  for (const reply of [ok({}), ok(null), ok({ results: null }), { status: 200, throwOnJson: true } as Reply]) {
    const r = await run([reply], ["VALE3"], []);
    assert.equal("VALE3" in r.value!.byTicker, false, `reply ${JSON.stringify(reply.json)} throwOnJson=${!!reply.throwOnJson}`);
  }
  for (const reply of [ok({}), ok({ unexpected: 1 }), { status: 200, throwOnJson: true } as Reply]) {
    const r = await run([reply], [], ["HGLG11"]);
    assert.equal("HGLG11" in r.value!.byTicker, false, "FII endpoint");
  }
});

test("BUG (end-to-end of the above): stored events survive a malformed 200 response", async () => {
  const l = ledgerWith(asset({ code: "VALE3", quantity: 10 }));
  applyDividends(l, { VALE3: [ev()] }, TODAY);
  const r = await run([ok({ message: "maintenance" })], ["VALE3"], []);
  applyDividends(l, r.value!.byTicker, TODAY);
  assert.equal(l.investments.assets[0].dividends?.length, 1);
});

// ---------- the encryption rule: nothing new writes to the vault ----------

test("new dividend code never calls vault/adapter write APIs", () => {
  const files = ["src/dividends.ts", "src/brapi.ts"];
  const WRITE = /\b(vault|adapter)\s*\.\s*(create|modify|process|append|write|writeBinary|createBinary|copy|mkdir)\s*\(|writeFile|appendFile/;
  for (const f of files) assert.ok(!WRITE.test(readFileSync(f, "utf8")), f);
  assert.ok(readdirSync("src").includes("dividends.ts"));
});
