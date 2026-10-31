/**
 * Upcoming dividends (from brapi.dev) for open positions with a B3 ticker.
 *
 * Events are stored on each asset (`Asset.dividends`, inside the encrypted
 * ledger). Amounts are GROSS: income tax (e.g. 15% on JCP) is not deducted.
 * The estimate is `rate x quantity` in integer cents; the rate is kept in
 * micro-reais per share (see `DividendEvent.rate`), so small payouts keep their precision.
 *
 * Kept free of Obsidian imports so it can be unit tested in Node.
 */
import type { DividendEvent, Ledger } from "./ledger.ts";
import { tickerOf } from "./quotes.ts";

/** Events paid up to this many days ago are still kept. */
export const DIVIDEND_LOOKBACK_DAYS = 30;

/** `DividendEvent.rate` units per real (micro-reais) and per cent. */
export const RATE_UNITS_PER_REAL = 1_000_000;
const RATE_UNITS_PER_CENT = RATE_UNITS_PER_REAL / 100;

const DAY_MS = 86_400_000;

/** `today` shifted by `days` (negative = past), as YYYY-MM-DD. UTC math: no DST or time-zone drift. */
function shiftDay(today: string, days: number): string {
  return new Date(Date.parse(`${today}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);
}

/** First day to ask brapi for, and the cut-off for what is kept. */
export function dividendsStartDate(today: string): string {
  return shiftDay(today, -DIVIDEND_LOOKBACK_DAYS);
}

/** Open positions' tickers, split by the endpoint that serves them: FIIs (class `reit`) have their own. Each ticker once. */
export function dividendTickers(ledger: Ledger): { stocks: string[]; fiis: string[] } {
  const fiis = new Set<string>();
  const stocks = new Set<string>();
  for (const a of ledger.investments.assets) {
    const ticker = !a.closed && tickerOf(a);
    if (!ticker) continue;
    (a.assetClass === "reit" ? fiis : stocks).add(ticker);
  }
  for (const f of fiis) stocks.delete(f);
  return { stocks: [...stocks], fiis: [...fiis] };
}

/** Whether any open position has dividends to look up. */
export function hasDividendTickers(ledger: Ledger): boolean {
  const { stocks, fiis } = dividendTickers(ledger);
  return stocks.length + fiis.length > 0;
}

// ---- parsing the brapi payloads ----

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;

/** "2026-12-21T03:00:00.000Z" -> "2026-12-21" (03:00Z is midnight in Brazil, so the date part is the local day). */
function isoDay(v: unknown): string | undefined {
  if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}/.test(v)) return undefined;
  const day = v.slice(0, 10);
  // a real calendar day: "2026-13-45" or "2026-02-30" are discarded
  const ms = Date.parse(`${day}T00:00:00Z`);
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === day ? day : undefined;
}

function labelOf(v: unknown): DividendEvent["label"] | null {
  const s = typeof v === "string" ? v.normalize("NFD").replace(/[̀-ͯ]/g, "").toUpperCase().trim() : "";
  if (s === "JCP") return "jcp";
  if (s === "RENDIMENTO") return "income";
  if (s === "DIVIDENDO" || s === "DIVIDENDOS") return "dividend";
  return null; // amortization, capital return, ...: not income
}

function toEvent(raw: unknown): DividendEvent | null {
  if (!isObj(raw)) return null;
  const label = labelOf(raw.label);
  const rate = typeof raw.rate === "number" && Number.isFinite(raw.rate) ? Math.round(raw.rate * RATE_UNITS_PER_REAL) : 0;
  const paymentDate = isoDay(raw.paymentDate);
  const lastDatePrior = isoDay(raw.lastDatePrior);
  if (!label || rate <= 0 || (!paymentDate && !lastDatePrior)) return null;
  const e: DividendEvent = { label, rate };
  if (lastDatePrior) e.lastDatePrior = lastDatePrior;
  if (paymentDate) {
    e.paymentDate = paymentDate;
    if (raw.paymentDateIsDeadline === true) e.paymentIsDeadline = true;
  }
  return e;
}

function add(out: Record<string, DividendEvent[]>, symbol: unknown, raw: unknown) {
  if (typeof symbol !== "string") return;
  const key = symbol.toUpperCase();
  const list = (out[key] ??= []);
  const e = toEvent(raw);
  if (e) list.push(e);
}

/** `GET /api/v2/stocks/dividends` payload -> events by ticker. A ticker with no usable event maps to []. Cash dividends only; bonus shares and subscriptions are ignored. */
export function normalizeStockDividends(payload: unknown): Record<string, DividendEvent[]> {
  const out: Record<string, DividendEvent[]> = {};
  const results = isObj(payload) && Array.isArray(payload.results) ? payload.results : [];
  for (const r of results) {
    if (!isObj(r)) continue;
    const symbol = r.requestedSymbol ?? r.symbol;
    // an entry without cashDividends[] is unreadable, not "nothing announced"
    if (!isObj(r.data) || !Array.isArray(r.data.cashDividends)) continue;
    add(out, symbol, undefined);
    for (const d of r.data.cashDividends) add(out, symbol, d);
  }
  return out;
}

/**
 * Events for exactly the requested tickers, or the ones the answer could not be
 * trusted for. `[]` (nothing announced) only comes from a well-formed answer:
 * `results[]` for stocks, `dividends[]` for FIIs (which omits tickers with none).
 * A malformed body, or a stock entry without `data.cashDividends[]`, lands in
 * `unreadable` so stored events are left alone.
 */
export function resolveDividends(
  kind: "stocks" | "fii",
  payload: unknown,
  tickers: string[]
): { byTicker: Record<string, DividendEvent[]>; unreadable: string[] } {
  const byTicker: Record<string, DividendEvent[]> = {};
  const unreadable: string[] = [];
  const list = isObj(payload) ? (kind === "fii" ? payload.dividends : payload.results) : undefined;
  if (!Array.isArray(list)) return { byTicker, unreadable: [...tickers] };
  const parsed = kind === "fii" ? normalizeFiiDividends(payload) : normalizeStockDividends(payload);
  const mentioned = (tk: string) => list.some((r) => isObj(r) && String(r.requestedSymbol ?? r.symbol).toUpperCase() === tk);
  for (const tk of tickers) {
    if (parsed[tk]) byTicker[tk] = parsed[tk];
    else if (kind === "stocks" && mentioned(tk)) unreadable.push(tk);
    else byTicker[tk] = [];
  }
  return { byTicker, unreadable };
}

/** `GET /api/v2/fii/dividends` payload -> events by ticker. */
export function normalizeFiiDividends(payload: unknown): Record<string, DividendEvent[]> {
  const out: Record<string, DividendEvent[]> = {};
  const list = isObj(payload) && Array.isArray(payload.dividends) ? payload.dividends : [];
  for (const d of list) add(out, isObj(d) ? d.symbol : undefined, d);
  return out;
}

// ---- storing ----

const key = (e: DividendEvent) => `${e.paymentDate ?? ""}|${e.label}|${e.lastDatePrior ?? ""}|${e.rate}`;

/** Events worth keeping on `today`: payment today or later (a paid one is never shown); unscheduled ones while their last day with the asset is within the last 30 days. Deduplicated and in a stable order. */
function retained(events: DividendEvent[], today: string): DividendEvent[] {
  const cutoff = dividendsStartDate(today);
  const seen = new Set<string>();
  // exact-date events sort before deadline ones with the same key, so dedupe keeps the exact one whatever the input order
  const order = (a: DividendEvent, b: DividendEvent) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : Number(!!a.paymentIsDeadline) - Number(!!b.paymentIsDeadline));
  return events
    .filter((e) => (e.paymentDate ? e.paymentDate >= today : (e.lastDatePrior ?? "") >= cutoff))
    .sort(order)
    .filter((e) => !seen.has(key(e)) && !!seen.add(key(e)));
}

/**
 * Store the fetched events on the open positions of those tickers, replacing
 * what was there (so a withdrawn announcement disappears). Tickers absent from
 * `byTicker` are left alone. Idempotent. Returns how many positions changed.
 * Mutates the ledger.
 */
export function applyDividends(ledger: Ledger, byTicker: Record<string, DividendEvent[]>, today: string): number {
  let changed = 0;
  for (const a of ledger.investments.assets) {
    const ticker = !a.closed && tickerOf(a);
    const events = ticker ? byTicker[ticker] : undefined;
    if (!events) continue;
    const before = JSON.stringify(a.dividends);
    const kept = retained(events, today);
    if (kept.length) a.dividends = kept;
    else delete a.dividends;
    if (JSON.stringify(a.dividends) !== before) changed++;
  }
  return changed;
}

// ---- reading ----

export interface UpcomingDividend {
  assetId: string;
  name: string;
  ticker: string;
  label: DividendEvent["label"];
  /** gross reais per share (e.g. 0.018182): display only, never summed; use `total` for money */
  ratePerShare: number;
  quantity?: number;
  /** gross cents: rate x quantity; absent without a quantity */
  total?: number;
  lastDatePrior?: string;
  /** absent: payment date not announced yet */
  paymentDate?: string;
  /** `paymentDate` is a deadline, not the exact day */
  paymentIsDeadline?: boolean;
}

/** Announced, not yet paid distributions of the open positions, soonest first; unscheduled last. Totals use the CURRENT quantity: a purchase after the date-com is not accounted for, so they are estimates. */
export function upcomingDividends(ledger: Ledger, today: string): UpcomingDividend[] {
  const out: UpcomingDividend[] = [];
  for (const a of ledger.investments.assets) {
    const ticker = !a.closed && tickerOf(a);
    if (!ticker || !a.dividends) continue;
    for (const e of a.dividends) {
      if (e.paymentDate && e.paymentDate < today) continue;
      const item: UpcomingDividend = { assetId: a.id, name: a.name, ticker, label: e.label, ratePerShare: e.rate / RATE_UNITS_PER_REAL };
      if (a.quantity && a.quantity > 0) {
        item.quantity = a.quantity;
        item.total = Math.round((e.rate * a.quantity) / RATE_UNITS_PER_CENT);
      }
      if (e.lastDatePrior) item.lastDatePrior = e.lastDatePrior;
      if (e.paymentDate) item.paymentDate = e.paymentDate;
      if (e.paymentIsDeadline) item.paymentIsDeadline = true;
      out.push(item);
    }
  }
  return out.sort(
    (a, b) => (a.paymentDate ?? "9999").localeCompare(b.paymentDate ?? "9999") || a.ticker.localeCompare(b.ticker) || a.ratePerShare - b.ratePerShare
  );
}

export interface DividendMonth {
  /** YYYY-MM; null = payment date not announced */
  month: string | null;
  items: UpcomingDividend[];
  /** gross cents of the items with an exact payment date and a quantity */
  total: number;
  /** gross cents of the items whose date is only a deadline (or not announced): may land in another month */
  uncertainTotal: number;
  /** items with no quantity, so no total */
  withoutTotal: number;
}

/** Group by payment month, in order, with the unscheduled ones last. Deadline and unscheduled amounts are kept out of `total`. */
export function groupByMonth(items: UpcomingDividend[]): DividendMonth[] {
  const groups = new Map<string | null, DividendMonth>();
  for (const it of items) {
    const month = it.paymentDate ? it.paymentDate.slice(0, 7) : null;
    let g = groups.get(month);
    if (!g) groups.set(month, (g = { month, items: [], total: 0, uncertainTotal: 0, withoutTotal: 0 }));
    g.items.push(it);
    if (it.total === undefined) g.withoutTotal++;
    else if (it.paymentDate && !it.paymentIsDeadline) g.total += it.total;
    else g.uncertainTotal += it.total;
  }
  return [...groups.values()].sort((a, b) => (a.month ?? "9999").localeCompare(b.month ?? "9999"));
}
