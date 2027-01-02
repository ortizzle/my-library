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

## The book editor

`openBookEdit(id, section, form)` is the only way to edit a book: a menu, then one
screen per section (`BE_SECTIONS`). Chris's rules for it: every section reads first
and edits on a tap; a line with no data isn't tappable, it only offers "＋ Add".
Finishing or leaving a form saves, always with Undo: book fields through
`beChange()`, sessions and notes through `withEntryUndo()` (both are sync-safe).
`#bookModal` is only for adding a book: search first, then the match to check, then
only the questions that fit the status (`handleStatusChange`). `saveBook()` saves
only answers to questions that were showing.
A book's length is `pageTotal(id)`: its sessions' total, else `pages` on the book, which
is asked for whatever the status and is editable in Details. Stats offers to look up the
missing ones (`openPageFinder`): he checks the list, then saves; the line hides once all were tried.

## Lists

`#view-lists` is a menu (`renderLists`, one `listLine` per list); each list opens
`#list-<key>` (`LISTS`, `renderList`), so Back works through the hash. Same rule as
the editor: an empty line isn't tappable. Loans and Vocabulary keep their own pages.
"Read next" is `nextUp` on a book: the time it was picked, so tap order is reading
order and each pick syncs as one book. Leaving the TBR or starting it sets it to 0.
It's called "TBR" everywhere. Today is for practice and the books in progress, so its TBR
(`nextUpCard`) stays last and folded; it opens itself only when nothing is
being read or after a finish (until folded). A book 80% done (`NEXT_AT`) offers the next
one with a line on its own card; two or fewer left (`TBR_LOW`) says "Running low".
Inside it, "Your TBR" (his choices, Start) and "Suggested by Claude" (`nextIdeas`, from the
last "What should I read next?", with the reason and ＋ TBR) are separate groups. Never fill
either with books from anywhere else: Chris couldn't tell which were his.
A Today card ends with Save, then "Done with this book?": Finished or Did not finish
(`logSessionDnf`), which asks why. Lists → Did not finish shows how far he got and the reason.
The picks refresh by themselves once after each finish (`refreshIdeas`, a Settings toggle).

Articles never count as books (year cards, goal, Year in covers).
With no goal yet, Stats suggests one from last year's count (`suggestGoal`): one tap, or his own.
Stats shows this year's months so far, then an earlier year folded below (`yearCard`; his
choice, remembered): the covers-by-month list is one of his favourite views, so keep it.
A cover picked by search must pass `sameBook` (never a study guide). Google's covers show but can't
be copied into the saved picture, so `posterStandIn` finds another; tapping a cover there changes it.
Opened, it has arrows and "Year in covers" (`openYearCovers`), one picture to save or share.

A finished book has three tabs: Report, Breakdown, Your notes (his final review first).
The mind map, review cards and book club are lines under the Breakdown (`bookExtras`).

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

## Finding books that need a Breakdown

A scheduled task, **Daily Breakdown check** (3:17 AM Arizona), writes and publishes
one for each book Chris finishes from 2026-12-22 on, and (his idea, Jan 2027) for each
book in progress, so it's waiting when he finishes, without asking. It wakes the
existing session that already has this repo, push access and Google Drive. The first
version (Dec 22) started a fresh session with neither the repo nor Drive attached,
so it could not work; don't go back to that setup. If that session is archived or
deleted, the task has to be set up again. Chris can also ask for one at any time.

To find which finished books still lack one, with the Google Drive connector:

1. Find the newest backup: `search_files` with
   `title contains 'reading-room-20' and mimeType = 'application/json'`,
   `orderBy: modifiedTime desc`, `pageSize: 1`, then `read_file_content` on it.
   It is far too big to show, so the tool saves it to a file and says where.
   **Never print or read that file yourself**: it holds Chris's notes and journal.
2. `python3 -I tools/backup_books.py <that saved file> --since YYYY-MM-DD`
   prints the books finished on or after that date that have no Breakdown (not in
   `breakdowns.json`, none written in the app). It reads only titles, authors,
   dates and ratings. `--reading` in place of `--since …` lists the books in progress.

The app gives a shipped Breakdown only to a *finished* book (on opening, and a few seconds
after a finish: `shippedSoon`), so one written ahead never spoils the ending. Don't put
spoilers from a book in progress in messages to Chris.

Writing one: research the book (WebSearch: plot, ending, reviews) and shape it
exactly like the entries in `breakdowns.json` (see `BREAKDOWN_SHAPE` in
`index.html`; Kindred and Babel are good models).
- First person ("I think…"), committed readings, about 2,000 words.
- Never invent scenes, names, quotes, critics or endings. Keep to what several
  sources agree on. Where sources disagree or an ending isn't established, say so
  in the text instead of picking one. `sources` are only URLs from your own searches.
- Add `{title, author, at, bd}` (title without any subtitle, `at` = now in ms),
  run `node --test tests/breakdown.test.mjs` and the full `npm test`, then merge
  and deploy as below, and tell Chris what to double-check.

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
