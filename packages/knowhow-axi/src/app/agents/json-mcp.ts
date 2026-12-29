// Shared target for agents whose MCP servers live in a JSON file under a fixed key path (Cursor, opencode).
// Merges only the `knowhow` entry; every other key is preserved; an unparseable or oddly shaped file is refused
// untouched. The file write (AgentFs) is atomic and backs the original up once.
import type { AgentFs } from "../../adapters/agent-fs.js";
import { InvalidSettingsError } from "../../domain/agent-settings.js";
import { SERVER_NAME, type AgentTarget, type TargetResult } from "./port.js";

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);

export interface JsonMcpSpec {
  id: string;
  file: string;
  /** Key path to the server map, e.g. ["mcpServers"] or ["mcp", "servers"]. */
  path: string[];
  entry(url: string): Json;
  detect(): Promise<boolean>;
  fs: AgentFs;
}

function load(fs: AgentFs, file: string): Json {
  const raw = fs.read(file);
  if (raw === undefined || raw.trim() === "") return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new InvalidSettingsError(`${file} is not plain JSON`);
  }
  if (!isObj(parsed)) throw new InvalidSettingsError(`${file} top level is not an object`);
  return parsed;
}

const getKey = (o: Json, k: string): unknown => Reflect.get(o, k);
const setKey = (o: Json, k: string, v: unknown): void => void Reflect.set(o, k, v);

/** Walks `path`; with create=true builds missing objects (on a copy). Throws if a segment is not an object. */
function servers(root: Json, path: string[], create: boolean): { root: Json; map: Json | undefined } {
  const copy: Json = { ...root };
  let node = copy;
  for (const key of path) {
    const next = getKey(node, key);
    let child: Json;
    if (next === undefined) {
      if (!create) return { root: copy, map: undefined };
      child = {};
    } else if (isObj(next)) child = { ...next };
    else throw new InvalidSettingsError(`"${path.join(".")}" is not an object`);
    setKey(node, key, child);
    node = child;
  }
  return { root: copy, map: node };
}

// Only reached after our entry was found and deleted, so an emptied parent became empty because of us;
// a parent that was already empty (our entry absent) returns "not installed" before getting here and is left alone.
function dropEmpty(root: Json, path: string[]): Json {
  for (let depth = path.length; depth > 0; depth--) {
    let parent = root;
    for (const key of path.slice(0, depth - 1)) parent = getKey(parent, key) as Json;
    const key = path.at(depth - 1) ?? "";
    const child = getKey(parent, key);
    if (isObj(child) && Object.keys(child).length === 0) Reflect.deleteProperty(parent, key);
    else break;
  }
  return root;
}

export function createJsonMcpTarget(spec: JsonMcpSpec): AgentTarget {
  const { fs, file, path } = spec;
  const save = (root: Json): void => {
    fs.write(file, `${JSON.stringify(root, null, 2)}\n`);
  };
  return {
    id: spec.id,
    detect: spec.detect,
    install(url): Promise<TargetResult> {
      const wanted = spec.entry(url);
      const { root, map } = servers(load(fs, file), path, true);
      const current = map ? getKey(map, SERVER_NAME) : undefined;
      if (JSON.stringify(current) === JSON.stringify(wanted)) return Promise.resolve({ lines: [`mcp: unchanged (${file})`] });
      if (map) setKey(map, SERVER_NAME, wanted);
      save(root);
      return Promise.resolve({
        lines: [`mcp: ${current !== undefined ? "updated" : "added"} in ${file} (key is read from $KNOWHOW_API_KEY when ${spec.id} starts)`],
      });
    },
    uninstall(): Promise<TargetResult> {
      const { root, map } = servers(load(fs, file), path, false);
      if (!map || getKey(map, SERVER_NAME) === undefined) return Promise.resolve({ lines: ["mcp: not installed"] });
      Reflect.deleteProperty(map, SERVER_NAME);
      save(dropEmpty(root, path));
      return Promise.resolve({ lines: ["mcp: removed"] });
    },
    status(): Promise<TargetResult> {
      const { map } = servers(load(fs, file), path, false);
      return Promise.resolve({ lines: [`mcp: ${map && getKey(map, SERVER_NAME) !== undefined ? "installed" : "missing"}`] });
    },
  };
}
