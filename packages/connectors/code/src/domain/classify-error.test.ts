import { describe, expect, it } from "vitest";

import { classifyGitError, isOversizeBlobError } from "./classify-error.js";

function gitFailure(overrides: { code?: string; stderr?: string }): unknown {
  const error = new Error("git failed") as Error & { code?: string; stderr?: string };
  if (overrides.code !== undefined) error.code = overrides.code;
  if (overrides.stderr !== undefined) error.stderr = overrides.stderr;
  return error;
}

describe("classifyGitError", () => {
  it("classifies ENOENT (missing git binary or repository path) as permanent", () => {
    expect(classifyGitError(gitFailure({ code: "ENOENT" })).kind).toBe("permanent");
  });

  it("classifies EACCES (permission denied reading the repository) as auth", () => {
    expect(classifyGitError(gitFailure({ code: "EACCES" })).kind).toBe("auth");
  });

  it("classifies EPERM as auth", () => {
    expect(classifyGitError(gitFailure({ code: "EPERM" })).kind).toBe("auth");
  });

  it("classifies an unknown-revision failure (bad cursor/branch) as permanent", () => {
    const kind = classifyGitError(
      gitFailure({ stderr: "fatal: ambiguous argument 'nope': unknown revision or path not in the working tree." }),
    ).kind;
    expect(kind).toBe("permanent");
  });

  it("classifies a not-a-git-repository failure as permanent", () => {
    const kind = classifyGitError(
      gitFailure({ stderr: "fatal: not a git repository (or any of the parent directories): .git" }),
    ).kind;
    expect(kind).toBe("permanent");
  });

  it("classifies an unrecognized git failure as transient", () => {
    expect(classifyGitError(gitFailure({ stderr: "fatal: unable to read tree (disk I/O error)" })).kind).toBe("transient");
  });

  it("produces the exact permanent message for ENOENT, using the fallback stderr text (no separate stderr set)", () => {
    const error = classifyGitError(gitFailure({ code: "ENOENT" }));
    expect(error.message).toBe("code connector: git or repository path not found (git failed)");
  });

  it("produces the exact auth message for EACCES, embedding the stderr text verbatim", () => {
    const error = classifyGitError(gitFailure({ code: "EACCES", stderr: "permission denied" }));
    expect(error.message).toBe("code connector: permission denied reading the repository (permission denied)");
  });

  it("carries the original error as cause for the auth (EACCES/EPERM) branch", () => {
    const original = gitFailure({ code: "EACCES", stderr: "permission denied" });
    expect(classifyGitError(original).cause).toBe(original);
  });

  it("produces the exact permanent message for a matched stderr pattern, trimming surrounding whitespace", () => {
    const error = classifyGitError(gitFailure({ stderr: "  fatal: not a git repository (or any of the parent directories): .git  \n" }));
    expect(error.message).toBe(
      "code connector: git command failed (fatal: not a git repository (or any of the parent directories): .git)",
    );
  });

  it("carries the original error as cause for the permanent-pattern branch", () => {
    const original = gitFailure({ stderr: "fatal: not a git repository (or any of the parent directories): .git" });
    expect(classifyGitError(original).cause).toBe(original);
  });

  it("produces the exact transient message for an unrecognized failure, trimming surrounding whitespace", () => {
    const error = classifyGitError(gitFailure({ stderr: "  fatal: unable to read tree (disk I/O error)  \n" }));
    expect(error.message).toBe("code connector: git command failed (fatal: unable to read tree (disk I/O error))");
  });

  it("carries the original error as cause for the transient branch", () => {
    const original = gitFailure({ stderr: "fatal: unable to read tree (disk I/O error)" });
    expect(classifyGitError(original).cause).toBe(original);
  });

  it("classifies a null error value as transient without throwing, using its String() representation", () => {
    let error: ReturnType<typeof classifyGitError> | undefined;
    expect(() => {
      error = classifyGitError(null);
    }).not.toThrow();
    expect(error?.kind).toBe("transient");
    expect(error?.message).toBe("code connector: git command failed (null)");
  });

  it("classifies a non-object primitive error value (a number) as transient without throwing", () => {
    let error: ReturnType<typeof classifyGitError> | undefined;
    expect(() => {
      error = classifyGitError(42);
    }).not.toThrow();
    expect(error?.kind).toBe("transient");
    expect(error?.message).toBe("code connector: git command failed (42)");
  });

  it("never produces 'rate_limited' — not applicable to a local git source", () => {
    const kinds = [
      classifyGitError(gitFailure({ code: "ENOENT" })).kind,
      classifyGitError(gitFailure({ code: "EACCES" })).kind,
      classifyGitError(gitFailure({ stderr: "unknown revision or path" })).kind,
      classifyGitError(gitFailure({ stderr: "anything else" })).kind,
    ];
    expect(kinds).not.toContain("rate_limited");
  });

  it("carries the original error as cause", () => {
    const original = gitFailure({ code: "ENOENT" });
    expect(classifyGitError(original).cause).toBe(original);
  });
});

describe("isOversizeBlobError", () => {
  it("is true only for a classified maxBuffer overflow", () => {
    expect(isOversizeBlobError(classifyGitError(gitFailure({ code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" })))).toBe(true);
    expect(isOversizeBlobError(classifyGitError(gitFailure({ code: "EACCES" })))).toBe(false);
    expect(isOversizeBlobError(new Error("x"))).toBe(false);
  });
});
