export type JobMode = "log" | "live" | "off";

/** Anything other than an exact "live" or "off" is "log" (the safe default). */
export function parseMode(raw: string | undefined): JobMode {
  const v = String(raw ?? "").trim().toLowerCase();
  if (v === "live") return "live";
  if (v === "off") return "off";
  return "log";
}

export const websiteLeadsMode = (env: NodeJS.ProcessEnv = process.env): JobMode => parseMode(env.WEBSITE_LEADS_MODE);
export const notionRowsMode = (env: NodeJS.ProcessEnv = process.env): JobMode => parseMode(env.NOTION_ROWS_MODE);
export const icTextMode = (env: NodeJS.ProcessEnv = process.env): JobMode => parseMode(env.IC_TEXT_MODE);

export const TIME_ZONE = "America/Denver";

/** People who must never be texted (Jared's standing rule). Matched by name and, once resolved, by phone. */
export const HARD_BLOCKLIST_NAMES = [
  "Christopher Espinoza",
  "Vanessa Lindskog",
  "Susan Bauckham",
  "P Taggart",
  "Lori Rampton",
];

export const APEX_DOMAIN = "apexdraftingservices.com";

export type DenverParts = { date: string; hour: number; minute: number; weekday: number };

export function denverParts(now: Date): DenverParts {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    weekday: "short",
    hourCycle: "h23",
  }).formatToParts(now);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  const wd = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(get("weekday"));
  return {
    date: `${get("year")}-${get("month")}-${get("day")}`,
    hour: Number(get("hour")),
    minute: Number(get("minute")),
    weekday: wd,
  };
}

/** Website auto-reply window: every day, 7:00 AM up to (not including) 7:00 PM Denver. */
export function inReplyWindow(now: Date): boolean {
  const { hour } = denverParts(now);
  return hour >= 7 && hour < 19;
}

/** IC text window: Mon-Fri, 8:00 AM up to (not including) 6:00 PM Denver. */
export function inIcTextWindow(now: Date): boolean {
  const { hour, weekday } = denverParts(now);
  return weekday >= 1 && weekday <= 5 && hour >= 8 && hour < 18;
}
