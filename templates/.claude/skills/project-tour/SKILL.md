---
name: project-tour
description: Show a person an unfamiliar project as a local web page (map of the parts, one action followed through the code, risky areas, vocabulary), then ask them questions about it. Use when somebody is new to the project or to one area of it, or asks for a tour, an overview or an architecture map. An argument limits the tour to one area.
argument-hint: "[area]"
---

# Project tour

The reader should be able to explain the project afterwards. The page gives them a map; your
questions at the end make them use it. Do both.

You write the content as JSON. A script finds your quotes in the code, adds line numbers and
excerpts, and builds the page. Do not write HTML yourself.

## 1. Read the code

Read it yourself, starting from the entry points. Use READMEs and `AGENTS.md` for orientation only;
the code decides. Choose:

- **The parts:** 5 to 12 that a newcomer needs, grouped into layers, top to bottom in the order a
  request passes them. Leave the rest out.
- **One action** that users do often and that crosses the layers, from what the user does to where the
  data is stored, in 6 to 9 steps. Follow the real calls. Join hops that only pass the data on, and say so.
- **Risky areas:** where a small mistake does the most damage, such as permissions, tenant
  boundaries, migrations, public API, deleting files. Say what would go wrong.
- **Words** that mean something specific in this project.

With an area as the argument, do the same inside that area and name the file after it.

## 2. Write the content

Write `.sdd/tour/project.json` (or `.sdd/tour/<area>.json`):

```json
{
  "name": "Project name",
  "summary": "What it does and for whom, in two or three sentences.",
  "layers": [
    { "name": "Backend", "parts": [
      { "id": "routes", "name": "Routes", "what": "Receive HTTP requests and check who is asking", "path": "app/routes" }
    ] }
  ],
  "links": [{ "from": "routes", "to": "services" }],
  "flow": { "title": "What happens when you save an order", "steps": [
    { "part": "routes", "title": "The API receives the order",
      "what": "Checks the session, then passes the order to the service.",
      "at": { "file": "app/routes/orders.py", "find": "def update_order(", "lines": 10 } }
  ] },
  "risks": [{ "name": "Order permissions", "what": "A missing check here shows one customer's orders to another.", "at": { "file": "…", "find": "…" } }],
  "terms": [{ "term": "Household", "what": "…", "at": { "file": "…", "find": "…" } }]
}
```

- `find` is code copied exactly from the file. It must occur there once; quote more if it does not.
  The excerpt starts at that line and shows `lines` lines (default 8, at most 25). Choose lines that
  prove what the step says.
- Write for a developer who knows the stack and has never seen this project. One idea per step.
  Short sentences, plain words. Explain a term the first time you use it.
- Say what happens and why it matters, not what the syntax does.
- If you did not confirm something in the code, leave it out.

## 3. Build the page

```bash
node .sdd/scripts/project-tour.mjs                        # or with .sdd/tour/<area>.json
```

Fix every problem it lists by going back to the code, not by deleting the claim. Then read
each step next to its excerpt once more: the script checks that the quote exists, not that your
explanation is right.

Give the human the full path of the page and tell them to open it in a browser and come back when they
have read it. Then stop and wait. The page stays out of git because it goes stale; make a new one when
the code has moved on.

## 4. Ask questions

When they come back, answer what they ask first. Then ask three to five questions, one at a time:

- Ask about consequences, not names: "What happens to the pictures when somebody renames a recipe?",
  "Where would you add a check that only admins can do this?"
- Start with a question that the page answers, then get harder.
- Include at least one question that the page does not answer, so they have to open the code. Say
  which file to start from.
- Know the answer from the code before you ask.
- Do not give options or hints in the question.

When an answer is wrong or incomplete, name the file and line to look at and let them try again
before you explain. If the page was wrong, say so and fix it. They can stop at any time.

End with what they explained well and what to read next.
