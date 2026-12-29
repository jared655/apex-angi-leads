import { quoProxyList } from "./quoLookup.ts";

function fail(message: string, extra?: unknown): never {
  console.error("FAIL:", message, extra ?? "");
  process.exit(1);
}
function assert(cond: unknown, message: string, extra?: unknown): asserts cond {
  if (!cond) fail(message, extra);
}
function eq(a: unknown, b: unknown, message: string) {
  if (a !== b) fail(`${message}: got ${JSON.stringify(a)} expected ${JSON.stringify(b)}`);
}

process.env.NODE_ENV = "development";
delete process.env.QUO_MOCK;
process.env.QUO_API_KEY = "test-key-not-real";

type Call = { url: string; headers: Record<string, string> };

function mockFetch(calls: Call[], body: unknown = { data: [{ id: "row-1" }] }): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const headers = (init?.headers || {}) as Record<string, string>;
    calls.push({ url, headers });
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
}

function queryOf(url: string): URLSearchParams {
  return new URL(url).searchParams;
}

{
  const calls: Call[] = [];
  const result = await quoProxyList("messages", "PNtestline", "(801) 555-0199", mockFetch(calls));
  eq(result.data.length, 1, "messages returns mocked data");
  eq(calls.length, 1, "messages makes one Quo request");
  const url = new URL(calls[0]!.url);
  eq(url.origin + url.pathname, "https://api.quo.com/v1/messages", "messages hits v1");
  const q = queryOf(calls[0]!.url);
  eq(q.get("phoneNumberId"), "PNtestline", "messages phoneNumberId");
  eq(q.get("maxResults"), "30", "messages maxResults");
  eq(q.get("participants"), "+18015550199", "messages participants is E.164");
  assert(!q.has("participant"), "messages does not send participant");
  assert(!q.has("limit"), "messages does not send limit");
  assert(!calls[0]!.url.includes("participants[]"), "messages uses participants without brackets");
  eq(calls[0]!.headers.Authorization, "test-key-not-real", "Authorization header is set");
}

{
  const calls: Call[] = [];
  const result = await quoProxyList("calls", "PNtestline", "+18015550199", mockFetch(calls, { data: [] }));
  eq(result.data.length, 0, "calls returns mocked empty data");
  eq(calls.length, 1, "calls makes one Quo request");
  const url = new URL(calls[0]!.url);
  eq(url.origin + url.pathname, "https://api.quo.com/v1/calls", "calls hits v1");
  const q = queryOf(calls[0]!.url);
  eq(q.get("phoneNumberId"), "PNtestline", "calls phoneNumberId");
  eq(q.get("maxResults"), "30", "calls maxResults");
  eq(q.get("participants"), "+18015550199", "calls participants is E.164");
  assert(!q.has("participant"), "calls does not send participant");
  assert(!q.has("limit"), "calls does not send limit");
}

{
  const calls: Call[] = [];
  const missing = await quoProxyList("messages", "PNtestline", null, mockFetch(calls));
  eq(missing.data.length, 0, "missing participant returns no rows");
  eq(calls.length, 0, "missing participant does not call Quo");
  assert(missing.skipped, "missing participant is skipped");
}

{
  process.env.QUO_MOCK = "1";
  const calls: Call[] = [];
  const mocked = await quoProxyList("messages", "PNtestline", "+18015550199", mockFetch(calls));
  eq(calls.length, 0, "mock mode does not call Quo");
  assert(mocked.data.length > 0, "mock mode still returns sample messages");
  delete process.env.QUO_MOCK;
}

console.log("OK: Quo message and call lookups send participants and maxResults");
