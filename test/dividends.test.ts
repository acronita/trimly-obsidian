import { test } from "node:test";
import assert from "node:assert/strict";
import { defaultLedger, newId, parseLedger } from "../src/ledger.ts";
import type { Asset, DividendEvent } from "../src/ledger.ts";
import {
  applyDividends,
  dividendTickers,
  dividendsStartDate,
  groupByMonth,
  normalizeFiiDividends,
  normalizeStockDividends,
  upcomingDividends,
} from "../src/dividends.ts";

const TODAY = "2026-10-31";
const asset = (extra: Partial<Asset>): Asset => ({ id: newId(), name: "x", assetClass: "stock", value: 0, updatedAt: TODAY, ...extra });
// stored rates are in micro-reais (1/10_000 of a cent); this builds one from whole cents
const cents = (n: number) => n * 10_000;
const ev = (extra: Partial<DividendEvent>): DividendEvent => ({ label: "dividend", rate: cents(100), paymentDate: "2026-11-20", ...extra });
const ledgerWith = (...assets: Asset[]) => {
  const l = defaultLedger();
  l.investments.assets.push(...assets);
  return l;
};

// fixed payloads, shaped as brapi answered when validated
const STOCKS = {
  results: [
    {
      requestedSymbol: "VALE3",
      symbol: "VALE3",
      data: {
        cashDividends: [
          { paymentDate: "2026-12-21T03:00:00.000Z", paymentDateIsDeadline: false, verified: true, rate: 0.20250435, label: "JCP", lastDatePrior: "2026-08-21T03:00:00.000Z", exDate: "2026-08-22T03:00:00.000Z", approvedOn: null, relatedTo: "" },
          { paymentDate: null, paymentDateIsDeadline: false, rate: 1.5, label: "DIVIDENDO", lastDatePrior: "2026-11-10T03:00:00.000Z" },
          { paymentDate: "2026-11-30T03:00:00.000Z", paymentDateIsDeadline: true, rate: 0.5, label: "DIVIDENDO", lastDatePrior: "2026-10-10T03:00:00.000Z" },
          { paymentDate: "2026-11-30T03:00:00.000Z", rate: 9, label: "AMORTIZACAO", lastDatePrior: "2026-10-10T03:00:00.000Z" },
        ],
        stockDividends: [{ factor: 10, label: "BONIFICACAO" }],
        subscriptions: [],
      },
    },
    { requestedSymbol: "ITUB4", symbol: "ITUB4", data: { cashDividends: [], stockDividends: [], subscriptions: [] } },
  ],
};
const FIIS = {
  dividends: [{ symbol: "HGLG11", label: "RENDIMENTO", lastDatePrior: "2026-10-31T03:00:00.000Z", exDate: null, paymentDate: "2026-11-14T03:00:00.000Z", rate: 1.17, rawRate: 1.17, relatedTo: "OUTUBRO", approvedOn: null, verified: true }],
};

test("stock payload: JCP and dividends become cents; bonus shares and non-income labels are ignored", () => {
  const out = normalizeStockDividends(STOCKS);
  assert.deepEqual(out.VALE3, [
    { label: "jcp", rate: 202504, lastDatePrior: "2026-08-21", paymentDate: "2026-12-21" },
    { label: "dividend", rate: 1_500_000, lastDatePrior: "2026-11-10" },
    { label: "dividend", rate: 500_000, lastDatePrior: "2026-10-10", paymentDate: "2026-11-30", paymentIsDeadline: true },
  ]);
  assert.deepEqual(out.ITUB4, [], "answered with nothing announced: [] so stale events get cleared");
});

test("FII payload has another shape and its label is income", () => {
  assert.deepEqual(normalizeFiiDividends(FIIS), { HGLG11: [{ label: "income", rate: 1_170_000, lastDatePrior: "2026-10-31", paymentDate: "2026-11-14" }] });
  assert.deepEqual(normalizeFiiDividends({ unexpected: true }), {});
  assert.deepEqual(normalizeStockDividends(null), {});
});

test("FII (class reit) goes to the FII endpoint, stocks and ETFs to the stock one, each ticker once", () => {
  const l = ledgerWith(
    asset({ code: "HGLG11", assetClass: "reit" }),
    asset({ code: "HGLG11", assetClass: "reit", pluggyId: "p" }),
    asset({ code: "VALE3" }),
    asset({ code: "BOVA11", assetClass: "etf" }),
    asset({ code: "ITUB4", closed: true }),
    asset({ code: "CDB224AXYZ1", assetClass: "fixed_income" })
  );
  assert.deepEqual(dividendTickers(l), { stocks: ["VALE3", "BOVA11"], fiis: ["HGLG11"] });
});

test("estimate is rate x quantity in integer cents, no float drift", () => {
  // 0.1 x 3 is 0.30000000000000004 in floats; cents stay exact
  const l = ledgerWith(asset({ code: "VALE3", quantity: 3 }), asset({ code: "ITUB4", quantity: 1_000_000 }));
  applyDividends(l, { VALE3: [ev({ rate: cents(10) })], ITUB4: [ev({ rate: cents(7) })] }, TODAY);
  const [a, b] = upcomingDividends(l, TODAY);
  assert.equal(a.ticker, "ITUB4");
  assert.equal(b.ticker, "VALE3");
  assert.equal(a.total, 7_000_000);
  assert.equal(b.total, 30);
  assert.ok(Number.isInteger(a.total) && Number.isInteger(b.total));
});

test("a payment already made is out of the agenda; one due today still counts", () => {
  const l = ledgerWith(asset({ code: "VALE3", quantity: 10 }));
  applyDividends(l, { VALE3: [ev({ paymentDate: "2026-10-30" }), ev({ paymentDate: "2026-10-31", rate: cents(5) })] }, TODAY);
  assert.deepEqual(upcomingDividends(l, TODAY).map((u) => u.ratePerShare), [0.05]);
  // stored a few days earlier, then the payment day passes
  assert.deepEqual(upcomingDividends(l, "2026-11-01"), []);
});

test("an already paid event is not stored (it is never shown); unscheduled ones are kept while their date-com is within 30 days", () => {
  const l = ledgerWith(asset({ code: "VALE3" }));
  assert.equal(dividendsStartDate(TODAY), "2026-10-01", "brapi is still asked from 30 days back");
  const noDate = (rate: number, lastDatePrior: string): DividendEvent => ({ label: "dividend", rate, lastDatePrior });
  applyDividends(
    l,
    { VALE3: [ev({ paymentDate: "2026-10-30", rate: cents(1) }), ev({ paymentDate: "2026-10-31", rate: cents(2) }), ev({ paymentDate: "2026-12-01", rate: cents(3) }), noDate(cents(4), "2026-10-01"), noDate(cents(5), "2026-09-30")] },
    TODAY
  );
  assert.deepEqual(l.investments.assets[0].dividends?.map((e) => e.rate).sort(), [2, 3, 4].map(cents).sort());
});

test("a month with a deadline-only amount and an item without quantity reports both, so neither note is lost", () => {
  const l = ledgerWith(asset({ code: "VALE3", quantity: 100 }), asset({ code: "ITUB4" }));
  applyDividends(l, { VALE3: [ev({ rate: cents(10), paymentDate: "2026-11-30", paymentIsDeadline: true })], ITUB4: [ev({ paymentDate: "2026-11-20" })] }, TODAY);
  const [m] = groupByMonth(upcomingDividends(l, TODAY));
  assert.equal(m.total, 0);
  assert.ok(m.uncertainTotal > 0 && m.withoutTotal === 1);
});

test("a payout worth less than half a cent in total is 0, not undefined: the UI must not call it +R$ 0,00 nor no quantity", () => {
  const l = ledgerWith(asset({ code: "VALE3", quantity: 1 }));
  applyDividends(l, { VALE3: [ev({ rate: 1_000 /* R$ 0,001 */ })] }, TODAY);
  const [u] = upcomingDividends(l, TODAY);
  assert.equal(u.total, 0);
  assert.equal(groupByMonth([u])[0].withoutTotal, 0);
});

test("a closed position disappears from the agenda", () => {
  const l = ledgerWith(asset({ code: "VALE3", quantity: 10 }));
  applyDividends(l, { VALE3: [ev({})] }, TODAY);
  assert.equal(upcomingDividends(l, TODAY).length, 1);
  l.investments.assets[0].closed = true;
  assert.equal(upcomingDividends(l, TODAY).length, 0);
});

test("without a quantity there is no total, only the per-share rate", () => {
  const l = ledgerWith(asset({ code: "VALE3" }));
  applyDividends(l, { VALE3: [ev({ rate: cents(42) })] }, TODAY);
  const [u] = upcomingDividends(l, TODAY);
  assert.equal(u.ratePerShare, 0.42);
  assert.equal(u.total, undefined);
  assert.equal(u.quantity, undefined);
  const [m] = groupByMonth([u]);
  assert.equal(m.total, 0);
  assert.equal(m.withoutTotal, 1);
});

test("applying the same events twice changes nothing; a withdrawn announcement is removed", () => {
  const l = ledgerWith(asset({ code: "VALE3", quantity: 10 }));
  const events = { VALE3: [ev({ rate: cents(3) }), ev({ rate: cents(3) }), ev({ rate: cents(1), paymentDate: "2026-11-02" })] };
  assert.equal(applyDividends(l, events, TODAY), 1);
  const once = JSON.stringify(l);
  assert.equal(applyDividends(l, events, TODAY), 0);
  assert.equal(JSON.stringify(l), once);
  assert.equal(l.investments.assets[0].dividends?.length, 2, "duplicates collapse");
  applyDividends(l, { VALE3: [] }, TODAY);
  assert.equal(l.investments.assets[0].dividends, undefined);
});

test("tickers missing from the answer keep what they had", () => {
  const l = ledgerWith(asset({ code: "VALE3" }), asset({ code: "ITUB4" }));
  applyDividends(l, { VALE3: [ev({})], ITUB4: [ev({})] }, TODAY);
  applyDividends(l, { VALE3: [] }, TODAY);
  assert.equal(l.investments.assets[0].dividends, undefined);
  assert.equal(l.investments.assets[1].dividends?.length, 1);
});

test("a ledger saved before dividends existed still loads and has an empty agenda", () => {
  const old = JSON.stringify({ ...defaultLedger(), investments: { assets: [asset({ code: "VALE3", quantity: 5 })], snapshots: [], movements: [], targets: [] } });
  const l = parseLedger(old);
  assert.equal(l.investments.assets[0].dividends, undefined);
  assert.deepEqual(upcomingDividends(l, TODAY), []);
});

test("no payment date: listed last, no month; a deadline date never counts toward its month total", () => {
  const l = ledgerWith(asset({ code: "VALE3", quantity: 100 }));
  applyDividends(
    l,
    {
      VALE3: [
        ev({ rate: cents(10), paymentDate: "2026-11-20" }),
        ev({ rate: cents(20), paymentDate: "2026-11-30", paymentIsDeadline: true }),
        { label: "dividend", rate: cents(30), lastDatePrior: "2026-11-05" },
        ev({ rate: cents(40), paymentDate: "2026-12-15" }),
      ],
    },
    TODAY
  );
  const months = groupByMonth(upcomingDividends(l, TODAY));
  assert.deepEqual(months.map((m) => m.month), ["2026-11", "2026-12", null]);
  assert.equal(months[0].total, 1000, "exact date only");
  assert.equal(months[0].uncertainTotal, 2000, "deadline kept apart");
  assert.equal(months[0].items.find((i) => i.ratePerShare === 0.2)?.paymentIsDeadline, true);
  assert.equal(months[1].total, 4000);
  assert.equal(months[2].total, 0);
  assert.equal(months[2].uncertainTotal, 3000);
});

test("a FII event gets the same estimate as a stock one", () => {
  const l = ledgerWith(asset({ code: "HGLG11", assetClass: "reit", quantity: 50 }));
  applyDividends(l, normalizeFiiDividends(FIIS), TODAY);
  const [u] = upcomingDividends(l, TODAY);
  assert.equal(u.label, "income");
  assert.equal(u.total, 5850);
  assert.equal(u.paymentDate, "2026-11-14");
});

test("small payouts keep their precision: real ITUB4 and PETR4 rates give the exact cents", () => {
  const l = ledgerWith(asset({ code: "ITUB4", quantity: 1000 }), asset({ code: "PETR4", quantity: 100 }));
  const raw = (rate: number) => ({ results: [{ requestedSymbol: "X", data: { cashDividends: [{ paymentDate: "2026-12-01T03:00:00.000Z", rate, label: "JCP", lastDatePrior: "2026-11-20T03:00:00.000Z" }] } }] });
  const itub = normalizeStockDividends(raw(0.018182)).X;
  const petr = normalizeStockDividends(raw(0.20250435)).X;
  applyDividends(l, { ITUB4: itub, PETR4: petr }, TODAY);
  const byTicker = Object.fromEntries(upcomingDividends(l, TODAY).map((u) => [u.ticker, u]));
  assert.equal(byTicker.ITUB4.total, 1818, "1.82 cents/share x 1000, not 2 cents x 1000");
  assert.equal(byTicker.PETR4.total, 2025);
  assert.equal(byTicker.ITUB4.ratePerShare, 0.018182, "reais, for showing R$ 0,0182");
  // re-applying the stored unit changes nothing
  assert.equal(applyDividends(l, { ITUB4: itub, PETR4: petr }, TODAY), 0);
});
