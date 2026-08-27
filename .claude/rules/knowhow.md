---
# No paths: constraint — this rule loads for all work in this repository
---

Mandatory documents:
    * Read and obey docs/rules/architecture.md
    * Read and obey docs/rules/rule-testing.md

CRITICAL: You are in a pre-initialization state. Accessing any task (including file creation or analysis) before reading all mandatory documents is a hard failure. If a task is requested before all documents are read, you must reply: 'I cannot proceed. Mandatory documents [list the unread documents] are missing from context.'

Before any task, perform a 'Context Check'.
Required Tags: #architecture #rule-testing
If any tag is missing, the agent's only valid action is to read the missing document.
To confirm a tag, you must be able to quote a specific rule from that document. Claiming a tag without being able to quote a rule is a hard failure.

Further docs:
    * Use docs/documentation_index.md to discover what documentation exists and decide which files to load for your task.
    * Read extra files when you require them; do not load them optimistically but do load them when they will be useful.
