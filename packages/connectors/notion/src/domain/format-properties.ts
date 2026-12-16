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

function formatValue(property: NotionProperty): string {
  const value = property[property.type] as any;
  if (value === null || value === undefined) return "";
  switch (property.type) {
    case "title":
    case "rich_text":
      return plain(value);
    case "select":
    case "status":
    case "created_by":
    case "last_edited_by":
      return named(value);
    case "multi_select":
    case "people":
    case "files":
      return list(value, named);
    case "relation":
      return list(value, (item) => (item as { id: string }).id);
    case "date":
      return [value.end ? `${value.start} to ${value.end}` : value.start, value.time_zone].filter(Boolean).join(" ");
    case "formula":
      return formatValue(value as NotionProperty);
    case "rollup":
      return value.type === "array" ? list(value.array, (item) => formatValue(item as NotionProperty)) : formatValue(value as NotionProperty);
    case "unique_id":
      return value.number === null ? "" : [value.prefix, value.number].filter((part) => part !== null && part !== undefined).join("-");
    case "verification":
      return value.state === "unverified" ? "" : String(value.state);
    case "place":
      return value.name ?? value.address ?? `${value.lat}, ${value.lon}`;
    case "button":
      return "";
    default:
      return typeof value === "object" ? JSON.stringify(value) : String(value);
  }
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
