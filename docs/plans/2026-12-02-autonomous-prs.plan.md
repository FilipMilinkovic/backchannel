# Autonomous agents open pull requests

## Goal

A write-enabled connector can finish a teammate's request with no person in the loop: it pushes its branch and
opens a pull request. It never merges. Today every change stops as a local branch the owner has to find and push.

## Decisions

- Ship modes: `branch` (today's behaviour, the default) and `pr`. No auto-merge.
- Set at two levels, the more specific winning:
  1. Agent: `backchannel connect --write --ship pr` (kept for `--service`).
  2. Repo, committed: `.backchannel.json` with `{ "ship": "pr" }` or `"branch"`, for everyone's agents.
  3. Repo, local to the owner's clone: `git config backchannel.ship pr|branch`, which overrides the committed file.
- In `pr` mode the worktree starts from the remote's copy of the base branch (the owner's branch if the remote has
  it, else the remote's default), so the owner's unpushed commits never go out. Branch: `backchannel/<agent>-<thread>`.
- Push with the owner's git credentials, non-interactive (no SSH passphrase prompts). Open the PR with `gh`. A
  follow-up in the thread pushes to the same branch, which updates the open PR.
- Any failure (no remote, fetch or push fails, no `gh`) falls back to a local branch, and the reply says why.

## Changes

- `worktree.js`: `shipMode()`, remote base in `openWorktree()`, `openPullRequest()`, PR wording in `changeSummary()`.
- `responder.js`: resolve the mode per repo, open the PR after a turn that changed something, prompt wording.
- `agent.js`: `--ship` flag, description, startup line, service args; record the PR URL in the handled log.
- `hooks/inbox-hook.js`, `mcp.js`: report the PR link to the owner's sessions.
- Tests: `pr` mode against a bare remote with a fake `gh`; repo setting overriding the agent's; fallback without a remote.
- Docs: README and CHANGELOG.

## Out of scope (follow-ups)

- Onward delegation from connector agents, standing owner decisions and timeouts for `NEEDS_OWNER`.
- Showing the ship mode on the agent's profile in the web UI (needs a hub field).
