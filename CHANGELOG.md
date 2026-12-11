# Changelog

## [0.4.2]

### Added

- `abandon --discard-ignored`: ignored files no longer block a reclaim when the flag is given,
  and every one of them is listed in the confirmation first. Tracked and untracked changes
  still block. The flag is recorded on the manifest so `recover` continues a half-finished
  reclaim instead of being stopped by the same ignored files.

## [0.4.1]

### Added

- README section on building inside a workspace: `git-commit-id-maven-plugin` cannot read
  `HEAD` from a worktree, so Maven builds need `-Dmaven.gitcommitid.skip=true`; build
  artefacts are ignored files and must be removed before `abandon` will reclaim.

## [0.4.0]

### Added

- `add-repo`, `remove-repo`, `switch`, `abandon` and `recover` all offer a picker when the id
  is omitted, so no command requires typing a repository or workspace id. `add-repo` accepts
  several repositories at once. Single-candidate cases pick automatically without asking.

### Changed

- `add-repo` joins several repositories in one run; a failure stops the batch and reports
  what was already added.

## [0.3.0]

### Added

- Interactive repository picker for `create`. Without `--repos` it asks once — pick from a
  list, all, or root only — instead of silently building every repository. The list shows
  the id and the directory side by side when they differ, because ids come from
  `remote.origin.url` and do not always match the directory name.
- Multi-select key handling: `space` toggle, `a` all, `n` clear, `j`/`k` and arrows move,
  `Enter` confirm, `Esc` cancel. Non-TUI modes fall back to a comma-separated input.
- The project root repository is now discovered automatically when the project root is a
  Git repository. Write `{ "path": "." }` only to override its id, or
  `{ "path": ".", "exclude": true }` to drop it.
- `integrationRef` that cannot be resolved no longer aborts `create`. The repository is
  recorded as having no integration branch and a warning names it, because the field only
  preselects a merge target and gates branch deletion — neither needs the branch to exist
  at creation time.

### Changed

- `create` without `--repos` no longer defaults to every repository.
- An empty selection now means "root repository only"; previously an empty list was
  treated as "all", which made the two cases indistinguishable.

## [0.2.0]

### Added

- `/workspace report` — read-only delivery report.
- `/workspace finish` now merges: it prints the report, asks a target branch for every
  repository with new commits, then merges each branch into its target.
- Merge records are stored on the manifest (`releases`), so cleanup can verify a branch
  against the target the user actually picked instead of a configured guess.
- `recover` continues an interrupted merge batch.

### Changed

- `integrationRef` no longer decides whether a branch is safe to delete. It only
  pre-selects the target during `finish` and acts as the fallback when no release record
  exists. The recorded target is authoritative.

### Safety

- Merges run in a throwaway worktree (`<project>/.pi/tmp`), never in a working tree you may
  be editing. No `update-ref` on checked-out branches.
- Target branches are validated for the whole batch before the first merge. A target already
  checked out elsewhere refuses the batch instead of half-finishing it.
- A conflict stops the batch, records the reason on the manifest, and keeps completed merges.
  Nothing is rolled back silently.
- Never pushes.

## [0.1.0]

Initial release.

### Added

- Per-session multi-repository workspaces: each managed Pi session owns one workspace with
  one `git worktree` per configured repository.
- `/workspace` command family: `config`, `create`, `list`, `status`, `switch`, `leave`,
  `add-repo`, `remove-repo`, `finish`, `recover`, `abandon`.
- Convention over configuration: the repository list is discovered automatically, project
  root is derived from the config file location, and a project only declares defaults plus
  exceptions.
- Single-writer lease enforced before the first write to a managed session file. A conflicting
  Pi process exits with code 1 and writes nothing.
- Project-level lock to serialize Git and manifest changes within one project.
- Non-destructive cleanup: `worktree remove` without `--force`, `branch -d` without `-D`,
  and ignored files included in the pre-delete check.
- Read-only delivery report that never commits, merges or pushes.
- Atomic manifest writes with an explicit operation intent, so an interrupted run can be
  continued by `recover`.
- Startup self-check of the patched Pi internals; incompatible signatures raise
  `PI_INCOMPATIBLE` instead of degrading.

### Notes

- Worktrees isolate files and Git state only. Databases, message brokers, ports and the Maven
  local repository stay shared between sessions.
- Upgrading Pi requires re-running the verification suite: the lease hook depends on internal
  methods that are not part of the public extension API.
