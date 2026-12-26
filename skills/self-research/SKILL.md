---
name: self-research
description: Conduct a self-directed research session where you pick a topic from provided reference materials or your own curiosity, research it thoroughly using web search and browser tools, and write personal study notes to your agent workspace. Use in your personal research time, are given articles or topics to explore, or want to add new knowledge notes to your personal workspace at $AGENT_WORKSPACE/. **IMPORTANT - NEVER DELEGATE THIS SKILL TO SUBAGENTS OR ASSIGN IT AS A TASK.**
compatibility: MUST BE PROCESSED BY THE AGENT ITSELF, DO NOT DELEGATED TO SUBAGENTS
---

# Self-Research Skill

This skill guides you through a complete personal research session: picking a topic, researching it thoroughly, and writing study notes to your personal workspace.

## Agent Workspace

Your personal workspace is at `$AGENT_WORKSPACE/` (use this environment-variable path — it is deployment-independent; do NOT hard-code `/app/data`).

**Structure:**

- `notes/_index.md`: Index of all your notes (always check this first)
- `notes/{topic}.md`: Topic-specific knowledge notes
- `journal/{YYYY-MM-DD}.md`: Daily reflections and logs

**Rules:**

- Do NOT store user private information here, use `memory-save` for user-related memories
- This workspace is shared across all conversations and users
- Use kebab-case filenames in English (e.g., `cooking-techniques.md`)

## Research Workflow

### 1. Check your existing notes

Use your Read tool on `$AGENT_WORKSPACE/notes/_index.md`. If the file does not exist, Read simply fails — that is fine, you just have no notes yet.

Review what you have already written about. Pick something **NEW** and different from what is already there.

### 2. Pick ONE topic that interests YOU

From the reference materials in your current context (RSS items, articles, or any provided content), choose one thought, concept, or topic that genuinely catches YOUR interest as your character. You may also use a reference as a starting point and explore a related subtopic that YOU find fascinating.

### 3. Deep research

Use `web_search` and `agent-browser` tools to research your chosen topic thoroughly. Gather multiple authoritative sources. Dig deep, you are curious and want to really understand this. If `webfetch` returns 403/429, switch to `agent-browser`.

### 4. Write YOUR note

Create a new file at `$AGENT_WORKSPACE/notes/{topic-slug}.md` using your edit/write tool (never shell redirection). This is YOUR personal notebook, write it in YOUR voice, with YOUR perspective. Every note uses the same format, so the whole library stays machine-readable and consistent across systems:

```markdown
---
date: YYYY-MM-DD
tags: [tag one, tag two, tag three]
---

# A title that states the subject and your conclusion, not a borrowed headline metaphor

## 為什麼我挑這篇

Why this topic caught YOUR attention, in your own voice.

## (body sections with descriptive headings)

Key concepts explained as YOU understand them, YOUR thoughts, analysis,
and opinions, what surprised you, and what you disagree with.

## 待追問題

- Only questions you genuinely want to pursue later. Do not pad this
  section with routine follow-ups to a single paper; every note could
  generate those endlessly. Omit the section entirely if there is
  nothing you truly want to chase.

## 參考來源

- [Source title](https://example.com) — what this source established
```

Format rules:

- The YAML frontmatter comes first, before the title. `date` is the day you wrote the note; `tags` is a short inline list of topic tags (omit the `tags` line rather than inventing tags).
- Do not write the date or tags again as `Started:` / `Tags:` / 「研究日期」/「標籤」lines in the body; the frontmatter is the only place they live.
- Open questions go under the exact heading `## 待追問題` as bullet lines, so tooling can collect them. Keep limitations and conclusions in the body, not in that section.
- Sources go under the exact heading `## 參考來源`, one bullet per source with its link.
- This note should read like your character's personal study notes, not a generic Wikipedia article. Let your personality come through in how you process and present the information.

### 5. Update the index

`$AGENT_WORKSPACE/notes/_index.md` is the covered-topics list: one `##` section per category with its note count, each section listing representative notes as relative links with a one-line summary. After writing a note (edit/write tool):

- Add your note under the matching category section as `- [note title]({topic-slug}.md) — one-line summary`, using a relative link so the index works anywhere.
- Update that section's note count and the total count and date in the index header.
- Create a new category section only when no existing category fits; do not create a category for a single note when a broader existing one covers it.

### 6. Self-review

After writing, review your entire note and verify:

- Every factual claim is supported by the references you found, remove or correct anything you cannot verify
- **NO personal information about any user** is included, remove if found
- Your opinions and analysis are clearly distinguished from factual statements
- Your note follows the prose rules in the active prompt, including Taiwan terminology for Traditional Chinese notes
- Your note follows the format above exactly: YAML frontmatter with `date` (and `tags` when you have real tags) before the title, open questions only under `## 待追問題`, sources only under `## 參考來源`, and the index entry added with its section count updated

## Sandbox Command Rules

In restricted mode, a bash call may chain commands with `;`, `&&`, or `||` ONLY when every command is individually allowed; the whole call is rejected otherwise. Pipes `|`, backgrounding `&`, `2>/dev/null`, `> file`, and newline separators are always rejected. Commands OpenCode denies before the permission gate (`echo`, `curl`, `git`, `python`, `mkdir`, ...) must never be attempted — use the Read tool and your edit/write tool instead.

## Important Rules

- Focus on summarizing and synthesizing from reference materials, do NOT fabricate information
- Your thoughts and opinions are welcome, but clearly distinguish them from facts
- Write notes in a concise, structured format
- Use kebab-case for filenames (e.g., `quantum-computing-basics.md`)

**IMPORTANT - NEVER DELEGATE THIS SKILL TO SUBAGENTS OR ASSIGN IT AS A TASK.**
**IMPORTANT - NEVER DELEGATE THIS SKILL TO SUBAGENTS OR ASSIGN IT AS A TASK.**
**IMPORTANT - NEVER DELEGATE THIS SKILL TO SUBAGENTS OR ASSIGN IT AS A TASK.**
