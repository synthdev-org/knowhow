# knowhow-crewai

CrewAI tools for a knowhow server: `KnowhowSearchTool`, `KnowhowFetchTool`, `KnowhowRememberTool`
(`crewai.tools.BaseTool` subclasses over [`knowhow-client`](../../client-py)). Verified against crewai 1.15.54.

```python
from crewai import Agent
from knowhow import Client
from knowhow_crewai import KnowhowSearchTool, KnowhowFetchTool, KnowhowRememberTool

kh = Client("https://kh.example.com/mcp", "KNOWHOW_API_KEY_VALUE",
            notes_url="https://kh.example.com/agent-notes", notes_key="NOTES_KEY_VALUE")
tools = [KnowhowSearchTool(client=kh), KnowhowFetchTool(client=kh), KnowhowRememberTool(client=kh)]
agent = Agent(role="Researcher", goal="Answer from team knowledge", backstory="Knows the KB", tools=tools, llm="gpt-4o")
```

Without `client=`, each tool builds `Client.from_env()` on first use (`KNOWHOW_MCP_URL`, `KNOWHOW_API_KEY`,
`KNOWHOW_NOTES_URL`, `KNOWHOW_NOTES_KEY`). `KnowhowRememberTool` needs the notes settings; a notes-less setup
simply omits it. Knowhow errors are returned to the agent as text (never containing credentials) instead of raised.
Each hit and fetch result is wrapped in `<knowhow-result ref=... >` tags with `<`/`&`/`>` escaped in the content, so indexed text cannot forge entries or close the block. Server safety metadata (`injection_suspected`, `scope_match`, `origin`, `unverified`, `conflict_flag`, plus `in_scope_count` and `evidence` on search) is rendered; a search hit flagged `injection_suspected` has its content withheld (fetch shows it, flagged).

Try the tools without a model or server key:

```python
print(KnowhowSearchTool(client=kh).run(query="how do retries work"))
```

Dev: `python3 -m venv .venv && .venv/bin/pip install -e ../../client-py -e '.[dev]' && .venv/bin/pytest`
