import { seedUsers } from "./auth.ts";
import { db } from "./db.ts";
import { claimLead, insertNormalizedLead } from "./leads.ts";
import { addDays, claimDates, namesMatch, normalizePhone, processSalesRepQueue, syncSalesRepForLead, toZonedLocal, type SalesRepConfig } from "./notionSalesRep.ts";

function fail(msg: string, extra?: unknown): never {
  console.error(`FAIL: ${msg}`, extra ?? "");
  process.exit(1);
}

const JARED = "36dd872b-594c-8107-85ec-0002d8ff2dca";
const REUBEN = "36dd872b-594c-813b-bcbd-0002c5c261bf";
const cfg: SalesRepConfig = {
  token: "test-token",
  dataSourceId: "ds-test",
  repMap: { user_jared: JARED, user_reuben: REUBEN },
  repProperty: "Sales Rep",
  dateProperty: "Sales Rep Assigned",
  timeZone: "America/Denver",
};

type Page = { id: string; properties: Record<string, any> };
function fakeNotion(pages: Page[]) {
  const patches: { id: string; body: any }[] = [];
  const impl = (async (url: string, init: any) => {
    const u = String(url);
    const method = init?.method || "GET";
    const ok = (data: unknown) => new Response(JSON.stringify(data), { status: 200 });
    if (u.includes("/data_sources/") && method === "POST") {
      const filter = JSON.parse(init.body).filter;
      if (filter.title) {
        const needle = String(filter.title.contains).toLowerCase();
        const text = (p: Page) => (p.properties["Customer Name"]?.title || []).map((t: any) => t.plain_text).join("").toLowerCase();
        return ok({ results: pages.filter((p) => text(p).includes(needle)), has_more: false });
      }
      const needle = filter.phone_number.contains;
      return ok({ results: pages.filter((p) => String(p.properties.Phone?.phone_number || "").replace(/\D/g, "").includes(needle)), has_more: false });
    }
    const m = u.match(/\/pages\/([^/?]+)/);
    const page = m && pages.find((p) => p.id === m[1]);
    if (!page) return new Response("{}", { status: 404 });
    if (method === "GET") return ok(page);
    if (method === "PATCH") {
      const body = JSON.parse(init.body);
      patches.push({ id: page.id, body });
      Object.assign(page.properties, body.properties);
      return ok(page);
    }
    return new Response("{}", { status: 400 });
  }) as unknown as typeof fetch;
  return { impl, patches };
}
const row = (id: string, phone: string, people: { id: string }[] = []): Page => ({
  id,
  properties: { Phone: { phone_number: phone }, "Sales Rep": { people }, "Last Contacted": { date: null }, "Follow Up Date": { date: null } },
});
const named = (id: string, name: string, phone: string, email: string | null, people: { id: string }[] = []): Page => ({
  id,
  properties: {
    "Customer Name": { title: [{ plain_text: name }] },
    Phone: { phone_number: phone },
    Email: { email },
    "Sales Rep": { people },
    "Last Contacted": { date: null },
    "Follow Up Date": { date: null },
  },
});

if (normalizePhone("+1 (614) 329-6102") !== "6143296102") fail("normalizePhone");
if (toZonedLocal("2026-11-18T15:49:13.797Z", "America/Denver") !== "2026-11-18T08:49:13") fail("toZonedLocal MST", toZonedLocal("2026-11-18T15:49:13.797Z", "America/Denver"));
if (toZonedLocal("2026-07-01T18:00:00Z", "America/Denver") !== "2026-07-01T12:00:00") fail("toZonedLocal MDT");

// 1) Empty Sales Rep -> set person + datetime in one update
{
  const n = fakeNotion([row("p1", "(614) 329-6102"), row("other", "(614) 555-6102")]);
  const out = await syncSalesRepForLead({ phone: "614-329-6102" }, "user_reuben", "2026-11-18T15:18:55.913Z", cfg, n.impl);
  if (out.kind !== "updated" || n.patches.length !== 1 || n.patches[0].id !== "p1") fail("expected one update on p1", { out, patches: n.patches });
  const props = n.patches[0].body.properties;
  if (props["Sales Rep"].people[0].id !== REUBEN) fail("wrong rep");
  const d = props["Sales Rep Assigned"].date;
  if (d.start !== "2026-11-18T08:18:55" || d.time_zone !== "America/Denver") fail("wrong Sales Rep Assigned", d);
  console.log("OK: empty Sales Rep filled with claimer + Sales Rep Assigned (Denver datetime)");
}

// 2) Existing Sales Rep is never overwritten
{
  const filled = row("p2", "(512) 555-0161", [{ id: JARED }]);
  filled.properties["Last Contacted"] = { date: { start: "2026-11-17" } };
  filled.properties["Follow Up Date"] = { date: { start: "2026-11-18" } };
  const n = fakeNotion([filled]);
  const out = await syncSalesRepForLead({ phone: "5125550161" }, "user_reuben", "2026-11-18T15:00:00Z", cfg, n.impl);
  if (out.kind !== "already_set" || n.patches.length) fail("must not overwrite existing Sales Rep", { out, patches: n.patches });
  console.log("OK: existing Sales Rep left alone");
}

// 3) No row yet -> no_match; unmapped user -> no_mapping
{
  const n = fakeNotion([]);
  const out = await syncSalesRepForLead({ phone: "5125550162" }, "user_jared", "2026-11-18T15:00:00Z", cfg, n.impl);
  if (out.kind !== "no_match") fail("expected no_match", out);
  const out2 = await syncSalesRepForLead({ phone: "5125550162" }, "user_nobody", "2026-11-18T15:00:00Z", cfg, n.impl);
  if (out2.kind !== "no_mapping") fail("expected no_mapping", out2);
  console.log("OK: unmatched and unmapped claims reported");
}

// 4) Claim queues a sync; Notion errors never touch the claim and are retried
{
  seedUsers();
  const { lead } = insertNormalizedLead({
    externalId: `notion-sync-test-${Date.now()}`,
    customerName: "Notion Sync Homeowner",
    phone: "(512) 555-0177",
    city: "Austin",
    state: "TX",
    service: "Permit set",
    source: "test",
    createdAt: new Date().toISOString(),
  });
  const claim = claimLead(lead.id, "user_jared");
  if (!claim.ok) fail("claim should succeed");
  const q = db.prepare("SELECT * FROM notion_sales_rep_queue WHERE lead_id = ?").get(lead.id) as any;
  if (!q || q.status !== "pending" || q.user_id !== "user_jared") fail("claim should queue a pending sync", q);

  const broken = (async () => new Response("boom", { status: 502 })) as unknown as typeof fetch;
  await processSalesRepQueue(broken, cfg);
  const afterErr = db.prepare("SELECT * FROM notion_sales_rep_queue WHERE lead_id = ?").get(lead.id) as any;
  if (afterErr.status !== "pending" || afterErr.attempts !== 1 || !String(afterErr.last_error).includes("502")) fail("error should reschedule", afterErr);

  db.prepare("UPDATE notion_sales_rep_queue SET next_attempt_at = ? WHERE lead_id = ?").run(new Date(0).toISOString(), lead.id);
  const n = fakeNotion([row("p4", "512-555-0177")]);
  await processSalesRepQueue(n.impl, cfg);
  const done = db.prepare("SELECT * FROM notion_sales_rep_queue WHERE lead_id = ?").get(lead.id) as any;
  if (done.status !== "done" || n.patches.length !== 1 || n.patches[0].body.properties["Sales Rep"].people[0].id !== JARED) fail("retry should fill Sales Rep", { done, patches: n.patches });
  console.log("OK: claim queued, Notion failure retried, then synced");
}

// 5) Last Contacted = claim date, Follow Up Date = claim date + 1 (America/Denver calendar dates), each only when empty
{
  if (addDays("2026-12-31", 1) !== "2027-01-01" || addDays("2026-02-28", 1) !== "2026-03-01") fail("addDays");
  // 05:30Z on 11/19 is still 22:30 on 11/18 in Denver
  const late = claimDates("2026-11-19T05:30:00Z", "America/Denver");
  if (late.lastContacted !== "2026-11-18" || late.followUp !== "2026-11-19") fail("claimDates Denver", late);
  const ny = claimDates("2026-12-31T20:00:00Z", "America/Denver");
  if (ny.lastContacted !== "2026-12-31" || ny.followUp !== "2027-01-01") fail("claimDates year end", ny);

  const n = fakeNotion([row("p5", "(303) 555-0101")]);
  const out = await syncSalesRepForLead({ phone: "3035550101" }, "user_jared", "2026-11-19T05:30:00Z", cfg, n.impl);
  const props = n.patches[0].body.properties;
  if (out.kind !== "updated" || props["Last Contacted"].date.start !== "2026-11-18" || props["Follow Up Date"].date.start !== "2026-11-19") fail("contact dates not set", { out, props });
  if (n.patches.length !== 1) fail("single update expected", n.patches);
  console.log("OK: Last Contacted = claim date and Follow Up Date = +1 day set together with Sales Rep");
}

// 6) Filled contact dates / rep are never overwritten; only the empty ones are written
{
  const page = row("p6", "(303) 555-0102", [{ id: REUBEN }]);
  page.properties["Last Contacted"] = { date: { start: "2026-11-10" } };
  const n = fakeNotion([page]);
  const out = await syncSalesRepForLead({ phone: "3035550102" }, "user_jared", "2026-11-18T15:00:00Z", cfg, n.impl);
  const props = n.patches[0]?.body.properties || {};
  if (out.kind !== "updated" || "Sales Rep" in props || "Sales Rep Assigned" in props || "Last Contacted" in props || props["Follow Up Date"]?.date.start !== "2026-11-19") fail("only empty Follow Up Date should be written", { out, props });
  if (page.properties["Sales Rep"].people[0].id !== REUBEN) fail("rep overwritten");
  const full = row("p6b", "(303) 555-0103", [{ id: REUBEN }]);
  full.properties["Last Contacted"] = { date: { start: "2026-11-10" } };
  full.properties["Follow Up Date"] = { date: { start: "2026-11-12" } };
  const n2 = fakeNotion([full]);
  const out2 = await syncSalesRepForLead({ phone: "3035550103" }, "user_jared", "2026-11-18T15:00:00Z", cfg, n2.impl);
  if (out2.kind !== "already_set" || n2.patches.length) fail("everything filled -> no write", { out2, patches: n2.patches });
  console.log("OK: filled values left alone, only empty fields written");
}

// 7) Backfill mode skips the contact dates
{
  const n = fakeNotion([row("p7", "(303) 555-0104")]);
  await syncSalesRepForLead({ phone: "3035550104" }, "user_jared", "2026-09-16T22:00:00Z", cfg, n.impl, { setContactDates: false });
  const props = n.patches[0].body.properties;
  if ("Last Contacted" in props || "Follow Up Date" in props || !props["Sales Rep"]) fail("backfill must only set Sales Rep fields", props);
  console.log("OK: setContactDates=false only fills Sales Rep fields");
}

// 8) Name matching rules
{
  if (!namesMatch("Laurie Sikes", "Laurie Harris (Sikes)")) fail("subset name should match");
  if (!namesMatch("BEATRICE PENA", "Beatrice Pena")) fail("case-insensitive");
  if (namesMatch("Jose Rivera", "Gladys falvez Rivera")) fail("Jose Rivera must not match Gladys Rivera");
  if (namesMatch("Cooper", "Alfred Cooper")) fail("single token must not match");
  if (namesMatch("Alfred Cooper", "Melynda Cooper")) fail("different first names");
  console.log("OK: name matching is conservative");
}

// 9) Phone mismatch -> unique name (+email) match; phone match still wins first
{
  const pages = [
    named("n1", "Alfred Cooper", "(510) 776-0657", "asticoop@gmail.com"),
    named("n2", "Patricia Cooper", "(415) 335-8900", "pc@example.com"),
    named("n3", "Melynda Cooper", "(724) 833-7193", "mc@example.com"),
  ];
  const n = fakeNotion(pages);
  const out = await syncSalesRepForLead({ phone: "(707) 984-8456", customer_name: "Alfred Cooper", email: "AsticOop@gmail.com" }, "user_jared", "2026-10-08T11:18:25Z", cfg, n.impl);
  if (out.kind !== "updated" || out.matchedBy !== "name" || n.patches.length !== 1 || n.patches[0].id !== "n1") fail("expected name match on n1", { out, patches: n.patches });
  if (n.patches[0].body.properties["Sales Rep"].people[0].id !== JARED) fail("rep");

  // exact phone beats a same-name row with another phone
  const p2 = [named("a", "Sam Lee", "(212) 555-0111", "x@example.com"), named("b", "Sam Lee", "(212) 555-0222", "y@example.com")];
  const n2 = fakeNotion(p2);
  const out2 = await syncSalesRepForLead({ phone: "2125550222", customer_name: "Sam Lee", email: "y@example.com" }, "user_reuben", "2026-11-18T15:00:00Z", cfg, n2.impl);
  if (out2.kind !== "updated" || out2.matchedBy !== "phone" || n2.patches[0].id !== "b") fail("phone should win", { out2, patches: n2.patches });
  console.log("OK: phone first, then unique name+email");
}

// 10) Ambiguous name matches are skipped and never written
{
  const dupes = fakeNotion([named("d1", "Sam Lee", "(212) 555-0111", null), named("d2", "Sam Lee", "(212) 555-0222", null)]);
  const o1 = await syncSalesRepForLead({ phone: "9995550000", customer_name: "Sam Lee", email: null }, "user_jared", "2026-11-18T15:00:00Z", cfg, dupes.impl);
  if (o1.kind !== "ambiguous" || dupes.patches.length) fail("two same-name rows without email -> ambiguous", { o1, patches: dupes.patches });

  const otherEmail = fakeNotion([named("e1", "Sam Lee", "(212) 555-0111", "someone.else@example.com")]);
  const o2 = await syncSalesRepForLead({ phone: "9995550000", customer_name: "Sam Lee", email: "sam@example.com" }, "user_jared", "2026-11-18T15:00:00Z", cfg, otherEmail.impl);
  if (o2.kind !== "ambiguous" || otherEmail.patches.length) fail("same name but different email -> ambiguous", { o2, patches: otherEmail.patches });

  const sameEmail = fakeNotion([named("f1", "Sam Lee", "(212) 555-0111", "sam@example.com"), named("f2", "Sam Lee", "(212) 555-0222", "sam@example.com")]);
  const o3 = await syncSalesRepForLead({ phone: "9995550000", customer_name: "Sam Lee", email: "sam@example.com" }, "user_jared", "2026-11-18T15:00:00Z", cfg, sameEmail.impl);
  if (o3.kind !== "ambiguous" || sameEmail.patches.length) fail("two rows with same name and email -> ambiguous", o3);

  const blankEmail = fakeNotion([named("g1", "Sam Lee", "(212) 555-0111", null)]);
  const o4 = await syncSalesRepForLead({ phone: "9995550000", customer_name: "Sam Lee", email: "sam@example.com" }, "user_jared", "2026-11-18T15:00:00Z", cfg, blankEmail.impl);
  if (o4.kind !== "updated" || blankEmail.patches[0].id !== "g1") fail("single name match with blank row email is accepted", o4);

  const none = fakeNotion([named("h1", "Someone Else", "(212) 555-0333", null)]);
  const o5 = await syncSalesRepForLead({ phone: "9995550000", customer_name: "Sam Lee", email: null }, "user_jared", "2026-11-18T15:00:00Z", cfg, none.impl);
  if (o5.kind !== "no_match") fail("no name match -> no_match", o5);
  console.log("OK: ambiguous or conflicting name matches are skipped");
}

// 11) Queue: name fallback works through the queue; ambiguous leads are failed, not retried forever
{
  seedUsers();
  const mk = (suffix: string, name: string, phone: string, email: string | null) => {
    const { lead } = insertNormalizedLead({
      externalId: `notion-name-test-${suffix}-${Date.now()}`,
      customerName: name,
      phone,
      email: email ?? undefined,
      city: "Austin",
      state: "TX",
      service: "Permit set",
      source: "test",
      createdAt: new Date().toISOString(),
    } as any);
    const c = claimLead(lead.id, "user_reuben");
    if (!c.ok) fail("claim should succeed");
    return lead.id;
  };
  const okId = mk("ok", "Queue Nameperson", "(512) 555-0188", "qn@example.com");
  const ambId = mk("amb", "Queue Twin", "(512) 555-0189", null);
  const pages = [
    named("q1", "Queue Nameperson", "(512) 555-9999", "qn@example.com"),
    named("q2", "Queue Twin", "(512) 555-9998", null),
    named("q3", "Queue Twin", "(512) 555-9997", null),
  ];
  const n = fakeNotion(pages);
  await processSalesRepQueue(n.impl, cfg);
  const a = db.prepare("SELECT * FROM notion_sales_rep_queue WHERE lead_id = ?").get(okId) as any;
  const b = db.prepare("SELECT * FROM notion_sales_rep_queue WHERE lead_id = ?").get(ambId) as any;
  if (a.status !== "done" || !n.patches.some((p) => p.id === "q1" && p.body.properties["Sales Rep"].people[0].id === REUBEN)) fail("name fallback via queue", { a, patches: n.patches });
  if (b.status !== "failed" || !String(b.last_error).startsWith("ambiguous") || n.patches.some((p) => p.id === "q2" || p.id === "q3")) fail("ambiguous should fail without writing", { b, patches: n.patches });
  console.log("OK: queue uses name fallback and fails ambiguous matches without writing");
}

console.log("All Notion Sales Rep tests passed");
