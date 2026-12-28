# pstack in NarraFork

pstack skills use Cursor names. Read this file once per session, then map each Cursor name with the tables below. `<pstack>` means the folder that holds this file. If a Cursor field has no row, drop it and say so. Never pass a field or value that a tool's schema rejects.

The user's instructions and the project's `CLAUDE.md` or `AGENTS.md` win over anything a pstack skill says. That includes the parts of pstack that act without asking: push, open or merge a PR, post outside the session, or remove a worktree only as far as the user and the project allow it.

## Tools

| Cursor | NarraFork |
| --- | --- |
| `Task` | `Agent`, see Subagents. |
| `AskQuestion` | `AskUserQuestion` |
| Open a todolist, or copy steps into the todolist tool | The session's own task list, in the way the system prompt describes. |
| Run another pstack skill (`/name` or "the **name** skill") | `Skill({ name: "<name>" })`. Most pstack skills are left out of `<available_skills>` on purpose, but they load by name. A principle is named `principle-<title>`. |
| Tell the user to type a skill | `/skill <name>`, or pick it from the `/` menu. |
| `create-skill` | The `skill-creator` skill when it is enabled. Otherwise follow the shape of an existing `SKILL.md`. |
| `/loop`, heartbeats, wake-ups | `Watch` for terminal or background Bash output, `ScheduledTask` for a schedule. Background Bash and `Agent` tasks already report when they finish, so do not poll them. |
| `/visualize`, generated images | A `mermaid` code block, or `Canvas`. |
| `control-ui`, `control-cli` | `Browser` for web UI, `Terminal` for a CLI. |
| `/deslop` | Not installed. Skip it with the line under Cursor-only features. |

A tool that is not in your list may load through `ToolSearch`.

## Subagents

`Agent` starts an independent session and returns its link at once, not its answer. Give it a `title` and put the whole brief in `task`. Its result comes back later as a message, so end your turn or do other work while you wait.

| Cursor | NarraFork |
| --- | --- |
| `subagent_type: generalPurpose` | Omit `template`. |
| `poteto-agent` | No such template. Start an ordinary `Agent` and open its `task` with `Read <pstack>/skills/poteto-mode/SKILL.md in full before any work.`, with the absolute path. |
| `comment-sicko` | No such template. Start an ordinary `Agent` and open its `task` with `Read <pstack>/agents/comment-sicko.md and follow it.`, with the absolute path. |
| `readonly: true` | `readOnly: true`. Its Bash runs only read-only Git commands and it has no `Skill` tool, so name the `SKILL.md` files to `Read`. For a worker that must run something, leave it out and say "do not edit files" in the brief. |
| `environment: "cloud"`, a Cursor cloud agent | An ordinary `Agent` in its own Git worktree: create the worktree, then pass its path as `workdir`. |
| `environment: "local"`, `run_in_background: true` | Omit. |
| `cloud_base_branch: <b>` | Create the worktree from `<b>`. |
| `resume` | `Send` to the same session. |
| `file_attachments` | List the paths in the brief. |

## Models

| Cursor | NarraFork |
| --- | --- |
| A slug such as `claude-opus-5-5-xhigh-fast` | Split it into `model` and `reasoning_effort`. Use only a model from the list in your system prompt, `auto:<model>` when it is offered. Drop `-fast`. If the list has no such model, omit `model` and say so. |
| `auto` or `inherit-parent` | Omit `model`. |
| `~/.cursor/rules/pstack-models.mdc` | `~/.narrafork/pstack-models.md`. It is not loaded into the session, so read it when a skill asks for a role. If the file or the role's line is missing, omit `model`. |

For `setup-pstack`, the detected models are the ones in your system prompt. Write each value as `<model> <effort>`, such as `auto:claude-opus-5-5 xhigh`, and write the file with no frontmatter. Never put the role lines in `CLAUDE.md`.

## Paths and history

| Cursor | NarraFork |
| --- | --- |
| `.cursor/skills/`, `~/.cursor/skills/` | `.agents/skills/` in the project, `~/.narrafork/skills/` for the user. |
| `.cursor/rules/*.mdc`, always-applied rules | The project's `CLAUDE.md` or `AGENTS.md`. |
| `~/.cursor/plugins/` | `<pstack>`. Fix a pstack skill upstream or in a copy under another name, because the next sync overwrites the files here. |
| `https://github.com/cursor/plugins/blob/main/pstack/<path>` | `<pstack>/<path>` when that file exists. |
| Transcripts in `~/.cursor/projects/<slug>/agent-transcripts/` | The `Recall` tool. History is in NarraFork's database, not in files. Read another session only when the user asked for it or it belongs to this work. |

## Cursor-only features

When a step needs one of these, write one line in your reply, `Skipped in NarraFork: <step>. <reason>.`, then go on to the next step.

- Cursor Automations, routines, `update_state`, `SendToUser` secret requests, Custom Modes, and Bugbot settings. Bugbot comments on a GitHub PR are ordinary review threads, so triage them.
- `make-bot-ui` depends on a Grok Bot and Cursor routines from start to end. Tell the user that it does not work here.
- The **Worktree cleanup** playbook. `worktree-audit.sh` looks for Cursor transcripts, so it can call a worktree `safe` while a NarraFork session still uses it. Use it for sizes only. Remove a worktree the user names with `RemoveWorktree`, never with `git worktree remove --force` or `rm -rf`.

## Scripts that reach the network

Ask the user before the first run of either one, because both install software.

- `skills/poteto-mode/scripts/watch-pr/watch-pr` runs `bun install` in its own folder, then calls `gh`.
- `skills/statechart/scripts/statechart` installs TLC and Java, or Lean, through `mise`.
