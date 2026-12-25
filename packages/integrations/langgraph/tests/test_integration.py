"""Real LangChain/LangGraph objects against a local fake knowhow server (no model, no network)."""
from __future__ import annotations

from knowhow import Client
from knowhow_langgraph import KnowhowRetriever, make_tools
from langchain_core.messages import AIMessage
from langgraph.graph import END, START, MessagesState, StateGraph
from langgraph.prebuilt import ToolNode

from conftest import Fake


def test_toolnode_runs_tools_over_http(server: str) -> None:
    with Client(mcp_url=server, api_key="k", notes_url=server, notes_key="n") as kh:
        g = StateGraph(MessagesState)
        g.add_node("tools", ToolNode(make_tools(kh, repo="acme/x", include_remember=True)))
        g.add_edge(START, "tools")
        g.add_edge("tools", END)
        node = g.compile()
        ai = AIMessage(content="", tool_calls=[
            {"name": "knowhow_search", "args": {"query": "retries"}, "id": "1"},
            {"name": "knowhow_fetch", "args": {"ref": "doc:nope"}, "id": "2"},
            {"name": "knowhow_remember", "args": {"key": "a/b", "title": "T", "body": "B"}, "id": "3"},
        ])
        msgs = node.invoke({"messages": [ai]})["messages"]
        assert "Retries are 3" in msgs[1].content
        assert "no such ref" in msgs[2].content
        assert '"accepted"' in msgs[3].content
        note = next(c for c in Fake.calls if "note" in c)
        assert note["body"]["repo"] == "acme/x" and note["note"].startswith("/v1/notes/")


def test_retriever_over_http(server: str) -> None:
    with Client(mcp_url=server, api_key="k") as kh:
        docs = KnowhowRetriever(client=kh).invoke("retries")
    assert docs[0].page_content.startswith("Retries") and docs[0].metadata["score"] == 0.9
