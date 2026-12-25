import type { ICredentialType, INodeProperties } from "n8n-workflow";

export class KnowhowApi implements ICredentialType {
  name = "knowhowApi";
  displayName = "knowhow API";
  documentationUrl = "https://github.com/synthdev-org/knowhow/tree/main/packages/integrations/n8n";
  properties: INodeProperties[] = [
    {
      displayName: "MCP URL",
      name: "baseUrl",
      type: "string",
      default: "",
      placeholder: "https://knowhow.example.com/mcp",
      description: "The knowhow MCP endpoint (KNOWHOW_MCP_URL). Plain http is only accepted for localhost.",
      required: true,
    },
    {
      displayName: "API Key",
      name: "apiKey",
      type: "string",
      typeOptions: { password: true },
      default: "",
      description: "A knowhow API key or OAuth bearer token (KNOWHOW_API_KEY)",
      required: true,
    },
    {
      displayName: "Notes URL",
      name: "notesUrl",
      type: "string",
      default: "",
      placeholder: "https://knowhow.example.com/agent-notes",
      description: "Only needed for the Remember operation (KNOWHOW_NOTES_URL)",
    },
    {
      displayName: "Notes Key",
      name: "notesKey",
      type: "string",
      typeOptions: { password: true },
      default: "",
      description: "Agent key from the admin Agent keys page; a different credential from the API key (KNOWHOW_NOTES_KEY)",
    },
  ];
}
