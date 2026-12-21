export function timeAgo(iso: string): string {
  const then = new Date(iso).getTime();
  if (Number.isNaN(then)) return iso;
  const delta = Date.now() - then;
  const minutes = Math.round(delta / 60000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.round(hours / 24);
  if (days < 14) return `${days}d ago`;
  return new Date(iso).toLocaleDateString();
}

export function leadSourceLabel(source: string | null | undefined): string {
  const raw = String(source || "").trim();
  const key = raw.toLowerCase();
  if (!raw) return "Angi";
  if (key === "meta" || key.startsWith("meta-") || key === "facebook" || key === "instagram") return "Meta";
  if (key === "website" || key.startsWith("website")) return "Website";
  if (key === "thumbtack" || key.startsWith("thumbtack")) return "Thumbtack";
  if (key === "uploaded" || key === "csv" || key === "upload" || key === "import" || key === "manual-json") return "Uploaded";
  if (key === "angi" || key.startsWith("angi") || key === "seed") return "Angi";
  return raw.charAt(0).toUpperCase() + raw.slice(1);
}

export function formatWhen(iso: string | null): string {
  if (!iso) return "—";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}
