import { bounded } from "./providers";

export const BOOK_FEED_REQUEST_TIMEOUT = 12_000;
export const BOOK_FEED_TOTAL_TIMEOUT = 24_000;
export const BOOK_FEED_RESPONSE_LIMIT = 2 * 1024 * 1024;
export const BOOK_FEED_REQUEST_LIMIT = 6;
export const BOOK_FEED_NAME_LIMIT = 3;

export type FeedBudget = { used: number; deadline: number };

export async function feedText(
  http: typeof fetch,
  url: string,
  origin: string,
  budget: FeedBudget,
  accept: string,
): Promise<string> {
  if (budget.used >= BOOK_FEED_REQUEST_LIMIT) throw Error("BUDGET");
  const parsed = new URL(url);
  if (
    parsed.protocol !== "https:" ||
    parsed.origin !== origin ||
    parsed.username ||
    parsed.password ||
    parsed.hash
  )
    throw Error("ORIGIN");
  const remaining = budget.deadline - Date.now();
  if (remaining <= 0) throw Error("TIME_LIMIT");
  budget.used++;
  const response = await http(parsed.href, {
    method: "GET",
    headers: { Accept: accept },
    redirect: "error",
    signal: AbortSignal.timeout(Math.max(1, Math.min(BOOK_FEED_REQUEST_TIMEOUT, remaining))),
  });
  if (response.url) {
    const final = new URL(response.url);
    if (final.protocol !== "https:" || final.origin !== origin) throw Error("ORIGIN");
  }
  return (await bounded(response, BOOK_FEED_RESPONSE_LIMIT)).toString("utf8");
}
