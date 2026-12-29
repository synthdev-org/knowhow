// Port for one non-Claude coding agent. Adding an agent = one file in this folder implementing `AgentTarget`
// plus one line in `index.ts`. Targets only touch the agent's MCP registration (the one thing verified per agent);
// they never see or store the API key: each entry references an env var the agent expands itself.
export interface TargetResult {
  lines: string[];
  failed?: boolean;
}
/** Opt-in extras for install; a target ignores what it does not support. */
export interface InstallOpts {
  saveNudge?: boolean;
  capture?: boolean;
}
export interface AgentTarget {
  readonly id: string;
  /** True when the agent looks installed for this user (binary runs or its config dir exists). */
  detect(): Promise<boolean>;
  install(mcpUrl: string, opts?: InstallOpts): Promise<TargetResult>;
  uninstall(): Promise<TargetResult>;
  status(): Promise<TargetResult>;
}
export const SERVER_NAME = "knowhow";
