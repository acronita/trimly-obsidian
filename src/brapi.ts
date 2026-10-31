import { requestUrl } from "obsidian";
import { t } from "./i18n";
import { resolveDividends } from "./dividends";
import type { DividendEvent } from "./ledger";
import type { QuoteData } from "./quotes";

/**
 * Minimal brapi.dev client: one request per ticker, since the free plan quotes
 * one ticker per request. Only the tickers and the token are sent.
 */
const BASE = "https://brapi.dev/api/quote";

interface BrapiResult {
  symbol: string;
  regularMarketPrice?: number | null;
  regularMarketChangePercent?: number | null;
  regularMarketTime?: string | null;
  longName?: string | null;
  shortName?: string | null;
  fiftyTwoWeekLow?: number | null;
  fiftyTwoWeekHigh?: number | null;
  priceEarnings?: number | null;
  earningsPerShare?: number | null;
  marketCap?: number | null;
  logourl?: string | null;
  historicalDataPrice?: { date: number; close: number | null }[] | null;
}

export interface QuoteFetch {
  quotes: QuoteData[];
  /** one message per ticker that could not be quoted */
  errors: string[];
}

export async function fetchQuotes(token: string, tickers: string[]): Promise<QuoteFetch> {
  const out: QuoteFetch = { quotes: [], errors: [] };
  for (const ticker of tickers) {
    const res = await requestUrl({
      // the free plan allows 3 months of daily history; it comes in the same request
      url: `${BASE}/${encodeURIComponent(ticker)}?range=3mo&interval=1d`,
      headers: { Authorization: `Bearer ${token}` },
      throw: false,
    });
    // a bad token or an exhausted plan fails every ticker the same way: stop here
    if (res.status === 401 || res.status === 403) throw new Error(t.errors.brapiRejected);
    if (res.status === 429) throw new Error(t.errors.brapiLimit);
    if (res.status >= 300) {
      let detail = "";
      try {
        detail = (res.json as { message?: string })?.message ?? "";
      } catch {
        // body was not JSON
      }
      out.errors.push(t.errors.failed(t.errors.brapiQuote(ticker), res.status, detail));
      continue;
    }
    const r = (res.json as { results?: BrapiResult[] }).results?.[0];
    if (!r || typeof r.regularMarketPrice !== "number") {
      out.errors.push(t.errors.failed(t.errors.brapiQuote(ticker), res.status, ""));
      continue;
    }
    out.quotes.push({
      symbol: r.symbol || ticker,
      price: r.regularMarketPrice,
      changePct: r.regularMarketChangePercent,
      time: r.regularMarketTime,
      longName: r.longName || r.shortName,
      low52: r.fiftyTwoWeekLow,
      high52: r.fiftyTwoWeekHigh,
      pe: r.priceEarnings,
      eps: r.earningsPerShare,
      marketCap: r.marketCap,
      logo: r.logourl,
      history: (r.historicalDataPrice ?? []).flatMap((h) => (typeof h.close === "number" ? [[h.date, h.close] as [number, number]] : [])),
    });
  }
  return out;
}

const DIVIDENDS_BASE = "https://brapi.dev/api/v2";
/** tickers per dividends request */
const DIVIDENDS_BATCH = 10;

export interface DividendFetch {
  /** events of each ticker that was answered; [] = none announced */
  byTicker: Record<string, DividendEvent[]>;
  /** the brapi plan does not include dividends: the first answer was a 403 and nothing was served */
  unavailable: boolean;
  /** one entry per batch or ticker that failed; tickers and HTTP status only */
  errors: { tickers: string[]; status: number; detail: string }[];
  /**
   * something that may pass by itself failed (network error, 5xx, 429, 401): the round should not be recorded as
   * done. Other failures (4xx for a ticker, an unreadable answer, a partial 403) are permanent: trying again today
   * would fail the same way.
   */
  transient: boolean;
  /** why the round stopped early (401, 429 or a network error), already worded for the user */
  stopped?: string;
}

async function getDividends(token: string, kind: "stocks" | "fii", tickers: string[], startDate: string) {
  const symbols = tickers.map(encodeURIComponent).join(",");
  const res = await requestUrl({
    url: `${DIVIDENDS_BASE}/${kind}/dividends?symbols=${symbols}&startDate=${startDate}`,
    headers: { Authorization: `Bearer ${token}` },
    throw: false,
  });
  let body: unknown;
  try {
    body = res.json;
  } catch {
    // body was not JSON
  }
  const b = (body ?? {}) as { code?: string; message?: string };
  return { status: res.status, body, misuse: res.status === 400 && b.code === "FII_DIVIDENDS_MISUSE", detail: b.message ?? "" };
}

/**
 * Announced dividends from brapi: ações on `/stocks/dividends`, FIIs on
 * `/fii/dividends` (which the stock endpoint refuses), `DIVIDENDS_BATCH`
 * tickers per request. A batch the stock endpoint refuses as FII_DIVIDENDS_MISUSE
 * (a FII filed under another class) is redone ticker by ticker, falling back
 * to the FII endpoint. Only the tickers and the token are sent.
 *
 * Never throws: 401 / 429 / a network error stop the round (`stopped`, `transient`)
 * but what was already served is returned. 403 on a round where nothing was
 * served, and nothing failed transiently, means the plan has no dividends:
 * reported as `unavailable`, with no further requests.
 */
export async function fetchDividends(token: string, stocks: string[], fiis: string[], startDate: string): Promise<DividendFetch> {
  const out: DividendFetch = { byTicker: {}, unavailable: false, errors: [], transient: false };
  try {
    await collectDividends(out, token, stocks, fiis, startDate);
  } catch (e) {
    out.transient = true;
    out.stopped = (e as Error).message;
  }
  return out;
}

async function collectDividends(out: DividendFetch, token: string, stocks: string[], fiis: string[], startDate: string): Promise<void> {
  type Res = Awaited<ReturnType<typeof getDividends>>;
  let served = false;
  // false = stop the round (403)
  const accept = (res: Res): boolean => {
    if (res.status === 401) throw new Error(t.errors.brapiRejected);
    if (res.status === 429) throw new Error(t.errors.brapiLimit);
    if (res.status === 403) {
      if (!served && !out.transient) out.unavailable = true;
      // refused midway, or after a failure: not proof the plan lacks dividends. Keep what was served, report the rest
      else out.errors.push({ tickers: [...fiis, ...stocks].filter((tk) => !(tk in out.byTicker)), status: 403, detail: "" });
      return false;
    }
    return true;
  };
  const store = (res: Res, tickers: string[], kind: "stocks" | "fii") => {
    if (res.status >= 300) {
      out.errors.push({ tickers, status: res.status, detail: res.detail });
      if (res.status >= 500) out.transient = true;
      return;
    }
    served = true;
    // only a well-formed answer can say "nothing announced"; anything else leaves the stored events alone
    const { byTicker, unreadable } = resolveDividends(kind, res.body, tickers);
    Object.assign(out.byTicker, byTicker);
    if (unreadable.length) out.errors.push({ tickers: unreadable, status: res.status, detail: "unexpected response" });
  };

  for (let i = 0; i < fiis.length; i += DIVIDENDS_BATCH) {
    const batch = fiis.slice(i, i + DIVIDENDS_BATCH);
    const res = await getDividends(token, "fii", batch, startDate);
    if (!accept(res)) return;
    store(res, batch, "fii");
  }
  for (let i = 0; i < stocks.length; i += DIVIDENDS_BATCH) {
    const batch = stocks.slice(i, i + DIVIDENDS_BATCH);
    const res = await getDividends(token, "stocks", batch, startDate);
    if (!accept(res)) return;
    if (!res.misuse) {
      store(res, batch, "stocks");
      continue;
    }
    for (const tk of batch) {
      let one = await getDividends(token, "stocks", [tk], startDate);
      if (!accept(one)) return;
      if (one.misuse) {
        one = await getDividends(token, "fii", [tk], startDate);
        if (!accept(one)) return;
        store(one, [tk], "fii");
      } else {
        store(one, [tk], "stocks");
      }
    }
  }
}
