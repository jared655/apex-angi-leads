const TZ = "America/Denver";

export function denverDate(now = new Date()): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: TZ,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(now);
  const year = parts.find((part) => part.type === "year")?.value;
  const month = parts.find((part) => part.type === "month")?.value;
  const day = parts.find((part) => part.type === "day")?.value;
  if (!year || !month || !day) throw new Error("Could not format America/Denver date");
  return `${year}-${month}-${day}`;
}

function denverWeekday(isoDate: string): number {
  const [year, month, day] = isoDate.split("-").map(Number);
  const utc = new Date(Date.UTC(year!, month! - 1, day!));
  return utc.getUTCDay();
}

/** Next Monday–Friday after today, America/Denver. Friday/Saturday/Sunday land on Monday. */
export function nextBusinessDay(now = new Date()): string {
  const [year, month, day] = denverDate(now).split("-").map(Number);
  const cursor = new Date(Date.UTC(year!, month! - 1, day!));
  cursor.setUTCDate(cursor.getUTCDate() + 1);
  while (cursor.getUTCDay() === 0 || cursor.getUTCDay() === 6) {
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  const y = cursor.getUTCFullYear();
  const m = String(cursor.getUTCMonth() + 1).padStart(2, "0");
  const d = String(cursor.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export function isWeekend(isoDate: string): boolean {
  const day = denverWeekday(isoDate);
  return day === 0 || day === 6;
}
