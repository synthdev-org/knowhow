// Page property values as text. Row properties are not part of page markdown.

interface Named {
  readonly id?: string;
  readonly name?: string | null;
}

/** One property value: `{ type, [type]: value }`, plus `has_more` on relations. */
export interface NotionProperty {
  readonly type: string;
  readonly id?: string;
  readonly has_more?: boolean;
  readonly [key: string]: unknown;
}

export type NotionProperties = Readonly<Record<string, NotionProperty>>;

const plain = (parts: unknown): string => (parts as { plain_text: string }[]).map((p) => p.plain_text).join("");
const named = (item: unknown): string => (item as Named).name ?? (item as Named).id ?? "";
const list = (items: unknown, render: (item: unknown) => string): string => (items as unknown[]).map(render).filter(Boolean).join(", ");

// `never` parameter: each formatter declares its own value shape; formatValue narrows by property type.
type Formatter = (value: never) => string;

const formatNamed = (value: unknown): string => named(value);
const formatList = (value: unknown): string => list(value, named);
const formatNested = (value: unknown): string => formatValue(value as NotionProperty);

function formatDate(value: { start: string; end?: string | null; time_zone?: string | null }): string {
  return [value.end ? `${value.start} to ${value.end}` : value.start, value.time_zone].filter(Boolean).join(" ");
}

function formatUniqueId(value: { prefix?: string | null; number: number | null }): string {
  return value.number === null ? "" : [value.prefix, value.number].filter((part) => part !== null && part !== undefined).join("-");
}

const FORMATTERS = new Map<string, Formatter>([
  ["title", plain],
  ["rich_text", plain],
  ["select", formatNamed],
  ["status", formatNamed],
  ["created_by", formatNamed],
  ["last_edited_by", formatNamed],
  ["multi_select", formatList],
  ["people", formatList],
  ["files", formatList],
  ["relation", (value: unknown) => list(value, (item) => (item as { id: string }).id)],
  ["date", formatDate],
  ["formula", formatNested],
  ["rollup", (value: { type: string; array?: unknown }) => (value.type === "array" ? list(value.array, formatNested) : formatNested(value))],
  ["unique_id", formatUniqueId],
  ["verification", (value: { state: unknown }) => (value.state === "unverified" ? "" : String(value.state))],
  ["place", (value: { name?: string | null; address?: string | null; lat: number; lon: number }) => value.name ?? value.address ?? `${value.lat}, ${value.lon}`],
  ["button", () => ""],
]);

function formatValue(property: NotionProperty): string {
  const value = property[property.type] as unknown;
  if (value === null || value === undefined) return "";
  const formatter = FORMATTERS.get(property.type);
  if (formatter) return formatter(value as never);
  return typeof value === "object" ? JSON.stringify(value) : String(value);
}

/** One `Name: value` line per non-empty property. */
export function formatProperties(properties: NotionProperties): string {
  return Object.entries(properties)
    .map(([name, property]) => [name, formatValue(property).replace(/\s*\n\s*/g, " ").trim()])
    .filter(([, value]) => value !== "")
    .map(([name, value]) => `${name}: ${value}`)
    .join("\n");
}

export function pageTitle(properties: NotionProperties): string | null {
  const title = Object.values(properties).find((p) => p.type === "title");
  return (title && formatValue(title)) || null;
}

/** Whether the page object may hold only the first 25 references or mentions of this value. */
export function isCapped(property: NotionProperty): boolean {
  if (property.has_more) return true;
  const value = property[property.type];
  if (!Array.isArray(value)) return false;
  if (property.type === "people") return value.length >= 25;
  return (
    (property.type === "title" || property.type === "rich_text") &&
    value.filter((part: { type?: string }) => part.type === "mention").length >= 25
  );
}
