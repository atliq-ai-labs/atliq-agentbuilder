import type { CommandItem } from "@atliq/ui";

/** How well a query matches a command, 0 for no match. Prefixes beat word starts, those beat anywhere, titles beat hints and keywords. */
export function commandScore(item: CommandItem, query: string): number {
  const q = query.trim().toLowerCase();
  if (!q) return 1;
  const title = item.title.toLowerCase();
  if (title === q) return 1200;
  if (title.startsWith(q)) return 1000;
  if (title.split(/[^a-z0-9]+/).some((w) => w.startsWith(q))) return 800;
  if (title.includes(q)) return 600;
  const keywords = (item.keywords ?? []).map((k) => k.toLowerCase());
  if (keywords.some((k) => k === q)) return 450;
  if (keywords.some((k) => k.startsWith(q))) return 350;
  if ((item.hint ?? "").toLowerCase().includes(q)) return 200;
  if (keywords.some((k) => k.includes(q))) return 150;
  if ((item.group ?? "").toLowerCase().startsWith(q)) return 100;
  return 0;
}

/**
 * Filters and ranks commands. Only real substring matches count (no scattered letters), the best group comes first
 * and items rank within their group. An empty query keeps the given order.
 */
export function rankCommands(items: CommandItem[], query: string): CommandItem[] {
  if (!query.trim()) return items;
  const scored = items.map((item, index) => ({ item, index, score: commandScore(item, query) })).filter((e) => e.score > 0);
  const best = new Map<string, number>();
  const first = new Map<string, number>();
  for (const e of scored) {
    const g = e.item.group ?? "";
    best.set(g, Math.max(best.get(g) ?? 0, e.score));
    if (!first.has(g)) first.set(g, e.index);
  }
  return scored
    .sort((a, b) => {
      const ga = a.item.group ?? "";
      const gb = b.item.group ?? "";
      if (ga !== gb) return (best.get(gb) ?? 0) - (best.get(ga) ?? 0) || (first.get(ga) ?? 0) - (first.get(gb) ?? 0);
      return b.score - a.score || a.index - b.index;
    })
    .map((e) => e.item);
}
