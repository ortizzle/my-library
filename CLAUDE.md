# The Reading Room — working notes

Single-file PWA. `index.html` holds all markup, CSS and JS; `sw.js` is the service
worker; there is no build step. Follow the `family-app-standards` skill.

## Target device

**Chris uses a Google Pixel 8 Pro — Android, Chrome.** Not an iPhone. Audit and
test against Android Chrome at 412px. iOS-specific concerns (Safari's sub-16px
input auto-zoom, `apple-touch-icon`, `-webkit-fill-available` viewport hacks) do
not apply here.

Tap targets in this app work well on his device — confirmed. Don't flag control
sizes as defects or propose a resize pass. 48px is a default for new controls,
not a reason to touch what ships.

## Installing on the phone (solved, Oct 2026)

Installing on Chris's Pixel failed with "Could not open app" until he cleared
Chrome's cache and cookies; then it installed. App-side was fine throughout
(no installability errors; PNG icons 192/512 + maskable; `tests/manifest.test.mjs`).
If it recurs, that's the fix to suggest first — but warn that clearing cookies
also clears site data (the library lives in localStorage): reconnect Gist sync
in Settings to pull it back, and re-enter the Anthropic / Google Books keys.
Don't change the manifest `id` without reason; it is the app's identity.

## Verifying changes

See `.claude/skills/verify/SKILL.md` for the launch + Playwright recipe.

## Storage layout

All keys are namespaced `trr_v1_*` (see the `SK` map in `index.html`). Note that the
three Gist keys — `trr_v1_gist_token`, `trr_v1_gist_id`, `trr_v1_gist_sync` — are
declared separately and are deliberately **not** in `SK`, because `SK` is what gets
exported and cleared. Anything that iterates `SK` to reset state must decide
explicitly whether the Gist keys should go too.

## Breakdowns

A finished book's **Breakdown** tab is Claude's first-person read of the book
(turning points, book-specific sections, a connections map, three debate
questions). It lives in `breakdownDB` (`trr_v1_breakdowns`), synced like maps,
and needs no mind map. The older Companion still shows for books that have one
until a Breakdown is written.

Chris can write one in the app, or ask for one in a session: add it to
`breakdowns.json` (`{title, author, at, bd}` — `at` is a ms timestamp; raise it
to replace a shipped copy). The app takes it in for the matching *finished*
book and never overwrites one written in the app. `tests/breakdown.test.mjs`
checks every shipped entry.

## Daily Breakdown check (scheduled)

Chris asked (Dec 2026) for a Breakdown to be written automatically for each book
he finishes, published without asking. A scheduled task, **Daily Breakdown
check**, starts a fresh session every day at 3:17 AM Arizona time. It follows
this. To stop it, disable or delete that scheduled task.

1. `git fetch origin main`, and work from `origin/main`.
2. Find the newest Drive backup with the Google Drive connector:
   `search_files` with `title contains 'reading-room-20' and mimeType = 'application/json'`,
   `orderBy: modifiedTime desc`, `pageSize: 1`. Then `read_file_content` on it.
   It is far too big to show, so the tool saves it to a file and says where.
   **Never print or read that file yourself**: it holds Chris's notes and journal.
3. `python3 -I tools/backup_books.py <that saved file> --since 2026-12-22`
   prints the books finished on or after 2026-12-22 that have no Breakdown
   (not in `breakdowns.json`, none written in the app). If it prints `[]`,
   stop: there is nothing to do, and nothing to report.
4. For each book listed (at most two per run, oldest first), research it
   (WebSearch: plot, ending, reviews) and write its Breakdown, shaped exactly
   like the existing entries in `breakdowns.json` (see `BREAKDOWN_SHAPE` in
   `index.html`; Kindred and Babel are good models). Rules:
   - First person ("I think…"), committed readings, about 2,000 words.
   - Never invent scenes, names, quotes, critics or endings. Keep to what
     several sources agree on. Where sources disagree or an ending isn't
     established, say so plainly in the text instead of picking one.
   - `sources` are only URLs that came back from your own searches.
   - If you cannot find enough reliable information for an honest Breakdown,
     do not write one: say which book and why in your final reply.
5. Add each as `{title, author, at, bd}` (title without any subtitle, `at` =
   now in ms) to `breakdowns.json`. Check with
   `node --test tests/breakdown.test.mjs`, then the full `npm test`
   (if `node_modules` is missing, link the globally installed `playwright` and
   `playwright-core` into it).
6. Commit on a branch named `auto/breakdown-<date>`, push it, wait for its CI
   run to be green, then fast-forward `main` (`git push origin <sha>:refs/heads/main`,
   never force; if main has moved, merge it into the branch and retest). Confirm
   the `main` run's `test` and `deploy` jobs succeed. If `deploy` fails with
   "Found 0 artifact(s)", re-run only the failed job once.
7. End with a short note: the books done, anything uncertain that Chris should
   check, and the deploy result.

## Deploying

`main` deploys through `.github/workflows/test.yml`: the `deploy` job needs
`test`, so nothing ships unless every test passes. Pages source must be
"GitHub Actions". The published files come from the `SHELL` list in `sw.js` —
add any new local asset there, or it won't be deployed (the workflow checks
manifest icons and fails loudly if one is missing).

Before asking to merge, confirm the branch's CI run is green, not just local
tests.

**Standing approval (Chris, Oct 2026): "Merge and deploy always."** Once a
change is done and the branch's CI run is green, merge to `main` and deploy
without asking, then confirm the `main` run and the Pages deployment
succeeded. Still send screenshots of visual changes, and still ask before
anything destructive or outside the app (deleting data, changing the Gist,
repo settings).

**Other sessions push to `main` too** (e.g. the Google Drive copy,
`ortiz-drive.js`, came from another session). Merge with a fast-forward only;
if it refuses, `git merge origin/main` into the branch, run the tests, and
deploy that — never force-push or overwrite `main`.
