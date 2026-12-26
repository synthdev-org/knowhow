import type { IExecuteFunctions, INodeExecutionData } from "n8n-workflow";

// Minimal IExecuteFunctions: just what Knowhow.execute touches.
export function ctx(cred: Record<string, unknown>, params: Record<string, unknown>[], continueOnFail = false): IExecuteFunctions {
  return {
    getCredentials: async () => cred,
    getInputData: () => params.map(() => ({ json: {} }) as INodeExecutionData),
    getNodeParameter: (name: string, i: number, fallback?: unknown) => (name in params[i]! ? params[i]![name] : fallback),
    getNode: () => ({ name: "knowhow", type: "knowhow", typeVersion: 1, position: [0, 0], parameters: {}, id: "n" }),
    continueOnFail: () => continueOnFail,
  } as unknown as IExecuteFunctions;
}
