# Issue tracker: GitHub

Issues and specs for this repo live as GitHub issues. Use the `ghx` CLI for all operations.

## Conventions

- **Create an issue**: `ghx issue create --title "..." --body "..."`. Use a heredoc for multi-line bodies.
- **Read an issue**: `ghx issue view <number> --json number,title,body,labels,comments`.
- **List issues**: `ghx issue list --state open --json number,title,body,labels,comments --jq '[.[] | {number, title, body, labels: [.labels[].name], comments: [.comments[].body]}]'` with appropriate `--label` and `--state` filters.
- **Make an issue a sub-issue of a parent**: `ghx issue create --parent <parent> ...`, or `ghx issue edit <parent> --add-sub-issue <child>` afterwards (`ghx` 2.94+). Older CLI: `ghx api --method POST repos/<owner>/<repo>/issues/<parent>/sub_issues -F sub_issue_id=<child-db-id>` (database id, as in **Blocking** below). Without sub-issues, put `Part of #<parent>` at the top of the child body.
- **Comment on an issue**: `ghx issue comment <number> --body "..."`
- **Apply / remove labels**: `ghx issue edit <number> --add-label "..."` / `--remove-label "..."`
- **Close**: `ghx issue close <number> --comment "..."`

Infer the repo from `git remote -v`; `ghx` does this automatically when run inside a clone.

## Pull requests as a triage surface

**PRs as a request surface: no.** _(Set to `yes` if this repo treats external PRs as feature requests; `/triage` reads this flag.)_

When set to `yes`, PRs run through the same labels and states as issues, using the `ghx pr` equivalents:

- **Read a PR**: `ghx pr view <number> --comments` and `ghx pr diff <number>` for the diff.
- **List external PRs for triage**: `ghx api --paginate 'repos/{owner}/{repo}/pulls?state=open' --jq '.[] | select(.author_association | IN("OWNER","MEMBER","COLLABORATOR") | not) | {number, title, author: .user.login, author_association, labels: [.labels[].name]}'`.
- **Comment / label / close**: `ghx pr comment`, `ghx pr edit --add-label`/`--remove-label`, `ghx pr close`.

GitHub shares one number space across issues and PRs, so a bare `#42` may be either: resolve with `ghx pr view 42` and fall back to `ghx issue view 42`.

## When a skill says "publish to the issue tracker"

Create a GitHub issue.

## When a skill says "fetch the relevant ticket"

Read it as in **Read an issue** above.

## Wayfinding operations

Used by `/wayfinder`. The **map** is a single issue with **child** issues as tickets.

- **Map**: a single issue labelled `wayfinder:map`, holding the Notes / Decisions-so-far / Fog body. `ghx issue create --label wayfinder:map`.
- **Child ticket**: an issue linked to the map as a GitHub sub-issue (see **Make an issue a sub-issue of a parent**). Where sub-issues aren't enabled, add the child to a task list in the map body and put `Part of #<map>` at the top of the child body. Labels: `wayfinder:<type>` (`research`/`prototype`/`grilling`/`task`). Once claimed, the ticket is assigned to the driving dev.
- **Blocking**: GitHub's **native issue dependencies**, the canonical, UI-visible representation. Add an edge with `ghx api --method POST repos/<owner>/<repo>/issues/<child>/dependencies/blocked_by -F issue_id=<blocker-db-id>`, where `<blocker-db-id>` is the blocker's numeric **database id** (`ghx api repos/<owner>/<repo>/issues/<n> --jq .id`, _not_ the `#number` or `node_id`). GitHub reports `issue_dependencies_summary.blocked_by` (open blockers only, the live gate). Where dependencies aren't available, fall back to a `Blocked by: #<n>, #<n>` line at the top of the child body. A ticket is unblocked when every blocker is closed.
- **Frontier query**: list the map's open children (`ghx issue list --state open`, scoped to the map's sub-issues / task list), drop any with an open blocker (`issue_dependencies_summary.blocked_by > 0`, or an open issue in the `Blocked by` line) or an assignee; first in map order wins.
- **Claim**: `ghx issue edit <n> --add-assignee @me`, the session's first write.
- **Resolve**: `ghx issue comment <n> --body "<answer>"`, then `ghx issue close <n>`, then append a context pointer (gist + link) to the map's Decisions-so-far.
