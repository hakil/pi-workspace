# pi-workspace

Per-session multi-repository workspaces for [Pi](https://pi.dev). One Pi session owns one
writable workspace; every source repository in it gets its own `git worktree`, so two sessions
can work on the same repository without sharing a working directory, a branch, or uncommitted
changes.

```
source/                         # your monorepo shell + N independent git repos
  pom.xml
  repo-a/                       # independent git repo
  repo-b/
  .pi/workspaces/<session-id>/  # created by this package, ignored by source/
    pom.xml                     # worktree of the root repo
    repo-a/                     # worktree of repo-a
    repo-b/
```

## Install

```bash
pi install npm:pi-workspace
# or from a local checkout
pi install ./pi-workspace
# or try once without touching settings
pi -e ./pi-workspace
```

The package ships TypeScript sources and loads through jiti; there is no build step.

## Configure

Run `/workspace config` inside the project. It creates `<project>/.pi/workspace.json` on
first use and edits the two conventions afterwards:

```json
{
  "version": 1,
  "defaults": {
    "baseRef": "HEAD",
    "integrationRef": "dev"
  }
}
```

That is the whole file for a typical project:

- **`baseRef`** — where worktrees start. `HEAD` means each repository's current commit.
  Override per run with `--base <ref>` on `create` and `add-repo`.
- **`integrationRef`** — the branch this repository usually merges into. It is only a
  **suggestion**: it pre-selects the target in `/workspace finish` and is the fallback when no
  release record exists. It never blocks a merge and never proves a branch is safe to delete
  on its own — the recorded release target does that. Leave it out and any branch with new
  commits is kept, never deleted.
- **The repository list is not written here.** `create` scans the project root for
  directories that are independent Git repositories (`rev-parse --show-toplevel` equals the
  directory), and **includes the project root itself** when it is a Git repository. Without
  that root worktree there is no `pom.xml`, `mvnw` or `settings.xml` in the workspace, so an
  aggregator build cannot run — making it implicit removes a real source of misconfiguration.
  Repository ids come from `remote.origin.url`, falling back to the directory name when there
  is no remote.

Write `repositories` only for exceptions:

```json
{
  "version": 1,
  "defaults": { "baseRef": "HEAD", "integrationRef": "dev" },
  "repositories": [
    { "id": "root", "path": "." },
    { "id": "project-bj-dataapi", "exclude": true },
    { "id": "material", "path": "caidailian-material", "integrationRef": null, "baseRef": "v2.0.0" }
  ]
}
```

| Field | Purpose |
|---|---|
| `id` | git repository name, or the directory name when there is no remote |
| `path` | directory relative to the project root; `"."` refers to the project root repository |
| `baseRef` | overrides the project default for this repository |
| `integrationRef` | overrides the project default; `null` explicitly clears it |
| `exclude` | drops a discovered repository from this workspace |

Entries match a repository by `id` **or** `path`. A non-`exclude` entry that matches nothing
is an error, so typos do not silently drop a repository.

The project root's `.gitignore` must already ignore `.pi/`. The package checks this before
creating anything and refuses with an explicit error if it is missing.
## Choosing repositories

`/workspace create <label>` without `--repos` opens a three-way choice: **pick from a list**,
**all**, or **root only**. Picking opens a multi-select list where `space` toggles, `a` selects
all, `n` clears, `j`/`k` or the arrow keys move, `Enter` confirms and `Esc` cancels. Each row
shows the repository id next to its directory when the two differ — repository ids come from
`remote.origin.url`, so three of them do not match their directory name.

With `--repos` you skip the questions entirely, which is what scripts and repeat runs want:

```bash
/workspace create 需求A --repos caidailian-risk,caidailian-loan
```

The root repository is always included; an empty selection means root only.

## Choosing instead of typing

Every command that used to need an id now offers a picker when you leave the id out:

| Command | Without an id |
|---|---|
| `create` | pick / all / root only |
| `add-repo` | multi-select of repositories not yet in the workspace |
| `remove-repo` | single select of the workspace's sub-repositories |
| `switch` / `abandon` / `recover` | single select of matching workspaces (skipped when there is only one) |

Ids remain supported for scripts and repeat runs.

## Commands

| Command | What it does |
|---|---|
| `/workspace config` | Create or edit `<project>/.pi/workspace.json` |
| `/workspace create <label> [--repos a,b] [--base <ref>]` | Build the workspace, then switch to a new session in it. Without `--repos` it asks first: pick from the list (multi-select), all, or root only |
| `/workspace list [--archived]` | List workspaces with phase, repo count, session file presence |
| `/workspace status [id]` | Per-repo branch, base commit, HEAD, commit delta, dirty files |
| `/workspace switch <id>` | Move to an existing workspace |
| `/workspace leave` | Create a fresh session at `sourceRoot` and release the workspace lease |
| `/workspace add-repo [--base <ref>]` | Pick repositories to add to the current workspace (multi-select); passing an id skips the picker |
| `/workspace remove-repo` | Pick a repository to remove; its branch is kept |
| `/workspace finish` | Report, then ask a target branch per repository, then merge each branch into its target |
| `/workspace report` | Read-only delivery report: commits, diffstat, dirty state |
| `/workspace recover <id>` | Continue an interrupted create, release or cleanup |
| `/workspace abandon [id] [--keep-branches] [--discard-ignored]` | Remove worktrees, delete safe branches, archive the session. `--discard-ignored` also deletes ignored files after listing them in the confirmation |
| `/workspace-lease` | Diagnostic: show leases held by this process |

## Building inside a workspace

A workspace root is a `git worktree`, so the `git-commit-id-maven-plugin` cannot read `HEAD`
there. Any Maven build inside a workspace must skip it:

```powershell
.\mvnw.cmd -P module test-compile -Dmaven.gitcommitid.skip=true
```

Without the flag the build fails with `Could not get HEAD Ref ... dotGitDirectory=<...>/
.git/worktrees/<name>`. The aggregator profile also needs every module directory present, so a
workspace that contains only some repositories cannot run `-P module` — build the single module
instead (`-f caidailian-risk/pom.xml`).

Build artefacts are ignored files (`target/`, `.mvn/wrapper/maven-wrapper.jar`). `abandon`
checks ignored files as well, because removing a worktree deletes them. Build output is
regenerable, so `--discard-ignored` lets it through — it still lists every file it is about to
delete in the confirmation, and tracked or untracked changes keep blocking the reclaim:

```
/workspace abandon --discard-ignored
```

## Guarantees and limits

- **One writer per workspace.** A lease is taken on the first write to a managed session
  file, before any byte is written. A second Pi process that opens the same session exits
  with code 1 and writes nothing.
- **Non-destructive cleanup.** `git worktree remove` without `--force`, `git branch -d`
  without `-D`. Ignored files are checked too, because `worktree remove` deletes them.
- **Merging never touches your working trees.** `finish` checks out the target branch in a
  throwaway worktree under `<project>/.pi/tmp`, merges there, then removes it. If the target
  is already checked out somewhere else the whole batch is refused before any merge happens.
- **No cross-repository atomicity.** Repositories are merged one at a time. A conflict stops
  the batch, keeps the intent on the manifest, and leaves completed merges in place. Fix the
  conflict and run `/workspace recover` to continue.
- **Never pushes.** Merges only move local branches.
- **Read-only report.** `/workspace report` never commits, merges or pushes.
- Worktrees only isolate files and Git state. Databases, Nacos, Redis, ports and `~/.m2`
  remain shared between sessions.

## Requirements

- Pi 1.9.0 or newer. The lease hook patches the internal methods `SessionManager._appendEntry`,
  `SessionManager._rewriteFile` and `AgentSessionRuntime.emitBeforeSwitch`. The package refuses
  to load and reports `PI_INCOMPATIBLE` if those signatures change — it never degrades silently.
  Re-run the verification after upgrading Pi.
- Node 20.11 or newer.

## Development

```bash
npm install          # dev dependencies only (TypeScript + host types)
npm run typecheck    # tsc --noEmit
npm test             # node --test test/
npm run verify       # both
npm run pack:check   # inspect the published tarball contents
```

`@earendil-works/pi-coding-agent` is a `peerDependency` and must never move into
`dependencies`: a physical copy bypasses Pi's extension module mapping and creates duplicate
class instances.

## License

MIT
