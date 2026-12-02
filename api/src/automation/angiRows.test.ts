import { seedUsers } from "../auth.ts";
import { db } from "../db.ts";
import { claimLead, insertNormalizedLead, setLeadEmailIfMissing } from "../leads.ts";
import { processSalesRepQueue, type NotionPage, type SalesRepConfig } from "../notionSalesRep.ts";
import { ingestLeads } from "../sync/angi.ts";
import { automationStatus } from "./index.ts";
import {
  buildAngiRowProperties,
  decideRow,
  extractJobNo,
  jobNosIn,
  notionRowsStatus,
  processNotionRowsQueue,
  queueNotionRow,
  type AppLead,
} from "./angiRows.ts";

function fail(msg: string, extra?: unknown): never {
  console.error(`FAIL: ${msg}`, extra ?? "");
  process.exit(1);
}
function ok(cond: unknown, msg: string, extra?: unknown): asserts cond {
  if (!cond) fail(msg, extra);
}

const JARED = "36dd872b-594c-8107-85ec-0002d8ff2dca";
const cfg: SalesRepConfig = {
  token: "test-token",
  dataSourceId: "ds-test",
  repMap: { user_jared: JARED },
  repProperty: "Sales Rep",
  dateProperty: "Sales Rep Assigned",
  timeZone: "America/Denver",
};

// ---- fake Notion (query by Notes / Phone / name, get, create, patch); records every write ----
function fakeNotion() {
  const pages: NotionPage[] = [];
  const posts: any[] = [];
  const patches: any[] = [];
  const state = { failQueries: 0, clock: () => new Date().toISOString() };
  const text = (p: NotionPage, prop: string, kind: "rich_text" | "title") => (p.properties[prop]?.[kind] || []).map((t: any) => t.plain_text ?? t.text?.content ?? "").join("");
  const impl = (async (url: any, init: any) => {
    const u = String(url);
    const method = init?.method || "GET";
    const json = (d: unknown, status = 200) => new Response(JSON.stringify(d), { status });
    if (u.includes("/data_sources/") && u.endsWith("/query")) {
      if (state.failQueries > 0) {
        state.failQueries -= 1;
        return json({ message: "boom" }, 500);
      }
      const f = JSON.parse(init.body).filter;
      let hits: NotionPage[] = [];
      if (f.property === "Notes") hits = pages.filter((p) => text(p, "Notes", "rich_text").includes(f.rich_text.contains));
      else if (f.property === "Phone") hits = pages.filter((p) => String(p.properties.Phone?.phone_number || "").replace(/\D/g, "").includes(f.phone_number.contains));
      else if (f.property === "Customer Name") hits = pages.filter((p) => text(p, "Customer Name", "title").toLowerCase().includes(String(f.title.contains).toLowerCase()));
      return json({ results: hits, has_more: false });
    }
    if (u.endsWith("/pages") && method === "POST") {
      const body = JSON.parse(init.body);
      posts.push(body);
      const props = body.properties;
      const page: NotionPage = {
        id: `new-${posts.length}`,
        url: `https://notion.so/new-${posts.length}`,
        created_time: state.clock(),
        properties: {
          ...props,
          "Customer Name": { title: [{ plain_text: props["Customer Name"].title[0].text.content }] },
          Notes: { rich_text: [{ plain_text: props.Notes.rich_text[0].text.content }] },
          "Sales Rep": { people: [] },
          "Last Contacted": { date: null },
          "Follow Up Date": { date: null },
        },
      };
      pages.push(page);
      return json(page);
    }
    const m = u.match(/\/pages\/([^/?]+)/);
    const page = m && pages.find((p) => p.id === m[1]);
    if (!page) return json({}, 404);
    if (method === "GET") return json(page);
    if (method === "PATCH") {
      const body = JSON.parse(init.body);
      patches.push({ id: page.id, body });
      Object.assign(page.properties, body.properties);
      return json(page);
    }
    return json({}, 400);
  }) as unknown as typeof fetch;
  const add = (id: string, o: { name: string; phone?: string; email?: string | null; notes?: string; leadDate?: string; created?: string; archived?: boolean }) => {
    pages.push({
      id,
      url: `https://notion.so/${id}`,
      created_time: o.created ?? new Date().toISOString(),
      archived: o.archived,
      properties: {
        "Customer Name": { title: [{ plain_text: o.name }] },
        Phone: { phone_number: o.phone ?? null },
        Email: { email: o.email ?? null },
        Notes: { rich_text: [{ plain_text: o.notes ?? "" }] },
        "Lead Date": { date: o.leadDate ? { start: o.leadDate } : null },
        "Sales Rep": { people: [] },
        "Last Contacted": { date: null },
        "Follow Up Date": { date: null },
      },
    });
  };
  return { impl, pages, posts, patches, state, add };
}

const MIN = 60_000;
const base = Date.now();
const at = (ms: number) => () => new Date(base + ms);
let seq = 0;
function newLead(o: { name: string; phone?: string; email?: string | null; jobNo?: string | null; ageHours?: number; city?: string }): { id: string; externalId: string } {
  seq += 1;
  const externalId = `ar-test-${seq}-${Date.now()}`;
  const createdAt = new Date(base - (o.ageHours ?? 0) * 3_600_000).toISOString();
  const { lead } = insertNormalizedLead({
    externalId,
    customerName: o.name,
    phone: o.phone ?? null,
    email: o.email ?? null,
    addressLine1: "123 Main St",
    city: o.city ?? "Denver",
    state: "CO",
    zip: "80202",
    service: "Draftsperson or CADD Expert (Non-Designer)",
    rawJson: o.jobNo === null ? null : JSON.stringify({ leadDetails: { leadId: seq, serviceRequestId: o.jobNo ?? String(900000000 + seq) } }),
    createdAt,
  });
  return { id: lead.id, externalId };
}
const q = (id: string) => db.prepare(`SELECT * FROM notion_rows_queue WHERE lead_id = ?`).get(id) as any;
const mapped = (id: string) => (db.prepare(`SELECT notion_page_id FROM notion_row_map WHERE lead_id = ?`).get(id) as any)?.notion_page_id as string | undefined;
const logs = (event: string) => db.prepare(`SELECT * FROM automation_log WHERE event = ?`).all(event) as any[];

seedUsers();

// 1) helpers: Job # extraction, notes parsing, row fields
{
  ok(extractJobNo(JSON.stringify({ leadDetails: { serviceRequestId: 331918406 } })) === "331918406", "job no nested");
  ok(extractJobNo(JSON.stringify({ serviceRequestId: "332500810" })) === "332500810", "job no top level");
  ok(extractJobNo("not json") === null && extractJobNo(null) === null && extractJobNo(JSON.stringify({ a: 1 })) === null, "job no absent");
  ok(JSON.stringify(jobNosIn("Angi Job #332337359. I need plans. Angi Job #1234567")) === JSON.stringify(["332337359", "1234567"]), "jobNosIn");
  const lead: AppLead = {
    id: "x", external_id: "644500999", customer_name: "Matthew Dawahare", phone: "(513) 555-0142", email: "Matt@Example.com",
    address_line1: "4206 32nd Ave", city: "Cincinnati", state: "OH", zip: "45209", service: "Draftsperson or CADD Expert (Non-Designer)",
    raw_json: null, created_at: "2026-11-04T03:58:03.000Z", imported_at: null,
  };
  const p: any = buildAngiRowProperties(lead, "331918406", "America/Denver");
  ok(p["Customer Name"].title[0].text.content === "Matthew Dawahare", "name");
  ok(p["Lead Source"].select.name === "Angi" && p.Status.select.name === "New Lead", "source/status");
  ok(p["Lead Date"].date.start === "2026-11-03", "Lead Date is the Denver date", p["Lead Date"]);
  ok(p.Phone.phone_number === "(513) 555-0142" && p.Email.email === "Matt@Example.com", "phone/email as given");
  ok(p["Project Address"].rich_text[0].text.content === "4206 32nd Ave, Cincinnati, OH 45209", "address", p["Project Address"]);
  const notes = p.Notes.rich_text[0].text.content as string;
  ok(notes.startsWith("Angi Job #331918406.") && notes.includes("Created by the Apex app"), "notes", notes);
  ok(!("Sales Rep" in p) && !("Last Contacted" in p) && !("Follow Up Date" in p), "claim fields untouched at creation");
  const noEmail: any = buildAngiRowProperties({ ...lead, email: null, phone: null }, null, "America/Denver", { id: "old", url: "https://notion.so/old" });
  ok(!("Email" in noEmail) && !("Phone" in noEmail) && noEmail.Notes.rich_text[0].text.content.includes("Possible repeat customer, earlier row: https://notion.so/old"), "optional fields and repeat note");
  console.log("OK: Job # extraction and row fields");
}

// 2) off queues nothing; old leads are skipped; default mode is log
{
  const a = newLead({ name: "Off Mode" });
  queueNotionRow(a.id, "off", new Date(base), false);
  ok(!q(a.id), "off queues nothing");
  const old = newLead({ name: "Old Lead", ageHours: 100 });
  queueNotionRow(old.id, "log", new Date(base), false);
  ok(q(old.id).status === "skipped" && q(old.id).outcome === "too_old" && q(old.id).next_attempt_at === null, "old lead skipped", q(old.id));
  ok(notionRowsStatus().mode === "log", "default mode is log");
  console.log("OK: off queues nothing, stale leads skipped, default mode log");
}

// 3) LOG mode: waits for the email, then records what it would do and writes NOTHING to Notion
{
  const n = fakeNotion();
  const l = newLead({ name: "Log Person", phone: "(303) 555-0101", jobNo: "700000001" });
  queueNotionRow(l.id, "log", new Date(base), false);
  await processNotionRowsQueue({ fetchImpl: n.impl, cfg, now: at(1_000), mode: "log" });
  ok(q(l.id).status === "pending" && q(l.id).attempts === 0, "still waiting for the email", q(l.id));
  ok(n.pages.length === 0 && n.posts.length === 0, "no Notion calls while waiting");
  ok(Date.parse(q(l.id).next_attempt_at) <= base + 16_000, "re-checks within ~15 s", q(l.id).next_attempt_at);
  // email shows up at +40 s: proceeds at once
  setLeadEmailIfMissing(l.externalId, "log.person@example.com");
  await processNotionRowsQueue({ fetchImpl: n.impl, cfg, now: at(40_000), mode: "log" });
  const r = q(l.id);
  ok(r.status === "logged" && r.outcome === "would_create", "log mode records would_create", r);
  ok(n.posts.length === 0 && n.patches.length === 0, "log mode writes nothing to Notion");
  ok(!mapped(l.id), "log mode writes no map entry");
  ok(logs("would_create_row").length === 1, "would-create event logged");
  // a day later the Claude batch's row exists: lag is recorded
  n.add("claude-1", { name: "Log Person", phone: "(303) 555-0101", notes: "Angi Job #700000001. need plans", created: new Date(base + 10 * 3_600_000).toISOString() });
  await processNotionRowsQueue({ fetchImpl: n.impl, cfg, now: at(25 * 3_600_000), mode: "log" });
  const r2 = q(l.id);
  ok(r2.later_page_id === "claude-1" && r2.lag_minutes > 590 && r2.lag_minutes < 610 && r2.next_attempt_at === null, "claude lag recorded (~10 h)", r2);
  ok(n.posts.length === 0, "still nothing written");
  // email never arrives: proceeds after the 2 min deadline without it
  const l2 = newLead({ name: "No Email", phone: "(303) 555-0102" });
  queueNotionRow(l2.id, "log", new Date(base), false);
  await processNotionRowsQueue({ fetchImpl: n.impl, cfg, now: at(121_000), mode: "log" });
  ok(q(l2.id).outcome === "would_create", "after 2 min proceeds without email", q(l2.id));
  console.log("OK: log mode waits for email, writes nothing, records would-create and the Claude lag");
}

// 4) existing row found by Job # (exact); live maps it; the number must match exactly
{
  const n = fakeNotion();
  n.add("c1", { name: "Somebody Else", phone: "(720) 555-0000", notes: "Angi Job #7000000999. different job", leadDate: "2026-11-17" });
  n.add("c2", { name: "Existing Person", phone: "(720) 555-0100", notes: "Angi Job #700000002. plans" });
  const l = newLead({ name: "Existing Person", phone: "(720) 555-9999", email: "e@example.com", jobNo: "700000002" });
  queueNotionRow(l.id, "live", new Date(base), false);
  await processNotionRowsQueue({ fetchImpl: n.impl, cfg, now: at(0), mode: "live" });
  ok(q(l.id).outcome === "exists" && q(l.id).via === "job_no" && q(l.id).page_id === "c2", "found by Job #", q(l.id));
  ok(mapped(l.id) === "c2", "mapped to the existing page");
  ok(n.posts.length === 0 && n.patches.length === 0, "nothing created or changed");
  // prefix of a longer number is not a match
  const short = newLead({ name: "Prefix Case", jobNo: "70000099" });
  queueNotionRow(short.id, "log", new Date(base), false);
  await processNotionRowsQueue({ fetchImpl: n.impl, cfg, now: at(200_000), mode: "log" });
  ok(q(short.id).outcome === "would_create", "'#70000099' must not match '#7000000999'", q(short.id));
  console.log("OK: dedupe by exact Angi Job #");
}

// 5) LIVE: creates one row, maps it, nudges the claim sync; recheck passes; duplicate Job # is flagged, never trashed
{
  const n = fakeNotion();
  const l = newLead({ name: "Live Person", phone: "(970) 555-0111", email: "live@example.com", jobNo: "700000003" });
  queueNotionRow(l.id, "live", new Date(base), false);
  await processNotionRowsQueue({ fetchImpl: n.impl, cfg, now: at(0), mode: "live" });
  ok(n.posts.length === 1, "one row created", n.posts.length);
  const props = n.posts[0].properties;
  ok(n.posts[0].parent.data_source_id === "ds-test", "parent data source");
  ok(props.Notes.rich_text[0].text.content.startsWith("Angi Job #700000003."), "Job # in notes");
  ok(props.Email.email === "live@example.com" && props.Phone.phone_number === "(970) 555-0111", "contact fields");
  ok(q(l.id).status === "created" && mapped(l.id) === "new-1", "created and mapped", q(l.id));
  // before the recheck is due nothing more happens
  await processNotionRowsQueue({ fetchImpl: n.impl, cfg, now: at(60_000), mode: "live" });
  ok(q(l.id).status === "created" && n.posts.length === 1, "no second row");
  // a second row with the same Job # appears (e.g. Claude's batch raced us)
  n.add("claude-dup", { name: "Live Person", phone: "(970) 555-0111", notes: "Angi Job #700000003. dup", created: new Date(base + MIN).toISOString() });
  const before = n.pages.length;
  await processNotionRowsQueue({ fetchImpl: n.impl, cfg, now: at(4 * MIN), mode: "live" });
  ok(q(l.id).status === "flagged" && q(l.id).outcome === "duplicate_job_no", "duplicate flagged", q(l.id));
  ok(n.pages.length === before && n.patches.length === 0, "nothing trashed or edited");
  ok(logs("duplicate_job_no").length >= 1, "flag logged");
  // clean recheck
  const l2 = newLead({ name: "Clean Recheck", phone: "(970) 555-0112", email: "c@example.com", jobNo: "700000004" });
  queueNotionRow(l2.id, "live", new Date(base), false);
  await processNotionRowsQueue({ fetchImpl: n.impl, cfg, now: at(5 * MIN), mode: "live" });
  await processNotionRowsQueue({ fetchImpl: n.impl, cfg, now: at(9 * MIN), mode: "live" });
  ok(q(l2.id).status === "done" && q(l2.id).next_attempt_at === null, "clean recheck is done", q(l2.id));
  // re-running the same lead never creates a second row (idempotent via Job # search)
  db.prepare(`UPDATE notion_rows_queue SET status='pending', next_attempt_at=? WHERE lead_id=?`).run(new Date(base).toISOString(), l2.id);
  const posts = n.posts.length;
  await processNotionRowsQueue({ fetchImpl: n.impl, cfg, now: at(10 * MIN), mode: "live" });
  ok(n.posts.length === posts && q(l2.id).outcome === "exists", "second pass finds the row it created", q(l2.id));
  console.log("OK: live creates one row, maps it, flags duplicates without trashing, is idempotent");
}

// 6) phone / name dedupe rules, repeat customers and ambiguity
{
  const n = fakeNotion();
  // phone, no Job # on the row, recent => same lead
  n.add("p1", { name: "Phone Match", phone: "(801) 555-0001", notes: "manual entry", leadDate: new Date(base).toISOString().slice(0, 10) });
  const a = newLead({ name: "Phone Match", phone: "801-555-0001", email: "pm@example.com", jobNo: "700000010" });
  const da = await decideRow(n.impl, cfg, getLead(a.id), "700000010");
  ok(da.kind === "exists" && da.via === "phone" && da.page.id === "p1", "phone match", da);
  // phone matches a row with a DIFFERENT Job # => repeat customer, new row with note
  n.add("p2", { name: "Repeat Rita", phone: "(801) 555-0002", notes: "Angi Job #600000001. old job", leadDate: "2026-10-01" });
  const b = newLead({ name: "Repeat Rita", phone: "(801) 555-0002", email: "rr@example.com", jobNo: "700000011" });
  const db_ = await decideRow(n.impl, cfg, getLead(b.id), "700000011");
  ok(db_.kind === "create" && db_.repeatOf?.id === "p2", "different Job # => repeat customer, create", db_);
  // phone matches a much older row with no Job # => repeat customer
  n.add("p3", { name: "Old Oscar", phone: "(801) 555-0003", notes: "", leadDate: "2026-03-01" });
  const c = newLead({ name: "Old Oscar", phone: "(801) 555-0003", jobNo: "700000012" });
  const dc = await decideRow(n.impl, cfg, getLead(c.id), "700000012");
  ok(dc.kind === "create" && dc.repeatOf?.id === "p3", "stale row => repeat", dc);
  // two plausible rows on one phone => ambiguous
  n.add("p4", { name: "Twin One", phone: "(801) 555-0004", notes: "", leadDate: new Date(base).toISOString().slice(0, 10) });
  n.add("p5", { name: "Twin Two", phone: "(801) 555-0004", notes: "", leadDate: new Date(base).toISOString().slice(0, 10) });
  const d = newLead({ name: "Twin One", phone: "(801) 555-0004", jobNo: "700000013" });
  const dd = await decideRow(n.impl, cfg, getLead(d.id), "700000013");
  ok(dd.kind === "ambiguous", "two phone rows => ambiguous", dd);
  // name + same email => exists via name; name + different email => ambiguous; no match => create
  n.add("n1", { name: "Name Match", phone: "(801) 555-9000", email: "nm@example.com", notes: "", leadDate: new Date(base).toISOString().slice(0, 10) });
  const e = newLead({ name: "Name Match", phone: "(801) 555-0005", email: "nm@example.com", jobNo: "700000014" });
  const de = await decideRow(n.impl, cfg, getLead(e.id), "700000014");
  ok(de.kind === "exists" && de.via === "name" && de.page.id === "n1", "name+email match", de);
  const f = newLead({ name: "Name Match", phone: "(801) 555-0006", email: "other@example.com", jobNo: "700000015" });
  const df = await decideRow(n.impl, cfg, getLead(f.id), "700000015");
  ok(df.kind === "ambiguous", "same name, different email => ambiguous", df);
  const g = newLead({ name: "Brand New Person", phone: "(801) 555-0007", jobNo: "700000016" });
  const dg = await decideRow(n.impl, cfg, getLead(g.id), "700000016");
  ok(dg.kind === "create" && dg.repeatOf === null, "no match => create", dg);
  // ambiguous in live: flagged and NOT created
  const h = newLead({ name: "Twin One", phone: "(801) 555-0004", email: "t@example.com", jobNo: "700000017" });
  queueNotionRow(h.id, "live", new Date(base), false);
  await processNotionRowsQueue({ fetchImpl: n.impl, cfg, now: at(0), mode: "live" });
  ok(q(h.id).status === "flagged" && q(h.id).outcome === "ambiguous" && n.posts.length === 0 && !mapped(h.id), "ambiguous is skipped and flagged", q(h.id));
  ok(logs("ambiguous_existing_rows").length >= 1, "ambiguity flag logged");
  console.log("OK: phone/name dedupe, repeat customers, ambiguity skipped");
}

function getLead(id: string): AppLead {
  return db.prepare(`SELECT id, external_id, customer_name, phone, email, address_line1, city, state, zip, service, raw_json, created_at, imported_at FROM leads WHERE id = ?`).get(id) as AppLead;
}

const settleAll = () => db.exec(`UPDATE notion_rows_queue SET status = 'done', next_attempt_at = NULL WHERE status IN ('pending','created','logged')`);

// 7) failures retry with the Sales Rep backoff; gives up and flags after 60 attempts; never throws
{
  settleAll(); // earlier sections' leftovers must not take part in this one
  const n = fakeNotion();
  const l = newLead({ name: "Retry Person", phone: "(435) 555-0123", email: "r@example.com", jobNo: "700000020" });
  queueNotionRow(l.id, "live", new Date(base), false);
  n.state.failQueries = 1;
  await processNotionRowsQueue({ fetchImpl: n.impl, cfg, now: at(0), mode: "live" });
  let r = q(l.id);
  ok(r.status === "pending" && r.attempts === 1 && /500/.test(r.last_error), "error recorded, still pending", r);
  const gap = Date.parse(r.next_attempt_at) - base;
  ok(gap >= 4.9 * MIN && gap <= 5.1 * MIN, "first retry in 5 min", gap);
  await processNotionRowsQueue({ fetchImpl: n.impl, cfg, now: at(2 * MIN), mode: "live" });
  ok(q(l.id).attempts === 1 && n.posts.length === 0, "not retried before it is due");
  await processNotionRowsQueue({ fetchImpl: n.impl, cfg, now: at(6 * MIN), mode: "live" });
  ok(q(l.id).status === "created" && n.posts.length > 0, "retry succeeds", q(l.id));
  // permanent failure
  settleAll();
  const l2 = newLead({ name: "Giveup Person", phone: "(435) 555-0124", email: "g@example.com", jobNo: "700000021" });
  queueNotionRow(l2.id, "live", new Date(base), false);
  n.state.failQueries = 1000;
  let t = 20 * MIN;
  for (let i = 0; i < 70 && q(l2.id).status === "pending"; i++) {
    await processNotionRowsQueue({ fetchImpl: n.impl, cfg, now: at(t), mode: "live" });
    t += 61 * MIN;
  }
  ok(q(l2.id).status === "failed" && q(l2.id).attempts === 60, "gives up after 60 attempts", q(l2.id));
  ok(logs("row_failed_giving_up").length === 1, "flag logged on give-up", { gaveUp: logs("row_failed_giving_up").map((x) => x.ref), l2: l2.id, l: l.id, rows: db.prepare(`SELECT lead_id, status, attempts, outcome FROM notion_rows_queue WHERE attempts > 0`).all() });
  console.log("OK: retries with backoff, gives up and flags, never throws");
}

// 8) the claim sync goes straight to the mapped page, even when phone/name would not find it
{
  settleAll();
  const n = fakeNotion();
  const l = newLead({ name: "Mapped Claim", phone: "(208) 555-0101", email: "mc@example.com", jobNo: "700000030" });
  queueNotionRow(l.id, "live", new Date(base), false);
  await processNotionRowsQueue({ fetchImpl: n.impl, cfg, now: at(0), mode: "live" });
  const page = mapped(l.id)!;
  // Notion phone later edited by hand: a phone search would miss it
  n.pages.find((p) => p.id === page)!.properties.Phone = { phone_number: "(208) 000-0000" };
  claimLead(l.id, "user_jared");
  const searches: string[] = [];
  const spy = (async (url: any, init: any) => {
    if (String(url).includes("/query")) searches.push(String(url));
    return n.impl(url, init);
  }) as unknown as typeof fetch;
  await processSalesRepQueue(spy, cfg);
  const sr = db.prepare(`SELECT status, result FROM notion_sales_rep_queue WHERE lead_id = ?`).get(l.id) as any;
  ok(sr.status === "done" && JSON.parse(sr.result).matchedBy === "map", "claim sync used the map", sr);
  ok(searches.length === 0, "no search was needed", searches);
  ok(n.patches.length === 1 && n.patches[0].id === page, "patched the mapped page only");
  const props = n.patches[0].body.properties;
  ok(props["Sales Rep"].people[0].id === JARED && props["Last Contacted"].date.start && props["Follow Up Date"].date.start, "rep + contact dates", props);
  // a trashed mapped page falls back to searching
  const m2 = fakeNotion();
  const l2 = newLead({ name: "Trashed Map", phone: "(208) 555-0102", email: "tm@example.com", jobNo: "700000031" });
  queueNotionRow(l2.id, "live", new Date(base), false);
  await processNotionRowsQueue({ fetchImpl: m2.impl, cfg, now: at(0), mode: "live" });
  m2.pages[0]!.archived = true; // the mapped page is in the trash
  m2.add("other-page", { name: "Trashed Map", phone: "(208) 555-0102", notes: "" });
  claimLead(l2.id, "user_jared");
  await processSalesRepQueue(m2.impl, cfg);
  const sr2 = db.prepare(`SELECT status, result FROM notion_sales_rep_queue WHERE lead_id = ?`).get(l2.id) as any;
  ok(sr2.status === "done" && JSON.parse(sr2.result).matchedBy === "phone", "fell back to phone search", sr2);
  console.log("OK: claim sync uses notion_row_map, falls back when the page is gone");
}

// 9) intake path: only new leads from the poll are queued, and intake never waits on Notion
{
  const mk = (id: string) => ({ externalId: id, customerName: "Hook Person", phone: "(555) 010-0101", rawJson: JSON.stringify({ leadDetails: { serviceRequestId: "7000000" + id.slice(-2) } }) });
  const pollId = `hook-poll-${Date.now()}`;
  const t0 = Date.now();
  const res = await ingestLeads([mk(pollId)], "poll");
  ok(Date.now() - t0 < 2_000, "ingest returns immediately");
  ok(res.inserted === 1, "lead inserted", res);
  const row = db.prepare(`SELECT l.id FROM leads l WHERE l.external_id = ?`).get(pollId) as any;
  ok(q(row.id)?.status === "pending" || q(row.id)?.status === "logged", "poll lead queued", q(row.id));
  const importId = `hook-import-${Date.now()}`;
  await ingestLeads([mk(importId)], "import");
  const row2 = db.prepare(`SELECT l.id FROM leads l WHERE l.external_id = ?`).get(importId) as any;
  ok(!q(row2.id), "imports are not queued");
  await ingestLeads([mk(pollId)], "poll"); // already known
  ok((db.prepare(`SELECT COUNT(*) AS n FROM notion_rows_queue WHERE lead_id = ?`).get(row.id) as any).n === 1, "known lead not queued twice");
  await new Promise((r) => setTimeout(r, 50));
  console.log("OK: only new poll leads are queued; ingest never waits on Notion");
}

// 10) status report
{
  const s = automationStatus() as any;
  ok(s.notionRows && s.notionRows.mode === "log" && typeof s.notionRows.status === "object", "status endpoint includes notionRows", Object.keys(s));
  ok(s.notionRows.logWeek.wouldCreate >= 1 && s.notionRows.logWeek.claudeRowFound >= 1, "log-week summary", s.notionRows.logWeek);
  ok(!JSON.stringify(s.notionRows).includes("test-token"), "no secrets in status");
  console.log("OK: status/report endpoint data");
}

console.log("angiRows tests passed");
