import { describe, expect, it } from "vitest";

import { childRefs, spliceUnknownBlock } from "./tags.js";

const A = "a".repeat(32);
const B = "b".repeat(32);

describe("childRefs", () => {
  it("finds child pages and databases, including indented ones inside columns", () => {
    const md = `<columns>\n\t<column>\n\t\t<page url="https://www.notion.so/Title-${A}">T</page>\n\t</column>\n</columns>\n<database url="https://www.notion.so/${B}?v=1" inline="true" data-source-url="collection://x">D</database>`;
    expect(childRefs(md)).toEqual([
      { kind: "page", id: A },
      { kind: "db", id: B },
    ]);
  });

  it("ignores mentions and unknown link blocks", () => {
    const md = `<mention-page url="https://www.notion.so/${A}">x</mention-page> <unknown url="https://www.notion.so/p#${B}" alt="alias"/>`;
    expect(childRefs(md)).toEqual([]);
  });

  it("ignores escaped tags, and unreadable ones inside code", () => {
    const tag = `<page url="https://www.notion.so/${A}">x</page>`;
    const unreadable = '<page url="...">';
    expect(childRefs(`\\${tag}\n\`\`\`html\n${unreadable}\n\`\`\`\n\`${unreadable}\``)).toEqual([]);
  });

  it("throws a permanent ConnectorError on a child tag whose target cannot be read, rather than dropping it", () => {
    expect(() => childRefs('<page url="https://www.notion.so/nothing">x</page>')).toThrow(
      expect.objectContaining({ name: "ConnectorError", kind: "permanent" }),
    );
  });

  it("keeps a real tag that follows a code block containing a ``` line", () => {
    const md = `\`\`\`markdown\n\`\`\`js\nx()\n\`\`\`\n\`\`\`\n<page url="https://www.notion.so/T-${A}">c</page>\n\`\`\`python\ny\n\`\`\``;
    expect(childRefs(md)).toEqual([{ kind: "page", id: A }]);
  });

  it("does not throw on a literal tag without attributes", () => {
    expect(childRefs("```\n```\n<page>\n```\nz\n```\n``<database> ` ``")).toEqual([]);
  });
});

describe("spliceUnknownBlock", () => {
  it("replaces the block's own unknown tag with its content, leaving others", () => {
    const other = `<unknown url="https://n.so/p#${B}" alt="bookmark"/>`;
    const md = `one\n<unknown url="https://n.so/p#${A}" alt="x"/>\n${other}`;
    expect(spliceUnknownBlock(md, A, "two $& $1")).toBe(`one\ntwo $& $1\n${other}`);
  });

  it("appends when no tag names the block", () => {
    expect(spliceUnknownBlock("one", A, "two")).toBe("one\ntwo");
  });
});
