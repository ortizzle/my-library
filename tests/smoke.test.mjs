// End-to-end smoke test — drives the real app in Chromium.
//
// Covers the flows from references/smoke-test.md that can be automated without
// network access: add / edit / delete a book, persistence across reload, the
// tombstone surviving a reload, and streak credit for a reading session.
//
// External hosts (OpenLibrary, unpkg, Google Fonts, api.github.com) are not
// reachable from CI, so cover lookup and Gist sync are not exercised here —
// the merge logic behind sync is covered by merge.test.mjs instead.

import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, extname } from 'node:path';
import { chromium } from 'playwright';

// Some sandboxes ship a preinstalled Chromium at a fixed path and block the
// download that `playwright install` would do. Use it when it's there, and
// otherwise let Playwright resolve its own browser (which is what CI has).
const PREINSTALLED = '/opt/pw-browsers/chromium';
const LAUNCH_OPTS = existsSync(PREINSTALLED) ? { executablePath: PREINSTALLED } : {};

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.json': 'application/json', '.svg': 'image/svg+xml' };

async function startServer() {
  const server = createServer(async (req, res) => {
    const path = (req.url || '/').split('?')[0];
    const file = path === '/' ? '/index.html' : path;
    try {
      const body = await readFile(join(ROOT, file));
      res.writeHead(200, { 'Content-Type': TYPES[extname(file)] || 'application/octet-stream' });
      res.end(body);
    } catch {
      res.writeHead(404).end('not found');
    }
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  return { server, base: `http://127.0.0.1:${server.address().port}` };
}

/** Fresh page with dialogs auto-accepted and page errors surfaced as failures.
 *  The app asks with its own sheet (appAsk), not native dialogs; that is
 *  accepted the same way, and what it asked is kept in window.__asked. A test
 *  that wants to answer the sheet itself sets window.__manualAsk = true. */
async function openApp(browser, base) {
  // Service workers are blocked. Once the app's worker controls the page it
  // fetches cover images itself, and page.route never sees those requests — so
  // a stubbed cover was really fetched from the network. That made results
  // depend on the environment: a test that passed in a sandbox without
  // internet timed out on CI, where the real cover loaded. None of these tests
  // exercise the worker itself.
  const ctx = await browser.newContext({ serviceWorkers: 'block' });
  // Mind maps are made automatically for finished books with a key set. Most
  // tests seed exactly that and count Claude calls, so it starts off here; the
  // tests for it turn it on.
  await ctx.addInitScript(() => { if (localStorage.getItem('trr_v1_mm_auto') === null) localStorage.setItem('trr_v1_mm_auto', 'off'); });
  await ctx.addInitScript(() => {
    window.__asked = [];
    new MutationObserver(() => {
      const ok = document.getElementById('appAskOk');
      if (!ok || window.__manualAsk || ok.dataset.seen) return;
      ok.dataset.seen = '1';
      window.__asked.push(document.getElementById('appAsk').textContent);
      ok.click();
    }).observe(document, { childList: true, subtree: true });
  });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('dialog', d => d.accept());
  // The free dictionary is never reached for real: a test that wants it
  // registers its own stub, which takes precedence over this one.
  await page.route('https://api.dictionaryapi.dev/**', r => r.fulfill({ status: 404, contentType: 'application/json', body: '{}' }));
  await page.goto(`${base}/index.html`);
  await page.waitForFunction(() => typeof window.saveBook === 'function');
  return { ctx, page, errors };
}

const addBook = async (page, title, author = 'Some Author') => {
  await page.evaluate(([t, a]) => {
    showView('library');
    openAddModal();
    document.getElementById('bTitle').value = t;
    document.getElementById('bAuthor').value = a;
    saveBook();
  }, [title, author]);
};

const storedBooks = page => page.evaluate(() => JSON.parse(localStorage.getItem('trr_v1_books') || '[]'));

let browser, server, base;

test.before(async () => {
  ({ server, base } = await startServer());
  browser = await chromium.launch(LAUNCH_OPTS);
});

test.after(async () => {
  await browser?.close();
  server?.close();
});

test('app boots with no console errors and an empty library', async () => {
  const { ctx, page, errors } = await openApp(browser, base);
  assert.deepEqual(errors, []);
  assert.deepEqual(await storedBooks(page), []);
  await ctx.close();
});

test('a book can be added, survives reload, and can be deleted for good', async () => {
  const { ctx, page, errors } = await openApp(browser, base);

  await addBook(page, 'Piranesi', 'Susanna Clarke');
  let books = await storedBooks(page);
  assert.equal(books.length, 1);
  assert.equal(books[0].title, 'Piranesi');
  assert.ok(books[0].updatedAt, 'new books carry updatedAt for the sync merge');

  await page.reload();
  await page.waitForFunction(() => typeof window.saveBook === 'function');
  assert.equal((await storedBooks(page)).length, 1, 'survives reload');

  // Delete, then confirm it stays deleted across a reload and leaves a tombstone.
  const id = books[0].id;
  await page.evaluate(i => deleteBook(i), id);
  assert.deepEqual(await storedBooks(page), []);

  const tombstones = await page.evaluate(() => JSON.parse(localStorage.getItem('trr_v1_deleted') || '{}'));
  assert.ok(tombstones[id], 'delete records a tombstone so sync cannot resurrect it');

  await page.reload();
  await page.waitForFunction(() => typeof window.saveBook === 'function');
  assert.deepEqual(await storedBooks(page), [], 'stays deleted');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('editing a book bumps updatedAt', async () => {
  const { ctx, page } = await openApp(browser, base);
  await addBook(page, 'Dune', 'Frank Herbert');
  const before = (await storedBooks(page))[0];

  await page.evaluate(async id => {
    openBookEdit(id, 'details'); beEdit('details');
    document.getElementById('beAuthor').value = 'F. Herbert';
    await new Promise(r => setTimeout(r, 20));
    document.getElementById('beDone').click();
  }, before.id);

  const after = (await storedBooks(page))[0];
  assert.equal(after.author, 'F. Herbert');
  assert.ok(after.updatedAt > before.updatedAt, 'edits must bump updatedAt or sync can revert them');
  await ctx.close();
});

test('editing a book deleted underneath you does not silently discard the edit', async () => {
  const { ctx, page } = await openApp(browser, base);
  await addBook(page, 'Ghost', 'Nobody');
  const id = (await storedBooks(page))[0].id;

  // Open the editor, then simulate the book vanishing in a sync pull.
  const result = await page.evaluate(i => {
    openBookEdit(i, 'details'); beEdit('details');
    books = books.filter(b => b.id !== i);   // what a pull used to do
    document.getElementById('beTitle').value = 'Edited Title';
    document.getElementById('beDone').click();
    return books.length;
  }, id);

  assert.equal(result, 0, 'no phantom entry is written back');
  const raw = await page.evaluate(() => localStorage.getItem('trr_v1_books'));
  assert.ok(!raw.includes('Edited Title'), 'the lost edit is reported, not silently dropped');
  await ctx.close();
});

test('a reading session credits the streak', async () => {
  const { ctx, page } = await openApp(browser, base);
  await addBook(page, 'Piranesi', 'Susanna Clarke');
  const id = (await storedBooks(page))[0].id;

  const streak = await page.evaluate(i => {
    openReadingSession(i);
    document.getElementById('sess-end-page').value = '42';
    saveReadingSession();
    return JSON.parse(localStorage.getItem('trr_v1_streak') || '{}');
  }, id);

  const today = await page.evaluate(() => localDateStr());
  assert.ok(streak[today], 'finishing a session must log the day, or the streak never moves');
  await ctx.close();
});

test('a storage failure surfaces to the user instead of diverging silently', async () => {
  const { ctx, page } = await openApp(browser, base);
  await page.evaluate(() => {
    localStorage.setItem = () => { throw new DOMException('QuotaExceededError'); };
  });
  const ok = await page.evaluate(() => save('trr_v1_books', [{ id: 'x' }]));
  assert.equal(ok, false, 'save() reports failure rather than throwing past its caller');
  await page.waitForSelector('.toast.err');
  await ctx.close();
});

// ── Lookup fallback ───────────────────────────────────────────────────────
// Neither catalogue is reachable from CI, so both are stubbed at the network
// layer. This drives the real lookupISBN() against those stubs.

const ALGORITHM_GB = {
  totalItems: 1,
  items: [{
    volumeInfo: {
      title: 'The Algorithm',
      subtitle: 'The Hypergrowth Formula that Transformed Tesla, Lululemon, General Motors and SpaceX',
      authors: ['Jon McNeill'],
      publishedDate: '2025-09-02',
      pageCount: 272,
      categories: ['Business & Economics / Leadership'],
      industryIdentifiers: [{ type: 'ISBN_13', identifier: '9798217177530' }],
      imageLinks: { thumbnail: 'http://books.google.com/books/content?id=X&img=1&zoom=1&edge=curl' }
    }
  }]
};

/**
 * Stub both catalogues, routing by path so the two OpenLibrary endpoints can
 * answer independently: /api/books is the ISBN lookup, /search.json backs both
 * title search and the cover-by-title fallback.
 */
async function stubCatalogues(page, { olBooks = {}, olSearch = { docs: [] }, gb = { totalItems: 0, items: [] } } = {}) {
  const calls = [];
  await page.route('**://openlibrary.org/**', route => {
    const isSearch = route.request().url().includes('/search.json');
    calls.push(isSearch ? 'ol-search' : 'ol-books');
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(isSearch ? olSearch : olBooks) });
  });
  await page.route('**://www.googleapis.com/books/**', route => {
    calls.push('google');
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(gb) });
  });
  // Cover image probes must not hang the test.
  await page.route('**://covers.openlibrary.org/**', route => route.fulfill({ status: 404, body: '' }));
  await page.route('**://books.google.com/**', route => route.fulfill({ status: 404, body: '' }));
  return calls;
}

const isbnLookup = async (page, isbn) => page.evaluate(async i => {
  showView('library');
  openAddModal();
  document.getElementById('isbnInput').value = i;
  await lookupISBN();
  return {
    title: document.getElementById('bTitle').value,
    author: document.getElementById('bAuthor').value,
    genre: document.getElementById('bGenre').value,
    pages: document.getElementById('progTotalPage').value,
    status: document.getElementById('isbnStatus').textContent
  };
}, isbn);

test('an ISBN missing from OpenLibrary falls through to Google Books', async () => {
  const { ctx, page, errors } = await openApp(browser, base);
  const calls = await stubCatalogues(page, { gb: ALGORITHM_GB });

  const r = await isbnLookup(page, '9798217177530');

  assert.match(r.title, /^The Algorithm/, 'the fallback filled the form');
  assert.equal(r.author, 'Jon McNeill');
  assert.equal(r.pages, '272');
  assert.equal(r.genre, 'Business', 'categories map to a genre');
  assert.match(r.status, /Google Books/, 'the user is told which catalogue answered');
  assert.ok(calls.includes('ol-books'), 'OpenLibrary is still tried first');
  assert.ok(calls.includes('google'));
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('OpenLibrary still wins when it has the book', async () => {
  const { ctx, page } = await openApp(browser, base);
  const calls = await stubCatalogues(page, {
    olBooks: { 'ISBN:9780441013593': { title: 'Dune', authors: [{ name: 'Frank Herbert' }], number_of_pages: 412, subjects: ['Science Fiction'] } },
    olSearch: { docs: [{ title: 'Dune', author_name: ['Frank Herbert'], cover_i: 123 }] },   // OpenLibrary also supplies the cover
    gb: ALGORITHM_GB
  });

  const r = await isbnLookup(page, '9780441013593');

  assert.equal(r.title, 'Dune');
  assert.equal(r.pages, '412');
  assert.equal(r.genre, 'Science Fiction', 'not Literary Fiction — specific genres win');
  assert.doesNotMatch(r.status, /Google Books/, 'the record came from OpenLibrary');
  assert.ok(!calls.includes('google'), 'Google Books is not consulted at all when OpenLibrary covers it');
  await ctx.close();
});

test('a miss in both catalogues reports it instead of half-filling the form', async () => {
  const { ctx, page } = await openApp(browser, base);
  await stubCatalogues(page, {});   // both catalogues empty

  const r = await isbnLookup(page, '9999999999999');

  assert.equal(r.title, '');
  assert.match(r.status, /Not in either catalogue/, 'a genuine miss still reads as a miss');
  await ctx.close();
});

test('a rate-limited Google Books reports the rate limit, not "not found"', async () => {
  // This is the bug that made the live failure undiagnosable: gbQuery returned
  // [] for a 429 exactly as it did for zero results, so a throttled lookup was
  // indistinguishable from a book no catalogue has.
  const { ctx, page } = await openApp(browser, base);
  await page.route('**://openlibrary.org/**', route =>
    route.fulfill({ status: 200, contentType: 'application/json', body: '{}' }));
  await page.route('**://www.googleapis.com/books/**', route =>
    route.fulfill({ status: 429, contentType: 'application/json', body: '{"error":{"code":429}}' }));
  await page.route('**://covers.openlibrary.org/**', route => route.fulfill({ status: 404, body: '' }));

  const r = await isbnLookup(page, '9798217177530');

  assert.match(r.status, /Lookup failed/, 'a failure is reported as a failure');
  assert.match(r.status, /Google Books HTTP 429/, 'and names the actual cause');
  assert.doesNotMatch(r.status, /Not in either catalogue/);
  await ctx.close();
});

// Claude is the last resort: only with a key, only after both catalogues miss.
async function stubClaudeRoute(page, text) {
  const reqs = [];
  await page.route('**://api.anthropic.com/**', route => {
    reqs.push(JSON.parse(route.request().postData()));
    route.fulfill({ status: 200, contentType: 'application/json',
      body: JSON.stringify({ content: [{ type: 'text', text }], stop_reason: 'end_turn' }) });
  });
  return reqs;
}

test('an ISBN neither catalogue has is found by Claude web search', async () => {
  const { ctx, page, errors } = await openApp(browser, base);
  await stubCatalogues(page, {});
  await page.evaluate(() => localStorage.setItem('trr_v1_api', 'sk-ant-test'));
  const reqs = await stubClaudeRoute(page, 'Here it is:\n```json\n{"found":true,"title":"Fruit Fly","authors":["Josh Silver"],"year":2025,"pages":384,"genre":"Mystery / Thriller","format":"hardcover"}\n```');

  const r = await isbnLookup(page, '9798892426367');

  assert.equal(r.title, 'Fruit Fly');
  assert.equal(r.author, 'Josh Silver');
  assert.equal(r.pages, '384');
  assert.equal(r.genre, 'Mystery / Thriller');
  assert.match(r.status, /found by Claude/, 'the user is told to check a web-found record');
  assert.equal(reqs.length, 1);
  assert.match(reqs[0].messages[0].content, /9798892426367/);
  assert.equal(reqs[0].tools[0].name, 'web_search');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('Claude not finding the ISBN reads as a miss; no key means no Claude call', async () => {
  const { ctx, page } = await openApp(browser, base);
  await stubCatalogues(page, {});
  const reqs = await stubClaudeRoute(page, '{"found":false}');

  let r = await isbnLookup(page, '9999999999999');
  assert.equal(reqs.length, 0, 'no key, no request');
  assert.match(r.status, /Not in either catalogue\./);

  await page.evaluate(() => localStorage.setItem('trr_v1_api', 'sk-ant-test'));
  r = await isbnLookup(page, '9999999999999');
  assert.equal(reqs.length, 1);
  assert.equal(r.title, '');
  assert.match(r.status, /Claude couldn’t find it/);
  await ctx.close();
});

test('Claude is not asked when Google Books has the book', async () => {
  const { ctx, page } = await openApp(browser, base);
  await stubCatalogues(page, { gb: ALGORITHM_GB });
  await page.evaluate(() => localStorage.setItem('trr_v1_api', 'sk-ant-test'));
  const reqs = await stubClaudeRoute(page, '{"found":false}');
  const r = await isbnLookup(page, '9798217177530');
  assert.match(r.title, /^The Algorithm/);
  assert.equal(reqs.length, 0);
  await ctx.close();
});

test('a 403 from Google Books is reported too', async () => {
  const { ctx, page } = await openApp(browser, base);
  await page.route('**://openlibrary.org/**', route =>
    route.fulfill({ status: 200, contentType: 'application/json', body: '{}' }));
  await page.route('**://www.googleapis.com/books/**', route =>
    route.fulfill({ status: 403, contentType: 'application/json', body: '{}' }));
  await page.route('**://covers.openlibrary.org/**', route => route.fulfill({ status: 404, body: '' }));

  const r = await isbnLookup(page, '9798217177530');
  assert.match(r.status, /Google Books HTTP 403/);
  await ctx.close();
});

test('both catalogues failing names both', async () => {
  const { ctx, page } = await openApp(browser, base);
  await page.route('**://openlibrary.org/**', route => route.fulfill({ status: 500, body: '' }));
  await page.route('**://www.googleapis.com/books/**', route => route.abort('failed'));
  await page.route('**://covers.openlibrary.org/**', route => route.fulfill({ status: 404, body: '' }));

  const r = await isbnLookup(page, '9798217177530');
  assert.match(r.status, /OpenLibrary HTTP 500/);
  assert.match(r.status, /Google Books network or CORS blocked/);
  await ctx.close();
});

test('the Google Books request carries a country so it is not 403d', async () => {
  // Google Books answers 403 in some regions when country is absent.
  const { ctx, page } = await openApp(browser, base);
  const urls = [];
  await page.route('**://openlibrary.org/**', route =>
    route.fulfill({ status: 200, contentType: 'application/json', body: '{}' }));
  await page.route('**://www.googleapis.com/books/**', route => {
    urls.push(route.request().url());
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(ALGORITHM_GB) });
  });
  await page.route('**://books.google.com/**', route => route.fulfill({ status: 404, body: '' }));

  await isbnLookup(page, '9798217177530');
  assert.ok(urls.length > 0);
  assert.ok(urls.every(u => u.includes('country=US')), 'every Google Books call sets country');
  await ctx.close();
});

test('a failed title search reports why instead of "no results"', async () => {
  const { ctx, page } = await openApp(browser, base);
  await page.route('**://openlibrary.org/**', route =>
    route.fulfill({ status: 200, contentType: 'application/json', body: '{"docs":[]}' }));
  await page.route('**://www.googleapis.com/books/**', route =>
    route.fulfill({ status: 429, contentType: 'application/json', body: '{}' }));

  const status = await page.evaluate(async () => {
    showView('library');
    openAddModal();
    document.getElementById('titleSearchInput').value = 'the algorithm mcneill';
    await searchByTitle();
    return document.getElementById('isbnStatus').textContent;
  });

  assert.match(status, /Search failed/);
  assert.match(status, /Google Books HTTP 429/);
  await ctx.close();
});

test('a saved Google Books key is sent with every lookup', async () => {
  // Unauthenticated quota is per IP and shared with everyone on the network,
  // which is what was producing constant 429s on mobile data.
  const { ctx, page } = await openApp(browser, base);
  const urls = [];
  await page.route('**://openlibrary.org/**', route =>
    route.fulfill({ status: 200, contentType: 'application/json', body: '{}' }));
  await page.route('**://www.googleapis.com/books/**', route => {
    urls.push(route.request().url());
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(ALGORITHM_GB) });
  });
  await page.route('**://books.google.com/**', route => route.fulfill({ status: 404, body: '' }));

  await page.evaluate(() => localStorage.setItem('trr_v1_gbkey', 'AIzaTESTKEY'));
  await isbnLookup(page, '9798217177530');

  assert.ok(urls.length > 0);
  assert.ok(urls.every(u => u.includes('key=AIzaTESTKEY')), 'the key rides along on every call');
  await ctx.close();
});

test('no key set means no key parameter, not an empty one', async () => {
  const { ctx, page } = await openApp(browser, base);
  const urls = [];
  await page.route('**://openlibrary.org/**', route =>
    route.fulfill({ status: 200, contentType: 'application/json', body: '{}' }));
  await page.route('**://www.googleapis.com/books/**', route => {
    urls.push(route.request().url());
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(ALGORITHM_GB) });
  });
  await page.route('**://books.google.com/**', route => route.fulfill({ status: 404, body: '' }));

  await isbnLookup(page, '9798217177530');
  assert.ok(urls.every(u => !u.includes('key=')), 'an empty key= would be rejected by the API');
  await ctx.close();
});

test('a 429 with no key points at the fix; with a key it does not', async () => {
  const stub429 = async page => {
    await page.route('**://openlibrary.org/**', route =>
      route.fulfill({ status: 200, contentType: 'application/json', body: '{}' }));
    await page.route('**://www.googleapis.com/books/**', route =>
      route.fulfill({ status: 429, contentType: 'application/json', body: '{}' }));
    await page.route('**://covers.openlibrary.org/**', route => route.fulfill({ status: 404, body: '' }));
    await page.route('**://m.media-amazon.com/**', route => route.fulfill({ status: 404, body: '' }));
  };

  const a = await openApp(browser, base);
  await stub429(a.page);
  const noKey = await isbnLookup(a.page, '9780593717202');
  assert.match(noKey.status, /Google Books HTTP 429/);
  assert.match(noKey.status, /Google Books API key in Settings/, 'a fixable failure says how to fix it');
  await a.ctx.close();

  const b = await openApp(browser, base);
  await stub429(b.page);
  await b.page.evaluate(() => localStorage.setItem('trr_v1_gbkey', 'AIzaTESTKEY'));
  const withKey = await isbnLookup(b.page, '9780593717202');
  assert.match(withKey.status, /Google Books HTTP 429/);
  assert.doesNotMatch(withKey.status, /key in Settings/, 'no point suggesting a key that is already set');
  await b.ctx.close();
});

test('a failed lookup still finds a cover from the ISBN alone', async () => {
  // The manual-entry path shouldn't mean typing everything AND hunting for art.
  const { ctx, page } = await openApp(browser, base);
  await page.route('**://openlibrary.org/**', route =>
    route.fulfill({ status: 200, contentType: 'application/json', body: '{}' }));
  await page.route('**://www.googleapis.com/books/**', route =>
    route.fulfill({ status: 429, contentType: 'application/json', body: '{}' }));
  await page.route('**://covers.openlibrary.org/**', route => route.fulfill({ status: 404, body: '' }));
  // A real 200x300 PNG so the width check passes.
  await page.route('**://m.media-amazon.com/**', route => route.fulfill({
    status: 200, contentType: 'image/svg+xml',
    body: '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="300"><rect width="200" height="300"/></svg>'
  }));

  const r = await isbnLookup(page, '9780593717202');
  const cover = await page.evaluate(() => {
    const img = document.getElementById('coverPreviewImg');
    return { shown: img.style.display !== 'none', src: img.src };
  });

  assert.match(r.status, /found a cover, though/);
  assert.ok(cover.shown, 'the cover preview is populated');
  assert.match(cover.src, /0593717201/, 'keyed on the ISBN-10 derived from the ISBN-13');
  await ctx.close();
});

test('a failing OpenLibrary does not stop the Google Books fallback', async () => {
  const { ctx, page } = await openApp(browser, base);
  await page.route('**://openlibrary.org/**', route => route.abort('failed'));
  await page.route('**://www.googleapis.com/books/**', route =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(ALGORITHM_GB) }));
  await page.route('**://covers.openlibrary.org/**', route => route.fulfill({ status: 404, body: '' }));
  await page.route('**://books.google.com/**', route => route.fulfill({ status: 404, body: '' }));

  const r = await isbnLookup(page, '9798217177530');
  assert.match(r.title, /^The Algorithm/, 'a network error is a miss, not a dead end');
  await ctx.close();
});

test('title search falls back to Google Books and renders the results', async () => {
  // The result list was rewritten to a shared record shape; this drives the
  // real render rather than the data layer alone.
  const { ctx, page, errors } = await openApp(browser, base);
  await stubCatalogues(page, { olSearch: { docs: [] }, gb: ALGORITHM_GB });

  const rendered = await page.evaluate(async () => {
    showView('library');
    openAddModal();
    document.getElementById('titleSearchInput').value = 'the algorithm mcneill';
    await searchByTitle();
    const wrap = document.getElementById('titleSearchResults');
    return { visible: wrap.style.display, rows: wrap.querySelectorAll('[onclick^="selectTitleResult"]').length, text: wrap.textContent };
  });

  assert.equal(rendered.visible, 'block');
  assert.equal(rendered.rows, 1);
  assert.match(rendered.text, /The Algorithm/);
  assert.match(rendered.text, /Jon McNeill/);
  assert.match(rendered.text, /2025/, 'the year comes through the normalised shape');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('picking a search result fills the form', async () => {
  const { ctx, page, errors } = await openApp(browser, base);
  await stubCatalogues(page, { olSearch: { docs: [] }, gb: ALGORITHM_GB });

  const filled = await page.evaluate(async () => {
    showView('library');
    openAddModal();
    document.getElementById('titleSearchInput').value = 'the algorithm';
    await searchByTitle();
    await selectTitleResult(0);
    return {
      title: document.getElementById('bTitle').value,
      author: document.getElementById('bAuthor').value,
      pages: document.getElementById('progTotalPage').value,
      isbn: document.getElementById('isbnInput').value
    };
  });

  assert.match(filled.title, /^The Algorithm/);
  assert.equal(filled.author, 'Jon McNeill');
  assert.equal(filled.pages, '272');
  assert.equal(filled.isbn, '9798217177530');
  assert.deepEqual(errors, []);
  await ctx.close();
});

// ── Entry deletes under sync ─────────────────────────────────────────────
// Stub the Gist as already holding the entry (it was pushed earlier), delete
// it in the real UI, run the real push, and read what was written.

const GIST = 'reading-room-library.json';
async function withGist(page, remotePayload) {
  const pushed = [];
  await page.route('**://api.github.com/gists/**', async route => {
    const req = route.request();
    if (req.method() === 'PATCH') {
      pushed.push(JSON.parse(JSON.parse(req.postData()).files[GIST].content));
      return route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
    }
    route.fulfill({ status: 200, contentType: 'application/json',
      body: JSON.stringify({ files: { [GIST]: { content: JSON.stringify(remotePayload) } } }) });
  });
  await page.evaluate(() => {
    localStorage.setItem('trr_v1_gist_token', 'test-token');
    localStorage.setItem('trr_v1_gist_id', 'test-gist');
  });
  return pushed;
}

const seed = (page, { journal = [], prog = [] } = {}) => page.evaluate(([j, p]) => {
  books = [{ id: 'b1', title: 'Dune', author: 'Frank Herbert', status: 'reading', addedAt: 1, updatedAt: 1 }];
  journalDB = { b1: j }; progressDB = { b1: p };
  save('trr_v1_books', books); save('trr_v1_journal', journalDB); save('trr_v1_prog', progressDB);
}, [journal, prog]);

test('a deleted journal entry is not pushed back from the gist', async () => {
  const { ctx, page, errors } = await openApp(browser, base);
  const entry = { date: '2026-10-01', time: '9:00 PM', text: 'delete me', at: 1000 };
  await seed(page, { journal: [entry] });
  const pushed = await withGist(page, { v: 2, books: [{ id: 'b1', title: 'Dune', updatedAt: 1, addedAt: 1 }],
                                        journal: { b1: [entry] } });

  await page.evaluate(async () => {
    openBookEdit('b1', 'notes');
    document.querySelector('#journalEntries .journal-entry-del').click();
    await gistPush();
  });

  assert.equal(pushed.length, 1);
  assert.deepEqual(pushed[0].journal.b1, [], 'the gist copy did not resurrect it');
  assert.deepEqual(await page.evaluate(() => journalDB.b1), [], 'and it stays gone locally');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('a deleted progress entry is not pushed back from the gist', async () => {
  const { ctx, page } = await openApp(browser, base);
  const entry = { date: '2026-10-01', type: 'pages', cur: 120, total: 300, note: '', at: 1000 };
  await seed(page, { prog: [entry] });
  const pushed = await withGist(page, { v: 2, books: [{ id: 'b1', title: 'Dune', updatedAt: 1, addedAt: 1 }],
                                        prog: { b1: [entry] } });

  await page.evaluate(async () => {
    openBookEdit('b1', 'progress');
    document.querySelector('.be-sess').click();
    document.querySelector('.be-form .be-del').click();
    await gistPush();
  });

  assert.deepEqual(pushed[0].prog.b1, []);
  await ctx.close();
});

test('undoing a quick log sticks even after the push already went out', async () => {
  // The undo window is 5s and the push fires at 2.5s, so undoing in the second
  // half meant the gist already had the entry.
  const { ctx, page } = await openApp(browser, base);
  await seed(page);
  const pushed = await withGist(page, { v: 2, books: [{ id: 'b1', title: 'Dune', updatedAt: 1, addedAt: 1 }] });

  const logged = await page.evaluate(async () => {
    showView('log');
    logQuick('b1', 'Listened today');
    await gistPush();                     // the push lands before the undo
    return JSON.parse(JSON.stringify(progressDB.b1));
  });
  assert.ok(logged.length > 0, 'the quick log wrote a progress entry');

  // Make the stub hold what was just pushed, as the real gist would.
  await page.unroute('**://api.github.com/gists/**');
  const pushed2 = await withGist(page, pushed[0]);

  await page.evaluate(async () => {
    document.querySelector('.toast button').click();   // tap Undo
    await gistPush();
  });

  assert.deepEqual(pushed2[0].prog.b1 || [], [], 'the undone entry was not merged back in');
  await ctx.close();
});

test('undoing a quick log removes the streak day it added, even after the push', async () => {
  const { ctx, page } = await openApp(browser, base);
  await seed(page);
  const pushed = await withGist(page, { v: 2, books: [{ id: 'b1', title: 'Dune', updatedAt: 1, addedAt: 1 }] });

  const today = await page.evaluate(async () => {
    showView('log'); logQuick('b1', 'Listened today'); await gistPush(); return localDateStr();
  });
  assert.ok(pushed[0].streak[today] > 0, 'the day went out with the push');

  await page.unroute('**://api.github.com/gists/**');
  const pushed2 = await withGist(page, pushed[0]);   // the gist now holds that day
  await page.evaluate(async () => { document.querySelector('.toast button').click(); await gistPush(); });

  assert.equal(pushed2[0].streak[today], undefined, 'the undone day did not come back from the gist');
  assert.equal(await page.evaluate(d => d in streakDB, today), false);
  await ctx.close();
});

test('undo leaves a day that already had reading on it', async () => {
  const { ctx, page } = await openApp(browser, base);
  await seed(page);
  const kept = await page.evaluate(() => {
    const today = localDateStr();
    logDay(today);                                   // read earlier today
    showView('log'); logQuick('b1', 'Listened today');
    document.querySelector('.toast button').click(); // undo the second log
    return today in streakDB;
  });
  assert.equal(kept, true, 'undo only removes days the action itself added');
  await ctx.close();
});

test('undo does not delete a day that a sync merged in during the undo window', async () => {
  // The old undo restored a full snapshot, wiping anything that arrived meanwhile.
  const { ctx, page } = await openApp(browser, base);
  await seed(page);
  const survived = await page.evaluate(() => {
    showView('log'); logQuick('b1', 'Listened today');
    streakDB['2026-01-15'] = 1;                      // a pull brings in another device's day
    document.querySelector('.toast button').click();
    return '2026-01-15' in streakDB;
  });
  assert.equal(survived, true);
  await ctx.close();
});

test('a delete removes the entry that was on screen even if a sync re-sorted the list', async () => {
  const { ctx, page } = await openApp(browser, base);
  const a = { date: '2026-09-01', time: '8:00 AM', text: 'older', at: 1000 };
  const b = { date: '2026-10-01', time: '8:00 AM', text: 'newer', at: 2000 };
  await seed(page, { journal: [a, b] });

  const left = await page.evaluate(() => {
    openBookEdit('b1', 'notes');         // renders newest first
    journalDB.b1.reverse();              // a pull reorders the live array underneath
    document.querySelector('#journalEntries .journal-entry-del').click(); // the user taps ✕ on "newer"
    return journalDB.b1.map(e => e.text);
  });

  assert.deepEqual(left, ['older'], 'the entry the user saw is the one removed');
  await ctx.close();
});

// ── Highlights ───────────────────────────────────────────────────────────
// The whole capture flow: open a book, pick a photo, drag across the passage,
// read it (Claude stubbed), confirm, save — then check the entry lands in the
// journal and shows up everywhere entries do.

async function openCapture(page) {
  await page.evaluate(() => {
    books = [{ id: 'b1', title: 'A Tale of Two Cities', author: 'Charles Dickens', status: 'reading', addedAt: 1, updatedAt: 1 }];
    journalDB = {}; save('trr_v1_books', books); save('trr_v1_journal', journalDB);
    openBookEdit('b1', 'notes');
    document.getElementById('hlOpenBtn').click();
  });
  assert.equal(await page.isVisible('#hlModal'), true);
}

async function choosePhoto(page) {
  // Any real PNG will do — a screenshot is one we can make on the spot.
  const png = await page.screenshot({ type: 'png' });
  await page.setInputFiles('#hlFile', { name: 'page.png', mimeType: 'image/png', buffer: png });
  await page.waitForFunction(() => document.getElementById('hlMark').style.display === 'block');
}

async function dragBox(page, fx0, fy0, fx1, fy1) {
  const b = await page.locator('#hlStage').boundingBox();
  await page.mouse.move(b.x + b.width * fx0, b.y + b.height * fy0);
  await page.mouse.down();
  await page.mouse.move(b.x + b.width * fx1, b.y + b.height * fy1, { steps: 6 });
  await page.mouse.up();
}

// Claude is stubbed inside the page rather than with page.route. The request is
// cross-origin with custom headers, so Chromium sends a CORS preflight first,
// and that preflight goes to the network instead of through page.route — the
// call fails before the stub ever sees it. Replacing fetch for this one URL
// still exercises everything the app controls: the request it builds and how
// it handles the reply. And it keeps the test off the real network.
async function stubClaude(page, reply) {
  const calls = [];
  await page.exposeFunction('__claudeCall', body => { calls.push(JSON.parse(body)); });
  await page.evaluate(reply => {
    const real = window.fetch;
    window.fetch = async (url, opts) => {
      if (!String(url).startsWith('https://api.anthropic.com/v1/messages')) return real(url, opts);
      await window.__claudeCall(opts.body);
      const json = typeof reply === 'number'
        ? { error: { message: 'Overloaded' } }
        : { content: [{ type: 'text', text: reply }] };
      return new Response(JSON.stringify(json),
        { status: typeof reply === 'number' ? reply : 200, headers: { 'Content-Type': 'application/json' } });
    };
  }, reply);
  return calls;
}

const sentSize = (page, b64) => page.evaluate(async d => {
  const i = new Image(); i.src = 'data:image/jpeg;base64,' + d; await i.decode();
  return { w: i.naturalWidth, h: i.naturalHeight };
}, b64);

test('a highlight goes from a photo to a journal entry', async () => {
  const { ctx, page, errors } = await openApp(browser, base);
  await page.evaluate(() => localStorage.setItem('trr_v1_api', 'sk-ant-test'));
  const calls = await stubClaude(page, 'It was the best of times, it was the worst of times.');

  await openCapture(page);
  await choosePhoto(page);
  await dragBox(page, .1, .1, .6, .3);
  assert.equal(await page.textContent('#hlRead'), 'Read passage →', 'a drawn box reads just that');

  await page.click('#hlRead');
  await page.waitForFunction(() => document.getElementById('hlText').value.length > 0);
  assert.equal(await page.isDisabled('#hlText'), false, 'editable once read, to fix misreads');
  await page.fill('#hlPage', '1');
  await page.fill('#hlNote', 'the opening');
  await page.click('#hlSave');

  const j = await page.evaluate(() => JSON.parse(localStorage.getItem('trr_v1_journal')).b1);
  assert.equal(j.length, 1);
  assert.deepEqual({ type: j[0].type, text: j[0].text, page: j[0].page, note: j[0].note },
    { type: 'highlight', text: 'It was the best of times, it was the worst of times.', page: '1', note: 'the opening' });
  assert.ok(j[0].at > 1, 'stamped as new, so it beats any older tombstone');

  const msg = calls[0];
  assert.equal(calls.length, 1);
  assert.equal(msg.model, await page.evaluate(() => CLAUDE_MODEL));
  assert.equal(msg.messages[0].content[0].type, 'image');
  assert.equal(msg.messages[0].content[0].source.media_type, 'image/jpeg');
  assert.match(msg.messages[0].content[1].text, /Transcribe the text exactly/);

  assert.equal(await page.isVisible('#hlModal'), false, 'the capture screen closes');
  assert.match(await page.textContent('#journalEntries'), /best of times/, 'and the book shows it straight away');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('only the marked passage is sent, not the whole photo', async () => {
  const { ctx, page } = await openApp(browser, base);
  await page.evaluate(() => localStorage.setItem('trr_v1_api', 'sk-ant-test'));
  const calls = await stubClaude(page, 'x');
  await openCapture(page);
  await choosePhoto(page);
  const src = await page.evaluate(() => ({ w: _hl.bitmap.width, h: _hl.bitmap.height }));
  await dragBox(page, .1, .1, .6, .3);           // half the width, a fifth of the height
  await page.click('#hlRead');
  await page.waitForFunction(() => document.getElementById('hlText').value.length > 0);

  const sent = await sentSize(page, calls[0].messages[0].content[0].source.data);
  assert.ok(Math.abs(sent.w / src.w - 0.5) < 0.03, `width ~50% of the photo, got ${sent.w}/${src.w}`);
  assert.ok(Math.abs(sent.h / src.h - 0.2) < 0.03, `height ~20% of the photo, got ${sent.h}/${src.h}`);
  await ctx.close();
});

test('a tap instead of a drag reads the whole photo', async () => {
  const { ctx, page } = await openApp(browser, base);
  await page.evaluate(() => localStorage.setItem('trr_v1_api', 'sk-ant-test'));
  const calls = await stubClaude(page, 'x');
  await openCapture(page);
  await choosePhoto(page);
  const src = await page.evaluate(() => ({ w: _hl.bitmap.width, h: _hl.bitmap.height }));
  await dragBox(page, .5, .5, .505, .505);       // a sliver is not a selection
  assert.equal(await page.textContent('#hlRead'), 'Read whole photo →');
  await page.click('#hlRead');
  await page.waitForFunction(() => document.getElementById('hlText').value.length > 0);

  const sent = await sentSize(page, calls[0].messages[0].content[0].source.data);
  assert.deepEqual(sent, src, 'the full photo, under the 1600px cap here');
  await ctx.close();
});

test('without an API key it still works — type the passage beside the photo', async () => {
  const { ctx, page } = await openApp(browser, base);
  const calls = await stubClaude(page, 'should not be called');
  await openCapture(page);
  await choosePhoto(page);
  await page.click('#hlRead');

  assert.equal(calls.length, 0, 'no request without a key');
  assert.match(await page.textContent('#hlStatus'), /Type the passage.*Settings/);
  assert.equal(await page.isVisible('#hlCrop'), true, 'the marked photo stays up for reference');
  await page.fill('#hlText', 'Typed by hand.');
  await page.click('#hlSave');
  const j = await page.evaluate(() => journalDB.b1);
  assert.equal(j[0].text, 'Typed by hand.');
  assert.equal(j[0].type, 'highlight');
  await ctx.close();
});

test('a failed read explains itself and falls back to typing', async () => {
  const { ctx, page } = await openApp(browser, base);
  await page.evaluate(() => localStorage.setItem('trr_v1_api', 'sk-ant-test'));
  await stubClaude(page, 529);
  await openCapture(page);
  await choosePhoto(page);
  await page.click('#hlRead');
  await page.waitForFunction(() => /Couldn't read it/.test(document.getElementById('hlStatus').textContent));
  assert.match(await page.textContent('#hlStatus'), /Overloaded/, 'names the actual cause');
  assert.equal(await page.isDisabled('#hlText'), false);
  await ctx.close();
});

test('an empty passage is not saved', async () => {
  const { ctx, page } = await openApp(browser, base);
  await openCapture(page);
  await choosePhoto(page);
  await page.click('#hlRead');
  await page.click('#hlSave');
  assert.equal(await page.isVisible('#hlModal'), true, 'stays open');
  assert.deepEqual(await page.evaluate(() => journalDB.b1 || []), []);
  await ctx.close();
});

test('a highlight shows in the book, the library panel, the Journal tab and Keepsake', async () => {
  const { ctx, page } = await openApp(browser, base);
  await page.evaluate(() => {
    books = [{ id: 'b1', title: 'A Tale of Two Cities', author: 'Charles Dickens', status: 'reading', addedAt: 1, updatedAt: 1 }];
    journalDB = {}; save('trr_v1_books', books); save('trr_v1_journal', journalDB);
    renderLibrary();
  });
  // Save through the real capture flow (no key: typed by hand) so the library
  // cards have to pick it up from the redraw, not from a fresh render.
  await page.evaluate(() => { openBookEdit('b1', 'notes'); document.getElementById('hlOpenBtn').click(); });
  await choosePhoto(page);
  await page.click('#hlRead');
  await page.fill('#hlText', 'Recalled to life.');
  await page.fill('#hlPage', '14');
  await page.click('#hlSave');

  const where = await page.evaluate(() => {
    const has = sel => { const el = document.querySelector(sel); return !!el && /Recalled to life/.test(el.innerHTML) && /hl-quote/.test(el.innerHTML); };
    const modal = has('#journalEntries'); closeBookEdit();
    showView('library'); const panel = has('#booksGrid');
    showView('journal'); renderJournalView(); const tab = has('#view-journal');
    renderKeepsake();
    const ks = document.getElementById('ksContent').innerHTML;
    return { modal, panel, tab, keepsake: /✦ Highlights/.test(ks) && /Recalled to life/.test(ks) && /p\. 14/.test(ks) };
  });
  assert.deepEqual(where, { modal: true, panel: true, tab: true, keepsake: true });
  await ctx.close();
});

test('a passage that looks like HTML is shown as text, not run', async () => {
  const { ctx, page } = await openApp(browser, base);
  await page.evaluate(() => localStorage.setItem('trr_v1_api', 'sk-ant-test'));
  await stubClaude(page, '<img src=x onerror="window.__pwned=1">');
  await openCapture(page);
  await choosePhoto(page);
  await page.click('#hlRead');
  await page.waitForFunction(() => document.getElementById('hlText').value.length > 0);
  await page.click('#hlSave');
  await page.evaluate(() => renderKeepsake());

  assert.equal(await page.evaluate(() => window.__pwned), undefined);
  assert.equal(await page.locator('#journalEntries img, #ksContent .ks-q img').count(), 0);
  await ctx.close();
});

test('deleting a highlight sticks under sync', async () => {
  const { ctx, page } = await openApp(browser, base);
  const hl = { date: '2026-10-06', time: '9:00 PM', type: 'highlight', text: 'Recalled to life.', at: 1000 };
  await seed(page, { journal: [hl] });
  const pushed = await withGist(page, { v: 2, books: [{ id: 'b1', title: 'Dune', updatedAt: 1, addedAt: 1 }], journal: { b1: [hl] } });
  await page.evaluate(async () => { openBookEdit('b1', 'notes'); document.querySelector('.journal-entry-del').click(); await gistPush(); });
  assert.deepEqual(pushed[0].journal.b1, []);
  await ctx.close();
});

test('Escape closes the capture screen without saving', async () => {
  const { ctx, page } = await openApp(browser, base);
  await openCapture(page);
  await page.keyboard.press('Escape');
  assert.equal(await page.isVisible('#hlModal'), false);
  assert.equal(await page.isVisible('#bookEdit'), true, 'the book stays open underneath');
  await ctx.close();
});

// ── The floating + ───────────────────────────────────────────────────────

const seedShelf = (page, list) => page.evaluate(l => {
  books = l.map((b, i) => ({ author: 'A', addedAt: i + 1, updatedAt: 1, ...b }));
  save('trr_v1_books', books); renderLibrary();
}, list);

// ── The camera (the floating ＋) ─────────────────────────────────────────
// Headless Chromium has no camera and no BarcodeDetector, so stand both in:
// a canvas stream as the camera, and a detector that reports whatever the
// test puts in window.__detected.
async function fakeCamera(page, { deny = false } = {}) {
  await page.evaluate(deny => {
    window.__detected = null;
    navigator.mediaDevices.getUserMedia = async () => {
      if (deny) throw new DOMException('denied', 'NotAllowedError');
      const cv = document.createElement('canvas'); cv.width = 640; cv.height = 480;
      const g = cv.getContext('2d');
      const draw = () => { g.fillStyle = '#fff'; g.fillRect(0, 0, 640, 480); g.fillStyle = '#000'; g.font = '36px serif'; g.fillText('A page of text ' + Date.now() % 10, 40, 200); };
      draw(); setInterval(draw, 100);
      const stream = cv.captureStream(10);
      window.__camStream = stream;
      return stream;
    };
    window.BarcodeDetector = class { constructor(o) { window.__formats = o.formats; }
      async detect() { return window.__detected ? [{ rawValue: window.__detected }] : []; } };
  }, deny);
}
const cameraLive = page => page.waitForFunction(() => !document.getElementById('lensShutter').disabled);

test('＋ opens the camera straight away, with the manual options underneath', async () => {
  const { ctx, page, errors } = await openApp(browser, base);
  await fakeCamera(page);
  await page.click('#fab');
  assert.equal(await page.isVisible('#lens'), true);
  await cameraLive(page);
  assert.match(await page.textContent('#lensStatus'), /page, then Capture/);
  assert.deepEqual(await page.$$eval('.lens-manual button span', els => els.map(e => e.textContent)),
                   ['Type a passage', 'Add a word', 'From gallery', 'Find a book']);
  assert.equal(await page.evaluate(() => window.__formats), undefined, 'not looking for barcodes');
  await page.click('#lensModeScan');
  assert.equal(await page.isVisible('#lensShutter'), false);
  assert.deepEqual(await page.evaluate(() => window.__formats), ['ean_13', 'ean_8', 'upc_a', 'upc_e']);
  await page.keyboard.press('Escape');
  assert.equal(await page.isVisible('#lens'), false);
  assert.deepEqual(await page.evaluate(() => window.__camStream.getTracks().map(t => t.readyState)), ['ended'],
                   'the camera is released');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('a book barcode in view starts adding that book', async () => {
  const { ctx, page } = await openApp(browser, base);
  await stubCatalogues(page);
  await fakeCamera(page);
  await page.click('#fab');
  await cameraLive(page);
  await page.click('#lensModeScan');
  await page.evaluate(() => { window.__detected = '9780593328354'; });
  await page.waitForFunction(() => document.getElementById('bookModal').style.display === 'flex');
  assert.equal(await page.isVisible('#lens'), false);
  assert.equal(await page.inputValue('#isbnInput'), '9780593328354');
  assert.deepEqual(await page.evaluate(() => window.__camStream.getTracks().map(t => t.readyState)), ['ended']);
  await ctx.close();
});

test('a barcode that is not a book’s is ignored', async () => {
  const { ctx, page } = await openApp(browser, base);
  await fakeCamera(page);
  await page.click('#fab');
  await cameraLive(page);
  await page.click('#lensModeScan');
  await page.evaluate(() => { window.__detected = '012345678905'; }); // a grocery UPC
  await page.waitForFunction(() => /isn’t a book’s/.test(document.getElementById('lensStatus').textContent));
  assert.equal(await page.isVisible('#lens'), true, 'still the camera');
  assert.equal(await page.isVisible('#bookModal'), false);
  await ctx.close();
});

test('Capture page goes to marking the passage, for the one book being read', async () => {
  const { ctx, page, errors } = await openApp(browser, base);
  await seedShelf(page, [{ id: 'r1', title: 'Piranesi', author: 'Susanna Clarke', status: 'reading' },
                         { id: 'd1', title: 'Middlemarch', status: 'read' }]);
  await fakeCamera(page);
  await page.click('#fab');
  await cameraLive(page);
  await page.click('#lensShutter');
  await page.waitForFunction(() => document.getElementById('hlMark').style.display === 'block');
  assert.equal(await page.isVisible('#lens'), false);
  assert.match(await page.textContent('#hlBook'), /Piranesi · Susanna Clarke/, 'the book being read is chosen for you');
  await page.click('#hlRead');
  assert.equal(await page.isVisible('#hlBooks'), true, 'and can be changed');
  assert.equal(await page.textContent('#hlBooks .hl-bookchip.on'), 'Piranesi');
  await page.fill('#hlText', 'There is no knowledge that is not valuable.');
  await page.click('#hlSave');
  assert.equal((await page.evaluate(() => journalDB.r1))[0].type, 'highlight');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('a barcode in view never interrupts photographing a page', async () => {
  const { ctx, page } = await openApp(browser, base);
  await fakeCamera(page);
  await page.click('#fab');
  await cameraLive(page);
  await page.click('#lensModeScan');
  await page.click('#lensModePage');
  await page.evaluate(() => { window.__detected = '9780593328354'; });
  await page.waitForTimeout(900);
  assert.equal(await page.isVisible('#lens'), true);
  assert.equal(await page.isVisible('#bookModal'), false);
  await page.click('#lensShutter');
  await page.waitForFunction(() => document.getElementById('hlMark').style.display === 'block');
  await ctx.close();
});

test('Retake goes straight back to the camera and keeps the chosen book', async () => {
  const { ctx, page, errors } = await openApp(browser, base);
  await seedShelf(page, [{ id: 'r1', title: 'Piranesi', status: 'reading' }, { id: 'r2', title: 'Dune', status: 'reading' }]);
  await fakeCamera(page);
  const shoot = async () => { await cameraLive(page); await page.click('#lensShutter');
    await page.waitForFunction(() => document.getElementById('hlMark').style.display === 'block' && !_lens); };
  await page.click('#fab');
  await shoot();
  await page.click('#hlRead');
  await page.click('#hlBooks .hl-bookchip:text-is("Dune")');
  await page.click('#hlBack');
  await page.click('#hlRetake');
  assert.equal(await page.isVisible('#lens'), true, 'one tap, no menu');
  assert.equal(await page.isVisible('#hlModal'), false);
  await shoot();
  assert.equal(await page.evaluate(() => _hl.bookId), 'r2');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('a capture waits for focus, and a blurry photo loses to the frame on screen', async () => {
  const { ctx, page } = await openApp(browser, base);
  await fakeCamera(page);
  await page.evaluate(() => {
    window.ImageCapture = class { async takePhoto() {
      window.__tookAt = performance.now() - _lens.startedAt;
      const cv = document.createElement('canvas'); cv.width = 1280; cv.height = 960;
      cv.getContext('2d').fillStyle = '#999'; cv.getContext('2d').fillRect(0, 0, 1280, 960);
      if (window.__crisp) { const g = cv.getContext('2d'); g.fillStyle = '#000'; for (let i = 0; i < 1280; i += 8) g.fillRect(i, 0, 4, 960); }
      return new Promise(r => cv.toBlob(r, 'image/jpeg')); } };
  });
  const shoot = async () => { await cameraLive(page); await page.click('#lensShutter');
    await page.waitForFunction(() => document.getElementById('hlMark').style.display === 'block' && !_lens);
    return page.evaluate(() => _hl.bitmap.width); };
  await page.click('#fab');
  assert.equal(await shoot(), 640, 'the frame on screen, not the blurry photo');
  assert.ok(await page.evaluate(() => window.__tookAt >= 700), 'not before the camera has warmed up');
  await page.evaluate(() => { window.__crisp = true; });
  await page.click('#hlRetake');
  assert.equal(await shoot(), 1280, 'a crisp photo is used at full size');
  await ctx.close();
});

test('picking words from a capture asks for the book first, too', async () => {
  const { ctx, page } = await openApp(browser, base);
  await seedShelf(page, [{ id: 'r1', title: 'Piranesi', status: 'reading' }, { id: 'r2', title: 'Dune', status: 'reading' }]);
  await fakeCamera(page);
  await page.click('#fab');
  await cameraLive(page);
  await page.click('#lensShutter');
  await page.waitForFunction(() => document.getElementById('hlMark').style.display === 'block');
  await page.click('#hlRead');
  await page.fill('#hlText', 'The beauty of the House is immeasurable.');
  await page.click('#hlChoiceHl');      // highlight off
  await page.click('#hlChoiceWords');   // words on
  assert.match(await page.textContent('#hlSave'), /Pick words/);
  await page.click('#hlSave');
  assert.equal(await page.isVisible('#wordPick'), false, 'no word picker without a book');
  assert.ok(await page.evaluate(() => document.getElementById('hlBooks').classList.contains('hl-need')));
  await page.click('#hlBooks .hl-bookchip:text-is("Piranesi")');
  await page.click('#hlSave');
  assert.equal(await page.isVisible('#wordPick'), true);
  await page.click('#wordPickText .wp-word:text-is("immeasurable")');
  assert.equal(await page.inputValue('#vocabBook'), 'r1', 'the word arrives with its book');
  await ctx.close();
});

test('reading two books: choose which before the highlight saves', async () => {
  const { ctx, page } = await openApp(browser, base);
  await seedShelf(page, [{ id: 'r1', title: 'Piranesi', status: 'reading' }, { id: 'r2', title: 'Dune', status: 'reading' },
                         { id: 'd1', title: 'Middlemarch', status: 'read' }, { id: 'w1', title: 'Wanted', status: 'wishlist' }]);
  await fakeCamera(page);
  await page.click('#fab');
  await cameraLive(page);
  await page.click('#lensShutter');
  await page.waitForFunction(() => document.getElementById('hlMark').style.display === 'block');
  await page.click('#hlRead');
  assert.deepEqual(await page.$$eval('#hlBooks .hl-bookchip', els => els.map(e => e.textContent)), ['Piranesi', 'Dune']);
  assert.deepEqual(await page.$$eval('#hlBooks select option', els => els.map(e => e.textContent)),
                   ['Another book…', 'Middlemarch'], 'the rest in a menu — never the wishlist');
  const order = await page.evaluate(() => ['hlText', 'hlPage', 'hlBooks', 'hlChoose'].map(id => document.getElementById(id))
    .every((el, i, a) => i === 0 || (a[i - 1].compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING)));
  assert.ok(order, 'the book sits with the passage and page, above the choices');
  assert.equal(await page.textContent('#hlBooks .hl-books-label'), 'Book');
  await page.fill('#hlText', 'Fear is the mind-killer.');
  await page.click('#hlSave');
  assert.equal(await page.isVisible('#hlModal'), true, 'not saved without a book');
  assert.ok(await page.evaluate(() => document.getElementById('hlBooks').classList.contains('hl-need')), 'and the book picker is marked');
  assert.deepEqual(await page.evaluate(() => Object.keys(journalDB)), []);
  await page.click('#hlBooks .hl-bookchip:text-is("Dune")');
  assert.ok(!(await page.evaluate(() => document.getElementById('hlBooks').classList.contains('hl-need'))));
  await page.click('#hlSave');
  assert.equal((await page.evaluate(() => journalDB.r2))[0].text, 'Fear is the mind-killer.');
  await ctx.close();
});

test('without camera access the manual options still work', async () => {
  const { ctx, page } = await openApp(browser, base);
  await seedShelf(page, [{ id: 'r1', title: 'Piranesi', status: 'reading' }]);
  await fakeCamera(page, { deny: true });
  await page.click('#fab');
  await page.waitForFunction(() => /Camera access is off/.test(document.getElementById('lensStatus').textContent));
  assert.equal(await page.isDisabled('#lensShutter'), true);

  await page.click('#lensWord');
  assert.equal(await page.isVisible('#lens'), false);
  assert.equal(await page.isVisible('#vocabModal'), true);
  assert.equal(await page.inputValue('#vocabBook'), 'r1');
  await page.click('#vocabCancelBtn');

  await page.click('#fab');
  await page.click('#lensType');
  assert.equal(await page.isVisible('#hlConfirm'), true, 'straight to typing the passage');
  assert.equal(await page.textContent('#hlBooks .hl-bookchip.on'), 'Piranesi');
  await page.click('#hlClose');

  await page.click('#fab');
  await page.click('#lensFind');
  assert.equal(await page.isVisible('#bookModal'), true, 'add a book by title or by hand');
  await ctx.close();
});

test('book titles in the chooser are shown as text', async () => {
  const { ctx, page, errors } = await openApp(browser, base);
  await seedShelf(page, [{ id: 'x', title: '<img src=x onerror="window.__pwned=1">', status: 'reading' },
                         { id: 'y', title: 'Dune', status: 'reading' }]);
  await fakeCamera(page, { deny: true });
  await page.click('#fab');
  await page.click('#lensType');
  assert.equal(await page.locator('#hlBooks img').count(), 0);
  assert.equal(await page.evaluate(() => window.__pwned), undefined);
  assert.deepEqual(errors, []);
  await ctx.close();
});

// ── Export to the share sheet (→ Drive) ──────────────────────────────────
// Headless Chromium has no share sheet, so stand one in. `accept` is the MIME
// types canShare() allows; `fail` makes share() throw that DOMException.

async function fakeShareSheet(page, { accept = ['application/json', 'text/plain'], fail = null } = {}) {
  await page.evaluate(({ accept, fail }) => {
    window.__shared = [];
    Object.defineProperty(navigator, 'canShare', { configurable: true,
      value: ({ files }) => accept.includes(files[0].type) });
    Object.defineProperty(navigator, 'share', { configurable: true,
      value: async ({ files }) => {
        window.__shared.push({ count: files.length, name: files[0].name, type: files[0].type, text: await files[0].text() });
        if (fail) throw new DOMException('fake', fail);
      } });
  }, { accept, fail });
}
function watchDownloads(page) { const d = []; page.on('download', x => d.push(x)); return d; }
const backupName = (page, ext) => page.evaluate(e => `reading-room-backup-${localDateStr()}${e}`, ext);

test('Export JSON hands a dated backup file to the share sheet', async () => {
  const { ctx, page, errors } = await openApp(browser, base);
  await addBook(page, 'Piranesi', 'Susanna Clarke');
  await fakeShareSheet(page);
  const downloads = watchDownloads(page);

  await page.evaluate(() => exportJSON());
  const [s] = await page.evaluate(() => window.__shared);

  assert.equal(s.count, 1);
  assert.equal(s.name, await backupName(page, '.json'));
  assert.equal(s.type, 'application/json');
  const data = JSON.parse(s.text);
  assert.equal(data.books[0].title, 'Piranesi', 'it is the real, complete backup');
  assert.equal(downloads.length, 0, 'no download as well');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('if Chrome refuses .json it shares the same backup as .txt', async () => {
  const { ctx, page } = await openApp(browser, base);
  await addBook(page, 'Dune', 'Frank Herbert');
  await fakeShareSheet(page, { accept: ['text/plain'] });
  await page.evaluate(() => exportJSON());
  const [s] = await page.evaluate(() => window.__shared);
  assert.equal(s.name, await backupName(page, '.txt'));
  assert.equal(s.type, 'text/plain');
  assert.equal(JSON.parse(s.text).books[0].title, 'Dune');
  await ctx.close();
});

test('without a share sheet it downloads, as before', async () => {
  const { ctx, page } = await openApp(browser, base);
  await addBook(page, 'Dune', 'Frank Herbert');
  const [dl] = await Promise.all([page.waitForEvent('download'), page.evaluate(() => exportJSON())]);
  assert.equal(dl.suggestedFilename(), await backupName(page, '.json'));
  await ctx.close();
});

test('closing the share sheet does not download anything behind your back', async () => {
  const { ctx, page } = await openApp(browser, base);
  await fakeShareSheet(page, { fail: 'AbortError' });
  const downloads = watchDownloads(page);
  await page.evaluate(() => exportJSON());
  await page.waitForTimeout(300);
  assert.equal(downloads.length, 0);
  assert.equal(await page.locator('.toast.err').count(), 0, 'and it is not reported as an error');
  await ctx.close();
});

test('if sharing fails it falls back to a download', async () => {
  const { ctx, page } = await openApp(browser, base);
  await fakeShareSheet(page, { fail: 'NotAllowedError' });
  const [dl] = await Promise.all([page.waitForEvent('download'), page.evaluate(() => exportJSON())]);
  assert.equal(dl.suggestedFilename(), await backupName(page, '.json'));
  await ctx.close();
});

test('a .txt backup from the fallback can be imported again', async () => {
  const { ctx, page } = await openApp(browser, base);
  await addBook(page, 'Piranesi', 'Susanna Clarke');
  await fakeShareSheet(page, { accept: ['text/plain'] });
  await page.evaluate(() => exportJSON());
  const [s] = await page.evaluate(() => window.__shared);

  // A fresh device: empty library, then import the shared .txt.
  const fresh = await openApp(browser, base);
  assert.match(await fresh.page.getAttribute('#importFile', 'accept'), /\.txt/, 'the picker offers .txt files');
  await fresh.page.setInputFiles('#importFile', { name: s.name, mimeType: 'text/plain', buffer: Buffer.from(s.text) });
  await fresh.page.waitForFunction(() => books.length === 1);
  assert.equal(await fresh.page.evaluate(() => books[0].title), 'Piranesi');
  await fresh.ctx.close();
  await ctx.close();
});

test('the export payload round-trips through the import merge', async () => {
  const { ctx, page } = await openApp(browser, base);
  await addBook(page, 'Dune', 'Frank Herbert');

  const merged = await page.evaluate(() => {
    const backup = { version: 2, books, progress: progressDB, journal: journalDB, covers: coversDB,
                     cacheQ, favQ, streak: streakDB, rooms, goals, deleted: deletedDB };
    const incoming = remoteState({ ...backup, prog: backup.progress });
    return mergeState(currentState(), incoming).books.length;
  });

  assert.equal(merged, 1, 'importing your own backup must not duplicate the library');
  await ctx.close();
});

// ── Vocabulary ───────────────────────────────────────────────────────────

const storedVocab = page => page.evaluate(() => JSON.parse(localStorage.getItem('trr_v1_vocab') || '[]'));

// Words straight into storage, as if added earlier. Due today unless told otherwise.
async function seedVocab(page, words) {
  await page.evaluate(ws => {
    const today = localDateStr();
    vocabDB = ws.map((w, i) => ({ id: 'w_seed' + i, box: 0, reviews: 0, lapses: 0, due: today, addedAt: 1000 + i,
                                  updatedAt: 1000 + i, bookId: '', sentence: '', ...w }));
    save(SK.vocab, vocabDB);
  }, words);
}

// The free dictionary, stubbed at the network layer (a plain GET, no preflight).
async function stubDictionary(page, entries = {}) {
  const hits = [];
  await page.route('https://api.dictionaryapi.dev/**', route => {
    const w = decodeURIComponent(route.request().url().split('/').pop());
    hits.push(w);
    if (!entries[w]) return route.fulfill({ status: 404, contentType: 'application/json', body: '{"title":"No Definitions Found"}' });
    const e = entries[w];
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([{ word: w,
      phonetic: e.phonetic, phonetics: e.audio ? [{ text: e.phonetic, audio: e.audio }] : [],
      meanings: e.pos ? [{ partOfSpeech: e.pos, definitions: [{ definition: e.definition }] }] : [] }]) });
  });
  return hits;
}

test('a word is defined by Claude in the sense the book uses it, and saved', async () => {
  const { ctx, page, errors } = await openApp(browser, base);
  await page.evaluate(() => localStorage.setItem('trr_v1_api', 'sk-ant-test'));
  await addBook(page, 'The Algorithm', 'Jon McNeill');
  await page.evaluate(() => { books[0].status = 'reading'; saveBooks(books[0]); });
  const calls = await stubClaude(page, '{"pos":"adjective","definition":"Gloomy and mournful.","note":"From Latin lugere, to mourn."}');

  await page.evaluate(() => showView('vocab'));
  await page.click('#vocabAddBtn');
  assert.equal(await page.inputValue('#vocabBook'), await page.evaluate(() => books[0].id),
               'the one book being read is picked for you');
  await page.fill('#vocabWord', 'lugubrious');
  await page.fill('#vocabSentence', 'The meeting had a lugubrious air.');
  await page.fill('#vocabPage', '42');
  await page.click('#vocabDefineBtn');
  await page.waitForFunction(() => document.getElementById('vocabDef').value !== '');

  const prompt = calls[0].messages[0].content;
  assert.match(prompt, /"lugubrious"/);
  assert.match(prompt, /The Algorithm/, 'the book is in the prompt');
  assert.match(prompt, /Jon McNeill/);
  assert.match(prompt, /The meeting had a lugubrious air\./, 'so is the sentence');
  assert.equal(await page.inputValue('#vocabPos'), 'adjective');
  assert.equal(await page.inputValue('#vocabNote'), 'From Latin lugere, to mourn.');

  await page.click('#vocabSaveBtn');
  assert.equal(await page.isVisible('#vocabModal'), false);
  const [w] = await storedVocab(page);
  assert.equal(w.word, 'lugubrious');
  assert.equal(w.definition, 'Gloomy and mournful.');
  assert.equal(w.page, '42');
  assert.equal(w.box, 0);
  assert.equal(w.due, await page.evaluate(() => localDateStr()), 'a new word is ready to review straight away');
  assert.match(await page.textContent('#vocabList'), /The Algorithm[\s\S]*lugubrious/, 'listed under its book');
  assert.deepEqual(errors, []);
  await ctx.close();
});

// Two books, neither being read, so the editor can't guess which one.
const seedTwoBooks = page => page.evaluate(() => {
  books = [{ id: 'k1', title: 'Kindred', author: 'Octavia Butler', status: 'read', addedAt: 1, updatedAt: 1 },
           { id: 'k2', title: 'Piranesi', author: 'Susanna Clarke', status: 'read', addedAt: 1, updatedAt: 1 }];
  save(SK.books, books);
});

test('a word can’t be saved until its book is chosen', async () => {
  const { ctx, page, errors } = await openApp(browser, base);
  const hits = await stubDictionary(page, { ephemeral: { pos: 'adjective', definition: 'Lasting a very short time.' } });
  await seedTwoBooks(page);
  await page.evaluate(() => { showView('vocab'); openVocabWord(null, null); });
  assert.equal(await page.inputValue('#vocabBook'), '');
  assert.match(await page.textContent('#vocabBook option:first-child'), /Choose the book/);
  const row = await page.evaluate(() => document.getElementById('vocabBook').closest('.fg').parentElement.contains(document.getElementById('vocabPage')));
  assert.ok(row, 'Book sits beside Page');
  await page.fill('#vocabWord', 'Ephemeral');
  await page.click('#vocabSaveBtn');
  assert.match(await page.textContent('#vocabStatus'), /Choose which book/);
  assert.ok(await page.evaluate(() => document.getElementById('vocabBook').classList.contains('voc-need')));
  assert.equal((await storedVocab(page)).length, 0, 'nothing saved');
  assert.deepEqual(hits, [], 'and nothing looked up yet');
  await page.selectOption('#vocabBook', 'k2');
  assert.ok(!(await page.evaluate(() => document.getElementById('vocabBook').classList.contains('voc-need'))));
  await page.click('#vocabSaveBtn');
  await page.waitForFunction(() => vocabDB.length === 1);
  assert.deepEqual(hits, ['ephemeral'], 'Save looks the word up first when there is no definition');
  const [w] = await storedVocab(page);
  assert.equal(w.definition, 'Lasting a very short time.');
  assert.equal(w.bookId, 'k2');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('a word no one can define stays open to type a definition', async () => {
  const { ctx, page } = await openApp(browser, base);
  await stubDictionary(page, {});
  await seedTwoBooks(page);
  await page.evaluate(() => { showView('vocab'); openVocabWord(null, 'k1'); });
  await page.fill('#vocabWord', 'flibbertigibbetish');
  await page.click('#vocabSaveBtn');
  await page.waitForFunction(() => /Couldn't find/.test(document.getElementById('vocabStatus').textContent));
  assert.equal(await page.isVisible('#vocabModal'), true);
  assert.equal((await storedVocab(page)).length, 0, 'nothing saved without a definition');
  await page.fill('#vocabDef', 'Flighty, in a showy way.');
  await page.click('#vocabSaveBtn');
  assert.equal((await storedVocab(page))[0].definition, 'Flighty, in a showy way.');
  await ctx.close();
});

test('a Claude failure falls back to the dictionary and says why', async () => {
  const { ctx, page } = await openApp(browser, base);
  await page.evaluate(() => localStorage.setItem('trr_v1_api', 'sk-ant-test'));
  await stubClaude(page, 529);
  await stubDictionary(page, { terse: { pos: 'adjective', definition: 'Brief and abrupt.' } });
  await page.evaluate(() => { showView('vocab'); openVocabWord(null, null); });
  await page.fill('#vocabWord', 'terse');
  await page.click('#vocabDefineBtn');
  await page.waitForFunction(() => document.getElementById('vocabDef').value !== '');
  assert.equal(await page.inputValue('#vocabDef'), 'Brief and abrupt.');
  assert.match(await page.textContent('#vocabStatus'), /dictionary.*Overloaded/);
  await ctx.close();
});

test('the same word twice is caught, with a way to the first one', async () => {
  const { ctx, page } = await openApp(browser, base);
  await seedVocab(page, [{ word: 'Lugubrious', definition: 'Mournful.' }]);
  await page.evaluate(() => { showView('vocab'); openVocabWord(null, null); });
  await page.fill('#vocabWord', 'lugubrious ');
  assert.equal(await page.isVisible('#vocabDup'), true);
  await page.fill('#vocabDef', 'Something else.');
  await page.click('#vocabSaveBtn');
  assert.equal((await storedVocab(page)).length, 1, 'not saved twice');
  await page.click('#vocabDup button');
  assert.equal(await page.inputValue('#vocabDef'), 'Mournful.', 'Open it shows the saved word');
  await ctx.close();
});

test('deleting a word takes two taps and survives a sync', async () => {
  const { ctx, page } = await openApp(browser, base);
  await seedVocab(page, [{ word: 'alpha', definition: 'First.' }, { word: 'beta', definition: 'Second.' }]);
  await page.evaluate(() => { showView('vocab'); openVocabWord('w_seed0'); });
  await page.click('#vocabDeleteBtn');
  assert.equal((await storedVocab(page)).length, 2, 'the first tap only asks');
  assert.match(await page.textContent('#vocabDeleteBtn'), /again/);
  await page.click('#vocabDeleteBtn');
  assert.deepEqual((await storedVocab(page)).map(w => w.word), ['beta']);
  // The other device still has it; the merge must not bring it back.
  const kept = await page.evaluate(() => {
    const remote = remoteState({ vocab: [{ id: 'w_seed0', word: 'alpha', definition: 'First.', updatedAt: 1000 }] });
    return mergeState(currentState(), remote).vocab.map(w => w.word);
  });
  assert.deepEqual(kept, ['beta']);
  await ctx.close();
});

test('a review session: flashcard, multiple choice and the sentence test', async () => {
  const { ctx, page, errors } = await openApp(browser, base);
  const today = await page.evaluate(() => localDateStr());
  await seedVocab(page, [
    { word: 'lugubrious', definition: 'Gloomy and mournful.', box: 0 },
    { word: 'terse', definition: 'Brief and abrupt.', box: 1, reviews: 1 },
    { word: 'obfuscate', definition: 'Make unclear.', box: 3, reviews: 3, sentence: 'He kept obfuscating the issue.' },
    { word: 'later', definition: 'Not due yet.', due: '2999-01-01' },
    { word: 'ephemeral', definition: 'Short-lived.', due: '2999-01-01' },
  ]);
  await page.evaluate(() => startVocabQuiz());
  assert.equal(await page.isVisible('#vocabQuiz'), true);
  assert.match(await page.textContent('#vqCount'), /1 of 3/, 'only the three due words');

  // Oldest-added first among equally due words: the flashcard.
  assert.equal(await page.getAttribute('.vq-card', 'data-format'), 'flash');
  await page.click('#vqReveal');
  assert.match(await page.textContent('.vq-card'), /Gloomy and mournful/);
  await page.click('.vq-btn.good');

  assert.equal(await page.getAttribute('.vq-card', 'data-format'), 'choice');
  assert.equal(await page.locator('.vq-opt').count(), 4);
  await page.click('.vq-opt:not(:has-text("Brief and abrupt."))');
  assert.equal(await page.locator('.vq-opt.right').textContent(), 'Brief and abrupt.', 'the right answer is shown');
  await page.click('#vqNext');

  assert.equal(await page.getAttribute('.vq-card', 'data-format'), 'blank');
  assert.doesNotMatch(await page.textContent('.vq-sentence'), /obfuscating/, 'the word is blanked out');
  await page.fill('#vqAnswer', 'Obfuscate');
  await page.press('#vqAnswer', 'Enter');
  assert.match(await page.textContent('.vq-feedback'), /Right/);
  await page.click('#vqNext');

  assert.match(await page.textContent('.vq-score'), /2 \/ 3/);
  const words = Object.fromEntries((await storedVocab(page)).map(w => [w.word, w]));
  assert.equal(words.lugubrious.box, 1);
  assert.equal(words.terse.box, 0, 'missed: back to the start');
  assert.equal(words.terse.due > today, true, 'and due tomorrow, not again today');
  assert.equal(words.obfuscate.box, 4);
  assert.equal(await page.evaluate(() => Object.keys(streakDB).length), 0, 'reviews do not count toward the streak');
  await page.click('.vq-done .vq-btn');
  assert.equal(await page.isVisible('#vocabQuiz'), false);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('Today’s Reading links to a review when words are due, and stays quiet otherwise', async () => {
  const { ctx, page } = await openApp(browser, base);
  await page.evaluate(() => showView('log'));
  assert.equal(await page.locator('#vocabNudge').count(), 0, 'nothing until there are words');

  await seedVocab(page, [{ word: 'terse', definition: 'Brief.' }, { word: 'later', definition: 'Later.', due: '2999-01-01' }]);
  await page.evaluate(() => renderLogSession());
  assert.match(await page.textContent('#vocabNudge'), /1 word to review/);
  await page.click('#vocabNudge');
  assert.equal(await page.isVisible('#vocabQuiz'), true, 'one tap into the review');
  await page.click('#vqReveal');
  await page.click('.vq-btn.good');
  await page.click('.vq-done .vq-btn');

  assert.match(await page.textContent('#vocabNudge'), /All caught up/, 'refreshed after the review');
  assert.match(await page.textContent('#vocabNudge'), /WORD OF THE DAY/);
  await page.click('#vocabNudge');
  assert.equal(await page.isVisible('#vocabView'), true, 'the word of the day opens its page');
  await ctx.close();
});

test('the Lists card opens the page and starts a review', async () => {
  const { ctx, page } = await openApp(browser, base);
  await page.evaluate(() => showView('lists'));
  assert.match(await page.textContent('#vocabCard'), /No words saved yet.*Add/);
  await seedVocab(page, [{ word: 'terse', definition: 'Brief.' }]);
  await page.evaluate(() => renderLists());
  assert.match(await page.textContent('#vocabCardReview'), /Review 1 word/);
  await page.click('#vocabCard .ls-row');
  assert.equal(await page.evaluate(() => location.hash), '#vocab');
  assert.equal(await page.getAttribute('.nav-tab[data-view="lists"]', 'aria-current'), 'page', 'Lists stays lit');
  await ctx.close();
});

test('a passage can be typed instead of photographed, and saved as a highlight', async () => {
  const { ctx, page, errors } = await openApp(browser, base);
  await openCapture(page);
  await page.click('#hlTypeBtn');
  assert.equal(await page.isVisible('#hlConfirm'), true);
  assert.equal(await page.isVisible('#hlCrop'), false, 'no photo to show');
  assert.equal(await page.textContent('#hlSave'), 'Save highlight', 'highlight is the default');
  await page.fill('#hlText', 'It was the best of times.');
  await page.fill('#hlPage', '3');
  await page.click('#hlSave');
  const j = await page.evaluate(() => JSON.parse(localStorage.getItem('trr_v1_journal')).b1);
  assert.deepEqual([j[0].type, j[0].text, j[0].page], ['highlight', 'It was the best of times.', '3']);
  assert.equal(await page.isVisible('#hlModal'), false);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('the choice decides: words only saves no highlight; neither is not allowed', async () => {
  const { ctx, page } = await openApp(browser, base);
  await openCapture(page);
  await page.click('#hlTypeBtn');
  await page.fill('#hlText', 'A terse reply.');
  await page.click('#hlChoiceWords');
  assert.equal(await page.textContent('#hlSave'), 'Save & pick words →');
  await page.click('#hlChoiceHl');
  assert.equal(await page.textContent('#hlSave'), 'Pick words →');
  assert.equal(await page.isVisible('#hlNoteWrap'), false, 'no note without a highlight');
  await page.click('#hlChoiceWords');
  assert.equal(await page.isDisabled('#hlSave'), true, 'one of the two must be chosen');
  await page.click('#hlChoiceWords');

  await page.click('#hlSave');
  assert.equal(await page.isVisible('#wordPick'), true);
  await page.click('#wordPickText .wp-word:text-is("terse")');
  assert.equal(await page.inputValue('#vocabWord'), 'terse');
  assert.equal(await page.inputValue('#vocabSentence'), 'A terse reply.');
  await page.fill('#vocabDef', 'Brief.');
  await page.click('#vocabSaveBtn');
  await page.click('#wordPickCancel'); // Done
  assert.equal(await page.isVisible('#hlModal'), false, 'Done finishes the page');
  assert.equal((await storedVocab(page)).length, 1);
  assert.deepEqual(await page.evaluate(() => journalDB.b1 || []), [], 'no highlight saved');
  await ctx.close();
});

test('a book’s editor lists its words and can add one', async () => {
  const { ctx, page } = await openApp(browser, base);
  await addBook(page, 'Piranesi', 'Susanna Clarke');
  const id = await page.evaluate(() => books[0].id);
  await seedVocab(page, [{ word: 'vestibule', definition: 'An entrance hall.', bookId: id }, { word: 'elsewhere', definition: 'x' }]);
  await page.evaluate(i => { openBookEdit(i, 'words'); }, id);
  const listed = await page.$$eval('#vocabBookList .voc-word', els => els.map(e => e.textContent));
  assert.deepEqual(listed, ['vestibule']);
  await page.click('#vocabBookAdd');
  assert.equal(await page.isVisible('#vocabModal'), true);
  assert.equal(await page.inputValue('#vocabBook'), id);
  await page.fill('#vocabWord', 'tide');
  await page.fill('#vocabDef', 'The rise and fall of the sea.');
  await page.click('#vocabSaveBtn');
  assert.deepEqual(await page.$$eval('#vocabBookList .voc-word', els => els.map(e => e.textContent)), ['tide', 'vestibule']);
  assert.equal(await page.isVisible('#bookEdit'), true, 'back in the book');
  await ctx.close();
});

test('words with markup in them are shown as text', async () => {
  const { ctx, page, errors } = await openApp(browser, base);
  const evil = '<img src=x onerror="window.__pwned=1">';
  await seedVocab(page, [{ word: evil, definition: evil, sentence: `a ${evil} b`, note: evil },
                         { word: 'b', definition: 'b' }, { word: 'c', definition: 'c' }, { word: 'd', definition: 'd' }]);
  await page.evaluate(() => { showView('vocab'); renderLists(); renderLogSession(); startVocabQuiz(); });
  await page.click('#vqReveal');
  await page.waitForTimeout(100);
  assert.equal(await page.evaluate(() => window.__pwned), undefined);
  assert.equal(await page.locator('#view-vocab img, #vocabQuiz img, #vocabCard img').count(), 0);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('words are in the export and come back through import', async () => {
  const { ctx, page } = await openApp(browser, base);
  await seedVocab(page, [{ word: 'terse', definition: 'Brief.' }]);
  await fakeShareSheet(page);
  await page.evaluate(() => exportJSON());
  const [s] = await page.evaluate(() => window.__shared);
  assert.equal(JSON.parse(s.text).vocab[0].word, 'terse');

  const fresh = await openApp(browser, base);
  await fresh.page.setInputFiles('#importFile', { name: s.name, mimeType: 'application/json', buffer: Buffer.from(s.text) });
  await fresh.page.waitForFunction(() => vocabDB.length === 1);
  assert.equal((await storedVocab(fresh.page))[0].word, 'terse');
  await fresh.ctx.close();
  await ctx.close();
});

// ── Words from highlights and photos ─────────────────────────────────────

// Claude for both jobs at once: reading a photo (an image message) and
// defining a word (a text message). Calls are recorded by kind.
async function stubClaudeBoth(page, { read, define }) {
  await page.evaluate(({ read, define }) => {
    window.__claude = { read: [], define: [] };
    const real = window.fetch;
    window.fetch = async (url, opts) => {
      if (!String(url).startsWith('https://api.anthropic.com/v1/messages')) return real(url, opts);
      const body = JSON.parse(opts.body);
      const isImage = Array.isArray(body.messages[0].content);
      window.__claude[isImage ? 'read' : 'define'].push(body);
      return new Response(JSON.stringify({ content: [{ type: 'text', text: isImage ? read : define }] }),
        { status: 200, headers: { 'Content-Type': 'application/json' } });
    };
  }, { read, define });
}

const PASSAGE = 'The meeting dragged on. Every layer of approval seemed designed to\nobfuscate who had decided. Nobody spoke.';

async function seedHighlight(page, extra = {}) {
  await page.evaluate(([text, extra]) => {
    books = [{ id: 'b1', title: 'The Algorithm', author: 'Jon McNeill', status: 'reading', addedAt: 1, updatedAt: 1 }];
    journalDB = { b1: [{ date: '2026-10-01', time: '9:00 AM', type: 'highlight', text, page: '88', at: 5 },
                       { date: '2026-10-02', time: '9:00 AM', text: 'a plain note', at: 6 }] };
    save('trr_v1_books', books); save('trr_v1_journal', journalDB);
    Object.assign(window, extra);
  }, [PASSAGE, extra]);
}

test('a word picked from a saved highlight arrives with its sentence, page and book', async () => {
  const { ctx, page, errors } = await openApp(browser, base);
  await seedHighlight(page);
  await page.evaluate(() => openBookEdit('b1', 'notes'));
  assert.equal(await page.locator('#journalEntries .hl-words').count(), 1, 'on highlights only, not notes');
  await page.click('#journalEntries .hl-words');
  assert.equal(await page.isVisible('#wordPick'), true);
  await page.click('#wordPickText .wp-word:text-is("Every")');

  assert.equal(await page.isVisible('#vocabModal'), true);
  assert.equal(await page.inputValue('#vocabWord'), 'every', 'lower case at the start of a sentence');
  assert.equal(await page.inputValue('#vocabSentence'),
               'Every layer of approval seemed designed to obfuscate who had decided.', 'the whole sentence, wrap joined');
  assert.equal(await page.inputValue('#vocabPage'), '88');
  assert.equal(await page.inputValue('#vocabBook'), 'b1');

  await page.fill('#vocabDef', 'Each one.');
  await page.click('#vocabSaveBtn');
  assert.equal(await page.isVisible('#wordPick'), true, 'the picker stays for more words');
  assert.equal(await page.locator('#wordPickText .wp-word.known').count(), 1, 'the saved word is marked');
  await page.click('#wordPickText .wp-word.known');
  assert.equal(await page.isVisible('#vocabView'), true, 'a known word opens its page');
  assert.match(await page.textContent('#vocabViewBody'), /every/);
  await page.click('#vocabViewBody .vv-foot .btn-primary');
  await page.click('#wordPickCancel');
  assert.equal(await page.isVisible('#wordPick'), false);
  assert.equal(await page.isVisible('#bookEdit'), true, 'back in the book');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('the Journal tab offers words from highlights too', async () => {
  const { ctx, page } = await openApp(browser, base);
  await seedHighlight(page);
  await page.evaluate(() => showView('journal'));
  await page.waitForFunction(() => location.hash === '#journal' && document.getElementById('jsection-b1'));
  await page.evaluate(() => toggleJournalSection('b1'));
  assert.equal(await page.locator('#journalViewContent .hl-words').count(), 1);
  await page.click('#journalViewContent .hl-words');
  await page.click('#wordPickText .wp-word:text-is("obfuscate")');
  assert.equal(await page.inputValue('#vocabWord'), 'obfuscate');
  assert.equal(await page.inputValue('#vocabBook'), 'b1');
  await ctx.close();
});

test('both: the highlight is saved and words are picked from the same photo', async () => {
  const { ctx, page, errors } = await openApp(browser, base);
  await page.evaluate(() => localStorage.setItem('trr_v1_api', 'sk-ant-test'));
  await stubClaudeBoth(page, { read: PASSAGE, define: '{"headword":"obfuscate","pos":"verb","definition":"Make unclear."}' });
  await openCapture(page);
  await choosePhoto(page);
  await page.click('#hlRead');
  await page.waitForFunction(() => document.getElementById('hlText').value.length > 0);
  await page.fill('#hlPage', '88');

  await page.click('#hlChoiceWords'); // both: highlight and words
  await page.click('#hlSave');
  await page.click('#wordPickText .wp-word:text-is("obfuscate")');
  assert.equal(await page.isVisible('#vocabModal'), true, 'the editor opens above the capture screen');
  assert.equal(await page.inputValue('#vocabPage'), '88');
  await page.click('#vocabSaveBtn'); // defines, then saves
  await page.waitForFunction(() => vocabDB.length === 1);
  await page.click('#wordPickCancel');
  assert.equal(await page.isVisible('#hlModal'), false, 'the page is done');
  const j = await page.evaluate(() => JSON.parse(localStorage.getItem('trr_v1_journal')).b1);
  assert.equal(j[0].text, PASSAGE);
  assert.equal((await storedVocab(page))[0].sentence, 'Every layer of approval seemed designed to obfuscate who had decided.');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('a word from a photo: read the page, tap the word, keep the dictionary form', async () => {
  const { ctx, page, errors } = await openApp(browser, base);
  await page.evaluate(() => localStorage.setItem('trr_v1_api', 'sk-ant-test'));
  const passage = 'He kept obfuscating the issue until we gave up.';
  await stubClaudeBoth(page, { read: passage, define: '{"headword":"obfuscate","pos":"verb","definition":"Make unclear.","note":""}' });
  await seedHighlight(page);

  await page.evaluate(() => openVocabWord(null, 'b1'));
  await page.click('#vocabPhotoBtn');
  assert.equal(await page.isVisible('#vocabModal'), false);
  assert.equal(await page.isVisible('#hlModal'), true);
  assert.match(await page.textContent('#hlTitle'), /word/);
  await choosePhoto(page);
  await page.click('#hlRead');
  await page.waitForFunction(() => document.getElementById('hlText').value.length > 0);
  assert.equal(await page.isVisible('#hlSave'), false, 'no Save highlight here');
  await page.check('#hlAlso');

  await page.click('#hlWordsBtn');
  assert.match(await page.textContent('#wordPickTitle'), /Tap the word/);
  await page.click('#wordPickText .wp-word:text-is("obfuscating")');
  assert.equal(await page.isVisible('#hlModal'), false, 'the photo is done');
  assert.equal(await page.isVisible('#wordPick'), false);
  assert.equal(await page.inputValue('#vocabSentence'), passage);

  // No Define tap: a picked word is looked up as soon as the editor opens.
  await page.waitForFunction(() => document.getElementById('vocabDef').value !== '');
  assert.equal(await page.inputValue('#vocabWord'), 'obfuscate', 'saved under its dictionary form');
  assert.match(await page.textContent('#vocabStatus'), /dictionary form of “obfuscating”/);
  const prompt = await page.evaluate(() => window.__claude.define[0].messages[0].content);
  assert.match(prompt, /"obfuscating"/);
  assert.match(prompt, /headword/);
  await page.click('#vocabSaveBtn');

  const [w] = await storedVocab(page);
  assert.equal(w.word, 'obfuscate');
  assert.equal(w.bookId, 'b1');
  const j = await page.evaluate(() => JSON.parse(localStorage.getItem('trr_v1_journal')).b1);
  assert.equal(j.filter(e => e.type === 'highlight' && e.text === passage).length, 1, 'also kept as a highlight');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('backing out of the photo returns to the word as you left it', async () => {
  const { ctx, page } = await openApp(browser, base);
  await seedHighlight(page);
  await page.evaluate(() => openVocabWord(null, 'b1'));
  await page.fill('#vocabWord', 'half-typed');
  await page.click('#vocabPhotoBtn');
  await page.click('#hlClose');
  assert.equal(await page.isVisible('#vocabModal'), true);
  assert.equal(await page.inputValue('#vocabWord'), 'half-typed');
  assert.equal(await page.inputValue('#vocabBook'), 'b1');
  await ctx.close();
});

test('without a key, a word can still come from a photo: type the sentence, then tap', async () => {
  const { ctx, page } = await openApp(browser, base);
  await seedHighlight(page);
  await page.evaluate(() => openVocabWord(null, 'b1'));
  await page.click('#vocabPhotoBtn');
  await choosePhoto(page);
  await page.click('#hlRead');
  assert.match(await page.textContent('#hlStatus'), /Type the passage/);
  await page.fill('#hlText', 'A terse reply.');
  await page.click('#hlWordsBtn');
  await page.click('#wordPickText .wp-word:text-is("terse")');
  assert.equal(await page.inputValue('#vocabWord'), 'terse');
  assert.equal(await page.inputValue('#vocabSentence'), 'A terse reply.');
  await ctx.close();
});

test('passages with markup are picked from as text', async () => {
  const { ctx, page, errors } = await openApp(browser, base);
  await seedHighlight(page);
  await page.evaluate(() => {
    journalDB.b1[0].text = 'A <img src=x onerror="window.__pwned=1"> tag.';
    save('trr_v1_journal', journalDB);
    openBookEdit('b1', 'notes');
  });
  await page.click('#journalEntries .hl-words');
  await page.waitForTimeout(100);
  assert.equal(await page.evaluate(() => window.__pwned), undefined);
  assert.equal(await page.locator('#wordPickText img').count(), 0);
  assert.deepEqual(errors, []);
  await ctx.close();
});

// ── Pronunciation ────────────────────────────────────────────────────────

// Record what would be said or played, instead of making a sound.
async function captureSpeech(page, { audioFails = false } = {}) {
  await page.evaluate(audioFails => {
    window.__said = []; window.__played = [];
    speechSynthesis.speak = u => window.__said.push({ text: u.text, lang: u.lang });
    speechSynthesis.cancel = () => {};
    window.Audio = class { constructor(src) { this.src = src; }
      play() { window.__played.push(this.src); return audioFails ? Promise.reject(new Error('offline')) : Promise.resolve(); } };
  }, audioFails);
}

test('Define fills in the pronunciation, and the recording is kept with the word', async () => {
  const { ctx, page, errors } = await openApp(browser, base);
  await page.evaluate(() => localStorage.setItem('trr_v1_api', 'sk-ant-test'));
  const calls = await stubClaude(page, '{"headword":"lugubrious","syll":"lu·gu·bri·ous","pron":"lu̇-ˈgü-brē-əs","pos":"adjective","definition":"Gloomy."}');
  await stubDictionary(page, { lugubrious: { phonetic: '/ləˈɡuːbriəs/', audio: 'https://api.dictionaryapi.dev/media/pronunciations/en/lugubrious-us.mp3' } });
  await captureSpeech(page);
  await seedTwoBooks(page);
  await page.evaluate(() => { showView('vocab'); openVocabWord(null, 'k1'); });
  await page.fill('#vocabWord', 'lugubrious');
  await page.click('#vocabDefineBtn');
  await page.waitForFunction(() => document.getElementById('vocabDef').value !== '');
  assert.match(calls[0].messages[0].content, /Merriam-Webster/, 'Claude is asked for the dictionary style');
  assert.match(calls[0].messages[0].content, /"syll"/);
  assert.equal(await page.inputValue('#vocabPron'), 'lu̇-ˈgü-brē-əs', 'Claude’s wins over the dictionary’s IPA');
  assert.equal(await page.inputValue('#vocabSyll'), 'lu·gu·bri·ous');

  await page.click('#vocabSpeak');
  assert.deepEqual(await page.evaluate(() => window.__played), ['https://api.dictionaryapi.dev/media/pronunciations/en/lugubrious-us.mp3']);
  await page.click('#vocabSaveBtn');
  const [w] = await storedVocab(page);
  assert.equal(w.pron, 'lu̇-ˈgü-brē-əs');
  assert.equal(w.syll, 'lu·gu·bri·ous');
  assert.match(w.audio, /lugubrious-us\.mp3$/);
  assert.ok((await page.textContent('#vocabList')).includes('\\lu̇-ˈgü-brē-əs\\'), 'shown in the list, between backslashes');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('without a recording the phone’s voice says it; a changed word drops the old recording', async () => {
  const { ctx, page } = await openApp(browser, base);
  await captureSpeech(page);
  await seedVocab(page, [{ word: 'terse', definition: 'Brief.', pron: 'turss' },
                         { word: 'ossify', definition: 'Harden.', audio: 'https://api.dictionaryapi.dev/media/x/ossify-us.mp3' }]);
  await page.evaluate(() => showView('vocab'));
  await page.click('#vocabList .voc-item:has-text("terse") .voc-speak');
  assert.deepEqual(await page.evaluate(() => window.__said), [{ text: 'terse', lang: 'en-US' }]);
  assert.equal(await page.isVisible('#vocabModal'), false, 'the 🔊 does not open the word');

  await page.evaluate(() => openVocabWord('w_seed1'));
  await page.fill('#vocabWord', 'ossified');
  await page.click('#vocabSpeak');
  assert.deepEqual(await page.evaluate(() => window.__played), [], 'not the recording of another word');
  assert.equal(await page.evaluate(() => window.__said.at(-1).text), 'ossified');
  await ctx.close();
});

test('a recording that cannot play (offline) falls back to the voice', async () => {
  const { ctx, page } = await openApp(browser, base);
  await captureSpeech(page, { audioFails: true });
  await seedVocab(page, [{ word: 'ossify', definition: 'Harden.', audio: 'https://api.dictionaryapi.dev/media/x/ossify-us.mp3' }]);
  await page.evaluate(() => showView('vocab'));
  await page.click('#vocabList .voc-speak');
  await page.waitForFunction(() => window.__said.length === 1);
  assert.equal(await page.evaluate(() => window.__said[0].text), 'ossify');
  await ctx.close();
});

test('reviews show the pronunciation — after the answer in the sentence test', async () => {
  const { ctx, page } = await openApp(browser, base);
  await captureSpeech(page);
  await seedVocab(page, [
    { word: 'lugubrious', definition: 'Gloomy.', syll: 'lu·gu·bri·ous', pron: 'lu̇-ˈgü-brē-əs', box: 0 },
    { word: 'obfuscate', definition: 'Make unclear.', syll: 'ob·fus·cate', pron: 'ˈäb-fə-ˌskāt', box: 3, reviews: 3, sentence: 'He kept obfuscating it.' },
  ]);
  await page.evaluate(() => startVocabQuiz());
  assert.match(await page.textContent('.vq-card'), /lu·gu·bri·ous/);
  assert.ok((await page.textContent('.vq-card')).includes('\\lu̇-ˈgü-brē-əs\\'));
  await page.click('.vq-card .voc-speak');
  assert.equal(await page.evaluate(() => window.__said[0].text), 'lugubrious');
  await page.click('#vqReveal');
  await page.click('.vq-btn.good');

  assert.equal(await page.getAttribute('.vq-card', 'data-format'), 'blank');
  assert.doesNotMatch(await page.textContent('.vq-card'), /ob·fus·cate|ˈäb-fə-ˌskāt/, 'no hint before answering');
  assert.equal(await page.locator('.vq-card .voc-speak').count(), 0);
  await page.fill('#vqAnswer', 'obfuscate');
  await page.press('#vqAnswer', 'Enter');
  assert.match(await page.textContent('.vq-card'), /ob·fus·cate/);
  assert.equal(await page.locator('.vq-card .voc-speak').count(), 1);
  await ctx.close();
});

test('opening Vocabulary brings earlier words up to dictionary style, in one Claude request', async () => {
  const { ctx, page, errors } = await openApp(browser, base);
  await page.evaluate(() => localStorage.setItem('trr_v1_api', 'sk-ant-test'));
  const calls = await stubClaude(page, '```json\n{"Lugubrious":{"syll":"lu·gu·bri·ous","pron":"lu̇-ˈgü-brē-əs"},"terse":{"syll":"terse","pron":"ˈtərs"}}\n```');
  await seedVocab(page, [{ word: 'lugubrious', definition: 'Gloomy.' }, { word: 'terse', definition: 'Brief.', pron: 'TURSS' },
                         { word: 'jocund', definition: 'Cheerful.', syll: 'joc·und', pron: 'ˈjä-kənd' }, { word: 'nodef', definition: '' }]);
  await page.evaluate(() => vocabDB.filter(needsPron).length).then(n => assert.equal(n, 2, 'missing or in the old plain style; defined only'));
  await page.evaluate(() => showView('vocab')); // with a key it runs by itself
  await page.waitForFunction(() => !document.getElementById('vocabFillPron'));
  assert.equal(calls.length, 1);
  assert.match(calls[0].messages[0].content, /lugubrious\nterse/);
  const by = Object.fromEntries((await storedVocab(page)).map(w => [w.word, [w.syll, w.pron]]));
  assert.deepEqual(by, { lugubrious: ['lu·gu·bri·ous', 'lu̇-ˈgü-brē-əs'], terse: ['terse', 'ˈtərs'],
                         jocund: ['joc·und', 'ˈjä-kənd'], nodef: [undefined, undefined] });
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('without a key, the dictionary fills in what it knows', async () => {
  const { ctx, page } = await openApp(browser, base);
  await stubDictionary(page, { terse: { phonetic: '/tɜːs/', audio: 'https://api.dictionaryapi.dev/media/x/terse-us.mp3' } });
  await seedVocab(page, [{ word: 'terse', definition: 'Brief.' }, { word: 'flibbertigibbetish', definition: 'Flighty.' }]);
  await page.evaluate(() => showView('vocab'));
  await page.click('#vocabFillPron');
  await page.waitForFunction(() => /1 word/.test(document.getElementById('vocabFillPron')?.textContent || ''));
  const by = Object.fromEntries((await storedVocab(page)).map(w => [w.word, w]));
  assert.equal(by.terse.pron, '/tɜːs/');
  assert.match(by.terse.audio, /terse-us\.mp3$/);
  assert.equal(by.flibbertigibbetish.pron, undefined);
  await ctx.close();
});

// ── A word's page ────────────────────────────────────────────────────────

test('tapping a word shows its page; Edit is a step further and comes back', async () => {
  const { ctx, page, errors } = await openApp(browser, base);
  await addBook(page, 'Switzy', 'Some Author');
  const id = await page.evaluate(() => books[0].id);
  await seedVocab(page, [{ word: 'addled', definition: 'Confused.', pos: 'adjective', syll: 'ad·dled', pron: 'ˈa-dᵊld',
                           sentence: 'His addled brain gave up.', page: '12', bookId: id, box: 2, reviews: 2, due: '2999-01-01' }]);
  await page.evaluate(() => showView('vocab'));
  await page.click('#vocabList .voc-row');
  assert.equal(await page.isVisible('#vocabView'), true);
  assert.equal(await page.isVisible('#vocabModal'), false, 'not straight to the editor');
  const text = await page.textContent('#vocabViewBody');
  for (const bit of ['addled', 'ad·dled', '\\ˈa-dᵊld\\', 'adjective', 'Confused.', 'from Switzy, page 12', 'Reviewed 2 times'])
    assert.ok(text.includes(bit), `shows ${bit}`);
  assert.equal(await page.locator('#vocabViewBody .vv-step.on').count(), 2, 'two of five steps to mastered');
  assert.equal(await page.locator('#vocabViewBody .vv-quote mark').textContent(), 'addled');

  await page.click('#vocabViewEdit');
  assert.equal(await page.isVisible('#vocabModal'), true);
  assert.equal(await page.isVisible('#vocabView'), false);
  await page.click('#vocabCancelBtn');
  assert.equal(await page.isVisible('#vocabView'), true, 'Cancel goes back to the page');

  await page.click('#vocabViewEdit');
  await page.fill('#vocabDef', 'Muddled, confused.');
  await page.click('#vocabSaveBtn');
  assert.equal(await page.isVisible('#vocabView'), true, 'Save goes back to the page too');
  assert.match(await page.textContent('#vocabViewBody'), /Muddled, confused\./, 'showing the edit');
  await page.keyboard.press('Escape');
  assert.equal(await page.isVisible('#vocabView'), false);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('words in a book and on the Lists card open their page too', async () => {
  const { ctx, page } = await openApp(browser, base);
  await addBook(page, 'Switzy');
  const id = await page.evaluate(() => books[0].id);
  await seedVocab(page, [{ word: 'slough', definition: 'Shed.', bookId: id }]);
  await page.evaluate(i => { openBookEdit(i, 'words'); }, id);
  await page.click('#vocabBookList .voc-book-row');
  assert.equal(await page.isVisible('#vocabView'), true);
  await page.click('#vocabViewBody .vv-foot .btn-primary');
  await page.evaluate(() => { closeBookEdit(); showView('lists'); });
  await page.click('#vocabCard .ls-row');
  await page.click('#vocabList .voc-row');
  assert.equal(await page.isVisible('#vocabView'), true);
  await ctx.close();
});

test('the Today card shows the words waiting, and a word of the day once caught up', async () => {
  const { ctx, page } = await openApp(browser, base);
  await seedVocab(page, [{ word: 'addled', definition: 'Confused.' }, { word: 'slough', definition: 'Shed.' },
                         { word: 'interstitial', definition: 'Between.' }, { word: 'tenebrous', definition: 'Dark.' }]);
  await page.evaluate(() => showView('log'));
  await page.waitForSelector('#vocabNudge');
  assert.equal(await page.textContent('#vocabNudge .vn-badge b'), '4');
  assert.deepEqual(await page.$$eval('#vocabNudge .vn-chip', els => els.map(e => e.textContent)),
                   ['addled', 'slough', 'interstitial', '+1']);

  await page.evaluate(() => { vocabDB.forEach(w => w.due = '2999-01-01'); save(SK.vocab, vocabDB); renderLogSession(); });
  const first = await page.textContent('#vocabNudge .vn-word');
  await page.evaluate(() => renderLogSession());
  assert.equal(await page.textContent('#vocabNudge .vn-word'), first, 'the same word all day');
  const week = await page.evaluate(() => new Set(Array.from({ length: 14 }, (_, i) => wordOfTheDay(vocabDB, addDaysStr('2026-10-01', i)).word)).size);
  assert.ok(week > 1, 'but not the same word every day');
  await ctx.close();
});

// ── Library filters (dropdowns) ──────────────────────────────────────────

async function seedLibrary(page) {
  await page.evaluate(() => {
    const B = (id, title, status, extra = {}) => ({ id, title, author: 'A', status, formats: ['physical'], addedAt: 1, updatedAt: 1, ...extra });
    books = [B('a', 'Hill House', 'unread', { genre: 'Horror' }), B('b', 'Dune', 'reading', { genre: 'Science Fiction', formats: ['audio'] }),
             B('c', 'Piranesi', 'read', { genre: 'Fantasy', lists: ['tbr'] }), B('d', 'House in the Cerulean Sea', 'read', { genre: 'Fantasy' }),
             B('w', 'Wanted', 'wishlist', { genre: 'Romance' })];
    save(SK.books, books); showView('library'); renderLibrary();
  });
  await page.waitForFunction(() => location.hash === '#library');
}
const shownTitles = page => page.$$eval('#booksGrid .book-title', els => els.map(e => e.textContent.trim()));

test('library filters are dropdowns with counts, and only options some book has', async () => {
  const { ctx, page, errors } = await openApp(browser, base);
  await seedLibrary(page);
  assert.equal(await page.locator('#view-library .chip').count(), 0, 'no more rows of pills');
  assert.deepEqual(await page.$$eval('#fGenre option', o => o.map(x => x.textContent)),
                   ['Genre', 'Fantasy (2)', 'Horror (1)', 'Science Fiction (1)'], 'the wishlist is not counted');
  assert.deepEqual(await page.$$eval('#fFormat option', o => o.map(x => x.textContent)),
                   ['Format', 'Physical (3)', 'Audio (1)'], 'formats nobody uses are left out');
  assert.equal(await page.isVisible('#fRoom'), false, 'no rooms set, so no Room filter');
  assert.equal(await page.isVisible('#fClear'), false);

  await page.selectOption('#fGenre', 'Horror');
  assert.deepEqual(await shownTitles(page), ['Hill House']);
  assert.equal(await page.$eval('#fGenre', s => s.selectedOptions[0].textContent), 'Horror', 'reads as the choice');
  assert.equal(await page.$eval('#fGenre', s => s.classList.contains('on')), true);
  assert.equal(await page.textContent('#libCount'), '1 of 4 books');

  await page.selectOption('#fGenre', 'Fantasy');
  await page.selectOption('#fStatus', 'read');
  assert.deepEqual((await shownTitles(page)).sort(), ['House in the Cerulean Sea', 'Piranesi']);
  await page.selectOption('#fList', 'tbr');
  assert.deepEqual(await shownTitles(page), ['Piranesi'], 'filters combine');

  await page.click('#fClear');
  assert.equal((await shownTitles(page)).length, 4);
  assert.equal(await page.isVisible('#fClear'), false);
  assert.equal(await page.$eval('#fGenre', s => s.value), '');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('rooms appear as a filter once a book has one; nothing matching says so', async () => {
  const { ctx, page } = await openApp(browser, base);
  await seedLibrary(page);
  await page.evaluate(() => { books[0].location = { room: 'Office' }; save(SK.books, books); renderLibrary(); });
  assert.equal(await page.isVisible('#fRoom'), true);
  await page.selectOption('#fRoom', 'Office');
  assert.deepEqual(await shownTitles(page), ['Hill House']);
  await page.fill('#searchInput', 'zzz');
  await page.waitForFunction(() => /Nothing matches/.test(document.getElementById('booksGrid').textContent));
  assert.equal(await page.isVisible('#emptyLib'), false, 'not "your shelf is empty"');
  await ctx.close();
});

test('a genre tapped in Stats opens the Library filtered to it', async () => {
  const { ctx, page } = await openApp(browser, base);
  await seedLibrary(page);
  await page.evaluate(() => browseGenre('Horror'));
  await page.waitForFunction(() => location.hash === '#library');
  assert.equal(await page.$eval('#fGenre', s => s.value), 'Horror');
  assert.deepEqual(await shownTitles(page), ['Hill House']);
  assert.equal(await page.inputValue('#searchInput'), '', 'a filter, not a search');
  await ctx.close();
});

test('genre and room names in the dropdowns are shown as text', async () => {
  const { ctx, page, errors } = await openApp(browser, base);
  await page.evaluate(() => {
    books = [{ id: 'x', title: 'T', author: 'A', status: 'read', genre: '<img src=x onerror="window.__pwned=1">',
               location: { room: '<b>Den</b>' }, addedAt: 1, updatedAt: 1 }];
    save(SK.books, books); showView('library'); renderLibrary();
  });
  assert.equal(await page.evaluate(() => window.__pwned), undefined);
  assert.equal(await page.locator('#libFilters img, #libFilters b').count(), 0);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('filter counts reflect the other filters, so an option never leads to zero books', async () => {
  const { ctx, page, errors } = await openApp(browser, base);
  await page.evaluate(() => {
    const B = (id, status, extra = {}) => ({ id, title: 'Book ' + id, author: 'A', status, formats: ['physical'], addedAt: 1, updatedAt: 1, ...extra });
    books = [B('f1', 'read', { rating: 5, genre: 'Fantasy' }), B('f2', 'read', { rating: 5, genre: 'Horror' }),
             B('u1', 'unread', { lists: ['tbr'], genre: 'Fantasy' }), B('u2', 'unread', { genre: 'Horror', formats: ['audio'] }),
             B('r1', 'reading', { lists: ['tbr'], genre: 'Fantasy', loans: [{ to: 'Sam', date: '2026-10-01' }] })];
    save(SK.books, books); showView('library'); renderLibrary();
  });
  await page.waitForFunction(() => location.hash === '#library');
  const opts = sel => page.$$eval(`${sel} option`, o => o.map(x => x.textContent));

  // The reported case: Unread chosen, Favorites (all read) must not be offered.
  await page.selectOption('#fStatus', 'unread');
  assert.deepEqual(await opts('#fList'), ['Lists', 'TBR (1)']);
  assert.deepEqual(await opts('#fGenre'), ['Genre', 'Fantasy (1)', 'Horror (1)']);
  assert.deepEqual(await opts('#fFormat'), ['Format', 'Physical (1)', 'Audio (1)']);

  // The search narrows the counts too.
  await page.selectOption('#fStatus', '');
  await page.fill('#searchInput', 'Book u');
  await page.waitForFunction(() => document.querySelectorAll('#booksGrid .book-title').length === 2);
  assert.deepEqual(await opts('#fStatus'), ['Status', 'Unread (2)']);
  await page.fill('#searchInput', '');
  await page.waitForFunction(() => document.querySelectorAll('#booksGrid .book-title').length === 5);

  // Every option, under another filter, gives exactly the count it shows.
  await page.selectOption('#fGenre', 'Fantasy');
  for (const sel of ['#fStatus', '#fList', '#fFormat']) {
    const choices = await page.$$eval(`${sel} option`, o => o.slice(1).map(x => [x.value, +x.textContent.match(/\((\d+)\)/)[1]]));
    for (const [v, n] of choices) {
      await page.selectOption(sel, v);
      assert.equal(await page.locator('#booksGrid .book-title').count(), n, `${sel}=${v} promised ${n}`);
      await page.selectOption(sel, '');
    }
  }
  assert.deepEqual(errors, []);
  await ctx.close();
});

// ── Mind maps ────────────────────────────────────────────────────────────

const MAP_REPLY = await readFile(join(ROOT, 'tests/fixtures/cerulean-map.json'), 'utf8');
const storedMaps = page => page.evaluate(() => JSON.parse(localStorage.getItem('trr_v1_maps') || '{}'));

async function seedFinished(page, { key = true, status = 'read' } = {}) {
  await page.evaluate(([key, status]) => {
    if (key) localStorage.setItem(SK.api, 'sk-ant-test');
    books = [{ id: 'b1', title: 'The House in the Cerulean Sea', author: 'T. J. Klune', status, rating: 4,
               notes: 'Lovely and kind.', addedAt: 1, updatedAt: 1 }];
    journalDB = { b1: [{ date: '2026-06-10', time: '9 PM', type: 'highlight', text: 'Lucy danced to another record.', page: '112', at: 5 }] };
    save(SK.books, books); save(SK.journal, journalDB); renderLibrary();
  }, [key, status]);
}

async function makeMap(page) {
  await page.evaluate(() => openMindmap('b1'));
  await page.click('#mmCreate');
  await page.waitForFunction(() => document.getElementById('mmBody').style.display === 'block');
}

test('a finished book gets a mind map from Claude, drawn and saved', async () => {
  const { ctx, page, errors } = await openApp(browser, base);
  await seedFinished(page);
  const calls = await stubClaude(page, MAP_REPLY);
  await makeMap(page);
  assert.equal(calls.length, 1);
  const prompt = calls[0].messages[0].content;
  assert.match(prompt, /Cerulean Sea/);
  assert.doesNotMatch(prompt, /Lucy danced|Lovely and kind/, 'the map describes the book, not the reader’s notes');
  assert.match(prompt, /plot or chapter summaries/, 'searches look for what is in the book, not just reviews');
  assert.match(prompt, /how it was received goes only in summary\.reception/, 'reviews stay out of the bubbles');
  assert.equal(calls[0].tools?.[0]?.type, 'web_search_20260209', 'web search is on offer');
  assert.match(prompt, /use web search/);
  assert.equal(await page.locator('#mmMap .mm-node').count(), 18);
  assert.equal(await page.locator('#mmMap .mm-branch').count(), 5);
  assert.match(await page.textContent('#mmThesis'), /family is something you choose/);
  assert.equal(await page.textContent('#mmProgress'), 'Explored 0 of 18');
  const stored = await storedMaps(page);
  assert.equal(stored.b1.map.motif, 'sea');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('tapping a bubble teaches more, links jump, prev/next walk the map, and explored sticks', async () => {
  const { ctx, page, errors } = await openApp(browser, base);
  await seedFinished(page);
  await stubClaude(page, MAP_REPLY);
  await makeMap(page);

  await page.click('#mmMap [data-node="lucy"]');
  const sheet = page.locator('#mmSheet');
  await sheet.locator('.mm-s-title', { hasText: 'Lucy' }).waitFor();
  const labels = await sheet.locator('.mm-s-lbl').allTextContents();
  for (const l of ['REMINDER', 'GOING DEEPER', 'FROM YOUR NOTES', 'CONNECTED TO'])
    assert.ok(labels.includes(l), `has ${l} (got ${labels.join(', ')})`);
  assert.match(await sheet.textContent(), /Lucy danced to another record/);
  assert.equal(await page.textContent('#mmProgress'), 'Explored 1 of 18');

  await sheet.locator('.mm-chip').first().click();
  await sheet.locator('.mm-s-title', { hasText: 'Linus' }).waitFor();

  await page.keyboard.press('Escape');
  await page.click('#mmMap [data-node="talia"]');
  await sheet.locator('.mm-s-title', { hasText: 'Talia' }).waitFor();
  assert.ok(await page.locator('#mmPrev').isDisabled(), 'first bubble has no previous');
  await page.click('#mmNext');
  await sheet.locator('.mm-s-title', { hasText: 'Theodore' }).waitFor();
  assert.match(await sheet.textContent(), /2 \/ 18/);
  await page.click('#mmPrev');
  await sheet.locator('.mm-s-title', { hasText: 'Talia' }).waitFor();

  await page.reload();
  await page.waitForFunction(() => typeof window.saveBook === 'function');
  await page.evaluate(() => openMindmap('b1'));
  assert.equal(await page.textContent('#mmProgress'), 'Explored 4 of 18', 'opens instantly, progress kept');
  assert.equal(await page.locator('#mmMap .mm-node.seen').count(), 4);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('the chronology lists the story in order and links into the map', async () => {
  const { ctx, page } = await openApp(browser, base);
  await seedFinished(page);
  await stubClaude(page, MAP_REPLY);
  await makeMap(page);
  await page.click('#mmTimelineBtn');
  const beats = page.locator('#mmSheet .mm-tl > li');
  assert.equal(await beats.count(), 7);
  assert.match(await beats.first().textContent(), /The assignment/);
  await beats.first().locator('.mm-chip', { hasText: 'Linus' }).click();
  await page.locator('#mmSheet .mm-s-title', { hasText: 'Linus' }).waitFor();
  await page.keyboard.press('Escape');
  assert.ok(!(await page.locator('#mmSheet').isVisible()), 'Escape closes the card first');
  await page.keyboard.press('Escape');
  assert.ok(!(await page.locator('#mindmapView').isVisible()), 'then the map');
  await ctx.close();
});

test('remaking takes two taps and replaces the map', async () => {
  const { ctx, page } = await openApp(browser, base);
  await seedFinished(page);
  const calls = await stubClaude(page, MAP_REPLY);
  await makeMap(page);
  await page.click('#mmRegen');
  assert.equal(await page.textContent('#mmRegen'), 'Tap again to remake');
  assert.equal(calls.length, 1, 'one tap does nothing yet');
  await page.click('#mmRegen');
  await page.waitForFunction(() => document.getElementById('mmBody').style.display === 'block');
  assert.equal(calls.length, 2);
  await ctx.close();
});

test('without a key the map explains what to do instead of calling Claude', async () => {
  const { ctx, page } = await openApp(browser, base);
  await seedFinished(page, { key: false });
  await page.evaluate(() => openMindmap('b1'));
  assert.match(await page.textContent('#mmEmptyText'), /API key in Settings/);
  assert.ok(await page.locator('#mmCreate').isDisabled());
  await ctx.close();
});

for (const [why, reply, msg] of [['an API error', 500, /Overloaded/], ['a reply that is not a map', 'Sorry, I can’t.', /usable map/]]) {
  test(`${why} explains itself and leaves Make the map to try again`, async () => {
    const { ctx, page } = await openApp(browser, base);
    await seedFinished(page);
    await stubClaude(page, reply);
    await page.evaluate(() => openMindmap('b1'));
    await page.click('#mmCreate');
    await page.waitForFunction(() => /Couldn’t make the map/.test(document.getElementById('mmStatus').textContent));
    assert.match(await page.textContent('#mmStatus'), msg);
    assert.ok(!(await page.locator('#mmCreate').isDisabled()));
    assert.deepEqual(await storedMaps(page), {});
    await ctx.close();
  });
}

test('markup from the model is shown as text, not run', async () => {
  const { ctx, page, errors } = await openApp(browser, base);
  await seedFinished(page);
  const evil = '<img src=x onerror="window.__pwned=1">';
  await stubClaude(page, JSON.stringify({ thesis: evil, motif: 'night', branches: [{ label: evil, nodes: [{ title: evil, remind: evil, deeper: evil }] }],
    timeline: [{ title: evil, summary: evil }] }));
  await makeMap(page);
  await page.evaluate(() => showMindmapNode(_mm.order[0]));
  await page.evaluate(() => showMindmapTimeline());
  assert.equal(await page.evaluate(() => window.__pwned), undefined);
  assert.equal(await page.locator('#mindmapView img').count(), 0);
  assert.equal(await page.textContent('#mmThesis'), evil);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('the Breakdown button is only for finished books, on the card', async () => {
  const { ctx, page } = await openApp(browser, base);
  await seedFinished(page, { status: 'reading' });
  await page.evaluate(() => showView('library'));
  assert.equal(await page.locator('#booksGrid .mm-cardbtn').count(), 0);
  await page.evaluate(() => { books[0].status = 'read'; save(SK.books, books); renderLibrary(); });
  assert.equal(await page.locator('#booksGrid .mm-cardbtn').count(), 1);
  await page.click('#booksGrid .mm-cardbtn:has-text("Breakdown")');
  assert.equal(await page.textContent('#bookHome .bh-tab.on'), 'Breakdown');
  await ctx.close();
});

test('maps sync (newer wins), go into backups, and go away with their book', async () => {
  const { ctx, page } = await openApp(browser, base);
  await seedFinished(page);
  await stubClaude(page, MAP_REPLY);
  await makeMap(page);
  const r = await page.evaluate(() => {
    const mine = mindmapDB.b1;
    const older = { ...mine, updatedAt: mine.updatedAt - 1000, seen: ['old'] };
    const newer = { ...mine, updatedAt: mine.updatedAt + 1000, seen: ['lucy'] };
    const keep = mergeState(currentState(), remoteState({ v: 2, books, maps: { b1: older } })).maps.b1.seen;
    const take = mergeState(currentState(), remoteState({ v: 2, books, maps: { b1: newer } })).maps.b1.seen;
    return { keep, take, inGist: !!JSON.parse(gistPayload(currentState())).maps?.b1 };
  });
  assert.deepEqual(r.keep, ['old'], 'explored bubbles from either copy are kept');
  assert.deepEqual(r.take, ['lucy']);
  assert.ok(r.inGist, 'the gist payload carries maps');
  await page.evaluate(() => closeMindmap());
  await page.evaluate(() => deleteBook('b1'));
  await page.waitForFunction(() => !mindmapDB.b1);
  assert.deepEqual(await storedMaps(page), {});
  await ctx.close();
});

// ── Mind maps, made automatically ────────────────────────────────────────

async function seedShelfForMaps(page, list) {
  await page.evaluate(list => {
    localStorage.setItem(SK.api, 'sk-ant-test');
    books = list.map(([id, title, status, date]) => ({ id, title, author: 'A', status, date: date || (status === 'read' ? '2026-01-01' : undefined), addedAt: 1, updatedAt: 1 }));
    save(SK.books, books); renderLibrary();
  }, list);
}

test('every finished book gets a map in the background, newest first, and nothing else does', async () => {
  const { ctx, page, errors } = await openApp(browser, base);
  await seedShelfForMaps(page, [['r1', 'Older Read', 'read', '2025-01-02'], ['r2', 'Newer Read', 'read', '2026-09-01'],
                                ['n1', 'Still Reading', 'reading'], ['a1', 'An Article', 'read']]);
  await page.evaluate(() => { books.find(b => b.id === 'a1').itemType = 'article'; });
  const calls = await stubClaude(page, MAP_REPLY);
  await page.evaluate(() => { setMindmapAuto(true); localStorage.setItem(SK.mmSince, '2000-01-01'); });
  await page.waitForFunction(() => mindmapDB.r1 && mindmapDB.r2, null, { timeout: 15000 });
  assert.equal(calls.length, 2);
  assert.match(calls[0].messages[0].content, /Newer Read/, 'most recently finished first');
  const stored = await storedMaps(page);
  assert.deepEqual(Object.keys(stored).sort(), ['r1', 'r2']);
  await page.evaluate(() => showView('settings'));
  assert.ok(await page.locator('#mmAutoToggle').isChecked());
  assert.match(await page.textContent('#mmAutoStatus'), /2 of 2 finished books have a map/);
  await page.evaluate(() => openMindmap('r2'));
  assert.equal(await page.locator('#mmMap .mm-node').count(), 18, 'opens straight to the map');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('marking a book read makes its map, with a note when it is ready', async () => {
  const { ctx, page } = await openApp(browser, base);
  await page.evaluate(() => localStorage.setItem('trr_v1_mm_auto', 'on'));
  await seedShelfForMaps(page, [['b1', 'Dune', 'reading']]);
  const calls = await stubClaude(page, MAP_REPLY);
  await page.waitForTimeout(500);
  assert.equal(calls.length, 0);
  await page.evaluate(() => { books[0].status = 'read'; books[0].date = localDateStr(); save(SK.books, books); });
  await page.waitForFunction(() => mindmapDB.b1, null, { timeout: 15000 });
  await page.locator('.toast', { hasText: 'Mind map ready for Dune' }).first().waitFor();
  assert.equal(calls.length, 1);
  await ctx.close();
});

test('a key problem pauses the queue instead of retrying every book', async () => {
  const { ctx, page } = await openApp(browser, base);
  await seedShelfForMaps(page, [['b1', 'One', 'read'], ['b2', 'Two', 'read'], ['b3', 'Three', 'read']]);
  const calls = await stubClaude(page, 401);
  await page.evaluate(() => { setMindmapAuto(true); localStorage.setItem(SK.mmSince, '2000-01-01'); });
  await page.evaluate(() => showView('settings'));
  await page.waitForFunction(() => /Paused/.test(document.getElementById('mmAutoStatus').textContent), null, { timeout: 15000 });
  await page.waitForTimeout(300);
  assert.equal(calls.length, 1);
  assert.deepEqual(await storedMaps(page), {});
  await ctx.close();
});

test('a map that fails is remembered, not paid for again next launch, and the automatic pass stops at 3 a day', async () => {
  const { ctx, page } = await openApp(browser, base);
  await seedShelfForMaps(page, [['b1', 'One', 'read', '2026-01-05'], ['b2', 'Two', 'read', '2026-01-04'], ['b3', 'Three', 'read', '2026-01-03'],
                                ['b4', 'Four', 'read', '2026-01-02'], ['b5', 'Five', 'read', '2026-01-01']]);
  const calls = await stubClaude(page, 'Sorry, not a map.');
  await page.evaluate(() => { setMindmapAuto(true); localStorage.setItem(SK.mmSince, '2000-01-01'); showView('settings'); });
  await page.waitForFunction(() => !_mmAutoRunning && Object.keys(JSON.parse(localStorage.getItem(SK.mmFailed) || '{}')).length === 3, null, { timeout: 15000 });
  await page.waitForTimeout(300);
  assert.equal(calls.length, 3, 'daily cap');
  assert.match(await page.textContent('#mmAutoStatus'), /3 made today; the rest continue tomorrow/);
  assert.match(await page.textContent('#mmAutoStatus'), /3 couldn’t be made and won’t be retried on their own/);
  // Next day, next launch: only the two not yet tried.
  await page.evaluate(() => { localStorage.removeItem(SK.mmDaily); _mmFailed.clear(); scheduleMindmaps(0); });
  await page.waitForFunction(() => !_mmAutoRunning && Object.keys(JSON.parse(localStorage.getItem(SK.mmFailed) || '{}')).length === 5, null, { timeout: 15000 });
  await page.waitForTimeout(300);
  assert.equal(calls.length, 5);
  await page.evaluate(() => { localStorage.removeItem(SK.mmDaily); _mmFailed.clear(); scheduleMindmaps(0); });
  await page.waitForTimeout(800);
  assert.equal(calls.length, 5, 'failed books are not retried on their own');
  // Asked for: they're tried again (within the day's cap).
  await page.evaluate(() => renderMindmapAutoStatus());
  await page.click('#mmRetryFailed');
  await page.waitForFunction(() => !_mmAutoRunning && mmDailyCount() === 3, null, { timeout: 15000 });
  assert.equal(calls.length, 8);
  await ctx.close();
});

test('Settings shows what Claude was used for on this device', async () => {
  const { ctx, page, errors } = await openApp(browser, base);
  await page.evaluate(() => localStorage.setItem('trr_v1_api', 'sk-ant-test'));
  await page.route('**://api.anthropic.com/**', route => route.fulfill({ status: 200, contentType: 'application/json',
    body: JSON.stringify({ content: [{ type: 'text', text: '{"headword":"x","definition":"y"}' }], stop_reason: 'end_turn',
      usage: { input_tokens: 1200, cache_read_input_tokens: 300, output_tokens: 80, server_tool_use: { web_search_requests: 2 } } }) }));
  await page.evaluate(() => showView('settings'));
  assert.match(await page.textContent('#usageSummary'), /Nothing yet/);
  await page.evaluate(async () => { await defineWithClaude('lugubrious', null, ''); await defineWithClaude('lugubrious', null, ''); });
  await page.waitForFunction(() => (JSON.parse(localStorage.getItem(SK.usage) || '{}').days || {})[localDateStr()]?.n === 2);
  await page.evaluate(() => { showView('library'); showView('settings'); });
  assert.match(await page.textContent('#usageSummary'), /Today: 2 calls · 3k in \/ 160 out · 4 searches/);
  const row = await page.locator('#usageTable tr').nth(1).locator('td').allTextContents();
  assert.deepEqual(row, ['Word definitions', '2', '3k', '160', '4']);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('turned on, it maps books finished from then on — not the backlog', async () => {
  const { ctx, page } = await openApp(browser, base);
  await seedShelfForMaps(page, [['old', 'Read Long Ago', 'read', '2024-03-01']]);
  const calls = await stubClaude(page, MAP_REPLY);
  await page.evaluate(() => { setMindmapAuto(true); showView('settings'); });
  await page.waitForTimeout(1200);
  assert.equal(calls.length, 0, 'the backlog waits to be asked for');
  assert.match(await page.textContent('#mmAutoStatus'), /0 of 1 finished books have a map\. Older ones: make them from the book/);
  await page.evaluate(() => { books.push({ id: 'new', title: 'Just Finished', author: 'A', status: 'read', date: localDateStr(), addedAt: 2, updatedAt: 2 }); save(SK.books, books); });
  await page.waitForFunction(() => mindmapDB.new, null, { timeout: 15000 });
  assert.equal(calls.length, 1);
  assert.ok(!(await page.evaluate(() => mindmapDB.old)));
  await ctx.close();
});

test('turned off in Settings, nothing is made', async () => {
  const { ctx, page } = await openApp(browser, base);
  await page.evaluate(() => localStorage.setItem('trr_v1_mm_auto', 'on'));
  await seedShelfForMaps(page, []);
  const calls = await stubClaude(page, MAP_REPLY);
  await page.evaluate(() => showView('settings'));
  assert.ok(await page.locator('#mmAutoToggle').isChecked());
  await page.click('#mmAutoToggle');
  assert.equal(await page.evaluate(() => localStorage.getItem('trr_v1_mm_auto')), 'off');
  await page.evaluate(() => { books = [{ id: 'b1', title: 'Dune', status: 'read', addedAt: 1, updatedAt: 1 }]; save(SK.books, books); scheduleMindmaps(0); });
  await page.waitForTimeout(800);
  assert.equal(calls.length, 0);
  await ctx.close();
});

test('opening a book while its map is being made says so instead of starting another', async () => {
  const { ctx, page } = await openApp(browser, base);
  await seedShelfForMaps(page, [['b1', 'Dune', 'read']]);
  const calls = await stubClaude(page, MAP_REPLY);
  // Hold the reply until the map screen is open.
  await page.evaluate(() => { const f = window.fetch; window.fetch = async (u, o) => { await new Promise(r => { window.__release = r; }); return f(u, o); }; });
  await page.evaluate(() => { setMindmapAuto(true); localStorage.setItem(SK.mmSince, '2000-01-01'); });
  await page.waitForFunction(() => typeof window.__release === 'function');
  await page.evaluate(() => openMindmap('b1'));
  assert.match(await page.textContent('#mmStatus'), /Being made now/);
  assert.ok(await page.locator('#mmCreate').isDisabled());
  await page.evaluate(() => window.__release());
  await page.waitForFunction(() => document.getElementById('mmBody').style.display === 'block');
  assert.equal(calls.length, 1);
  await ctx.close();
});

test('a file of mind maps imports into the matching books and says how many', async () => {
  const { ctx, page, errors } = await openApp(browser, base);
  await seedFinished(page);
  const map = JSON.parse(MAP_REPLY);
  const file = JSON.stringify({ version: 2, books: [], maps: { b1: { map, createdAt: 5, updatedAt: 5, seen: [] } } });
  await page.evaluate(() => showView('settings'));
  await page.setInputFiles('#importFile', { name: 'maps.json', mimeType: 'application/json', buffer: Buffer.from(file) });
  await page.locator('.toast', { hasText: '1 new mind map(s)' }).first().waitFor();
  assert.match((await page.evaluate(() => window.__asked))[0], /0 new book\(s\), 1 new mind map\(s\)/);
  await page.evaluate(() => openMindmap('b1'));
  assert.equal(await page.locator('#mmMap .mm-node').count(), 18);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('books imported from a file look up their own covers', async () => {
  const { ctx, page, errors } = await openApp(browser, base);
  await stubCatalogues(page, { olSearch: { docs: [{ title: 'Kindred', author_name: ['Octavia E. Butler'], cover_i: 4242 }, { title: 'Piranesi', author_name: ['Susanna Clarke'], cover_i: 4243 }] } });
  const file = JSON.stringify({ version: 2, books: [
    { id: 'k1', title: 'Kindred', author: 'Octavia Butler', status: 'read', rating: 5, date: '2026-02-21', addedAt: 1, updatedAt: 1 },
    { id: 'k2', title: 'Piranesi', author: 'Susanna Clarke', status: 'read', rating: 3, date: '2026-03-30', addedAt: 2, updatedAt: 2 }] });
  await page.evaluate(() => showView('settings'));
  await page.setInputFiles('#importFile', { name: 'reads.json', mimeType: 'application/json', buffer: Buffer.from(file) });
  await page.waitForFunction(() => coversDB.k1 && coversDB.k2, null, { timeout: 15000 });
  assert.deepEqual(await page.evaluate(() => [coversDB.k1, coversDB.k2]), ['https://covers.openlibrary.org/b/id/4242-M.jpg', 'https://covers.openlibrary.org/b/id/4243-M.jpg'], 'each its own');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('books already in the library without a cover get one, and a miss is not retried every launch', async () => {
  const { ctx, page, errors } = await openApp(browser, base);
  const calls = await stubCatalogues(page, { olSearch: { docs: [{ title: 'Kindred', author_name: ['Octavia E. Butler'], cover_i: 77 }] } });
  await page.evaluate(() => {
    books = [{ id: 'c1', title: 'Kindred', author: 'Octavia Butler', status: 'read', addedAt: 1, updatedAt: 1 },
             { id: 'c2', title: 'Has One', author: 'A', status: 'read', addedAt: 2, updatedAt: 2 },
             { id: 'c3', title: 'An Article', author: 'B', itemType: 'article', status: 'read', addedAt: 3, updatedAt: 3 }];
    coversDB = { c2: 'https://example.com/c2.jpg' };
    save(SK.books, books); save(SK.covers, coversDB); renderLibrary();
    scheduleCoverFill(0);
  });
  await page.waitForFunction(() => coversDB.c1, null, { timeout: 15000 });
  assert.equal(await page.evaluate(() => coversDB.c1), 'https://covers.openlibrary.org/b/id/77-M.jpg');
  assert.equal(await page.evaluate(() => coversDB.c3), undefined, 'articles are left alone');
  assert.equal(calls.filter(c => c === 'ol-search').length, 1, 'only the book without a cover is looked up');

  // Nothing found anywhere: remembered, so the next launch doesn't search again.
  await page.unrouteAll({ behavior: 'ignoreErrors' });
  const calls2 = await stubCatalogues(page);
  await page.evaluate(() => { books.push({ id: 'c4', title: 'Obscure', author: 'Nobody', status: 'read', addedAt: 4, updatedAt: 4 }); save(SK.books, books); scheduleCoverFill(0); });
  await page.waitForFunction(() => JSON.parse(localStorage.getItem('trr_v1_cover_tried') || '{}').c4, null, { timeout: 15000 });
  const before = calls2.length;
  await page.evaluate(() => scheduleCoverFill(0));
  await page.waitForTimeout(500);
  assert.equal(calls2.length, before);
  assert.deepEqual(errors, []);
  await ctx.close();
});

// ── Daily Deep Dive ──────────────────────────────────────────────────────

// A finished book with a map, and today's question fixed to a given type.
async function seedDive(page, type, map = JSON.parse(MAP_REPLY)) {
  return page.evaluate(([type, raw]) => {
    books = [{ id: 'b1', title: 'The House in the Cerulean Sea: A Novel', author: 'T. J. Klune', status: 'read', addedAt: 1, updatedAt: 1 }];
    mindmapDB = { b1: { map: normalizeMindmap(raw), createdAt: 1, updatedAt: 1, seen: [] } };
    save(SK.books, books); save(SK.maps, mindmapDB);
    const today = localDateStr(); let d = today, q = null;
    for (let i = 0; i < 40 && !(q && q.type === type); i++) { q = deepDivePick(d, books, mindmapDB, {}); d = ddAddDays(d, 1); }
    q.date = today; deepDiveDB = { days: { [today]: q }, seenOn: {} }; ddSave();
    showView('log'); renderLogSession();
    return q;
  }, [type, map]);
}

test('Today shows the deep dive card only when a finished book has a map', async () => {
  const { ctx, page, errors } = await openApp(browser, base);
  await page.evaluate(() => { showView('log'); renderLogSession(); });
  assert.equal(await page.locator('#deepDiveCard').count(), 0);
  await seedDive(page, 'who');
  const card = page.locator('#deepDiveCard');
  assert.match(await card.textContent(), /DAILY DEEP DIVE/);
  assert.match(await card.textContent(), /The House in the Cerulean Sea/);
  assert.doesNotMatch(await card.textContent(), /A Novel/, 'subtitle trimmed');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('a "who or what" question: pick, see the answer and more, and the bubble counts as explored', async () => {
  const { ctx, page, errors } = await openApp(browser, base);
  const q = await seedDive(page, 'who');
  await page.click('#deepDiveCard');
  const sheet = page.locator('#ddSheet');
  const answer = await page.evaluate(id => mmNodeIn(mindmapDB.b1.map, id), q.nodeId);
  assert.doesNotMatch(await sheet.locator('.dd-q').textContent(), new RegExp(`\\b${answer.title}\\b`), 'the clue doesn\'t give it away');
  assert.equal(await sheet.locator('.dd-opt').count(), 3);
  const wrong = q.options.find(id => id !== q.nodeId);
  const wrongTitle = await page.evaluate(id => mmNodeIn(mindmapDB.b1.map, id).title, wrong);
  await sheet.locator('.dd-opt', { hasText: wrongTitle }).click();
  await sheet.locator('.dd-verdict', { hasText: `It was ${answer.title}` }).waitFor();
  assert.equal(await sheet.locator('.dd-opt.right').count(), 1);
  assert.equal(await sheet.locator('.dd-opt.wrong').count(), 1);
  assert.match(await sheet.textContent(), /GOING DEEPER/);
  assert.ok(await page.evaluate(id => mindmapDB.b1.seen.includes(id), q.nodeId));
  assert.ok(await page.evaluate(id => JSON.parse(localStorage.getItem('trr_v1_maps')).b1.seen.includes(id), q.nodeId));

  await sheet.locator('text=Open in the map').click();
  await page.locator('#mmSheet .mm-s-title', { hasText: answer.title }).waitFor();
  await page.keyboard.press('Escape'); await page.keyboard.press('Escape');

  // Same question all day, remembered as answered.
  await page.reload(); await page.waitForFunction(() => typeof window.saveBook === 'function');
  await page.evaluate(() => { showView('log'); renderLogSession(); });
  assert.match(await page.textContent('#deepDiveCard'), /Done — back tomorrow/);
  assert.match(await page.textContent('#deepDiveCard'), /1 day/);
  await page.click('#deepDiveCard');
  assert.equal(await page.locator('#ddSheet .dd-opt.wrong').count(), 1, 'reopening shows how you answered');
  assert.deepEqual(errors, []);
  await ctx.close();
});

const BREAKDOWN = {
  kind: 'fiction', hook: 'A gentle fable that is really about choosing your family.',
  intro: ['I think its sweetness is the argument, not a flaw.'],
  turns: [{ title: 'Linus is summoned', text: 'Extremely Upper Management send him to Marsyas.' }, { title: 'He stays', text: 'Linus chooses the island.' }],
  sections: [{ title: 'Why the ending lands', paras: ['He gives up the grey city for a home.'],
    points: [{ label: 'Personal', text: 'He stops hiding.' }], pull: 'Home is where you are wanted.' }],
  people: [{ name: 'Linus', role: 'the caseworker' }, { name: 'Arthur', role: 'the master of the orphanage' }, { name: 'Lucy', role: 'a six-year-old Antichrist' }],
  links: [{ a: 'Linus', b: 'Arthur', text: 'Rules give way to love' }, { a: 'Linus', b: 'Lucy', text: 'Fear turns into trust' }],
  themes: [{ title: 'Chosen family', text: 'Traced through the island dinners.' }],
  praised: ['Warm and funny.'], criticized: ['Sugary for some.'],
  questions: [0, 1, 2].map(i => ({ q: ['Is gentleness a politics?', 'Is Linus brave or just lucky?', 'Does the village really change?'][i],
    deeper: 'There is evidence on both sides.',
    options: [{ label: 'Yes — kindness is resistance', holds: 'The dinners change the village.', hard: 'Nothing structural changes.' },
      { label: 'No — it avoids the hard parts', holds: 'DICOMY survives.', hard: 'Linus does risk his job.' },
      { label: 'Both', holds: 'It is small and real.', hard: 'It can feel like a dodge.' }] })),
  final: ['What stays with me is the record player.']
};
async function seedBreakdown(page) {
  await page.evaluate(raw => { storeBreakdown('b1', normalizeBreakdown(raw), 1000); }, BREAKDOWN);
}

test('a debate deep dive: take a side, see the case for and against it, and open the Breakdown', async () => {
  const { ctx, page, errors } = await openApp(browser, base);
  await seedFinished(page);
  await seedBreakdown(page);
  const q = await page.evaluate(() => {
    const today = localDateStr(); let d = today, q = null;
    for (let i = 0; i < 40 && !(q && q.type === 'debate'); i++) { q = deepDivePick(d, books, mindmapDB, {}, breakdownDB); d = ddAddDays(d, 1); }
    q.date = today; deepDiveDB = { days: { [today]: q }, seenOn: {} }; ddSave();
    showView('log'); renderLogSession();
    return q;
  });
  assert.match(await page.textContent('#deepDiveCard'), /Where do you stand\?/, 'no mind map is needed');
  await page.click('#deepDiveCard');
  const sheet = page.locator('#ddSheet');
  assert.equal(await sheet.locator('.bd-opt').count(), 3);
  assert.equal(await sheet.locator('.bd-deeper').count(), 0, 'nothing is given away before a take is picked');
  await sheet.locator('.bd-opt').nth(1).click();
  assert.match(await sheet.locator('.bd-deeper').textContent(), /GOING DEEPER[\s\S]*DICOMY survives\.[\s\S]*Linus does risk his job\./);
  assert.equal(await page.evaluate(qi => breakdownDB.b1.takes[qi], q.qi), 1, 'the take is saved on the Breakdown');
  assert.equal(await page.evaluate(() => deepDiveDB.days[localDateStr()].done), true);
  await sheet.locator('text=Open the Breakdown').click();
  assert.equal(await page.isVisible('#bookHome'), true);
  assert.equal(await page.locator('#bookHome .bd-opt.on').count(), 1, 'and shows on the book’s page');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('a "what came first" question left over from before is replaced', async () => {
  const { ctx, page, errors } = await openApp(browser, base);
  await seedDive(page, 'who');
  const type = await page.evaluate(() => {
    const today = localDateStr();
    deepDiveDB.days[today] = { date: today, type: 'order', bookId: 'b1', beats: [0, 1, 2], shown: [2, 0, 1] };
    return deepDiveToday().type;
  });
  assert.notEqual(type, 'order');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('the Breakdown is written on request from the book’s page, with no mind map', async () => {
  const { ctx, page, errors } = await openApp(browser, base);
  await seedFinished(page);
  await stubClaudeScript(page, [textReply('```json\n' + JSON.stringify(BREAKDOWN) + '\n```'), { status: 529, body: { error: { message: 'Overloaded' } } }]);
  await page.evaluate(() => openBook('b1'));
  assert.deepEqual(await page.locator('#bookHome .bh-tab').allTextContents(), ['Report', 'Breakdown', 'Your notes']);
  await page.click('#bookHome .bh-tab:text-is("Breakdown")');
  await page.click('#bdCreate');
  await page.locator('#bookHome .bd-hook').waitFor();
  const req = (await page.evaluate(() => window.__reqs))[0];
  assert.match(req.messages[0].content, /Cerulean Sea/);
  assert.match(req.messages[0].content, /first person/);
  assert.doesNotMatch(req.messages[0].content, /Lucy danced|Lovely and kind/, 'the reader’s own notes are not sent');
  const labels = await page.locator('#bookHome .cp-sec-t').allTextContents();
  assert.deepEqual(labels, ['The story in 2 turning points', 'Why the ending lands', 'How everyone connects', 'The deeper themes',
    'How it’s been received', 'Three questions worth debating', 'My final interpretation']);
  assert.equal(await page.locator('#bookHome .bd-turns li').count(), 2);
  assert.match(await page.textContent('#bookHome .bd-pull'), /Home is where you are wanted/);
  // The connections map: tap a name to see only that person's ties.
  assert.equal(await page.locator('#bookHome .bd-map .bd-node').count(), 3);
  assert.equal(await page.locator('#bookHome .bd-rel').count(), 2);
  await page.locator('#bookHome .bd-node', { hasText: 'Lucy' }).click();
  assert.equal(await page.locator('#bookHome .bd-rel').count(), 1);
  assert.match(await page.textContent('#bookHome .bd-who'), /Lucy — a six-year-old Antichrist/);
  // A question opens up once a take is picked, and the take is kept.
  const q1 = page.locator('#bookHome .bd-q').nth(0);
  assert.equal(await q1.locator('.bd-deeper').count(), 0);
  await q1.locator('.bd-opt').nth(0).click();
  assert.match(await q1.locator('.bd-mine').textContent(), /The dinners change the village/);
  assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('trr_v1_breakdowns')).b1.takes[0]), 0);
  assert.equal(await page.evaluate(() => JSON.parse(gistPayload()).bd.b1.bd.turns.length), 2, 'it syncs');
  // Reopening the book lands on its Report, which shows Claude's reading and leads to the Breakdown.
  await page.click('#bookHome .bh-back');
  await page.evaluate(() => openBook('b1'));
  assert.equal(await page.textContent('#bookHome .bh-tab.on'), 'Report');
  assert.match(await page.textContent('#bookHome .rp-card.claude'), /choosing your family/);
  await page.click('#rpBreakdown');
  assert.equal(await page.textContent('#bookHome .bh-tab.on'), 'Breakdown');
  // A failed rewrite keeps the one that's there.
  await page.click('#bdRedo');
  assert.match(await page.textContent('#bdRedo'), /Tap again/);
  await page.click('#bdRedo');
  await page.locator('#bdStatus', { hasText: 'Couldn’t rewrite it' }).waitFor();
  assert.equal(await page.locator('#bookHome .bd-turns li').count(), 2);
  assert.deepEqual(errors, []);
  await ctx.close();
});

// A reply as the API streams it: server-sent events, delivered in uneven pieces
// (so one event can arrive split across two reads).
async function stubClaudeStream(page, { text, drop = false, search = true }) {
  await page.evaluate(([text, drop, search]) => {
    window.__reqs = [];
    window.fetch = async (url, opts) => {
      window.__reqs.push(JSON.parse(opts.body));
      const ev = (type, o) => `event: ${type}\ndata: ${JSON.stringify({ type, ...o })}\n\n`;
      let out = ev('message_start', { message: { usage: { input_tokens: 1000, output_tokens: 1 } } });
      let i = 0;
      if (search) {
        out += ev('content_block_start', { index: 0, content_block: { type: 'server_tool_use', id: 's1', name: 'web_search', input: {} } })
          + ev('content_block_delta', { index: 0, delta: { type: 'input_json_delta', partial_json: '{"query":"a book"}' } })
          + ev('content_block_stop', { index: 0 });
        i = 1;
      }
      out += ev('content_block_start', { index: i, content_block: { type: 'text', text: '' } });
      for (let k = 0; k < text.length; k += 400) out += ev('content_block_delta', { index: i, delta: { type: 'text_delta', text: text.slice(k, k + 400) } });
      out += ev('content_block_stop', { index: i }) + ev('message_delta', { delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 4321 } }) + ev('message_stop', {});
      const bytes = new TextEncoder().encode(drop ? out.slice(0, Math.floor(out.length * 0.6)) : out);
      const stream = new ReadableStream({ async start(c) {
        for (let p = 0; p < bytes.length; p += 997) { c.enqueue(bytes.slice(p, p + 997)); await new Promise(r => setTimeout(r, 5)); }
        if (drop) c.error(new TypeError('network error')); else c.close();
      } });
      return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    };
  }, [text, drop, search]);
}

test('a Breakdown is read as it streams in — progress shows, usage is counted, and nothing waits in silence', async () => {
  const { ctx, page, errors } = await openApp(browser, base);
  await seedFinished(page);
  await stubClaudeStream(page, { text: JSON.stringify(BREAKDOWN) });
  await page.evaluate(() => openBook('b1'));
  await page.click('#bookHome .bh-tab:text-is("Breakdown")');
  await page.click('#bdCreate');
  await page.locator('#bookHome .bd-hook').waitFor();
  const req = (await page.evaluate(() => window.__reqs))[0];
  assert.equal(req.stream, true, 'the long reply is requested as a stream');
  assert.equal((await page.evaluate(() => breakdownDB.b1.bd.turns.length)), 2);
  const usage = await page.evaluate(() => JSON.parse(localStorage.getItem('trr_v1_usage')));
  const month = Object.values(usage.months)[0];
  assert.deepEqual(month.Breakdowns, { n: 1, in: 1000, out: 4321, s: 0 }, 'counted once, under its own name');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('a Breakdown that hits its length limit says how far it got, keeps nothing, and asks for plenty of room', async () => {
  const { ctx, page, errors } = await openApp(browser, base);
  await seedFinished(page);
  await page.evaluate(() => {
    window.__reqs = [];
    window.fetch = async (url, opts) => {
      window.__reqs.push(JSON.parse(opts.body));
      const ev = (type, o) => `event: ${type}\ndata: ${JSON.stringify({ type, ...o })}\n\n`;
      const out = ev('message_start', { message: { usage: { input_tokens: 5, output_tokens: 1 } } })
        + ev('content_block_start', { index: 0, content_block: { type: 'text', text: '' } })
        + ev('content_block_delta', { index: 0, delta: { type: 'text_delta', text: '{"hook":"One two three four five' } })
        + ev('content_block_stop', { index: 0 })
        + ev('message_delta', { delta: { stop_reason: 'max_tokens' }, usage: { output_tokens: 24000 } }) + ev('message_stop', {});
      return new Response(out, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    };
  });
  await page.evaluate(() => openBook('b1'));
  await page.click('#bookHome .bh-tab:text-is("Breakdown")');
  await page.click('#bdCreate');
  await page.locator('#bdStatus', { hasText: 'ran past its length limit — 5 words of the Breakdown written, 24000 tokens used' }).waitFor();
  const req = (await page.evaluate(() => window.__reqs))[0];
  assert.ok(req.max_tokens >= 20000, 'a Breakdown is allowed far more than it needs');
  assert.match(req.messages[0].content, /Write nothing outside the JSON/);
  assert.equal(await page.evaluate(() => !!breakdownDB.b1), false);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('a Breakdown is stopped at its time limit, says so, saves nothing, and the button comes back', async () => {
  const { ctx, page, errors } = await openApp(browser, base);
  await seedFinished(page);
  await page.evaluate(() => {
    BD_TIMEOUT_MS = 600; window.__reqs = [];
    window.fetch = async (url, opts) => {
      window.__reqs.push(JSON.parse(opts.body));
      // A reply that starts and then never finishes; the abort ends it, as it would for real.
      const stream = new ReadableStream({ start(c) {
        c.enqueue(new TextEncoder().encode('event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":5}}}\n\n'));
        opts.signal.addEventListener('abort', () => c.error(new DOMException('aborted', 'AbortError')));
      } });
      return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    };
  });
  await page.evaluate(() => openBook('b1'));
  await page.click('#bookHome .bh-tab:text-is("Breakdown")');
  await page.click('#bdCreate');
  await page.locator('#bdStatus', { hasText: /ran past 0 minutes, so it was stopped/ }).waitFor();
  assert.equal(await page.evaluate(() => !!breakdownDB.b1), false);
  assert.equal(await page.isDisabled('#bdCreate'), false);
  const req = (await page.evaluate(() => window.__reqs))[0];
  assert.equal(req.tools[0].max_uses, 3, 'at most three searches');
  assert.match(req.messages[0].content, /Search at most three times/);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('a Breakdown gets two rounds of searching, not four', async () => {
  const { ctx, page, errors } = await openApp(browser, base);
  await seedFinished(page);
  const searching = { body: { stop_reason: 'pause_turn', content: [{ type: 'server_tool_use', id: 's', name: 'web_search', input: { query: 'x' } }] } };
  await stubClaudeScript(page, [searching, searching, searching, searching]);
  await page.evaluate(() => openBook('b1'));
  await page.click('#bookHome .bh-tab:text-is("Breakdown")');
  await page.click('#bdCreate');
  await page.locator('#bdStatus', { hasText: /search allowance ran out/ }).waitFor();
  assert.equal((await page.evaluate(() => window.__reqs)).length, 2, 'it did not keep going');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('a Breakdown whose connection drops part-way says so, keeps nothing half-made, and can be retried', async () => {
  const { ctx, page, errors } = await openApp(browser, base);
  await seedFinished(page);
  await stubClaudeStream(page, { text: JSON.stringify(BREAKDOWN), drop: true });
  await page.evaluate(() => openBook('b1'));
  await page.click('#bookHome .bh-tab:text-is("Breakdown")');
  await page.click('#bdCreate');
  await page.locator('#bdStatus', { hasText: 'connection dropped part-way' }).waitFor();
  assert.equal(await page.evaluate(() => !!breakdownDB.b1), false, 'a half-written reply is never saved');
  assert.equal(await page.isDisabled('#bdCreate'), false, 'and the button is back');
  await stubClaudeStream(page, { text: JSON.stringify(BREAKDOWN) });
  await page.click('#bdCreate');
  await page.locator('#bookHome .bd-hook').waitFor();
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('"Argue it out" opens the book club on that question and the take picked', async () => {
  const { ctx, page, errors } = await openApp(browser, base);
  await seedFinished(page);
  await seedBreakdown(page);
  await stubClaudeScript(page, [textReply('I’d push back: DICOMY is still standing at the end. Does that bother you?')]);
  await page.evaluate(() => openBook('b1'));
  await page.click('#bookHome .bh-tab:text-is("Breakdown")');
  const q1 = page.locator('#bookHome .bd-q').nth(0);
  await q1.locator('.bd-opt').nth(0).click();
  await q1.locator('.bd-talk').click();
  assert.match(await page.textContent('#clubLog'), /You went with “Yes — kindness is resistance”\. Nothing structural changes\. So what makes you hold it anyway\?/, 'the opening costs nothing');
  await page.fill('#clubInput', 'Because the village does change.');
  await page.click('#clubSend');
  await page.locator('#clubLog .club-msg.them', { hasText: 'DICOMY is still standing' }).waitFor();
  const req = (await page.evaluate(() => window.__reqs))[0];
  assert.match(req.system, /book club debate about "The House in the Cerulean Sea"/);
  assert.match(req.messages[0].content, /Is gentleness a politics\?[\s\S]*My take: Yes/);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('a Breakdown shipped with the app lands on its finished book', async () => {
  const { ctx, page, errors } = await openApp(browser, base);
  await seedFinished(page);
  await page.route('**/breakdowns.json', r => r.fulfill({ contentType: 'application/json',
    body: JSON.stringify({ v: 1, items: [{ title: 'The House in the Cerulean Sea', author: 'TJ Klune', at: 5000, bd: BREAKDOWN }] }) }));
  await page.evaluate(() => loadShippedBreakdowns());
  await page.waitForFunction(() => breakdownDB.b1);
  assert.equal(await page.evaluate(() => breakdownDB.b1.from), 'shipped');
  await page.evaluate(() => openBook('b1'));
  assert.match(await page.textContent('#bookHome .rp-card.claude'), /choosing your family/, 'the Report shows it');
  await page.click('#bookHome .bh-tab:text-is("Breakdown")');
  assert.match(await page.textContent('#bookHome .bd-hook'), /choosing your family/);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('"think about it" saves a thought to that book\'s journal', async () => {
  const { ctx, page, errors } = await openApp(browser, base);
  const q = await seedDive(page, 'think');
  await page.click('#deepDiveCard');
  await page.click('#ddSheet >> text=Save to journal');
  assert.equal(await page.evaluate(() => (journalDB.b1 || []).length), 0, 'nothing written, nothing saved');
  await page.fill('#ddNote', 'Family is chosen.');
  await page.click('#ddSheet >> text=Save to journal');
  await page.locator('#ddSheet .dd-reveal', { hasText: 'Family is chosen.' }).waitFor();
  const entry = await page.evaluate(() => journalDB.b1[0]);
  assert.match(entry.text, /Family is chosen\./);
  assert.equal(entry.date, await page.evaluate(() => localDateStr()));
  assert.ok(await page.evaluate(id => mindmapDB.b1.seen.includes(id), q.nodeId));
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('"Not today" hides the card until tomorrow, and Escape closes the sheet', async () => {
  const { ctx, page } = await openApp(browser, base);
  await seedDive(page, 'who');
  await page.click('#deepDiveCard');
  await page.keyboard.press('Escape');
  assert.ok(!(await page.locator('#ddSheet').isVisible()));
  await page.click('#deepDiveCard');
  await page.click('#ddSheet >> text=Not today');
  assert.equal(await page.locator('#deepDiveCard').count(), 0);
  await page.reload(); await page.waitForFunction(() => typeof window.saveBook === 'function');
  await page.evaluate(() => { showView('log'); renderLogSession(); });
  assert.equal(await page.locator('#deepDiveCard').count(), 0);
  await ctx.close();
});

test('markup in a map is shown as text in the deep dive', async () => {
  const { ctx, page, errors } = await openApp(browser, base);
  const evil = '<img src=x onerror="window.__pwned=1">';
  await seedDive(page, 'who', { emblem: '📖', branches: [{ label: 'X', nodes: [
    { title: evil, remind: evil + ' is here' }, { title: 'B', remind: 'b' }, { title: 'C', remind: 'c' }] }] });
  await page.click('#deepDiveCard');
  await page.locator('#ddSheet .dd-opt').first().click();
  assert.equal(await page.evaluate(() => window.__pwned), undefined);
  assert.equal(await page.locator('#ddView img').count(), 0);
  assert.deepEqual(errors, []);
  await ctx.close();
});

// ── Map summaries ────────────────────────────────────────────────────────

// Claude answers from a queue, for tests that need a map and then a summary.
async function stubClaudeQueue(page, replies) {
  const calls = [];
  await page.exposeFunction('__claudeQueued', body => { calls.push(JSON.parse(body)); });
  await page.evaluate(replies => {
    window.__replies = replies;
    window.fetch = async (url, opts) => {
      await window.__claudeQueued(opts.body);
      const r = window.__replies.shift();
      return new Response(JSON.stringify({ content: [{ type: 'text', text: r }] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    };
  }, replies);
  return calls;
}

const SUMMARY = { line: 'Family is something you choose.', story: ['Linus goes to the island.', 'He falls for the house.'],
  ideas: [{ title: 'Chosen family', text: 'Care over blood.' }], ending: 'He goes back to stay.', worth: 'A sequel exists.' };

test('the Summary button opens the one line, story, ideas, ending and context', async () => {
  const { ctx, page, errors } = await openApp(browser, base);
  await seedFinished(page);
  await stubClaude(page, JSON.stringify({ ...JSON.parse(MAP_REPLY), summary: SUMMARY }));
  await makeMap(page);
  await page.click('#mmSummaryBtn');
  const sheet = page.locator('#mmSheet');
  await sheet.locator('.sm-line', { hasText: 'Family is something you choose.' }).waitFor();
  const labels = await sheet.locator('.mm-s-lbl').allTextContents();
  assert.deepEqual(labels, ['IN ONE LINE', 'THE STORY', 'WHAT IT’S REALLY GETTING AT', 'THE ENDING, EXPLAINED', 'WORTH KNOWING']);
  assert.equal(await sheet.locator('.sm-para').count(), 2);
  assert.match(await sheet.locator('.mm-s-title').textContent(), /The House in the Cerulean Sea, in short/);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('new maps ask Claude for a summary too', async () => {
  const { ctx, page } = await openApp(browser, base);
  await seedFinished(page);
  const calls = await stubClaude(page, MAP_REPLY);
  await makeMap(page);
  assert.match(calls[0].messages[0].content, /"summary":\{"line"/);
  await ctx.close();
});

test('an older map without a summary can have one written, keeping what was explored', async () => {
  const { ctx, page, errors } = await openApp(browser, base);
  await seedFinished(page);
  const calls = await stubClaudeQueue(page, [MAP_REPLY, JSON.stringify(SUMMARY)]);
  await makeMap(page);
  await page.evaluate(() => { mindmapDB.b1.seen = ['lucy']; save(SK.maps, mindmapDB); });
  await page.click('#mmSummaryBtn');
  await page.click('#mmSumCreate');
  await page.locator('#mmSheet .sm-line', { hasText: 'Family is something you choose.' }).waitFor();
  assert.equal(calls.length, 2);
  assert.match(calls[1].messages[0].content, /Spoilers are fine/);
  const stored = await storedMaps(page);
  assert.equal(stored.b1.map.summary.line, 'Family is something you choose.');
  assert.deepEqual(stored.b1.seen, ['lucy']);
  assert.equal(stored.b1.map.branches.length, 5, 'the map itself is untouched');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('a failed summary explains itself and can be retried; no key explains what to do', async () => {
  const { ctx, page } = await openApp(browser, base);
  await seedFinished(page);
  await stubClaudeQueue(page, [MAP_REPLY, 'not json']);
  await makeMap(page);
  await page.click('#mmSummaryBtn');
  await page.click('#mmSumCreate');
  await page.locator('#mmSumStatus', { hasText: 'Couldn’t write it' }).waitFor();
  assert.ok(!(await page.locator('#mmSumCreate').isDisabled()));
  await page.evaluate(() => { localStorage.removeItem(SK.api); closeMindmapSheet(); showMindmapSummary(); });
  assert.match(await page.textContent('#mmSheet'), /Add your Anthropic API key/);
  assert.equal(await page.locator('#mmSumCreate').count(), 0);
  await ctx.close();
});

test('a map file with summaries imports without resetting explored bubbles', async () => {
  const { ctx, page } = await openApp(browser, base);
  await seedFinished(page);
  await stubClaude(page, MAP_REPLY);
  await makeMap(page);
  await page.evaluate(() => { mindmapDB.b1.seen = ['lucy', 'talia']; save(SK.maps, mindmapDB); });
  const map = { ...JSON.parse(MAP_REPLY), summary: SUMMARY };
  const file = JSON.stringify({ version: 2, books: [], maps: { b1: { map, createdAt: 1, updatedAt: Date.now() + 1000, seen: [] } } });
  await page.evaluate(() => { closeMindmap(); showView('settings'); });
  await page.setInputFiles('#importFile', { name: 'summaries.json', mimeType: 'application/json', buffer: Buffer.from(file) });
  await page.waitForFunction(() => mindmapDB.b1.map.summary);
  await page.locator('.toast', { hasText: '1 mind map(s) updated' }).first().waitFor();
  assert.deepEqual((await storedMaps(page)).b1.seen.sort(), ['lucy', 'talia']);
  await ctx.close();
});

// ── Finishing a book on Today ────────────────────────────────────────────

test('finishing a book on Today goes straight to its final review', async () => {
  const { ctx, page, errors } = await openApp(browser, base);
  await page.evaluate(() => {
    books = [{ id: 'f1', title: 'Dune', author: 'Frank Herbert', status: 'reading', addedAt: 1, updatedAt: 1 }];
    save(SK.books, books); showView('log'); renderLogSession();
  });
  await page.evaluate(() => toggleLogCard('f1'));
  await page.locator('#logcard-f1 .log-end .fin').click();
  await page.locator('.final-review-tip').waitFor();
  assert.equal(await page.evaluate(() => books[0].status), 'read');
  assert.equal(await page.evaluate(() => document.activeElement.id), 'beReview');
  await page.fill('#beReview', 'A classic for a reason.');
  await page.click('#bookEdit .be-star >> nth=3');
  assert.equal(await page.inputValue('#beReview'), 'A classic for a reason.', 'rating doesn’t disturb the typing');
  await page.click('#beBack');                      // leaving saves it
  await page.waitForFunction(() => !bookEditOpen());
  assert.deepEqual(await page.evaluate(() => [books[0].notes, books[0].rating]), ['A classic for a reason.', 4]);
  // The prompt doesn't linger on the next open.
  await page.evaluate(() => openBookEdit('f1', 'review'));
  assert.equal(await page.locator('.final-review-tip').count(), 0);
  assert.match(await page.textContent('.be-prose'), /A classic/);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('a book is set aside from Today: page kept, why asked, listed under Did not finish, and undone', async () => {
  const { ctx, page, errors } = await openApp(browser, base);
  await page.evaluate(() => {
    books = [{ id: 'd1', title: 'Slow Road', author: 'X', status: 'reading', lists: [], loans: [], pages: 200, addedAt: 1, updatedAt: 1 }];
    save(SK.books, books); showView('log'); renderLogSession(); toggleLogCard('d1');
  });
  await page.fill('#ls-page-d1', '50');
  await page.click('#logwhen-d1 [data-when="yesterday"]');
  await page.click('#logcard-d1 .log-end button:has-text("Did not finish")');
  assert.match(await page.textContent('.final-review-tip'), /Set aside at 25%\. Why did you stop/);
  await page.fill('#beReview', 'Too slow for me.');
  await page.click('#beBack');
  await page.waitForFunction(() => !bookEditOpen());
  const yest = await page.evaluate(() => ddAddDays(localDateStr(), -1));
  assert.deepEqual(await page.evaluate(() => [books[0].status, books[0].date, books[0].notes, progressDB.d1.find(e => e.type === 'pages').cur]), ['dnf', yest, 'Too slow for me.', 50]);
  assert.equal(await page.locator('#logcard-d1').count(), 0, 'off Today');
  await page.evaluate(() => { location.hash = '#list-dnf'; });
  await page.waitForSelector('#view-list.active .ls-book');
  assert.match(await page.textContent('#view-list .ls-book'), /Slow Road[^]*stopped at 25%[^]*Too slow for me\./);
  // With nothing typed it still works, and Undo puts it back.
  await page.evaluate(() => { Object.assign(books[0], { status: 'reading', lists: [], date: '', notes: '' }); save(SK.books, books); showView('log'); });
  await page.waitForFunction(() => location.hash === '#log' && document.getElementById('view-log').classList.contains('active') && document.getElementById('logcard-d1'));
  await page.waitForTimeout(200); // the page change redraws Today once more
  await page.evaluate(() => toggleLogCard('d1'));
  await page.click('#logcard-d1 .log-end button:has-text("Did not finish")');
  assert.equal(await page.locator('.toast.err').count(), 0);
  await page.locator('.toast:has-text("set aside") button').last().click();
  assert.deepEqual(await page.evaluate(() => [books[0].status, books[0].lists, books[0].date]), ['reading', [], '']);
  assert.deepEqual(errors, []);
  await ctx.close();
});

// ── Storage check ────────────────────────────────────────────────────────

test('Settings shows storage by owner, and clears old Reading Room copies in two taps', async () => {
  const { ctx, page, errors } = await openApp(browser, base);
  await addBook(page, 'Dune', 'Frank Herbert');
  await page.evaluate(() => {
    localStorage.setItem('trr4_books', JSON.stringify([{ title: 'old' }]) + 'x'.repeat(200000));
    localStorage.setItem('trr_covers', 'y'.repeat(50000));
    localStorage.setItem('howlers_v3_data', 'z'.repeat(80000));
    showView('settings');
  });
  const card = page.locator('#storageCard');
  assert.match(await card.textContent(), /of about 5 MB used/);
  assert.match(await card.textContent(), /Reading Room — old versions/);
  assert.match(await card.textContent(), /Another app \(howlers…\)/);
  assert.match(await card.textContent(), /trr4_books/, 'biggest items are named');
  const btn = page.locator('#storageClearOld');
  await btn.click();
  assert.match(await page.textContent('#storageClearOld'), /Tap again/);
  assert.ok(await page.evaluate(() => localStorage.getItem('trr4_books') !== null), 'one tap clears nothing');
  await page.click('#storageClearOld');
  await page.locator('.toast', { hasText: 'Freed' }).first().waitFor();
  const left = await page.evaluate(() => ({ old4: localStorage.getItem('trr4_books'), old: localStorage.getItem('trr_covers'),
    other: localStorage.getItem('howlers_v3_data')?.length, books: JSON.parse(localStorage.getItem('trr_v1_books')).length }));
  assert.equal(left.old4, null);
  assert.equal(left.old, null);
  assert.equal(left.other, 80000, 'another app\'s data is never touched');
  assert.equal(left.books, 1, 'the current library is untouched');
  assert.equal(await page.locator('#storageClearOld').count(), 0);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('with nothing old to clear, no button — and a full phone points at the other apps', async () => {
  const { ctx, page } = await openApp(browser, base);
  await addBook(page, 'Dune', 'Frank Herbert');
  await page.evaluate(() => { localStorage.setItem('family_photos', 'p'.repeat(4300000)); showView('settings'); });
  assert.equal(await page.locator('#storageClearOld').count(), 0);
  assert.match(await page.textContent('#storageCard'), /Most of this space is used by your other apps/);
  await ctx.close();
});

test('clearing old copies saves what was stuck in memory while storage was full', async () => {
  const { ctx, page } = await openApp(browser, base);
  await addBook(page, 'Dune', 'Frank Herbert');
  await page.evaluate(() => {
    localStorage.setItem('trr3_books', '[]');
    // A sync merged a book in while storage was full: it's in memory only.
    books.push({ id: 'mem', title: 'Only In Memory', author: 'A', status: 'unread', addedAt: 2, updatedAt: 2 });
    showView('settings');
  });
  await page.click('#storageClearOld'); await page.click('#storageClearOld');
  await page.locator('.toast', { hasText: 'saved on this phone again' }).first().waitFor();
  assert.ok(await page.evaluate(() => JSON.parse(localStorage.getItem('trr_v1_books')).some(b => b.id === 'mem')));
  await ctx.close();
});

// ── Help in the sentence test ────────────────────────────────────────────

const coquettish = { word: 'coquettish', definition: 'Flirtatious and playfully teasing.', pos: 'adjective', box: 3, reviews: 3,
  syll: 'co·quet·tish', pron: 'kō-ˈke-tish', sentence: 'David fluttered his lashes in a boozy, coquettish way.' };

test('hints build up — shape, sound, then half the letters — without giving away the syllables', async () => {
  const { ctx, page, errors } = await openApp(browser, base);
  await page.evaluate(() => { window.__said = []; speakWord = (w) => window.__said.push(w); });
  await seedVocab(page, [coquettish]);
  await page.evaluate(() => startVocabQuiz());
  assert.equal(await page.locator('#vqHints .vq-tile').count(), 0, 'no hints until asked');
  await page.click('#vqHint');
  assert.equal(await page.locator('#vqHints .vq-tile').count(), 10);
  assert.equal(await page.locator('#vqHints .vq-tile.shown').count(), 1);
  assert.equal(await page.locator('#vqHints .vq-tile.shown').textContent(), 'c');
  assert.match(await page.textContent('#vqHints'), /10 letters · 3 syllables/);
  assert.doesNotMatch(await page.textContent('#vqHints'), /co·quet·tish/, 'the syllables would spell it out');
  await page.click('#vqHint');
  assert.match(await page.textContent('#vqHints'), /kō-ˈke-tish/);
  assert.deepEqual(await page.evaluate(() => window.__said), ['coquettish'], 'the second hint says it aloud');
  await page.click('#vqHint');
  assert.equal(await page.locator('#vqHints .vq-tile.shown').count(), 5);
  assert.ok(await page.locator('#vqHint').isDisabled());
  await page.fill('#vqAnswer', 'coquettish');
  await page.press('#vqAnswer', 'Enter');
  assert.match(await page.textContent('.vq-feedback'), /Right — with a little help/);
  const w = (await storedVocab(page))[0];
  assert.equal(w.box, 3, 'helped: held in place, not moved up');
  assert.equal(w.lapses || 0, 0, 'and not counted as a miss');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('a near-miss spelling gets one more try, and the breakdown shows the slip', async () => {
  const { ctx, page, errors } = await openApp(browser, base);
  await seedVocab(page, [coquettish]);
  await page.evaluate(() => startVocabQuiz());
  await page.fill('#vqAnswer', 'coquetish');
  await page.press('#vqAnswer', 'Enter');
  assert.match(await page.textContent('#vqNearMiss'), /So close — check the spelling/);
  assert.ok(!(await page.locator('#vqAnswer').isDisabled()), 'still answerable');
  await page.fill('#vqAnswer', 'coquettish');
  await page.press('#vqAnswer', 'Enter');
  assert.match(await page.textContent('.vq-feedback'), /Right on the second try/);
  assert.equal((await storedVocab(page))[0].box, 3);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('a wrong word gets no second try, and the spelling shows the letters it missed', async () => {
  const { ctx, page, errors } = await openApp(browser, base);
  await seedVocab(page, [coquettish]);
  await page.evaluate(() => startVocabQuiz());
  await page.fill('#vqAnswer', 'croquette');
  await page.press('#vqAnswer', 'Enter');
  assert.match(await page.textContent('.vq-feedback'), /The word was “coquettish”/);
  assert.equal(await page.locator('#vqSpell b.miss').allTextContents().then(a => a.join('')), 'ish');
  assert.match(await page.textContent('#vqSpell'), /you typed “croquette”/);
  assert.equal((await storedVocab(page))[0].box, 0, 'wrong is still wrong');
  assert.deepEqual(errors, []);
  await ctx.close();
});

// ── Reception, sources and web search ────────────────────────────────────

// Claude answers through a scripted list of {status, body} responses; each
// request body is recorded so tests can see what was asked.
async function stubClaudeScript(page, script) {
  await page.evaluate(script => {
    window.__reqs = []; window.__script = script;
    window.fetch = async (url, opts) => {
      window.__reqs.push(JSON.parse(opts.body));
      const r = window.__script.shift();
      return new Response(JSON.stringify(r.body), { status: r.status || 200, headers: { 'Content-Type': 'application/json' } });
    };
  }, script);
}
const textReply = (text, extra = {}) => ({ body: { content: [{ type: 'text', text }], stop_reason: 'end_turn', ...extra } });

test('the Summary shows reception & critique and the sources Claude cited', async () => {
  const { ctx, page, errors } = await openApp(browser, base);
  await seedFinished(page);
  const map = { ...JSON.parse(MAP_REPLY), summary: { ...SUMMARY,
    reception: { praised: ['Warm, funny, kind.'], criticized: ['Its premise echoes real history it never reckons with.'], debates: ['Is it too gentle?'], recognition: 'A long-running bestseller.' } } };
  const json = JSON.stringify(map), cut = json.indexOf('"line"');
  await stubClaudeScript(page, [{ body: { stop_reason: 'end_turn', content: [
    { type: 'server_tool_use', id: 's1', name: 'web_search', input: { query: 'review' } },
    { type: 'web_search_tool_result', tool_use_id: 's1', content: [{ type: 'web_search_result', url: 'https://example.org/r', title: 'Searched only' }] },
    { type: 'text', text: json.slice(0, cut) },
    { type: 'text', text: json.slice(cut, cut + 40), citations: [{ type: 'web_search_result_location', url: 'https://news.example.com/review', title: 'A Review' }] },
    { type: 'text', text: json.slice(cut + 40) }] } }]);
  await makeMap(page);
  await page.click('#mmSummaryBtn');
  const sheet = page.locator('#mmSheet');
  await sheet.locator('.sm-rec').waitFor();
  assert.match(await sheet.textContent(), /Praised for.*Warm, funny, kind\..*Criticized for.*never reckons with\..*Debated.*too gentle/s);
  assert.match(await sheet.textContent(), /A long-running bestseller/);
  const link = sheet.locator('.sm-src a');
  assert.equal(await link.count(), 1, 'cited pages win over pages merely searched');
  assert.equal(await link.getAttribute('href'), 'https://news.example.com/review');
  assert.equal(await link.getAttribute('rel'), 'noopener noreferrer');
  assert.match(await sheet.locator('.sm-src').textContent(), /A Review · news\.example\.com/);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('if web search isn\'t available on the account, the map is made without it', async () => {
  const { ctx, page } = await openApp(browser, base);
  await seedFinished(page);
  await stubClaudeScript(page, [{ status: 400, body: { error: { message: 'web_search is not enabled for this organization' } } }, textReply(MAP_REPLY)]);
  await makeMap(page);
  const reqs = await page.evaluate(() => window.__reqs);
  assert.equal(reqs.length, 2);
  assert.ok(reqs[0].tools, 'first try offers search');
  assert.equal(reqs[1].tools, undefined, 'second try goes without');
  await ctx.close();
});

test('a search that pauses is resumed, and the reply is read from every turn', async () => {
  const { ctx, page } = await openApp(browser, base);
  await seedFinished(page);
  const half = Math.floor(MAP_REPLY.length / 2);
  await stubClaudeScript(page, [
    { body: { stop_reason: 'pause_turn', content: [{ type: 'server_tool_use', id: 's1', name: 'web_search', input: {} }, { type: 'text', text: MAP_REPLY.slice(0, half) }] } },
    textReply(MAP_REPLY.slice(half))]);
  await makeMap(page);
  const reqs = await page.evaluate(() => window.__reqs);
  assert.equal(reqs.length, 2);
  assert.equal(reqs[1].messages.length, 2, 'the paused turn is sent back');
  assert.equal(reqs[1].messages[1].role, 'assistant');
  assert.equal(await page.locator('#mmMap .mm-node').count(), 18);
  await ctx.close();
});

test('a summary written for an older map asks for reception and can search', async () => {
  const { ctx, page } = await openApp(browser, base);
  await seedFinished(page);
  await stubClaudeScript(page, [textReply(MAP_REPLY), textReply(JSON.stringify({ line: 'x', reception: { praised: ['p'] } }))]);
  await makeMap(page);
  await page.click('#mmSummaryBtn');
  await page.click('#mmSumCreate');
  await page.locator('#mmSheet .sm-rec').waitFor();
  const req = (await page.evaluate(() => window.__reqs))[1];
  assert.match(req.messages[0].content, /"reception":/);
  assert.equal(req.tools?.[0]?.name, 'web_search');
  await ctx.close();
});

// ── Companion ────────────────────────────────────────────────────────────

const COMPANION = {
  form: 'fiction',
  overview: ['A found-family fable about a caseworker and a house of magical children.'],
  moments: [
    { title: 'Linus is summoned', where: 'Chapter 1', text: 'Extremely Upper Management send Linus to Marsyas Island.', why: 'It starts him out of his grey life.' },
    { title: 'Lucy’s records', text: 'Lucy and Linus bond over old records.', why: 'Trust begins.' }],
  themes: [{ title: 'Chosen family', text: 'Traced through the island dinners.', readings: 'Some read it as too gentle.' }],
  arcs: [{ name: 'Linus', text: 'From rule-bound to brave.' }],
  ending: 'Linus chooses the island.',
  strengths: ['Warmth.'], weaknesses: ['Sugary for some.'],
  conversation: [{ who: 'Critics of the premise', text: 'Noted echoes of the Sixties Scoop.' }],
  questions: ['Is gentleness a politics?']
};

test('the Companion is written on request, laid out by form, and survives a remake', async () => {
  const { ctx, page, errors } = await openApp(browser, base);
  await seedFinished(page);
  await stubClaudeScript(page, [textReply(MAP_REPLY), textReply('```json\n' + JSON.stringify(COMPANION) + '\n```'), textReply(MAP_REPLY)]);
  await makeMap(page);
  await page.click('#mmCompanionBtn');
  assert.match(await page.textContent('#mmSheet'), /central moments in order/, 'a fiction map explains what it will get');
  await page.click('#mmCpCreate');
  await page.locator('#mmSheet .cp-moments').waitFor();
  const req = (await page.evaluate(() => window.__reqs))[1];
  assert.match(req.messages[0].content, /Cerulean Sea/);
  assert.match(req.messages[0].content, /"moments":/);
  assert.doesNotMatch(req.messages[0].content, /Lucy danced|Lovely and kind/);
  assert.equal(req.tools?.[0]?.name, 'web_search');
  const labels = await page.locator('#mmSheet .cp-sec-t').allTextContents();
  assert.deepEqual(labels.slice(0, 3), ['What kind of book this is', 'Central moments', 'Themes, traced']);
  assert.ok(labels.includes('Character arcs') && labels.includes('The critical conversation'));
  assert.ok(!labels.some(l => /argument/i.test(l)), 'no empty argument section for a novel');
  assert.match(await page.textContent('#mmSheet .cp-kicker'), /A NOVEL/);
  assert.equal(await page.textContent('#mmSheet .cp-num >> nth=0'), '01');
  assert.equal(await page.locator('#mmSheet .cp-moments li').count(), 2);
  assert.equal(await page.locator('#mmSheet .cp-toc .mm-chip').count(), labels.length, 'contents chips for each section');
  assert.equal((await storedMaps(page)).b1.map.companion.moments[0].title, 'Linus is summoned');

  // Remaking the map keeps the Companion.
  await page.evaluate(() => closeMindmapSheet());
  await page.click('#mmRegen'); await page.click('#mmRegen');
  await page.waitForFunction(() => (window.__reqs || []).length === 3 && document.getElementById('mmBody').style.display === 'block');
  assert.equal((await storedMaps(page)).b1.map.companion.moments.length, 2);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('an essay’s Companion leads with its argument, and leaps are marked', async () => {
  const { ctx, page } = await openApp(browser, base);
  await seedFinished(page);
  await page.evaluate(raw => {
    const map = normalizeMindmap({ ...raw, kind: 'nonfiction', companion: { form: 'argument', overview: ['Two letters.'], context: 'Written in 1962.',
      argument: [{ claim: 'Innocence is the crime.', support: 'Willed ignorance.', gap: 'Says little about institutions.' }],
      moments: [{ title: 'A burning house', text: 'He asks if he wants to be integrated into a burning house.' }] } });
    mindmapDB = { b1: { map, createdAt: 1, updatedAt: 1, seen: [] } }; save(SK.maps, mindmapDB);
    openMindmap('b1'); showMindmapCompanion();
  }, JSON.parse(MAP_REPLY));
  const labels = await page.locator('#mmSheet .cp-sec-t').allTextContents();
  assert.deepEqual(labels, ['What it argues', 'When, why, for whom', 'The argument, step by step', 'Key passages']);
  assert.match(await page.textContent('#mmSheet .cp-arg'), /Where it leaps\s*Says little about institutions/);
  assert.deepEqual(await page.locator('#mmSheet .cp-toc button').allTextContents(), ['Overview', 'Context', 'Argument', 'Moments']);
  await ctx.close();
});

test('a "key moment" deep dive: recall, reveal, rate, and open the Companion', async () => {
  const { ctx, page, errors } = await openApp(browser, base);
  const q = await seedDive(page, 'moment', { ...JSON.parse(MAP_REPLY), companion: COMPANION });
  assert.match(await page.textContent('#deepDiveCard'), /Remember this moment\?/);
  await page.click('#deepDiveCard');
  const sheet = page.locator('#ddSheet');
  const m = COMPANION.moments[q.moment];
  assert.match(await sheet.locator('.dd-q').textContent(), new RegExp(m.title));
  assert.doesNotMatch(await sheet.textContent(), new RegExp(m.text), 'the answer is hidden until asked');
  await page.click('#ddShow');
  assert.match(await sheet.textContent(), new RegExp(m.text));
  await sheet.locator('.dd-opt', { hasText: 'Partly' }).click();
  await sheet.locator('.dd-verdict').waitFor();
  assert.equal(await page.evaluate(() => deepDiveDB.days[localDateStr()].recall), 'some');
  await sheet.locator('text=Open the Companion').click();
  await page.locator('#mmSheet .cp-moments').waitFor();
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('a Companion can be rewritten with two taps, and a failed rewrite keeps the old one', async () => {
  const { ctx, page } = await openApp(browser, base);
  await seedFinished(page);
  await stubClaudeScript(page, [textReply(MAP_REPLY), textReply(JSON.stringify(COMPANION)), { status: 529, body: { error: { message: 'Overloaded' } } },
    textReply(JSON.stringify({ ...COMPANION, moments: [{ title: 'A new moment', text: 'Rewritten.' }] }))]);
  await makeMap(page);
  await page.click('#mmCompanionBtn'); await page.click('#mmCpCreate');
  await page.locator('#mmSheet .cp-moments').waitFor();
  await page.click('#mmCpRedo');
  assert.match(await page.textContent('#mmCpRedo'), /Tap again/, 'one tap only arms it');
  assert.equal((await page.evaluate(() => window.__reqs)).length, 2);
  await page.click('#mmCpRedo');
  await page.locator('#mmCpStatus', { hasText: 'Couldn’t write it' }).waitFor();
  assert.equal((await storedMaps(page)).b1.map.companion.moments.length, 2, 'the old one is kept');
  await page.click('#mmCpRedo'); await page.click('#mmCpRedo');
  await page.locator('#mmSheet .cp-mt', { hasText: 'A new moment' }).waitFor();
  assert.equal((await storedMaps(page)).b1.map.companion.moments[0].title, 'A new moment');
  await ctx.close();
});

test('the deep dive card shows the book cover, falling back to the emblem', async () => {
  const { ctx, page, errors } = await openApp(browser, base);
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
  await page.route('https://covers.example/**', r => r.request().url().endsWith('ok.png')
    ? r.fulfill({ status: 200, contentType: 'image/png', body: png }) : r.fulfill({ status: 404, body: '' }));
  await seedDive(page, 'who');
  assert.equal(await page.locator('#deepDiveCard .dd-badge img').count(), 0, 'no cover saved: the emblem');
  await page.evaluate(() => { coversDB.b1 = 'https://covers.example/ok.png'; renderLogSession(); });
  await page.locator('#deepDiveCard .dd-badge.cover img').waitFor();
  await page.click('#deepDiveCard');
  await page.locator('#ddSheet .dd-emb.cover img').waitFor();
  await page.evaluate(() => { closeDeepDive(); coversDB.b1 = 'https://covers.example/broken.png'; renderLogSession(); });
  await page.waitForFunction(() => !document.querySelector('#deepDiveCard .dd-badge img'));
  assert.equal(await page.textContent('#deepDiveCard .dd-badge'), await page.evaluate(() => mindmapDB.b1.map.emblem), 'a broken image falls back');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('opening the last book on Today scrolls its contents into view, clear of the camera button', async () => {
  const { ctx, page, errors } = await openApp(browser, base);
  await page.setViewportSize({ width: 412, height: 915 });
  await page.evaluate(() => {
    books = ['A', 'B', 'C', 'D'].map((t, i) => ({ id: 'r' + i, title: 'Book ' + t, author: 'X', status: 'reading', addedAt: i, updatedAt: i }));
    save(SK.books, books); showView('log'); renderLogSession(); window.scrollTo(0, 0);
  });
  await page.evaluate(() => document.getElementById('logcard-r3').querySelector('[id^="logchev-"]').click());
  await page.waitForFunction(() => document.getElementById('logexpand-r3').style.display === 'block');
  await page.waitForTimeout(1500); // smooth scroll, and the second nudge
  const pos = await page.evaluate(() => {
    const card = document.getElementById('logcard-r3').getBoundingClientRect(), fab = document.getElementById('fab').getBoundingClientRect();
    return { cardTop: card.top, cardBottom: card.bottom, fabTop: fab.top, vh: innerHeight };
  });
  assert.ok(pos.cardTop >= 0, 'the card title stays on screen');
  assert.equal(await page.evaluate(() => document.activeElement && document.activeElement.id), 'ls-page-r3', 'Current page is ready to type into');
  assert.ok(pos.cardBottom <= pos.fabTop || pos.cardTop <= 12, `the opened card ends above the camera button (${JSON.stringify(pos)})`);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('Today lists the book furthest along first; books with nothing logged go last', async () => {
  const { ctx, page, errors } = await openApp(browser, base);
  const order = await page.evaluate(() => {
    books = [{ id: 'n', title: 'Not started', status: 'reading', addedAt: 1, updatedAt: 1 },
             { id: 'a', title: 'Audio 85%', status: 'reading', addedAt: 2, updatedAt: 2 },
             { id: 'p', title: 'Pages 40%', status: 'reading', addedAt: 3, updatedAt: 3 },
             { id: 'r', title: 'Finished', status: 'read', addedAt: 4, updatedAt: 4 },
             { id: 'q', title: 'Pages 4%', status: 'reading', addedAt: 5, updatedAt: 5 }];
    progressDB = {
      a: [{ date: '2026-11-01', type: 'audio', cur: 85, total: 100 }],
      p: [{ date: '2026-11-01', type: 'pages', cur: 40, total: 100 }],
      q: [{ date: '2026-11-01', type: 'pages', cur: 12, total: 300 }]
    };
    save(SK.books, books); save(SK.prog, progressDB);
    showView('log'); renderLogSession();
    return [...document.querySelectorAll('[id^="logcard-"]')].map(e => e.id.slice(8));
  });
  assert.deepEqual(order, ['a', 'p', 'q', 'n']);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('opening a Today card selects the current page, ready to overwrite', async () => {
  const { ctx, page } = await openApp(browser, base);
  await page.evaluate(() => {
    books = [{ id: 'b', title: 'Fruit Fly', status: 'reading', addedAt: 1, updatedAt: 1 }];
    progressDB = { b: [{ date: '2026-11-01', type: 'pages', cur: 264, total: 384 }] };
    save(SK.books, books); save(SK.prog, progressDB); showView('log'); renderLogSession();
    toggleLogCard('b');
  });
  const sel = await page.evaluate(() => { const el = document.activeElement; return { id: el.id, value: el.value, selected: String(window.getSelection()) || (el.selectionEnd - el.selectionStart) }; });
  assert.equal(sel.id, 'ls-page-b');
  assert.equal(sel.value, '264');
  await page.keyboard.type('301');
  assert.equal(await page.inputValue('#ls-page-b'), '301', 'typing replaces the old page');
  await page.evaluate(() => toggleLogCard('b')); // closing doesn't throw or refocus
  await ctx.close();
});

// ── Pace and audiobook position on Today ─────────────────────────────────

test('Today shows time left and a finish date from recent progress', async () => {
  const { ctx, page, errors } = await openApp(browser, base);
  const t = await page.evaluate(() => {
    const today = localDateStr();
    books = [{ id: 'f', title: 'Fruit Fly', status: 'reading', formats: ['audio'], addedAt: 1, updatedAt: 1 }];
    progressDB = { f: [{ date: ddAddDays(today, -6), type: 'audio', cur: 61, total: 713 }, { date: today, type: 'audio', cur: 604, total: 713 }] };
    save(SK.books, books); save(SK.prog, progressDB); showView('log'); renderLogSession();
    return document.getElementById('logpace-f').textContent;
  });
  assert.match(t, /^≈ 1h 49m left · on pace for /);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('the player time sets Audio % and the session logs minutes', async () => {
  const { ctx, page, errors } = await openApp(browser, base);
  await page.evaluate(() => {
    books = [{ id: 'f', title: 'Fruit Fly', status: 'reading', addedAt: 1, updatedAt: 1 }];
    progressDB = { f: [{ date: '2026-11-01', type: 'pages', cur: 33, total: 384 }] };
    save(SK.books, books); save(SK.prog, progressDB); showView('log'); renderLogSession(); toggleLogCard('f');
  });
  await page.click('#logexpand-f .log-apos');
  assert.equal(await page.isVisible('#apSheet'), true);
  assert.equal(await page.isDisabled('#apUse'), true);
  await page.fill('#apPos', '8:09:43');
  await page.fill('#apLen', '11:53:14');
  assert.match(await page.textContent('#apOut'), /68\.7% through · ≈ page 264 of 384 · 3h 44m left/);
  await page.click('#apUse');
  assert.equal(await page.isVisible('#apSheet'), false);
  assert.equal(await page.inputValue('#ls-apct-f'), '68.7');
  assert.equal(await page.inputValue('#ls-page-f'), '264', 'the page follows');
  assert.ok(Math.abs(await page.evaluate(() => books[0].audioLen) - 713.23) < 0.01, 'the length is remembered');
  await page.evaluate(() => logSessionSave('f'));
  const audio = await page.evaluate(() => progressDB.f.filter(e => e.type === 'audio'));
  assert.equal(audio.length, 1);
  assert.ok(Math.abs(audio[0].cur - 489.72) < 0.01 && Math.abs(audio[0].total - 713.23) < 0.01, 'stored as minutes');
  // Next time, the length is already filled in.
  await page.evaluate(() => { renderLogSession(); toggleLogCard('f'); });
  await page.click('#logexpand-f .log-apos');
  assert.equal(await page.inputValue('#apLen'), '11:53:14');
  assert.equal(await page.locator('#apShot').count(), 0, 'no key, no screenshot button');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('Claude reads the times from a player screenshot', async () => {
  const { ctx, page, errors } = await openApp(browser, base);
  const calls = await stubClaude(page, '{"title":"Fruit Fly","position":"10:04:28","right":"11:53:14","found":true}');
  await page.evaluate(() => {
    localStorage.setItem(SK.api, 'sk-ant-test');
    books = [{ id: 'f', title: 'Fruit Fly', status: 'reading', addedAt: 1, updatedAt: 1 }];
    save(SK.books, books); showView('log'); renderLogSession(); toggleLogCard('f');
  });
  await page.click('#logexpand-f .log-apos');
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
  await page.setInputFiles('#apFile', { name: 'player.png', mimeType: 'image/png', buffer: png });
  await page.waitForFunction(() => document.getElementById('apPos').value === '10:04:28');
  assert.equal(calls[0].messages[0].content[0].type, 'image');
  assert.match(await page.textContent('#apOut'), /84\.8% through/);
  assert.match(await page.textContent('#apStatus'), /check the times/);
  assert.deepEqual(errors, []);
  await ctx.close();
});

// ── In-app sheets instead of native dialogs ──────────────────────────────

test('the app never uses native alert, confirm or prompt', async () => {
  const src = await readFile(join(ROOT, 'index.html'), 'utf8');
  const code = src.replace(/\/\/[^\n]*/g, '');
  assert.doesNotMatch(code, /[^.\w](alert|confirm|prompt)\(/);
});

test('removing a book asks in a sheet; Cancel keeps it, Remove removes it', async () => {
  const { ctx, page, errors } = await openApp(browser, base);
  await addBook(page, 'Dune', 'Frank Herbert');
  await page.evaluate(() => { window.__manualAsk = true; });
  const id = await page.evaluate(() => books[0].id);
  page.evaluate(i => deleteBook(i), id);
  await page.locator('#appAsk').waitFor();
  assert.match(await page.textContent('#appAskTitle'), /Remove this book/);
  assert.match(await page.textContent('#appAsk'), /Dune/);
  await page.click('#appAskCancel');
  assert.equal(await page.locator('#appAsk').count(), 0);
  assert.equal((await storedBooks(page)).length, 1, 'Cancel keeps it');
  page.evaluate(i => deleteBook(i), id);
  await page.click('#appAskOk');
  await page.waitForFunction(() => books.length === 0);
  assert.deepEqual(await storedBooks(page), []);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('a new year offers a goal from last year’s books, set with one tap and Undo', async () => {
  const { ctx, page, errors } = await openApp(browser, base);
  assert.deepEqual(await page.evaluate(() => [[0, 0], [4, 0], [49, 1], [50, 0], [56, 3], [20, 30]].map(a => suggestGoal(...a))), [0, 5, 50, 55, 60, 0]);
  const y = new Date().getFullYear();
  await page.evaluate(y => {
    books = Array.from({ length: 12 }, (_, i) => ({ id: 'g' + i, title: 'Book ' + i, author: 'X', status: 'read', itemType: i > 10 ? 'article' : 'book', lists: [], loans: [], addedAt: 1, updatedAt: 1, date: `${y - 1}-05-05` }));
    save(SK.books, books); showView('stats');
  }, y);
  assert.match(await page.textContent('#goalAsk'), new RegExp(`15 books in ${y}\\?[^]*You finished 11 in ${y - 1}`), 'the article is not counted');
  await page.click('#goalTake');
  const stored = () => page.evaluate(y => JSON.parse(localStorage.getItem(SK.goals) || '{}')[y] || 0, y);
  assert.equal(await stored(), 15);
  assert.match(await page.textContent('#yearGrid'), /0 of 15/);
  await page.click('.toast:has-text("Goal set") button');
  assert.equal(await stored(), 0);
  await page.evaluate(() => { window.__manualAsk = true; });
  await page.click('#goalOwn');
  await page.locator('#appAskInput').waitFor();
  await page.keyboard.press('Escape');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('the reading goal is set in a sheet with a number field', async () => {
  const { ctx, page } = await openApp(browser, base);
  await page.evaluate(() => { window.__manualAsk = true; });
  page.evaluate(() => setReadingGoal(2026));
  await page.locator('#appAskInput').waitFor();
  await page.fill('#appAskInput', '30');
  await page.press('#appAskInput', 'Enter');
  await page.waitForFunction(() => goals[2026] === 30);
  page.evaluate(() => setReadingGoal(2026));
  await page.locator('#appAskInput').waitFor();
  assert.equal(await page.inputValue('#appAskInput'), '30');
  await page.keyboard.press('Escape');
  assert.equal(await page.evaluate(() => goals[2026]), 30, 'Escape changes nothing');
  await ctx.close();
});

// ── What to read next ────────────────────────────────────────────────────

test('What to read next: Claude ranks the shelf and wishlist by the reader’s ratings', async () => {
  const { ctx, page, errors } = await openApp(browser, base);
  const reply = JSON.stringify({ picks: [
    { id: 'c2', why: 'You gave Kindred 5/5; this has the same moral force.', caution: '' },
    { id: 'nope', why: 'Not a candidate', caution: '' },
    { id: 'c1', why: 'Like Piranesi, strange and quiet.', caution: 'Slow start.' }] });
  await page.evaluate(() => localStorage.setItem(SK.api, 'sk-ant-test'));
  await stubClaudeScript(page, [textReply(reply)]);
  await page.evaluate(() => {
    books = [
      { id: 'r1', title: 'Kindred', author: 'Octavia Butler', status: 'read', rating: 5, addedAt: 1, updatedAt: 1 },
      { id: 'r2', title: 'Piranesi', author: 'Susanna Clarke', status: 'read', rating: 4, addedAt: 2, updatedAt: 2 },
      { id: 'r3', title: 'Dark Matter', author: 'Blake Crouch', status: 'read', rating: 2, addedAt: 3, updatedAt: 3 },
      { id: 'd1', title: 'Gave Up', author: 'X', status: 'dnf', addedAt: 4, updatedAt: 4 },
      { id: 'c1', title: 'Jonathan Strange', author: 'Susanna Clarke', status: 'unread', addedAt: 5, updatedAt: 5 },
      { id: 'c2', title: 'Beloved', author: 'Toni Morrison', status: 'wishlist', addedAt: 6, updatedAt: 6 }];
    save(SK.books, books); showView('lists');
  });
  await page.click('#nextReadBtn');
  await page.locator('#nextSheet .next-item').first().waitFor();
  const req = (await page.evaluate(() => window.__reqs))[0];
  const prompt = req.messages[0].content;
  assert.match(prompt, /Kindred — Octavia Butler — 5\/5/);
  assert.match(prompt, /gave up on:\n- Gave Up/);
  assert.match(prompt, /\[c2\] Beloved — Toni Morrison — wishlist/);
  assert.doesNotMatch(prompt, /\[r1\]/, 'finished books are not candidates');
  assert.equal(req.tools, undefined, 'no web search for this');
  const titles = await page.locator('#nextSheet .next-text b').allTextContents();
  assert.deepEqual(titles, ['Beloved', 'Jonathan Strange'], 'only real candidates, in Claude’s order');
  assert.match(await page.textContent('#nextSheet'), /Slow start\./);
  await page.click('#nextSheet .next-open >> nth=0');
  assert.equal(await page.isVisible('#nextSheet'), false);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('Lists: a menu whose empty lines cannot be tapped, and a page per list with Back', async () => {
  const { ctx, page, errors } = await openApp(browser, base);
  await page.setViewportSize({ width: 360, height: 780 });
  await page.evaluate(() => { books = []; showView('lists'); });
  await page.locator('#ls-tbr').waitFor();
  assert.equal(await page.locator('#view-lists button.ls-row').count(), 0, 'nothing to open');
  assert.deepEqual(await page.locator('#view-lists .be-add').evaluateAll(a => a.map(x => x.getAttribute('aria-label'))), ['Add to TBR', 'Add to Wishlist', 'Add to Vocabulary']);
  await page.evaluate(() => {
    const mk = (id, title, x) => ({ id, title, author: 'A. Writer', status: 'unread', lists: [], loans: [], addedAt: 1, updatedAt: 1, ...x });
    books = [mk('t', 'Queued <b>x</b>', { lists: ['tbr'] }), mk('u', 'On the shelf'), mk('r', 'Under way', { status: 'reading' }),
      mk('w', 'Wanted', { status: 'wishlist', notes: 'A friend said so' }), mk('f1', 'This year', { status: 'read', rating: 5, date: localDateStr() }),
      mk('f2', 'Long ago', { status: 'read', rating: 3, date: '', yearOnly: 2019 }), mk('f3', 'Undated', { status: 'read' }),
      mk('l', 'Lent', { loans: [{ id: 'x', to: 'Sam', date: '2026-01-02', returnedDate: '' }] })];
    progressDB = { r: [{ date: localDateStr(), type: 'pages', cur: 50, total: 200, note: '' }] };
    save(SK.books, books); save(SK.prog, progressDB); renderLists();
  });
  assert.match(await page.textContent('#ls-tbr'), /Queued <b>x<\/b>1/, 'titles are text, not markup');
  assert.match(await page.textContent('#ls-reading'), /Under way · 25%/);
  assert.match(await page.textContent('#ls-loaned'), /Sam has Lent/);
  assert.equal(await page.locator('#ls-dnf button').count(), 0);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false, 'fits 360px');
  await page.click('#ls-finished button');
  await page.locator('#listRows .ls-h').first().waitFor();
  assert.deepEqual(await page.locator('#listRows .ls-h').allTextContents(), [`${new Date().getFullYear()} · 1`, '2019 · 1', 'No date · 1'], 'every year, not only this one');
  assert.equal(await page.getAttribute('.nav-tab[data-view="lists"]', 'aria-current'), 'page');
  await page.goBack();
  await page.waitForFunction(() => location.hash === '#lists');
  // TBR: pick from the shelf, then start one, with Undo.
  await page.click('#ls-tbr button');
  await page.click('#listAdd');
  assert.deepEqual(await page.locator('#listRows .ls-t b').allTextContents(), ['Lent', 'On the shelf']);
  await page.click('[aria-label="Add to your list: On the shelf"]');
  assert.deepEqual(await page.locator('#listRows .ls-t b').allTextContents(), ['Lent']);
  await page.click('#listBack');
  await page.click('[aria-label="Start reading: On the shelf"]');
  const u = () => page.evaluate(() => { const b = JSON.parse(localStorage.getItem(SK.books)).find(x => x.id === 'u'); return [b.status, b.lists, b.startDate || '']; });
  assert.deepEqual(await u(), ['reading', [], await page.evaluate(() => localDateStr())]);
  await page.click('.toast button');
  assert.deepEqual(await u(), ['unread', ['tbr'], '']);
  assert.equal(await page.locator('#listRows .ls-book').count(), 2, 'back on the page');
  // The old Wishlist address still works; Got it moves a book to the library.
  await page.evaluate(() => showView('wishlist'));
  await page.waitForFunction(() => location.hash === '#list-wishlist');
  assert.match(await page.textContent('#listRows'), /A friend said so/);
  await page.click('[aria-label="Move to your library: Wanted"]');
  assert.equal(await page.evaluate(() => books.find(b => b.id === 'w').status), 'unread');
  assert.match(await page.textContent('#listRows'), /Nothing yet/);
  // Log goes to the book on Today.
  await page.evaluate(() => showView('list-reading'));
  await page.click('[aria-label="Log reading: Under way"]');
  await page.locator('#logexpand-r').waitFor({ state: 'visible' });
  await page.evaluate(() => { location.hash = 'list-constructor'; });
  await page.locator('#view-lists.active').waitFor();
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('a long list can be searched and sorted; a book added to the Wishlist shows at once', async () => {
  const { ctx, page, errors } = await openApp(browser, base);
  await page.evaluate(() => {
    books = Array.from({ length: 13 }, (_, i) => ({ id: 'w' + i, title: 'Title ' + String.fromCharCode(77 - i), author: i === 4 ? 'Zed' : 'Ann', status: 'wishlist', lists: [], addedAt: 100 - i, updatedAt: 1 }));
    save(SK.books, books); showView('list-wishlist');
  });
  const titles = () => page.locator('#listRows .ls-t b').allTextContents();
  await page.locator('#listRows .ls-book').first().waitFor();
  assert.equal((await titles())[0], 'Title M');
  await page.click('#listSort button >> nth=1');
  assert.equal((await titles())[0], 'Title A');
  await page.fill('#listSearch', 'zed');
  assert.deepEqual(await titles(), ['Title I']);
  await page.fill('#listSearch', '');
  await page.click('#listAdd');
  await page.click('#addByHand');
  await page.fill('#bTitle', 'Aardvark'); await page.fill('#bAuthor', 'New');
  await page.click('#addSave');
  assert.equal((await titles())[0], 'Aardvark');
  assert.deepEqual(errors.filter(e => !/Failed to load resource|ERR_/.test(e)), []);
  await ctx.close();
});

test('Read next: tapped in order, kept at the top, and cleared once started', async () => {
  const { ctx, page, errors } = await openApp(browser, base);
  await page.evaluate(() => {
    books = ['A', 'B', 'C', 'D'].map((t, i) => ({ id: t, title: 'Book ' + t, author: 'X', status: 'unread', lists: ['tbr'], loans: [], addedAt: 10 - i, updatedAt: 1 }));
    save(SK.books, books); showView('list-tbr');
  });
  const titles = () => page.locator('#listRows .ls-t b').allTextContents();
  const pick = id => page.click(`#listRows [data-id="${id}"]`);
  await page.click('#listNext');
  await pick('C'); await pick('A'); await pick('D');
  assert.deepEqual(await titles(), ['Book A', 'Book B', 'Book C', 'Book D'], 'rows stay put while picking');
  assert.deepEqual(await page.locator('#listRows .ls-num').allTextContents(), ['2', '', '1', '3']);
  await pick('C');
  assert.deepEqual(await page.locator('#listRows .ls-num').allTextContents(), ['1', '', '', '2'], 'the rest move up');
  await page.click('.toast button');
  assert.deepEqual(await page.locator('#listRows .ls-num').allTextContents(), ['2', '', '1', '3'], 'Undo restores its place');
  await page.click('#listBack');
  assert.deepEqual(await titles(), ['Book C', 'Book A', 'Book D', 'Book B']);
  assert.deepEqual(await page.locator('#listRows .ls-h').allTextContents(), ['Read next', 'Everything else']);
  assert.deepEqual(await page.locator('#listRows .ls-tag').allTextContents(), ['1', '2', '3']);
  assert.equal(await page.evaluate(() => books.find(b => b.id === 'B').updatedAt), 1, 'an untouched book is not re-saved');
  await page.click('[aria-label="Start reading: Book C"]');
  assert.deepEqual(await titles(), ['Book A', 'Book D', 'Book B']);
  await page.click('.toast button');
  assert.equal((await titles())[0], 'Book C', 'undoing Start gives its place back');
  await page.evaluate(() => { openBookEdit('C', 'status'); });
  await page.click('#bookEdit .be-chip:has-text("TBR")');
  assert.equal(await page.evaluate(() => books.find(b => b.id === 'C').nextUp), 0);
  await page.evaluate(() => { closeBookEdit(); showView('lists'); });
  await page.waitForFunction(() => /Next: Book A/.test(document.getElementById('ls-tbr').textContent));
  await page.reload();
  await page.waitForFunction(() => /Next: Book A/.test(document.getElementById('ls-tbr').textContent));
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('Today keeps the TBR folded at the bottom, in the order picked', async () => {
  const { ctx, page, errors } = await openApp(browser, base);
  await page.evaluate(() => {
    const mk = (id, x) => ({ id, title: 'Book ' + id, author: 'X', status: 'unread', lists: [], loans: [], addedAt: 1, updatedAt: 1, ...x });
    books = [mk('R', { status: 'reading', startDate: '2026-01-02' }), mk('Q', { status: 'reading', startDate: '2026-01-03' }),
      mk('S', { addedAt: 9 }), mk('L', { addedAt: 10, loans: [{ to: 'Sam', date: '2026-01-01' }] }), mk('W', { status: 'wishlist', addedAt: 11 }),
      mk('T', { lists: ['tbr'], pages: 210 }), mk('A', { lists: ['tbr'], nextUp: 20 }), mk('B', { lists: ['tbr'], nextUp: 10 })];
    save(SK.books, books); showView('log'); renderLogSession();
  });
  const titles = () => page.locator('#nextUp .ls-t b').allTextContents();
  const open = () => page.evaluate(() => document.getElementById('nextUp').open);
  // Always there, last, and folded to a line that names what's coming.
  assert.equal(await page.evaluate(() => document.getElementById('logContent').lastElementChild.id), 'nextUp');
  assert.equal(await open(), false);
  assert.equal(await page.textContent('#nextUp summary'), 'TBR · 3Next: Book B');
  assert.equal(await page.locator('#nextUp .next-covers .ls-cover').count(), 3);
  await page.click('#nextUp summary');
  assert.deepEqual(await titles(), ['Book B', 'Book A', 'Book T'], 'picks first, then the rest');
  assert.match(await page.textContent('#nextUp'), /210 pages/);
  await page.evaluate(() => renderLogSession());
  assert.equal(await open(), true, 'stays as it was left when Today redraws');
  // Starting one folds it again, and Undo puts the book back.
  await page.click('#nextUp [aria-label="Start reading: Book B"]');
  assert.equal(await page.locator('#logcard-B').count(), 1);
  assert.equal(await open(), false);
  assert.deepEqual(await titles(), ['Book A', 'Book T'], 'only books put there, never filler from the shelf');
  await page.click('.toast:has-text("Started") button');
  assert.deepEqual(await titles(), ['Book B', 'Book A', 'Book T']);
  // A finish opens it, until it's folded; with nothing in progress it opens itself.
  await page.evaluate(() => { markDone('R'); renderLogSession(); });
  assert.match(await page.textContent('#nextUp summary'), /You finished Book R/);
  assert.equal(await open(), true);
  await page.click('#nextUp summary');
  await page.evaluate(() => { _nextOpen = null; renderLogSession(); });
  assert.equal(await open(), false, 'folded stays folded for that finish');
  await page.evaluate(() => { markDone('Q'); renderLogSession(); });
  assert.equal(await open(), true);
  assert.equal(await page.locator('#logContent .empty').count(), 0);
  await page.click('#nextUp >> text=See all or add');
  await page.waitForFunction(() => location.hash === '#list-tbr');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('the TBR says when it runs low, and is offered near the end of a book and after it', async () => {
  const { ctx, page, errors } = await openApp(browser, base);
  await page.evaluate(() => {
    const mk = (id, x) => ({ id, title: 'Book ' + id, author: 'X', status: 'unread', lists: ['tbr'], loans: [], addedAt: 1, updatedAt: 1, ...x });
    books = [mk('R', { status: 'reading', lists: [], startDate: '2026-01-02' }), mk('A'), mk('B'), mk('C'), mk('S', { lists: [] })];
    progressDB = { R: [{ date: '2026-01-03', type: 'pages', cur: 79, total: 100, note: '' }] };
    save(SK.books, books); save(SK.prog, progressDB); showView('log'); renderLogSession();
  });
  const draw = () => page.evaluate(() => renderLogSession());
  assert.equal(await page.locator('.next-low').count(), 0, 'three is enough');
  assert.equal(await page.locator('.next-near').count(), 0, 'not at 79%');
  await page.evaluate(() => { progressDB.R.push({ date: '2026-01-04', type: 'pages', cur: 80, total: 100, note: '' }); });
  await draw();
  assert.match(await page.textContent('#logcard-R .next-near'), /Almost done. Pick your next book/);
  assert.equal(await page.evaluate(() => document.getElementById('nextUp').open), false, 'still folded at the bottom');
  await page.evaluate(() => { books.find(b => b.id === 'B').nextUp = 5; }); await draw();
  assert.match(await page.textContent('.next-near'), /Next: Book B/, 'names the one already picked');
  await page.click('.next-near');
  assert.equal(await page.evaluate(() => document.getElementById('nextUp').open), true);
  assert.equal(await page.evaluate(() => document.getElementById('logexpand-R').style.display), 'none', 'the book card is left alone');
  // Low: two, then none. Adding goes straight to picking from the shelf.
  await page.evaluate(() => { books.find(b => b.id === 'C').lists = []; }); await draw();
  assert.match(await page.textContent('.next-low'), /Running low: 2 left/);
  await page.evaluate(() => { books.forEach(b => { b.lists = []; b.nextUp = 0; }); }); await draw();
  assert.match(await page.textContent('.next-low'), /Nothing on it yet/);
  await page.click('#nextUp button:has-text("Add a few")');
  await page.waitForFunction(() => location.hash === '#list-tbr' && _list.adding);
  // Finishing: once the review is closed, the TBR is open and on screen.
  await page.evaluate(() => { _nextOpen = null; showView('log'); });
  await page.waitForFunction(() => document.getElementById('view-log').classList.contains('active'));
  await page.evaluate(() => { toggleLogCard('R'); });
  await page.click('#logcard-R .log-end .fin');
  await page.waitForSelector('#bookEdit .final-review-tip');
  await page.evaluate(() => closeBookEdit());
  await page.waitForFunction(() => { const n = document.getElementById('nextUp'), t = n.getBoundingClientRect(); return n.open && t.top >= 0 && t.top < innerHeight; });
  assert.match(await page.textContent('#nextUp summary'), /You finished Book R/);
  assert.equal(await page.locator('.next-near').count(), 0);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('Today keeps Claude’s suggestions apart from the TBR, and one tap adds one', async () => {
  const { ctx, page, errors } = await openApp(browser, base);
  const pick = (id, why) => ({ id, why, caution: '' });
  await page.evaluate(() => localStorage.setItem(SK.api, 'sk-ant-test'));
  await stubClaudeScript(page, [textReply(JSON.stringify({ picks: [pick('M', 'Already chosen.'), pick('W', 'Not owned.'), pick('S', 'Like Book R1, strange and quiet.'), pick('U', 'You loved R2.')] }))]);
  await page.evaluate(() => {
    const mk = (id, x) => ({ id, title: 'Book ' + id, author: 'X', status: 'unread', lists: [], loans: [], addedAt: 1, updatedAt: 1, ...x });
    books = [mk('G', { status: 'reading', startDate: '2026-01-02' }), mk('M', { lists: ['tbr'] }), mk('S'), mk('U'), mk('W', { status: 'wishlist' }),
      ...['R1', 'R2', 'R3'].map(i => mk(i, { status: 'read', rating: 5, date: '2025-01-01' }))];
    save(SK.books, books); showView('log'); renderLogSession();
  });
  const mine = () => page.locator('.next-mine .ls-t b').allTextContents(), ideas = () => page.locator('.next-ideas .ls-t b').allTextContents();
  await page.click('#nextUp summary');
  assert.deepEqual([await mine(), await ideas()], [['Book M'], []], 'nothing is passed off as a suggestion');
  await page.click('#nextUp >> text=Ask Claude');
  await page.locator('#nextSheet .next-item').first().waitFor();
  await page.click('#nextSheet .sheet-cancel');
  assert.deepEqual([await mine(), await ideas()], [['Book M'], ['Book S', 'Book U']]);
  assert.match(await page.textContent('.next-ideas'), /Suggested by Claude.*strange and quiet/);
  assert.equal(await page.locator('.next-ideas >> text=Start').count(), 0);
  // They last past this visit, without asking again.
  await page.evaluate(() => { _nextPicks = null; renderLogSession(); });
  assert.deepEqual(await ideas(), ['Book S', 'Book U']);
  await page.click('[aria-label="Add to your TBR: Book S"]');
  assert.deepEqual([(await mine()).sort(), await ideas()], [['Book M', 'Book S'], ['Book U']]);
  await page.click('.toast:has-text("On your TBR") button');
  assert.deepEqual([await mine(), await ideas()], [['Book M'], ['Book S', 'Book U']]);
  await page.click('#nextUp >> text=All suggestions');
  assert.equal(await page.locator('#nextSheet .next-item').count(), 4);
  assert.equal(await page.evaluate(() => window.__reqs.length), 1);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('a Breakdown written ahead stays hidden while a book is being read, and arrives once it is finished', async () => {
  const { ctx, page, errors } = await openApp(browser, base);
  const item = { title: 'Salt Road', author: 'A. Writer', at: 5, bd: { kind: 'fiction', hook: 'A claim.', turns: [{ title: 'End', text: 'It ends.' }] } };
  await page.route('**/breakdowns.json', r => r.fulfill({ contentType: 'application/json', body: JSON.stringify({ v: 1, items: [item] }) }));
  await page.evaluate(() => {
    books = [{ id: 'sr', title: 'Salt Road', author: 'A. Writer', status: 'reading', lists: [], loans: [], addedAt: 1, updatedAt: 1 }];
    save(SK.books, books);
  });
  await page.evaluate(() => loadShippedBreakdowns());
  assert.equal(await page.evaluate(() => 'sr' in breakdownDB), false, 'no spoilers while reading');
  // A finish that is undone gets nothing; one that stands gets it without reopening the app.
  await page.evaluate(() => markDone('sr'));
  await page.click('.toast button');
  await page.waitForTimeout(6600);
  assert.equal(await page.evaluate(() => 'sr' in breakdownDB), false, 'an undone finish gives nothing away');
  await page.evaluate(() => markDone('sr'));
  await page.waitForFunction(() => breakdownDB.sr && breakdownDB.sr.from === 'shipped', null, { timeout: 15000 });
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('Stats keeps last year’s months on screen after New Year, with arrows to the others', async () => {
  const { ctx, page, errors } = await openApp(browser, base);
  const y = new Date().getFullYear();
  await page.evaluate(y => {
    const mk = (id, x) => ({ id, title: 'Book ' + id, author: 'X', status: 'read', lists: [], loans: [], addedAt: 1, updatedAt: 1, ...x });
    books = [mk('now', { date: `${y}-01-01` }), mk('a', { date: `${y - 1}-03-05` }), mk('b', { date: `${y - 1}-12-30` }), mk('any', { yearOnly: y - 1, date: '' }), mk('old', { date: `${y - 3}-07-01` })];
    goals[y - 1] = 2; save(SK.books, books); showView('stats');
  }, y);
  await page.waitForSelector('#yearPast');
  assert.equal(await page.locator('#yearPast .yr-rows').count(), 0, 'folded to begin with, so this year leads');
  await page.click('#yearPast .yr-fold');
  const rows = id => page.locator(`#${id} .yr-rows > div`).count();
  assert.equal(await rows('yearNow'), new Date().getMonth() + 1, 'no empty months to come');
  assert.match(await page.textContent('#yearPast'), new RegExp(`${y - 1} Reading Year[^]*3\\/2 books[^]*JAN[^]*DEC[^]*ANY`));
  assert.equal(await rows('yearPast'), 13);
  assert.equal(await page.isDisabled('#yearPast [aria-label="Later year"]'), true);
  await page.click('#yearPast [aria-label="Earlier year"]');
  assert.match(await page.textContent('#yearPast h3'), new RegExp(String(y - 3)), 'skips a year with nothing in it');
  await page.evaluate(() => { showView('library'); showView('stats'); });
  assert.equal(await page.locator('#yearPast .yr-rows').count(), 1, 'stays as it was left');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('finishing a book refreshes Claude’s suggestions once, after the review, and can be turned off', async () => {
  const { ctx, page, errors } = await openApp(browser, base);
  const reply = id => textReply(JSON.stringify({ picks: [{ id, why: 'Because of Book G.', caution: '' }] }));
  await page.evaluate(() => { localStorage.setItem(SK.api, 'sk-ant-test'); localStorage.setItem(SK.mmAuto, 'off'); });
  await stubClaudeScript(page, [reply('S'), reply('U')]);
  await page.evaluate(() => {
    const mk = (id, x) => ({ id, title: 'Book ' + id, author: 'X', status: 'unread', lists: [], loans: [], addedAt: 1, updatedAt: 1, ...x });
    books = [mk('G', { status: 'reading', startDate: '2026-01-02' }), mk('H', { status: 'reading', startDate: '2026-01-02' }), mk('S'), mk('U'),
      ...['R1', 'R2', 'R3'].map(i => mk(i, { status: 'read', rating: 5, date: '2025-01-01' }))];
    save(SK.books, books); showView('log'); renderLogSession();
  });
  const asked = () => page.evaluate(() => window.__reqs.length);
  await page.evaluate(() => refreshIdeas());
  assert.equal(await asked(), 0, 'nothing finished lately');
  // While the review is open it waits; then the rating is in the request.
  await page.evaluate(async () => { markDone('G'); openFinalReview('G'); await refreshIdeas(); });
  assert.equal(await asked(), 0);
  await page.evaluate(async () => { closeBookEdit(); books.find(b => b.id === 'G').rating = 4; renderLogSession(); await refreshIdeas(); });
  assert.match(await page.evaluate(() => window.__reqs[0].messages[0].content), /Book G — X — 4\/5/);
  assert.match(await page.textContent('.next-ideas'), /updated after Book G[^]*Book S/);
  await page.evaluate(() => refreshIdeas());
  assert.equal(await asked(), 1, 'once per finish');
  // Off means off.
  await page.evaluate(async () => { localStorage.setItem(NEXT_AUTO, 'off'); markDone('H'); await refreshIdeas(); });
  assert.equal(await asked(), 1);
  // On, the finish alone sets it going.
  await page.evaluate(() => { localStorage.setItem(NEXT_AUTO, 'on'); saveBooks(books.find(b => b.id === 'H')); });
  await page.waitForFunction(() => window.__reqs.length === 2 && _nextPicks.after === 'H', null, { timeout: 15000 });
  await page.evaluate(async () => { saveBooks(books.find(b => b.id === 'G')); await refreshIdeas(); });
  assert.equal(await asked(), 2, 'editing another book finished that day asks nothing');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('Year in covers: one screen with every cover of the year, saved as a picture', async () => {
  const { ctx, page, errors } = await openApp(browser, base);
  const y = new Date().getFullYear() - 1;
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
  await page.route('**/blocked-cover.png', r => r.fulfill({ contentType: 'image/png', body: png })); // no CORS header
  // Book 12's cover can't be copied either, but another site has one that can.
  await page.route('**://openlibrary.org/search.json**', r => r.fulfill({ json: { docs: /Book(%20|\+)12/.test(r.request().url()) ? [{ title: 'Study Guide: Book 12', author_name: ['X'], cover_i: 1 }, { title: 'Book 12', author_name: ['X'], cover_i: 12 }] : [] } }));
  await page.route('**://covers.openlibrary.org/b/id/12-M.jpg', r => r.fulfill({ contentType: 'image/png', headers: { 'access-control-allow-origin': '*' }, body: Buffer.from(wide, 'base64') }));
  const wide = await page.evaluate(() => { const c = document.createElement('canvas'); c.width = 40; c.height = 60; return c.toDataURL().split(',')[1]; });
  await page.evaluate(y => {
    const c = document.createElement('canvas'); c.width = 40; c.height = 60; const g = c.getContext('2d'); g.fillStyle = '#c00'; g.fillRect(0, 0, 40, 60);
    books = Array.from({ length: 49 }, (_, i) => ({ id: 'p' + i, title: 'Book ' + i, author: 'X', status: 'read', lists: [], loans: [], addedAt: 1, updatedAt: 1, date: `${y}-${String(12 - i % 12).padStart(2, '0')}-05` }));
    books.forEach(b => { coversDB[b.id] = c.toDataURL(); });
    books[3].rating = 5; books[4].rating = 5; books.forEach((b, i) => { if (i) b.pages = 300; });
    coversDB.p11 = 'https://covers.example.test/blocked-cover.png'; coversDB.p12 = 'https://covers.example.test/b/blocked-cover.png'; delete coversDB.p23;
    books.push({ id: 'art', title: 'An article', author: 'X', itemType: 'article', status: 'read', lists: [], loans: [], addedAt: 1, updatedAt: 1, date: `${y}-03-09` });
    save(SK.books, books); localStorage.setItem(YEAR_OPEN, '1'); showView('stats');
  }, y);
  await page.click('#yearCoversBtn');
  await page.waitForFunction(() => !document.getElementById('ycSave').disabled, null, { timeout: 15000 });
  assert.equal(await page.locator('.yc-c').count(), 49, 'the article is not a book');
  assert.equal(await page.textContent('.yc-n'), '49 books · 14,400+ pages · ★ 2 five-star', 'the + because one book has no page count');
  assert.equal(await page.locator('.yc-c.best').count(), 2);
  assert.equal(await page.locator('.yc-c').first().getAttribute('title'), 'Book 11', 'January first');
  const fit = await page.evaluate(() => { const w = document.querySelector('.yc-wall').getBoundingClientRect(), c = [...document.querySelectorAll('.yc-c')].map(x => x.getBoundingClientRect());
    return c.every((r, i) => c.every((q, j) => i === j || r.bottom <= q.top + 1 || q.bottom <= r.top + 1 || r.right <= q.left + 1 || q.right <= r.left + 1)) && c.every(r => r.top >= w.top - 1 && r.bottom <= w.bottom + 1 && r.left >= w.left - 1 && r.right <= w.right + 1); });
  assert.equal(fit, true, 'every cover fits on the screen, none overlapping, with the note in place');
  assert.match(await page.textContent('.yc-say'), /^Saved picture: 1 cover swapped for another edition’s, 1 cover shown as a title \(Book 11\)\./, 'and it says so when a cover can’t go in the picture');
  const [d] = await Promise.all([page.waitForEvent('download'), page.click('#ycSave')]);
  assert.equal(d.suggestedFilename(), `my-${y}-in-books.png`);
  await page.click('.yc-x');
  assert.equal(await page.locator('#yearCovers').count(), 0);
  await page.click('#yearCoversBtn');
  await page.click('.yc-c[title="Book 12"]');
  await page.waitForSelector('.cv-pick button');
  assert.equal(await page.locator('#yearCovers').count(), 0);
  assert.deepEqual(errors.filter(e => !/CORS|ERR_FAILED/.test(e)), []);
  await ctx.close();
});

test('missing page counts are looked up, checked by hand, then saved together, with Undo', async () => {
  const { ctx, page, errors } = await openApp(browser, base);
  await page.route('**://openlibrary.org/**', r => {
    const u = decodeURIComponent(r.request().url()), json = o => r.fulfill({ contentType: 'application/json', body: JSON.stringify(o) });
    if (u.includes('/api/books')) return json(u.includes('9780000000001') ? { 'ISBN:9780000000001': { title: 'Whatever', number_of_pages: 321 } } : {});
    if (u.includes('Typical')) return json({ docs: [{ title: 'Typical Study Guide', author_name: ['Someone Else'], number_of_pages_median: 60 }, { title: 'Typical: A Novel', author_name: ['Ann Author'], number_of_pages_median: 288 }] });
    return json({ docs: [] });
  });
  let gb = 200;
  await page.route('**://www.googleapis.com/books/**', r => gb === 200 ? r.fulfill({ contentType: 'application/json', body: '{}' }) : r.fulfill({ status: gb, body: '' }));
  await page.evaluate(() => {
    const mk = (id, x) => ({ id, title: id, author: 'Ann Author', status: 'read', date: '2026-02-0' + (books.length + 1), lists: [], loans: [], addedAt: 1, updatedAt: 1, ...x });
    books = []; books.push(mk('Mine', { isbn: '978-0-00-000000-1' })); books.push(mk('Typical')); books.push(mk('Obscure')); books.push(mk('Known', { pages: 100 }));
    books.push(mk('Wish', { status: 'wishlist' })); books.push(mk('Piece', { itemType: 'article' }));
    save(SK.books, books); showView('stats');
  });
  assert.match(await page.textContent('#pagesBtn'), /3 missing page counts/);
  await page.click('#pagesBtn');
  await page.waitForSelector('#pagesSave');
  await page.click('#pagesSheet .sheet-cancel');
  assert.match(await page.textContent('#pagesBtn'), /3 missing/, 'closing without saving keeps the offer');
  await page.click('#pagesBtn');
  await page.waitForSelector('#pagesSave');
  const rows = await page.evaluate(() => Object.fromEntries([...document.querySelectorAll('.pf-list li')].map(l => [l.querySelector('b').textContent, l.querySelector('small').textContent + '|' + l.querySelector('input').value])));
  assert.deepEqual(rows, { Mine: 'Your edition|321', Typical: 'A typical edition|288', Obscure: 'Not found|' }, 'not the study guide');
  assert.deepEqual(await page.evaluate(() => books.map(b => b.pages || 0)), [0, 0, 0, 100, 0, 0], 'nothing saved yet');
  await page.fill('[aria-label="Pages in Typical"]', '');
  assert.equal(await page.textContent('#pagesSave'), 'Save 1 page count');
  await page.fill('[aria-label="Pages in Obscure"]', '150');
  await page.click('#pagesSave');
  const stored = () => page.evaluate(() => JSON.parse(localStorage.getItem(SK.books)).map(b => b.pages || 0));
  assert.deepEqual(await stored(), [321, 0, 150, 100, 0, 0]);
  assert.equal(await page.locator('#pagesBtn').count(), 0, 'looked up already, so it stops asking');
  await page.click('.toast:has-text("2 page counts saved") button');
  assert.deepEqual(await stored(), [0, 0, 0, 100, 0, 0]);
  await page.waitForSelector('#pagesBtn');
  // A lookup that fails isn't "not found": it says so and can be tried again.
  gb = 429;
  await page.click('#pagesBtn');
  await page.waitForSelector('#pagesSave');
  assert.match(await page.textContent('#pagesSheet .next-msg'), /1 book couldn’t be checked just now[^]*Google Books API key/);
  await page.click('#pagesSheet .sheet-cancel');
  await page.waitForSelector('#pagesBtn');
  assert.deepEqual(errors.filter(e => !/429/.test(e)), []);
  await ctx.close();
});

test('What to read next explains itself without a key or enough history', async () => {
  const { ctx, page } = await openApp(browser, base);
  await page.evaluate(() => showView('lists'));
  await page.click('#nextReadBtn');
  assert.match(await page.textContent('#nextSheet'), /Anthropic API key/);
  await ctx.close();
});

test('with the switch on, a map made on its own is followed by its Companion', async () => {
  const { ctx, page } = await openApp(browser, base);
  await page.evaluate(() => { localStorage.setItem('trr_v1_mm_auto', 'on'); localStorage.setItem(SK.mmSince, '2000-01-01'); localStorage.setItem(SK.cpAuto, 'on'); });
  await stubClaudeScript(page, [textReply(MAP_REPLY), textReply(JSON.stringify(COMPANION))]);
  await seedFinished(page);
  await page.evaluate(() => { books[0].date = '2026-06-12'; _mmAutoStop = ''; scheduleMindmaps(10); });
  await page.waitForFunction(() => mindmapDB.b1 && mindmapDB.b1.map.companion, null, { timeout: 15000 });
  assert.equal((await storedMaps(page)).b1.map.companion.moments[0].title, 'Linus is summoned');
  const reqs = await page.evaluate(() => window.__reqs);
  assert.equal(reqs.length, 2);
  assert.match(reqs[1].messages[0].content, /Companion/);
  await ctx.close();
});

// ── Review deck, book club, connections ──────────────────────────────────

test('the review deck: a book’s cards from its map, graded, then due on Today', async () => {
  const { ctx, page, errors } = await openApp(browser, base);
  await seedFinished(page);
  await page.evaluate(raw => {
    mindmapDB = { b1: { map: normalizeMindmap({ ...raw, companion: { form: 'fiction',
      moments: [{ title: 'Linus is summoned', text: 'He is sent to the island.', why: 'It starts everything.' }],
      themes: [{ title: 'Chosen family', text: 'Traced through the dinners.' }] } }), createdAt: 1, updatedAt: 1, seen: [] } };
    save(SK.maps, mindmapDB); openMindmap('b1');
  }, JSON.parse(MAP_REPLY));
  await page.click('#mmReviewBtn');
  await page.locator('#deckSheet .deck-front').waitFor();
  assert.match(await page.textContent('#deckSheet .dd-k'), /1 OF 2/);
  assert.match(await page.textContent('#deckSheet .deck-front'), /Linus is summoned/);
  assert.doesNotMatch(await page.textContent('#deckSheet'), /sent to the island/, 'answer hidden first');
  await page.click('#deckShow');
  assert.match(await page.textContent('#deckSheet'), /He is sent to the island\./);
  await page.click('#deckGot');
  await page.click('#deckShow');
  await page.click('#deckAgain');
  assert.match(await page.textContent('#deckSheet'), /1 card remembered, 1 to see again tomorrow/);
  const st = await page.evaluate(() => JSON.parse(localStorage.getItem('trr_v1_deck')).b1);
  assert.deepEqual(Object.values(st).map(r => r.box).sort(), [0, 1]);
  // Tomorrow, the missed one is due and Today says so.
  await page.evaluate(() => { closeDeck(); closeMindmap(); for (const r of Object.values(deckDB.b1)) r.due = localDateStr(); save(SK.deck, deckDB); showView('log'); renderLogSession(); });
  assert.match(await page.textContent('#deckNudge'), /2 cards due/);
  await page.click('#deckNudge');
  assert.match(await page.textContent('#deckSheet .dd-k'), /1 OF 2/);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('book club: opens with a Companion question, Claude answers back, and it can be kept', async () => {
  const { ctx, page, errors } = await openApp(browser, base);
  await seedFinished(page);
  await stubClaudeScript(page, [textReply('Fair — but think about Lucy’s records. What do they say about trust?')]);
  await page.evaluate(raw => {
    mindmapDB = { b1: { map: normalizeMindmap({ ...raw, companion: { form: 'fiction', overview: ['A fable.'],
      moments: [{ title: 'Lucy’s records', text: 'They bond over music.' }], questions: ['Is gentleness a politics?'] } }), createdAt: 1, updatedAt: 1, seen: [] } };
    save(SK.maps, mindmapDB); openMindmap('b1'); showMindmapCompanion();
  }, JSON.parse(MAP_REPLY));
  await page.click('#mmCpTalk');
  assert.match(await page.textContent('#clubLog'), /Is gentleness a politics\?/, 'the first question costs nothing');
  assert.equal(await page.isDisabled('#clubSave'), true);
  await page.fill('#clubInput', 'Yes, because the book makes kindness an act of resistance.');
  await page.click('#clubSend');
  await page.locator('#clubLog .club-msg.them', { hasText: 'Lucy’s records' }).waitFor();
  const req = (await page.evaluate(() => window.__reqs))[0];
  assert.match(req.system, /book club discussion of "The House in the Cerulean Sea"/);
  assert.match(req.system, /Is gentleness a politics\?/);
  assert.equal(req.messages[0].role, 'user', 'the API conversation starts with the reader');
  assert.equal(req.messages.at(-1).content, 'Yes, because the book makes kindness an act of resistance.');
  await page.click('#clubSave');
  const j = await page.evaluate(() => journalDB.b1.at(-1).text);
  assert.match(j, /^💬 Book club\n\nClaude: Is gentleness a politics\?\n\nMe: Yes, because/);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('connections across books: grouped by Claude, cached until the books change', async () => {
  const { ctx, page, errors } = await openApp(browser, base);
  const reply = JSON.stringify({ themes: [{ title: 'Chosen family', text: 'Families made, not given.', books: [
    { id: 'a', note: 'A house of magical children.' }, { id: 'b', note: 'A lone man and the House.' }] }] });
  await stubClaudeScript(page, [textReply(reply)]);
  await page.evaluate(raw => {
    localStorage.setItem(SK.api, 'sk-ant-test');
    books = ['a', 'b', 'c'].map((id, i) => ({ id, title: ['Cerulean', 'Piranesi', 'Kindred'][i], status: 'read', addedAt: i, updatedAt: i }));
    mindmapDB = Object.fromEntries(books.map(b => [b.id, { map: normalizeMindmap(raw), createdAt: 1, updatedAt: 1, seen: [] }]));
    save(SK.books, books); save(SK.maps, mindmapDB); showView('lists');
  }, JSON.parse(MAP_REPLY));
  await page.click('#linksBtn');
  await page.locator('#linksSheet .links-theme').waitFor();
  assert.equal(await page.textContent('#linksSheet .links-t'), 'Chosen family');
  assert.deepEqual(await page.locator('#linksSheet .links-book b').allTextContents(), ['Cerulean', 'Piranesi']);
  const req = (await page.evaluate(() => window.__reqs))[0];
  assert.equal(req.tools, undefined);
  assert.match(req.messages[0].content, /\[c\] Kindred/);
  // Again: from the cache, no new request.
  await page.evaluate(() => document.getElementById('linksSheet').remove());
  await page.click('#linksBtn');
  await page.locator('#linksSheet .links-theme').waitFor();
  assert.equal((await page.evaluate(() => window.__reqs)).length, 1);
  await page.click('#linksSheet .links-book >> nth=1');
  assert.equal(await page.evaluate(() => _mm && _mm.bookId), 'b', 'a book opens its map');
  assert.deepEqual(errors, []);
  await ctx.close();
});

// ── Highlights and words move progress ───────────────────────────────────

test('a highlight past the last logged page moves progress up to it — never back, never past the end', async () => {
  const { ctx, page, errors } = await openApp(browser, base);
  const run = async (status, pg) => page.evaluate(([status, pg]) => {
    books = [{ id: 'f', title: 'Fruit Fly', status, addedAt: 1, updatedAt: 1 }];
    progressDB = { f: [{ date: '2026-11-01', type: 'pages', cur: 120, total: 384, note: '' }] };
    journalDB = {};
    save(SK.books, books); save(SK.prog, progressDB);
    openHighlight('f', 'page');
    document.getElementById('hlText').value = 'A passage.';
    document.getElementById('hlPage').value = pg;
    highlightStep('confirm');
    savePageCapture();
    return { prog: progressDB.f, toast: [...document.querySelectorAll('.toast')].map(t => t.textContent).pop() };
  }, [status, pg]);

  let r = await run('reading', '142');
  assert.equal(r.prog.length, 2);
  const { at, ...added } = r.prog[1];
  assert.deepEqual({ ...added, date: 'x' }, { date: 'x', type: 'pages', cur: 142, total: 384, note: '', src: 'highlight' });
  assert.equal(r.prog[1].date, await page.evaluate(() => localDateStr()));
  assert.match(r.toast, /Highlight saved ✦ · progress now p\. 142/);
  r = await run('reading', '98');
  assert.deepEqual(r.prog.map(e => e.type), ['pages', 'nocount'], 'an earlier page leaves progress alone, but the day counts as read');
  assert.equal(r.prog[1].src, 'highlight');
  assert.equal((await run('read', '200')).prog.length, 1, 'a finished book is left alone');
  assert.deepEqual((await run('reading', '999')).prog.map(e => e.type), ['pages', 'nocount'], 'past the last page is taken as a typo');
  assert.equal((await run('reading', 'p. 150')).prog[1].cur, 150, '"p. 150" reads as 150');
  // The progress history marks where it came from.
  await page.evaluate(() => { openBookEdit('f', 'progress'); });
  assert.match(await page.textContent('.be-sess[data-src="highlight"]'), /from a highlight/);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('a new word saved with its page moves progress too', async () => {
  const { ctx, page } = await openApp(browser, base);
  await page.evaluate(() => {
    books = [{ id: 'f', title: 'Fruit Fly', status: 'reading', addedAt: 1, updatedAt: 1 }];
    progressDB = { f: [{ date: '2026-11-01', type: 'pages', cur: 120, total: 384, note: '' }] };
    save(SK.books, books); save(SK.prog, progressDB);
    openVocabWord(null, 'f');
    document.getElementById('vocabWord').value = 'profligate';
    document.getElementById('vocabPage').value = '131';
    document.getElementById('vocabDef').value = 'Recklessly wasteful.';
    saveVocabWord();
  });
  const last = await page.evaluate(() => progressDB.f.at(-1));
  assert.equal(last.cur, 131);
  assert.equal(last.src, 'word');
  assert.match(await page.textContent('.toast:last-child'), /progress now p\. 131/);
  await ctx.close();
});

test('after a highlight, Today shows the book read today with its new page', async () => {
  const { ctx, page } = await openApp(browser, base);
  const card = await page.evaluate(() => {
    books = [{ id: 'f', title: 'John of John', status: 'reading', addedAt: 1, updatedAt: 1 }];
    progressDB = { f: [{ date: '2026-11-01', type: 'pages', cur: 18, total: 416, note: '' }] };
    save(SK.books, books); save(SK.prog, progressDB); showView('log'); renderLogSession();
    openHighlight('f', 'page');
    document.getElementById('hlText').value = 'A passage.';
    document.getElementById('hlPage').value = '57';
    highlightStep('confirm'); savePageCapture();
    const c = document.getElementById('logcard-f');
    return { text: c.textContent, page: document.getElementById('ls-page-f').value };
  });
  assert.match(card.text, /Read today/);
  assert.match(card.text, /14% complete/);
  assert.equal(card.page, '57', 'Current page is the highlight’s page');
  // A word from an earlier page still marks the day on a book not yet logged today.
  const day = await page.evaluate(() => {
    books.push({ id: 'g', title: 'The One Thing', status: 'reading', addedAt: 2, updatedAt: 2 });
    progressDB.g = [{ date: '2026-11-01', type: 'pages', cur: 40, total: 240, note: '' }];
    save(SK.books, books); save(SK.prog, progressDB);
    openVocabWord(null, 'g');
    document.getElementById('vocabWord').value = 'focus';
    document.getElementById('vocabPage').value = '12';
    document.getElementById('vocabDef').value = 'Concentration.';
    saveVocabWord();
    return { last: progressDB.g.at(-1), text: document.getElementById('logcard-g').textContent, streak: !!streakDB[localDateStr()] };
  });
  assert.equal(day.last.type, 'nocount');
  assert.equal(day.last.src, 'word');
  assert.match(day.text, /Read today/);
  assert.ok(day.streak, 'and it counts toward the streak');
  await ctx.close();
});

// ── Your notes, from the map ─────────────────────────────────────────────

test('the map’s “Your notes” gathers the review, highlights by page, journal and words', async () => {
  const { ctx, page, errors } = await openApp(browser, base);
  await seedFinished(page);
  await page.evaluate(raw => {
    books[0].notes = 'Kind, funny, and braver than it looks.'; books[0].rating = 4; save(SK.books, books);
    journalDB = { b1: [
      { date: '2026-06-01', time: '9 PM', text: 'Linus finally talks back.', at: 1 },
      { date: '2026-06-10', time: '9 PM', type: 'highlight', text: 'Lucy danced to another record.', page: '112', at: 2 },
      { date: '2026-06-02', time: '8 PM', type: 'highlight', text: 'Rules exist for a reason.', page: '14', at: 3 },
      { date: '2026-06-12', time: '7 PM', text: '💬 Book club\n\nClaude: Is gentleness a politics?\n\nMe: Yes.', at: 4 }] };
    save(SK.journal, journalDB);
    vocabDB = [{ id: 'w1', word: 'insipid', definition: 'Lacking flavor.', pos: 'adjective', bookId: 'b1', page: '30', addedAt: 1, box: 0, due: '2026-06-01' },
               { id: 'w2', word: 'other', definition: 'Not this book.', bookId: 'zz', addedAt: 1, box: 0, due: '2026-06-01' }];
    save(SK.vocab, vocabDB);
    mindmapDB = { b1: { map: normalizeMindmap(raw), createdAt: 1, updatedAt: 1, seen: [] } }; save(SK.maps, mindmapDB);
    openMindmap('b1');
  }, JSON.parse(MAP_REPLY));
  await page.click('#mmNotesBtn');
  const sheet = page.locator('#mmSheet');
  assert.match(await sheet.locator('.mm-s-sub').textContent(), /2 highlights · 2 journal entries · 1 word/);
  assert.deepEqual(await sheet.locator('.mm-s-lbl').allTextContents(), ['YOUR REVIEW', 'HIGHLIGHTS', 'JOURNAL', 'WORDS']);
  assert.match(await sheet.locator('.yn-review').textContent(), /★★★★☆Kind, funny/);
  assert.deepEqual(await sheet.locator('.yn-quote').allTextContents(), ['Rules exist for a reason.', 'Lucy danced to another record.'], 'highlights in page order');
  const entries = await sheet.locator('.yn-text').allTextContents();
  assert.match(entries[0], /^💬 Book club/, 'journal newest first');
  assert.equal(entries[1], 'Linus finally talks back.');
  assert.deepEqual(await sheet.locator('.yn-word b').allTextContents(), ['insipid'], 'only this book’s words');
  await sheet.locator('.yn-word').click();
  assert.equal(await page.isVisible('#vocabView'), true, 'a word opens its page');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('“Your notes” says so when there’s nothing yet', async () => {
  const { ctx, page } = await openApp(browser, base);
  await seedFinished(page);
  await page.evaluate(raw => {
    books[0].notes = ''; books[0].rating = 0; save(SK.books, books);
    journalDB = {}; save(SK.journal, journalDB);
    mindmapDB = { b1: { map: normalizeMindmap(raw), createdAt: 1, updatedAt: 1, seen: [] } }; openMindmap('b1');
  }, JSON.parse(MAP_REPLY));
  await page.click('#mmNotesBtn');
  assert.match(await page.textContent('#mmSheet'), /Nothing yet/);
  await ctx.close();
});

// ── Book home ────────────────────────────────────────────────────────────

test('a finished book opens its home page: a slim bar, and Report / Breakdown / Your notes tabs', async () => {
  const { ctx, page, errors } = await openApp(browser, base);
  await seedFinished(page);
  await page.evaluate(raw => {
    books.push({ id: 'u1', title: 'Unread One', author: 'X', status: 'unread', addedAt: 2, updatedAt: 2 });
    books[0].date = '2026-06-20'; save(SK.books, books);
    mindmapDB = { b1: { map: normalizeMindmap({ ...raw, companion: { form: 'fiction', overview: ['A found-family fable.'],
      moments: [{ title: 'Lucy’s records', text: 'They bond over music.' }], themes: [{ title: 'Chosen family', text: 'Traced through the dinners.' }],
      questions: ['Is gentleness a politics?'] } }), createdAt: 1, updatedAt: 1, seen: [] } };
    save(SK.maps, mindmapDB); showView('library'); renderLibrary();
  }, JSON.parse(MAP_REPLY));
  await page.click('#bc-b1');
  assert.equal(await page.isVisible('#bookHome'), true, 'a finished book opens its home, not the editor');
  assert.equal(await page.isVisible('#bookModal'), false);
  assert.match(await page.textContent('#bookHome .bh-bar'), /The House in the Cerulean Sea/, 'a slim bar carries the title');
  assert.equal(await page.locator('#bookHome .bh-head').count(), 0, 'the tall header is gone');
  assert.deepEqual(await page.locator('#bookHome .bh-tab').allTextContents(), ['Report', 'Breakdown', 'Your notes']);
  assert.equal(await page.textContent('#bookHome .bh-tab.on'), 'Report', 'a book opens on its Report');
  const report = await page.textContent('#bookHome .bh-body');
  assert.match(report, /BOOK REPORT/);
  assert.match(report, /★★★★☆/);
  assert.match(report, /FINISHEDJun 20, 2026/);
  assert.match(report, /MY TAKELovely and kind\./, 'the review is "my take"');
  await page.click('#bookHome .bh-tab:text-is("Breakdown")');
  assert.equal(await page.isVisible('#bdCreate'), true, 'a Breakdown can be written');
  assert.match(await page.textContent('#bookHome .bh-body'), /THE EARLIER COMPANION[\s\S]*Central moments[\s\S]*Lucy’s records/, 'and the Companion it already has is still there');
  await page.click('#bookHome .bh-tab:text-is("Your notes")');
  assert.match(await page.textContent('#bookHome .bh-body'), /Lucy danced to another record/);
  assert.match(await page.textContent('#bookHome .bh-body'), /YOUR REVIEW★★★★☆Lovely and kind\./, 'the final review leads the notes');
  await page.click('#ynEditReview');
  await page.fill('#beReview', 'Lovely, kind, and funny.');
  await page.click('#beDone');
  await page.waitForFunction(() => !bookEditOpen());
  assert.match(await page.textContent('#bookHome .yn-review'), /Lovely, kind, and funny\./, 'edited from the Notes tab');
  await page.evaluate(() => { books[0].notes = ''; renderBookHome(); });
  assert.equal(await page.isVisible('#ynAddReview'), true, 'with none written, it offers to');
  // The map and its cards are two lines under the Breakdown.
  await page.click('#bookHome .bh-tab:text-is("Breakdown")');
  assert.match(await page.textContent('#bhReview'), /2 cards/);
  await page.click('#bhReview');
  assert.equal(await page.isVisible('#deckSheet'), true);
  await page.evaluate(() => closeDeck());
  assert.equal(await page.isVisible('#bookHome'), true, 'back on the home page');
  // The map opens over it, and closing returns here.
  await page.click('#bhOpenMap');
  assert.equal(await page.isVisible('#mindmapView'), true);
  await page.evaluate(() => closeMindmap());
  assert.equal(await page.isVisible('#bookHome'), true);
  // Edit opens the editor on top; closing it refreshes the page.
  await page.click('#bookHome .bh-tab:text-is("Report")');
  await page.click('#bhEdit');
  assert.equal(await page.isVisible('#bookEdit'), true);
  await page.click('#bookEdit .be-star >> nth=4');
  await page.click('#beClose');
  await page.waitForFunction(() => !bookEditOpen());
  assert.match(await page.textContent('#bookHome .rp-stars'), /★★★★★/);
  await page.click('#bookHome .bh-back');
  assert.equal(await page.isVisible('#bookHome'), false);
  // A book not finished still opens the editor.
  await page.evaluate(() => openBook('u1'));
  assert.equal(await page.isVisible('#bookEdit'), true);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('the Report: the open book, the facts, my take, and Claude’s reading with a way into the Breakdown', async () => {
  const { ctx, page, errors } = await openApp(browser, base);
  await seedFinished(page);
  await page.evaluate(() => {
    Object.assign(books[0], { genre: 'Fantasy', date: '2026-06-20', startDate: '2026-06-14', pages: 396, copies: { physical: { how: 'borrowed', note: 'Library' }, audio: { how: 'own', note: '' } },
      location: { room: 'Study', shelf: 'Top' } });
    save(SK.books, books); openBook('b1');
  });
  const body = page.locator('#bookHome .bh-body');
  assert.equal(await page.locator('#bookHome .rp-stage.rp-anim').count(), 1, 'the book opens with its animation the first time');
  assert.match(await body.locator('.rp-right').textContent(), /The House in the Cerulean Sea[\s\S]*T\. J\. KLUNE|The House in the Cerulean Sea[\s\S]*T\. J\. Klune/i, 'the title page');
  assert.equal(await body.locator('.rp-left .rp-gen').count(), 1, 'with no cover, the generated one carries the title');
  assert.deepEqual(await body.locator('.rp-chip').allTextContents(), ['Read', 'Fantasy', 'Print · borrowed', 'Audio']);
  const facts = await body.locator('.rp-fact').allTextContents();
  assert.deepEqual(facts, ['FINISHEDJun 20, 2026', 'READ IN6 days', 'PAGES396', 'ON THE SHELFStudy · Top'], 'no "usually" line with fewer than three other books to compare');
  assert.match(await body.locator('.rp-card:not(.claude)').textContent(), /MY TAKELovely and kind\./);
  assert.match(await body.locator('.rp-card.claude').textContent(), /No Breakdown yet/);
  assert.equal(await page.textContent('#rpBreakdown'), '✍️ Write Breakdown');
  // A cover that loads replaces the generated one; one that doesn't falls back.
  await page.evaluate(() => { coversDB.b1 = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7'; renderBookHome(); });
  assert.equal(await page.locator('#bookHome .rp-left img').count(), 1);
  assert.equal(await page.locator('#bookHome .rp-stage.rp-anim').count(), 0, 'the animation plays once, not on every refresh');
  await page.evaluate(() => { coversDB.b1 = 'data:image/png;base64,broken'; renderBookHome(); });
  await page.locator('#bookHome .rp-left .rp-gen').waitFor();
  // With a Breakdown, the Report shows its first line and opens it.
  await page.evaluate(raw => { storeBreakdown('b1', normalizeBreakdown(raw), 1000); renderBookHome(); }, BREAKDOWN);
  assert.match(await body.locator('.rp-card.claude').textContent(), /A gentle fable that is really about choosing your family/);
  await page.click('#rpBreakdown');
  assert.equal(await page.textContent('#bookHome .bh-tab.on'), 'Breakdown');
  assert.equal(await page.locator('#bookHome .bd-hook').count(), 1);
  await page.click('#bookHome .bh-tab:text-is("Report")');
  await page.click('#rpNotes');
  assert.equal(await page.textContent('#bookHome .bh-tab.on'), 'Your notes');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('the Report says how a book compares with your usual pace, and the Stats pace table opens the Report', async () => {
  const { ctx, page, errors } = await openApp(browser, base);
  await seedFinished(page);
  await page.evaluate(() => {
    const mk = (id, title, start, end) => ({ id, title, author: 'A', status: 'read', itemType: 'book', startDate: start, date: end, addedAt: 2, updatedAt: 2 });
    Object.assign(books[0], { startDate: '2026-06-01', date: '2026-06-07' }); // 6 days
    books.push(mk('t1', 'Ten', '2026-05-01', '2026-05-11'), mk('t2', 'Twelve', '2026-04-01', '2026-04-13'), mk('t3', 'Twenty', '2026-03-01', '2026-03-21'));
    save(SK.books, books); openBook('b1');
  });
  assert.deepEqual(await page.locator('#bookHome .rp-fact').allTextContents(), ['FINISHEDJun 7, 2026', 'READ IN6 daysusually 12 days']);
  await page.evaluate(() => { closeBookHome(); showView('stats'); });
  const rows = page.locator('#paceSection tr[data-book]');
  assert.deepEqual(await rows.evaluateAll(r => r.map(x => x.dataset.book)), ['b1', 't1', 't2', 't3'], 'fastest first');
  assert.match(await rows.first().textContent(), /6d/, 'the table and the Report give the same days');
  await rows.nth(1).click();
  assert.equal(await page.isVisible('#bookHome'), true);
  assert.equal(await page.textContent('#bookHome .bh-tab.on'), 'Report');
  assert.match(await page.textContent('#bookHome .bh-bar'), /Ten/);
  assert.deepEqual(errors, []);
  await ctx.close();
});

// ── Editing a journal entry ──────────────────────────────────────────────

const EDIT_HL = { date: '2026-06-10', time: '9:00 PM', type: 'highlight', text: 'Lucy danced to anotherr record.', page: '112', note: 'tender', at: 5 };
const EDIT_NOTE = { date: '2026-06-11', time: '8:00 PM', text: 'Slow start, then it opens up.', at: 5 };
const EDIT_HL_TEXT = EDIT_HL.text;
async function seedEditable(page) {
  await seedFinished(page);
  await page.evaluate(([h, n]) => { journalDB = { b1: [{ ...h }, { ...n }] }; save(SK.journal, journalDB); showView('journal'); }, [EDIT_HL, EDIT_NOTE]);
  await page.click('.journal-book-header');
}

test('the Journal edits a highlight: a roomy editor, the text fixed, the sync told, the section still open', async () => {
  const { ctx, page, errors } = await openApp(browser, base);
  await seedEditable(page);
  const oldKey = await page.evaluate(() => entryKey(journalDB.b1[0]));
  await page.locator('.journal-entry-view', { hasText: 'anotherr record' }).locator('.entry-edit').click();
  const ed = page.locator('#entryEdit');
  assert.equal(await ed.isVisible(), true);
  assert.match(await ed.locator('.ee-head').textContent(), /Edit highlight[\s\S]*The House in the Cerulean Sea/);
  assert.equal(await page.inputValue('#eeText'), 'Lucy danced to anotherr record.');
  assert.equal(await page.inputValue('#eePage'), '112');
  assert.equal(await page.inputValue('#eeNote'), 'tender');
  assert.equal(await page.evaluate(() => document.activeElement.id), 'eeText', 'typing starts in the passage');
  // The editor is the whole screen and uses the readable size.
  const box = await ed.boundingBox();
  const win = await page.evaluate(() => [innerWidth, innerHeight]);
  assert.deepEqual([Math.round(box.width), Math.round(box.height)], win, 'it fills the whole window');
  assert.ok(await page.evaluate(() => parseFloat(getComputedStyle(document.getElementById('eeText')).fontSize) >= 16), 'text at least 16px');
  await page.fill('#eeText', 'Lucy danced to another record.');
  await page.fill('#eePage', '113');
  await page.fill('#eeNote', '');
  await page.click('#eeSave');
  assert.equal(await ed.count(), 0, 'it closes');
  const saved = await page.evaluate(() => journalDB.b1.find(e => e.type === 'highlight'));
  assert.equal(saved.text, 'Lucy danced to another record.');
  assert.equal(saved.page, '113');
  assert.equal('note' in saved, false, 'a cleared note is removed');
  assert.ok(saved.at > 5, 'stamped newer');
  assert.equal(await page.evaluate(k => Object.keys(entryDeletedDB).some(x => x.endsWith(k)), oldKey), true, 'the old wording is tombstoned');
  assert.equal(await page.evaluate(() => Object.keys(JSON.parse(localStorage.getItem('trr_v1_entrydel') || '{}')).length), 1, 'and saved');
  // The Journal shows the new text without collapsing the book you had open.
  assert.equal(await page.isVisible('#jsection-b1'), true);
  assert.match(await page.textContent('#jsection-b1'), /Lucy danced to another record\.[\s\S]*p\. 113/);
  assert.doesNotMatch(await page.textContent('#jsection-b1'), /anotherr/);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('editing only the page keeps the entry’s identity (no tombstone); an empty passage is refused', async () => {
  const { ctx, page, errors } = await openApp(browser, base);
  await seedEditable(page);
  await page.locator('.journal-entry-view', { hasText: 'anotherr record' }).locator('.entry-edit').click();
  await page.fill('#eePage', '120');
  await page.click('#eeSave');
  assert.equal(await page.evaluate(() => Object.keys(entryDeletedDB).length), 0, 'same wording, same identity');
  assert.equal(await page.evaluate(() => journalDB.b1[0].page), '120');
  await page.locator('.journal-entry-view', { hasText: 'anotherr record' }).locator('.entry-edit').click();
  await page.fill('#eeText', '   ');
  await page.click('#eeSave');
  assert.equal(await page.locator('#entryEdit').isVisible(), true, 'stays open');
  assert.match(await page.textContent('.toast-wrap'), /can’t be empty/);
  assert.equal(await page.evaluate(() => journalDB.b1[0].text), EDIT_HL_TEXT, 'nothing changed');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('cancelling asks before throwing away a change, and not otherwise', async () => {
  const { ctx, page, errors } = await openApp(browser, base);
  await seedEditable(page);
  const edit = () => page.locator('.journal-entry-view', { hasText: 'Slow start' }).locator('.entry-edit').click();
  await edit();
  await page.click('#eeCancel');
  assert.equal(await page.locator('#entryEdit').count(), 0, 'no change, no question');
  assert.equal((await page.evaluate(() => window.__asked)).length, 0);
  await edit();
  await page.fill('#eeText', 'Changed my mind.');
  await page.click('#eeCancel');
  await page.locator('#entryEdit').waitFor({ state: 'detached' });
  assert.match((await page.evaluate(() => window.__asked)).join(' '), /Discard your changes\?/);
  assert.equal(await page.evaluate(() => journalDB.b1.find(e => !e.type).text), 'Slow start, then it opens up.', 'unchanged');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('a note is edited from a book’s Notes tab, and the same button is in the book editor’s journal', async () => {
  const { ctx, page, errors } = await openApp(browser, base);
  await seedFinished(page);
  await page.evaluate(([h, n]) => { journalDB = { b1: [{ ...h }, { ...n }] }; save(SK.journal, journalDB); openBook('b1'); }, [EDIT_HL, EDIT_NOTE]);
  await page.click('#bookHome .bh-tab:text-is("Your notes")');
  assert.equal(await page.locator('#bookHome .yn-list .entry-edit').count(), 2, 'one on the highlight, one on the note');
  await page.locator('#bookHome .yn-entry .entry-edit').click();
  assert.match(await page.textContent('#entryEdit .ee-head'), /Edit note/);
  assert.equal(await page.locator('#eePage').count(), 0, 'a plain note has no page field');
  await page.fill('#eeText', 'Slow start, then it opens up beautifully.');
  await page.click('#eeSave');
  assert.match(await page.textContent('#bookHome .bh-body'), /opens up beautifully/, 'the tab shows it at once');
  assert.equal(await page.textContent('#bookHome .bh-tab.on'), 'Your notes', 'and stays where it was');
  // The book editor's own journal list.
  await page.click('#bhEdit');
  await page.click('#bookEdit .be-menu [data-row="notes"] button');
  assert.ok(await page.locator('#journalEntries .entry-edit').count() >= 2);
  await page.locator('#journalEntries .journal-entry', { hasText: 'beautifully' }).locator('.entry-edit').click();
  await page.fill('#eeText', 'Slow start, then it really opens up.');
  await page.click('#eeSave');
  assert.match(await page.textContent('#journalEntries'), /really opens up/);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('an entry that vanished from under the editor (synced away) is reported, not resurrected', async () => {
  const { ctx, page, errors } = await openApp(browser, base);
  await seedEditable(page);
  await page.locator('.journal-entry-view', { hasText: 'Slow start' }).locator('.entry-edit').click();
  await page.evaluate(() => { journalDB.b1 = journalDB.b1.filter(e => e.type); });
  await page.fill('#eeText', 'Edited after it was deleted elsewhere.');
  await page.click('#eeSave');
  assert.match(await page.textContent('.toast-wrap'), /changed on another device/);
  assert.equal(await page.evaluate(() => journalDB.b1.length), 1, 'nothing was added back');
  assert.deepEqual(errors, []);
  await ctx.close();
});

// ── The book editor's menu ───────────────────────────────────────────────

const seedEditor = page => page.evaluate(() => {
  const t = localDateStr(), d = n => ddAddDays(t, -n);
  books = [{ id: 'b1', title: 'Dune: Deluxe Edition', author: 'Frank Herbert', status: 'reading', itemType: 'book', startDate: d(6), addedAt: 1, updatedAt: 1, loans: [], lists: [] },
           { id: 'e1', title: 'Empty One', author: 'Nobody', status: 'unread', itemType: 'book', addedAt: 2, updatedAt: 2 }];
  progressDB = { b1: [{ date: d(3), type: 'pages', cur: 40, total: 500, note: '', at: 1 }, { date: d(1), type: 'pages', cur: 100, total: 500, note: '', at: 1 }] };
  journalDB = { b1: [{ date: d(1), time: '8:00 AM', text: 'A note.', at: 1 }] };
  streakDB = { [d(3)]: 1, [d(1)]: 1 };
  save(SK.books, books); save(SK.prog, progressDB); save(SK.journal, journalDB); save(SK.streak, streakDB);
  showView('library');
  return { today: t, d1: d(1), d2: d(2), d3: d(3), d6: d(6) };
});
const menuRow = (page, k) => page.locator(`#bookEdit .be-menu [data-row="${k}"]`);
const beHead = page => page.textContent('#beHead');

test('the editor is a menu: lines with something open it, empty lines only offer Add', async () => {
  const { ctx, page, errors } = await openApp(browser, base);
  await page.setViewportSize({ width: 360, height: 780 });
  await seedEditor(page);
  await page.evaluate(() => openBookEdit('b1'));
  assert.match(await menuRow(page, 'progress').textContent(), /Page 100 of 500 · 2 sessions/);
  assert.match(await menuRow(page, 'notes').textContent(), /1 note/);
  for (const k of ['review', 'words', 'copies']) {
    assert.equal(await menuRow(page, k).locator('button.be-row').count(), 0, `${k} is empty, so it isn’t tappable`);
    assert.equal(await menuRow(page, k).locator('.be-add').count(), 1);
  }
  await menuRow(page, 'words').locator('.be-row-v').click();
  assert.match(await beHead(page), /Dune/, 'tapping an empty line does nothing');
  await menuRow(page, 'words').locator('.be-add').click();
  await page.fill('#vocabWord', 'spice'); await page.fill('#vocabDef', 'Melange.');
  await page.click('#vocabSaveBtn');
  assert.equal(await menuRow(page, 'words').locator('button.be-row').count(), 1, 'with a word in it, it opens');
  // Every screen fits a narrow phone, and the phone's Back goes up one step.
  for (const k of ['status', 'progress', 'notes', 'words', 'details']) {
    await menuRow(page, k).locator('button').click();
    assert.ok(await page.evaluate(() => { const v = document.getElementById('bookEdit'); return v.scrollWidth <= v.clientWidth; }), k + ' fits');
    await page.goBack();
    await page.waitForSelector('#bookEdit .be-menu');
  }
  await page.goBack();
  await page.waitForFunction(() => !bookEditOpen());
  assert.equal(await page.evaluate(() => location.hash), '#library', 'and leaves you where you were');
  await page.evaluate(() => openBookEdit('e1'));
  assert.equal(await menuRow(page, 'progress').locator('button').count(), 0, 'nothing to log on an unread book');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('status, rating and dates save at once and can be undone', async () => {
  const { ctx, page, errors } = await openApp(browser, base);
  const d = await seedEditor(page);
  await page.evaluate(() => openBookEdit('b1'));
  await page.click('#bookEdit .be-star >> nth=3');
  assert.equal((await storedBooks(page))[0].rating, 4);
  await page.click('.toast button');
  assert.equal((await storedBooks(page))[0].rating || 0, 0);
  await menuRow(page, 'status').locator('button').click();
  await page.click('.be-pick [data-v="read"]');
  assert.deepEqual(await page.evaluate(() => [books[0].status, books[0].date, progressDB.b1.at(-1).cur]), ['read', d.today, 500], 'finished just as on Today');
  await page.click('.toast button');
  assert.deepEqual(await page.evaluate(() => [books[0].status, progressDB.b1.length]), ['reading', 2]);
  assert.equal(await page.getAttribute('.be-pick [data-v="reading"]', 'aria-pressed'), 'true');
  await page.click('.be-pick [data-v="dnf"]');
  assert.deepEqual(await page.evaluate(() => books[0].lists), ['dnf_list']);
  await page.locator('.be-card', { hasText: 'Dates' }).click();
  await page.fill('#beEnd', '2020-01-01');
  await page.click('#beDone');
  assert.match(await page.textContent('.toast-wrap'), /finish before it started/);
  await page.fill('#beEnd', d.d1);
  await page.click('#beDone');
  assert.equal(await page.evaluate(() => books[0].date), d.d1);
  await page.click('.be-pick [data-v="reading"]');
  assert.deepEqual(await page.evaluate(() => books[0].lists), [], 'no longer on the DNF shelf');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('sessions: moving, adding, removing and the page total all undo cleanly, streak and sync included', async () => {
  const { ctx, page, errors } = await openApp(browser, base);
  const d = await seedEditor(page);
  const state = () => page.evaluate(() => ({ p: progressDB.b1.map(e => [e.date, e.cur, e.total]), j: journalDB.b1.map(e => [e.date, e.time || '']), s: Object.keys(streakDB).sort() }));
  const before = await state();
  await page.evaluate(() => openBookEdit('b1', 'progress'));
  assert.match(await page.locator('.be-sess').first().textContent(), /60 pages read · 1 note/);
  const undo = async () => { await page.click('.toast button'); assert.deepEqual(await state(), before); };

  await page.locator('.be-sess').first().click();
  await page.fill('#beDay', d.d2); await page.fill('#beNum', '110');
  await page.click('#beDone');
  assert.deepEqual(await state(), { p: [[d.d3, 40, 500], [d.d2, 110, 500]], j: [[d.d2, '']], s: [d.d3, d.d2] });
  await undo();

  await page.click('#beSessionAdd');
  await page.fill('#beNum', '600'); await page.click('#beDone');
  assert.match(await page.textContent('.toast-wrap'), /500 pages/);
  await page.fill('#beNum', '130'); await page.click('#beDone');
  assert.deepEqual((await state()).p.at(-1), [d.today, 130, 500]);
  assert.ok((await state()).s.includes(d.today));
  await undo();

  await page.locator('.be-card', { hasText: 'Pages in your edition' }).click();
  await page.fill('#beTotal', '412'); await page.click('#beDone');
  assert.deepEqual((await state()).p.map(x => x[2]), [412, 412]);
  await undo();

  await page.locator('.be-sess').first().click();
  await page.click('.be-form .be-del');
  assert.equal((await state()).p.length, 1);
  await undo();
  // The undone versions are gone for good, and the restored ones survive a merge.
  const kept = await page.evaluate(() => dropDeletedEntries(JSON.parse(JSON.stringify(progressDB)), entryDeletedDB, 'p').b1.map(e => e.cur));
  assert.deepEqual(kept, [40, 100]);
  // An untouched new session is dropped on the way out.
  await page.click('#beSessionAdd');
  await page.click('#beBack');
  await page.waitForFunction(() => !bookEditOpen());
  assert.deepEqual(await state(), before);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('notes: a late one goes on its own day, and leaving saves what was typed', async () => {
  const { ctx, page, errors } = await openApp(browser, base);
  const d = await seedEditor(page);
  await page.evaluate(() => openBookEdit('b1', 'notes'));
  await page.click('#beNoteAdd');
  await page.fill('#journalNewEntry', 'Forgot this on Tuesday.');
  await page.fill('#beNoteDate', d.d2);
  await page.goBack();
  await page.waitForFunction(() => !bookEditOpen());
  assert.deepEqual(await page.evaluate(() => journalDB.b1.map(e => [e.date, e.text])), [[d.d2, 'Forgot this on Tuesday.'], [d.d1, 'A note.']]);
  assert.ok(await page.evaluate(x => x in streakDB, d.d2));
  // Back with something open on top closes only that.
  await page.evaluate(() => openBookEdit('b1', 'notes'));
  await page.locator('#journalEntries .entry-edit').first().click();
  await page.goBack();
  await page.waitForFunction(() => !document.getElementById('entryEdit'));
  assert.equal(await page.isVisible('#bookEdit'), true);
  await page.locator('#journalEntries .journal-entry-del').first().click();
  assert.equal(await page.evaluate(() => journalDB.b1.length), 1);
  await page.click('.toast button');
  assert.equal(await page.evaluate(() => journalDB.b1.length), 2);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('copies read plainly and are edited in place; details and removal work too', async () => {
  const { ctx, page, errors } = await openApp(browser, base);
  await seedEditor(page);
  await page.evaluate(() => openBookEdit('e1'));
  await menuRow(page, 'copies').locator('.be-add').click();
  await page.click('.be-chip[data-fmt="physical"]');
  await page.click('.be-form .be-chip[data-v="own"]');
  await page.click('.be-form .be-chip[data-v="Signed"]');
  await page.fill('#beRoom', 'Office');
  await page.click('#beDone');
  assert.match(await page.textContent('.be-card[data-fmt="physical"]'), /Print.*I own it · Signed.*Office/);
  assert.deepEqual(await page.evaluate(() => [books[1].formats, books[1].srcPhysical, books[1].location.room, rooms.includes('Office')]), [['physical'], 'Signed', 'Office', true]);
  await page.click('.be-card[data-fmt="physical"]');
  await page.click('.be-form .be-chip[data-v="borrowed"]');
  await page.fill('#copyNote-physical', '<b>Mom</b>');
  await page.click('#beDone');
  assert.match(await page.textContent('.be-card[data-fmt="physical"]'), /Borrowed · <b>Mom<\/b>/, 'text, not markup');
  await page.click('#beBack'); await page.waitForSelector('#bookEdit .be-menu');
  await menuRow(page, 'details').locator('button').click();
  await page.click('#beDetails');
  await page.fill('#beTitle', '');
  await page.click('#beDone');
  assert.match(await page.textContent('.toast-wrap'), /required/);
  await page.fill('#beTitle', 'Renamed');
  await page.click('#beDone');
  assert.equal(await page.evaluate(() => books[1].title), 'Renamed');
  await page.click('#beDelete');
  await page.waitForFunction(() => !bookEditOpen());
  assert.deepEqual(await page.evaluate(() => books.map(b => b.id)), ['b1']);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('a study guide never stands in for the book, and a wrong cover is changed with one tap', async () => {
  const { ctx, page, errors } = await openApp(browser, base);
  await seedEditor(page);
  const img = n => `https://covers.openlibrary.org/b/id/${n}-M.jpg`;
  await page.route('**://covers.openlibrary.org/**', async r => /-M\.jpg/.test(r.request().url()) && !/\/id\/9-/.test(r.request().url()) ? r.fulfill({ contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="60"/>' }) : r.fulfill({ status: 404, body: '' }));
  await page.route('**://openlibrary.org/**', r => r.fulfill({ json: r.request().url().includes('/works/OL1W/editions') ? { entries: [{ covers: [8] }, { covers: [-1] }, { covers: [9] }, {}] } : { docs: [{ key: '/works/OL1W', title: 'Dune', author_name: ['Frank Herbert'] }] } }));
  await page.route('**://www.googleapis.com/books/**', r => r.fulfill({ json: { items: [
    { volumeInfo: { title: 'Study Guide: Dune by Frank Herbert (SuperSummary)', authors: ['SuperSummary'], imageLinks: { thumbnail: img(1) } } },
    { volumeInfo: { title: 'Dune', authors: ['Frank Herbert'], publisher: 'SuperSummary', imageLinks: { thumbnail: img(2) } } },
    { volumeInfo: { title: 'Dune', authors: ['Someone Else'], imageLinks: { thumbnail: img(3) } } },
    { volumeInfo: { title: 'Dune', subtitle: 'A Novel', authors: ['Frank Herbert'], imageLinks: { thumbnail: img(4) } } }] } }));
  assert.equal(await page.evaluate(() => fetchCoverByTitle('Dune: Deluxe Edition', 'Frank Herbert')), img(4));
  assert.equal(await page.evaluate(() => sameBook({ title: 'Kindred', authors: ['Octavia E. Butler', 'SparkNotes'] }, 'Kindred', 'Octavia Butler')), true, 'real entries list guides among later authors');
  await page.evaluate(u => { coversDB.b1 = u; save(SK.covers, coversDB); openBookEdit('b1', 'details'); }, img(1));
  await page.click('#beCoverPick');
  await page.waitForFunction(() => document.querySelectorAll('.cv-pick button').length === 2);
  assert.deepEqual(await page.locator('.cv-pick img').evaluateAll(l => l.map(i => i.src)), [img(8), img(4)], 'the book’s editions, no guides, no broken image');
  await page.locator('.cv-pick button').first().click();
  assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem(SK.covers)).b1), img(8));
  await page.click('.toast button');
  assert.equal(await page.evaluate(() => coversDB.b1), img(1));
  assert.deepEqual(errors.filter(e => !/Failed to load resource|ERR_/.test(e)), []);
  await ctx.close();
});

test('Look up again refreshes a book from the catalogue, with Undo; a loan is added from its copies', async () => {
  const { ctx, page, errors } = await openApp(browser, base);
  await seedEditor(page);
  await page.route('**://openlibrary.org/search.json**', r => r.fulfill({ json: { docs: [
    { title: 'Dune <b>x</b>', author_name: ['Someone'] }, { title: 'Dune', author_name: ['Frank P. Herbert'], isbn: ['9780441172719'], cover_i: 7, first_publish_year: 1965 }] } }));
  await page.route('**://openlibrary.org/api/books**', r => r.fulfill({ json: { 'ISBN:9780441172719': { title: 'Dune', subjects: [{ name: 'Science fiction' }] } } }));
  await page.evaluate(() => openBookEdit('b1', 'details'));
  await page.click('#beLook');
  assert.equal(await page.inputValue('#beLookQ'), 'Dune Frank Herbert');
  await page.click('#beLookGo');
  await page.locator('.be-hit').nth(1).waitFor();
  assert.match(await page.locator('.be-hit').first().textContent(), /<b>x<\/b>/, 'results are text, not markup');
  await page.locator('.be-hit').nth(1).click();
  await page.waitForFunction(() => books[0].isbn === '9780441172719');
  assert.deepEqual(await page.evaluate(() => [books[0].title, books[0].author, books[0].genre, /id\/7-M/.test(coversDB.b1)]), ['Dune', 'Frank P. Herbert', 'Science Fiction', true]);
  await page.click('.toast button');
  assert.deepEqual(await page.evaluate(() => [books[0].title, books[0].author, coversDB.b1 || '']), ['Dune: Deluxe Edition', 'Frank Herbert', '']);

  await page.evaluate(() => { books[0].copies = { physical: { how: 'own', note: '' } }; openBookEdit('b1', 'copies'); });
  await page.click('#beLoanAdd');
  await page.click('#beDone');
  assert.match(await page.textContent('.toast-wrap'), /Who has it/);
  await page.fill('#beTo', 'Sam');
  await page.click('#beDone');
  assert.deepEqual(await page.evaluate(() => books[0].loans.map(l => [l.to, l.date === localDateStr(), l.returnedDate])), [['Sam', true, '']]);
  await page.click('#beBack');
  await page.waitForFunction(() => !bookEditOpen());
  await page.evaluate(() => showView('loaned'));
  assert.equal(await page.textContent('.lcard-name'), 'Sam');
  // The old form still adds books, and only adds.
  await page.evaluate(() => { showView('library'); openAddModal(); });
  for (const s of ['#titleSearchInput', '#addByHand', '#addStatus', '#copyPick']) assert.equal(await page.isVisible(s), true, s);
  // Console noise from the blocked cover image isn't ours.
  assert.deepEqual(errors.filter(e => !/Failed to load resource|ERR_/.test(e)), []);
  await ctx.close();
});

test('Add a book: only the questions that fit are asked, and only their answers are saved', async () => {
  const { ctx, page, errors } = await openApp(browser, base);
  await page.setViewportSize({ width: 360, height: 780 });
  await page.evaluate(() => { showView('library'); openAddModal(); });
  const shown = async () => (await Promise.all(['ratingWrap', 'datesSection', 'dateFinishedWrap', 'progressSection', 'notesWrap', 'ownershipSection'].map(async i => await page.isVisible('#' + i) ? i : ''))).filter(Boolean);
  const pick = v => page.click(`#addStatus [data-v="${v}"]`);
  assert.equal(await page.isVisible('#bTitle'), false, 'search first');
  assert.deepEqual(await shown(), ['ownershipSection']);
  await pick('read');
  assert.deepEqual(await shown(), ['ratingWrap', 'datesSection', 'dateFinishedWrap', 'notesWrap', 'ownershipSection']);
  await page.click('#ratingInput [data-v="4"]');
  await page.fill('#bNotes', 'Loved it');
  await page.fill('#bDate', '2020-01-02');
  await page.click('#addSave');
  assert.equal(await page.isVisible('#bTitle'), true, 'a missing title opens the fields');
  await page.fill('#bTitle', 'Sample'); await page.fill('#bAuthor', 'A. Writer');
  await page.fill('#bStartDate', '2020-02-02');
  await page.click('#addSave');
  assert.equal((await storedBooks(page)).length, 0, 'finished before it started');
  await pick('wishlist');
  assert.deepEqual(await shown(), ['notesWrap']);
  await pick('reading');
  assert.deepEqual(await shown(), ['datesSection', 'progressSection', 'ownershipSection']);
  await page.fill('#progCurPage', '20'); await page.fill('#progTotalPage', '300');
  assert.equal(await page.evaluate(() => document.getElementById('addBody').scrollWidth > document.getElementById('addBody').clientWidth), false, 'fits 360px');
  await page.click('#addSave');
  const [b] = await storedBooks(page);
  assert.deepEqual([b.status, b.rating, b.notes, b.date, b.yearOnly, b.startDate], ['reading', 0, '', '', null, '2020-02-02']);
  assert.deepEqual(await page.evaluate(id => progressDB[id].map(e => [e.cur, e.total, e.type]), b.id), [[20, 300, 'pages']]);
  assert.equal(await page.isVisible('#bookModal'), false);
  assert.notEqual(await page.evaluate(() => getComputedStyle(document.body).overflow), 'hidden');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('the page count can be given for a book not started, and is used once it is', async () => {
  const { ctx, page, errors } = await openApp(browser, base);
  await page.evaluate(() => { showView('library'); openAddModal(); });
  assert.equal(await page.isVisible('#progTotalPage'), false, 'nothing to ask about yet');
  await page.click('#addByHand');
  await page.fill('#bTitle', 'Sample'); await page.fill('#bAuthor', 'A. Writer');
  assert.equal(await page.isVisible('#progTotalPage'), true, 'asked for an unread book');
  await page.fill('#progTotalPage', '320');
  await page.click('#addSave');
  const id = (await storedBooks(page))[0].id;
  assert.deepEqual((await storedBooks(page)).map(b => [b.status, b.pages]), [['unread', 320]]);
  assert.equal(await page.evaluate(i => (progressDB[i] || []).length, id), 0, 'no session is made up');
  // It is in Details, which opens for a book that was never started.
  await page.evaluate(i => openBookEdit(i), id);
  assert.match(await page.textContent('#bookEdit [data-row="details"]'), /320 pages/);
  await page.click('#bookEdit [data-row="details"] button');
  await page.locator('.be-card', { hasText: 'Pages in your edition' }).click();
  await page.fill('#beTotal', '340'); await page.click('#beDone');
  assert.equal((await storedBooks(page))[0].pages, 340);
  await page.click('.toast button');
  assert.equal((await storedBooks(page))[0].pages, 320);
  // A book saved without one says so, and offers to add it.
  await page.evaluate(i => { closeBookEdit(); delete books.find(b => b.id === i).pages; saveBooks(books[0]); openBookEdit(i); }, id);
  assert.match(await page.textContent('#bookEdit [data-row="details"]'), /No page count yet/);
  await page.click('#bookEdit [data-row="details"] button');
  await page.click('#beAddPages'); await page.fill('#beTotal', '300'); await page.click('#beDone');
  // Started: both places that log pages already know the length.
  await page.evaluate(i => { closeBookEdit(); const b = books.find(x => x.id === i); b.status = 'reading'; saveBooks(b); showView('log'); renderLogSession(); }, id);
  assert.equal(await page.inputValue('#ls-total-' + id), '300');
  await page.evaluate(i => openBookEdit(i, 'progress', 'new'), id);
  assert.equal(await page.isVisible('#beNewTotal'), false, 'not asked twice');
  await page.fill('#beNum', '30'); await page.click('#beDone');
  assert.deepEqual(await page.evaluate(i => progressDB[i].map(e => [e.cur, e.total]), id), [[30, 300]]);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('Add a book: one search box, a match to check, Back, and the newest lookup wins', async () => {
  const { ctx, page, errors } = await openApp(browser, base);
  let slow;
  await page.route('**://openlibrary.org/search.json**', r => r.fulfill({ json: { docs: [
    { title: 'First <i>x</i>', author_name: ['One'], isbn: ['9780441172719'], cover_i: 7 }, { title: 'Second', author_name: ['Two'], cover_i: 8, number_of_pages_median: 210 }] } }));
  await page.route('**://openlibrary.org/api/books**', async r => { await new Promise(ok => { slow = ok; }); await r.fulfill({ json: { 'ISBN:9780441172719': { title: 'First', subjects: [{ name: 'Science fiction' }], number_of_pages: 999 } } }); });
  await page.evaluate(() => { showView('library'); openAddModal(); });
  await page.click('#addStatus [data-v="wishlist"]');
  await page.fill('#titleSearchInput', 'sample'); await page.press('#titleSearchInput', 'Enter');
  await page.locator('.be-hit').nth(1).waitFor();
  assert.match(await page.locator('.be-hit').first().textContent(), /<i>x<\/i>/);
  await page.locator('.be-hit').first().click();
  await page.fill('#titleSearchInput', 'sample'); await page.click('#addSearch');
  await page.locator('.be-hit').nth(1).click();
  slow(); await page.waitForTimeout(300);
  assert.equal(await page.textContent('#addFoundTitle'), 'Second');
  assert.deepEqual(await page.evaluate(() => ['bTitle', 'isbnInput', 'bGenre', 'progTotalPage'].map(i => document.getElementById(i).value)), ['Second', '', '', '210']);
  assert.equal(await page.isVisible('#bTitle'), false, 'the match reads first');
  // A scan from the form keeps the status already chosen.
  await page.evaluate(() => { document.getElementById('scannerModal').style.display = 'flex'; });
  assert.equal(await page.evaluate(() => !!document.elementFromPoint(200, 300).closest('#scannerModal')), true, 'the scanner is in front');
  await page.goBack(); await page.waitForTimeout(100);
  assert.deepEqual([await page.isVisible('#scannerModal'), await page.isVisible('#bookModal')], [false, true]);
  await page.click('#addFound');
  assert.equal(await page.isVisible('#bTitle'), true);
  await page.click('#addSave');
  await page.waitForFunction(() => books.length === 1);
  assert.deepEqual(await page.evaluate(() => [books[0].title, books[0].status, /id\/8-M/.test(coversDB[books[0].id])]), ['Second', 'wishlist', true]);
  // An untouched form closes on Back; one with something typed asks first.
  await page.evaluate(() => openAddModal());
  await page.goBack();
  await page.waitForFunction(() => document.getElementById('bookModal').style.display === 'none');
  await page.evaluate(() => { openAddModal(); addByHand(); window.__asked = 0; const a = appAsk; appAsk = o => { __asked++; return Promise.resolve(__asked > 1); }; });
  await page.fill('#bTitle', 'Half');
  await page.goBack(); await page.waitForTimeout(100);
  assert.deepEqual([await page.isVisible('#bookModal'), await page.inputValue('#bTitle')], [true, 'Half']);
  await page.click('#addClose');
  await page.waitForFunction(() => document.getElementById('bookModal').style.display === 'none');
  assert.deepEqual(errors.filter(e => !/Failed to load resource|ERR_/.test(e)), []);
  await ctx.close();
});

// ── Loaned Out ───────────────────────────────────────────────────────────

test('Loaned Out: a checkout card per borrower, every row alike, and Returned can be undone', async () => {
  const { ctx, page, errors } = await openApp(browser, base);
  await page.setViewportSize({ width: 412, height: 915 });
  await page.evaluate(() => {
    const L = (to, date, over = {}) => ({ to, date, note: '', returnedDate: '', ...over });
    const B = (id, title, loans) => ({ id, title, author: 'A', status: 'read', addedAt: 1, updatedAt: 1, loans });
    books = [B('b1', 'James', [L('Pat Doe', '2026-08-19')]),
             B('b2', 'Killers of the Flower Moon: The Osage Murders and the Birth of the FBI', [L('Sam', '2026-02-01', { returnedDate: '2026-03-01' }), L('Lee Roe', '2026-08-01')]),
             B('b3', 'An Uncommonly Long Title Without Any Subtitle That Wraps And Wraps Again', [L(' pat  doe', '', { note: '<b>signed</b> copy' })])];
    save(SK.books, books); showView('loaned');
  });
  const names = () => page.$$eval('.lcard-name', els => els.map(e => e.textContent));
  assert.deepEqual(await names(), ['Lee Roe', 'Pat Doe'], 'longest out first; one card per person');
  assert.deepEqual(await page.$$eval('.lcard-title', els => els.map(e => e.textContent)).then(t => t.slice(0, 2)), ['Killers of the Flower Moon', 'James']);
  assert.equal(await page.textContent('.lcard-stamp >> nth=0'), 'AUG 1 2026');
  assert.equal(await page.textContent('.lcard-note'), '<b>signed</b> copy', 'notes are text, not markup');
  const box = await page.$$eval('.lcard-back', els => els.map(e => { const r = e.getBoundingClientRect(); return [Math.round(r.left), Math.round(r.width)]; }));
  assert.equal(new Set(box.map(String)).size, 1, 'the buttons line up: ' + JSON.stringify(box));
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await page.locator('.lcard', { hasText: 'Lee Roe' }).locator('.lcard-back').click();
  assert.deepEqual(await names(), ['Pat Doe']);
  assert.ok(await page.evaluate(() => books[1].loans[1].returnedDate));
  await page.click('.toast button');
  assert.deepEqual(await names(), ['Lee Roe', 'Pat Doe']);
  assert.equal(await page.evaluate(() => books[1].loans[0].returnedDate), '2026-03-01', 'the earlier loan is untouched');
  await page.locator('.lcard-book').first().click();
  assert.equal(await page.isVisible('#bookEdit .lcard'), true, 'the title opens the book’s loans');
  assert.deepEqual(await page.$$eval('#bookEdit .lcard-stamp', els => els.map(e => e.textContent)),
                   ['AUG 1 2026', 'FEB 1 2026', 'MAR 1 2026'], 'the open loan first, then the old one out and back');
  // A name and a date can be corrected.
  await page.locator('#bookEdit .lh-open').first().click();
  await page.fill('#beTo', 'Leigh Roe');
  await page.fill('#beBackDate', '2026-07-01');
  await page.click('#beDone');
  assert.match(await page.textContent('.toast-wrap'), /before it went out/);
  await page.fill('#beBackDate', '');
  await page.click('#beDone');
  assert.equal(await page.evaluate(() => books[1].loans[1].to), 'Leigh Roe');
  assert.equal(await page.locator('#bookEdit .lcard-back').count(), 1, 'only the open loan can be returned');
  await page.click('#bookEdit .lcard-back');
  assert.equal(await page.locator('#bookEdit .lcard-stamp.back').count(), 2);
  assert.ok(await page.evaluate(() => books[1].loans[1].returnedDate), 'the right loan was closed');
  assert.deepEqual(errors, []);
  await ctx.close();
});

// ── Logging and correcting the day ───────────────────────────────────────

const seedLate = page => page.evaluate(() => {
  const today = localDateStr(), d = n => ddAddDays(today, -n);
  books = [{ id: 'b1', title: 'Dune', author: 'Frank Herbert', status: 'reading', itemType: 'book', addedAt: 1, updatedAt: 1 }];
  progressDB = { b1: [{ date: d(2), type: 'pages', cur: 46, total: 525, note: '', at: 1 }] };
  journalDB = {}; streakDB = { [d(2)]: 1 };
  save(SK.books, books); save(SK.prog, progressDB); save(SK.journal, journalDB); save(SK.streak, streakDB);
  showView('log');
  return { today, yesterday: d(1), before: d(2), older: d(3) };
});

test('Yesterday on a Today card puts the pages, the note and the streak on yesterday', async () => {
  const { ctx, page, errors } = await openApp(browser, base);
  const d = await seedLate(page);
  await page.evaluate(() => toggleLogCard('b1'));
  assert.equal(await page.textContent('#logsave-b1'), 'Save Session');
  await page.click('#logwhen-b1 button:text-is("Yesterday")');
  assert.equal(await page.textContent('#logsave-b1'), 'Save for Yesterday');
  await page.fill('#ls-page-b1', '156');
  await page.fill('#ls-journal-b1', 'So much like Aladdin.');
  await page.click('#logsave-b1');
  const r = await page.evaluate(() => ({ p: progressDB.b1.filter(e => e.type === 'pages').at(-1), all: progressDB.b1.map(e => e.date), j: journalDB.b1, s: Object.keys(streakDB).sort() }));
  assert.equal(r.p.date, d.yesterday); assert.equal(r.p.cur, 156);
  assert.equal(r.j[0].date, d.yesterday);
  assert.equal(r.j[0].time, undefined, 'no misleading clock time');
  assert.deepEqual(r.s, [d.before, d.yesterday]);
  assert.equal(await page.inputValue('#ls-date-b1'), d.today, 'the next one starts on today again');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('a past day with a session counts toward the streak even if it was never credited', async () => {
  const { ctx, page, errors } = await openApp(browser, base);
  await seedLate(page);
  const r = await page.evaluate(() => {
    const t = localDateStr(), d = n => ddAddDays(t, -n);
    streakDB = { [d(3)]: 1, [t]: 1 };   // d(2) and d(1) were corrected by hand, never credited
    progressDB.b1.push({ date: d(1), type: 'pages', cur: 90, total: 525 }, { date: d(-2), type: 'pages', cur: 91, total: 525 }, { date: '', type: 'nocount' });
    updateHdrStreak();
    const s = computeStreak();
    return { cur: s.cur, longest: s.longest, total: s.total, hdr: document.getElementById('hdrStreak').textContent, stored: Object.keys(streakDB).length };
  });
  assert.deepEqual([r.cur, r.longest, r.total], [4, 4, 4], 'the gap is filled; future and blank dates are ignored');
  assert.match(r.hdr, /4/);
  assert.equal(r.stored, 2, 'nothing stored was rewritten');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('Other day takes a date, never a future one, and finishing uses the chosen day', async () => {
  const { ctx, page, errors } = await openApp(browser, base);
  const d = await seedLate(page);
  await page.evaluate(() => toggleLogCard('b1'));
  await page.click('#logwhen-b1 button:text-is("Other day")');
  await page.fill('#ls-date-b1', '2999-01-01');
  assert.equal(await page.inputValue('#ls-date-b1'), d.today);
  await page.click('#logwhen-b1 button:text-is("Yesterday")');
  await page.evaluate(() => logSessionFinish('b1', null));
  assert.equal(await page.evaluate(() => books[0].date), d.yesterday);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('moving a session to another day takes its note and the streak, and sync cannot undo it', async () => {
  const { ctx, page, errors } = await openApp(browser, base);
  const d = await seedLate(page);
  const pushed = await withGist(page, { v: 2, books: [{ id: 'b1', title: 'Dune', updatedAt: 1, addedAt: 1 }] });
  await page.evaluate(async () => {
    document.getElementById('ls-page-b1').value = 212;
    document.getElementById('ls-journal-b1').value = 'Aladdin and Indiana Jones.';
    logSessionSave('b1');
    await gistPush();                       // the wrong day is already synced
  });
  await page.unroute('**://api.github.com/gists/**');
  const pushed2 = await withGist(page, pushed[0]);
  const r = await page.evaluate(async ([y, older]) => {
    openBookEdit('b1', 'progress');
    document.querySelector('.be-sess').click();
    document.getElementById('beDay').value = y;
    document.getElementById('beDone').click();
    const shown = document.querySelector('.toast-wrap').textContent;
    await gistPush();
    return { p: progressDB.b1.map(e => [e.date, e.cur]), j: journalDB.b1, s: Object.keys(streakDB).sort(), shown };
  }, [d.yesterday, d.older]);
  assert.deepEqual(r.p, [[d.before, 46], [d.yesterday, 212]]);
  assert.deepEqual(r.j.map(e => [e.date, e.text]), [[d.yesterday, 'Aladdin and Indiana Jones.']]);
  assert.deepEqual(r.s, [d.before, d.yesterday], 'today is no longer credited, yesterday is');
  assert.match(r.shown, /with its note/);
  assert.equal(pushed2[0].prog.b1.length, 2, 'no second copy on the old day');
  assert.equal(pushed2[0].journal.b1.length, 1);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('pages and audio logged in one save move together, with the note', async () => {
  const { ctx, page, errors } = await openApp(browser, base);
  const d = await seedLate(page);
  await page.evaluate(() => toggleLogCard('b1'));
  await page.fill('#ls-page-b1', '212');      // fills in Audio % too
  await page.fill('#ls-journal-b1', 'Both at once.');
  await page.click('#logsave-b1');
  const r = await page.evaluate(y => {
    openBookEdit('b1', 'progress'); document.querySelector('.be-sess').click();
    document.getElementById('beDay').value = y; document.getElementById('beDone').click();
    return { p: progressDB.b1.map(e => [e.date, e.type]), j: journalDB.b1.map(e => e.date) };
  }, d.yesterday);
  assert.deepEqual(r.p.slice(1).map(x => x[0]), [d.yesterday, d.yesterday]);
  assert.deepEqual(r.p.slice(1).map(x => x[1]).sort(), ['audio', 'pages']);
  assert.deepEqual(r.j, [d.yesterday]);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('a note stays put when another session is still on its day, and can be moved by editing it', async () => {
  const { ctx, page, errors } = await openApp(browser, base);
  const d = await seedLate(page);
  await page.evaluate(t => {
    progressDB.b1.push({ date: t, type: 'nocount', cur: 0, total: 0, note: 'Read today', at: 1e6 }, { date: t, type: 'pages', cur: 212, total: 525, note: '', at: 2e6 });
    journalDB.b1 = [{ date: t, time: '8:44 AM', text: 'A note.' }];
    streakDB[t] = 1;
    save(SK.prog, progressDB); save(SK.journal, journalDB); save(SK.streak, streakDB);
    openBookEdit('b1', 'progress'); document.querySelector('.be-sess').click();
  }, d.today);
  await page.fill('#beDay', d.yesterday);
  await page.click('#beDone');
  assert.equal(await page.evaluate(() => journalDB.b1[0].date), d.today);
  await page.evaluate(() => openBookEdit('b1', 'notes'));
  await page.locator('#journalEntries .entry-edit').click();
  await page.fill('#eeDate', d.yesterday);
  await page.click('#eeSave');
  const n = await page.evaluate(() => journalDB.b1);
  assert.equal(n.length, 1);
  assert.equal(n[0].date, d.yesterday);
  assert.ok(await page.evaluate(t => t in streakDB, d.today), 'today still has a session, so it still counts');
  assert.deepEqual(errors, []);
  await ctx.close();
});

// ── The reading calendar on Stats ────────────────────────────────────────

async function seedCalendar(page) {
  await page.evaluate(() => {
    const t = localDateStr(), ym = t.slice(0, 7), d = n => `${ym}-${String(n).padStart(2, '0')}`;
    const mk = (id, title, extra) => ({ id, title, author: 'Author ' + id, status: 'reading', itemType: 'book', addedAt: 1, updatedAt: 1, ...extra });
    books = [mk('a', 'Alpha', { status: 'read', startDate: d(1), date: d(3), rating: 4 }), mk('b', 'Beta', {}), mk('c', 'Gamma', {}), mk('w', 'Wishy', { status: 'wishlist' })];
    progressDB = {
      a: [{ date: d(1), type: 'pages', cur: 30, total: 200, at: 1 }, { date: d(2), type: 'pages', cur: 90, total: 200, at: 1 }],
      b: [{ date: d(2), type: 'nocount', cur: 0, total: 0, note: 'Reading session', at: 1 }, { date: d(3), type: 'audio', cur: 40, total: 100, at: 1 }],
      c: [{ date: d(2), type: 'nocount', cur: 0, total: 0, note: 'Saved a highlight', at: 1 }]
    };
    coversDB = { a: 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7' };
    streakDB = { [d(5)]: 1 }; // a day read with no book recorded
    save(SK.books, books); save(SK.prog, progressDB); save(SK.covers, coversDB); save(SK.streak, streakDB);
    _calYM = null; showView('stats');
  });
}

test('the Stats calendar puts a cover on each day a book was read, a count where there are several, and a dot where no book is known', async () => {
  const { ctx, page, errors } = await openApp(browser, base);
  await seedCalendar(page);
  const cell = n => page.locator('#monthCalCard .mc-cell .mc-n', { hasText: new RegExp('^' + n + '$') }).locator('..');
  assert.equal(await page.locator('#monthCalCard .mc-cell').count(), 3, 'days 1, 2 and 3 have books');
  assert.equal(await cell(1).locator('.mc-count').count(), 0, 'one book, no count');
  assert.equal(await cell(2).locator('.mc-count').textContent(), '3', 'Alpha, Beta and Gamma');
  assert.equal(await cell(3).locator('.mc-count').textContent(), '2', 'Alpha finished, Beta listened');
  assert.match(await cell(1).evaluate(e => e.style.backgroundImage), /data:image\/gif/, 'the book’s own cover');
  assert.match(await cell(1).evaluate(e => e.style.backgroundImage), /linear-gradient/, 'with the generated one behind it');
  assert.match(await cell(1).getAttribute('aria-label'), /Alpha/);
  assert.equal(await page.locator('#monthCalCard .mcal-day.read').count(), 1, 'a streak day with no book is still a dot');
  assert.match(await page.textContent('#monthCalCard'), /4 days read in \w+ · 3 books/);
  assert.equal(await page.locator('#monthCalCard .mc-wrap .mc-stack').count(), 2, 'busy days look stacked');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('tapping a day shows what you read that day, and a book in it opens its page', async () => {
  const { ctx, page, errors } = await openApp(browser, base);
  await seedCalendar(page);
  await page.locator('#monthCalCard .mc-cell[data-day$="-02"]').click();
  const sheet = page.locator('#dayBooks');
  assert.equal(await sheet.locator('.dd-sheet').isVisible(), true);
  assert.match(await sheet.locator('#dayBooksTitle').textContent(), /\w+day, \w+ 2/);
  assert.equal(await sheet.locator('.db-row').count(), 3);
  const alpha = await sheet.locator('.db-row[data-book="a"]').textContent();
  assert.match(alpha, /Alpha/);
  assert.match(alpha, /Read to page 90 · \+60 pages/);
  assert.match(await sheet.locator('.db-row[data-book="b"]').textContent(), /Read/);
  assert.match(await sheet.locator('.db-row[data-book="c"]').textContent(), /✦ 1 highlight/);
  // Escape closes it; the day with a finished book offers the Report.
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('#dayBooks').count(), 0);
  await page.locator('#monthCalCard .mc-cell[data-day$="-03"]').click();
  assert.match(await page.textContent('#dayBooks .db-row[data-book="a"]'), /✓ Finished it/);
  await page.locator('#dayBooks .db-row[data-book="a"]').click();
  assert.equal(await page.locator('#dayBooks').count(), 0, 'the sheet closes');
  assert.equal(await page.isVisible('#bookHome'), true, 'and the finished book opens');
  assert.equal(await page.textContent('#bookHome .bh-tab.on'), 'Report');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('the calendar moves between months, and a month with no reading is just numbers', async () => {
  const { ctx, page, errors } = await openApp(browser, base);
  await seedCalendar(page);
  assert.equal(await page.isDisabled('#monthCalCard .mcal-nav >> nth=1'), true, 'no going past this month');
  await page.click('#monthCalCard .mcal-nav >> nth=0');
  assert.equal(await page.locator('#monthCalCard .mc-cell').count(), 0);
  assert.match(await page.textContent('#monthCalCard'), /0 days read in/);
  assert.doesNotMatch(await page.textContent('#monthCalCard'), /Tap a cover/);
  await page.click('#monthCalCard .mcal-nav >> nth=1');
  assert.equal(await page.locator('#monthCalCard .mc-cell').count(), 3, 'and back');
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('"Write Breakdown" on the Report starts it and shows the Breakdown tab; without a key it says so', async () => {
  const { ctx, page, errors } = await openApp(browser, base);
  await seedFinished(page, { key: false });
  await page.evaluate(() => openBook('b1'));
  assert.equal(await page.locator('#rpBreakdown').count(), 0, 'no button without a key');
  assert.match(await page.textContent('#bookHome .rp-card.claude'), /Add an Anthropic key in Settings/);
  await page.evaluate(() => { localStorage.setItem(SK.api, 'sk-ant-test'); renderBookHome(); });
  await stubClaudeStream(page, { text: JSON.stringify(BREAKDOWN) });
  await page.click('#rpBreakdown');
  await page.locator('#bookHome .bd-hook').waitFor();
  assert.equal(await page.textContent('#bookHome .bh-tab.on'), 'Breakdown');
  assert.equal((await page.evaluate(() => window.__reqs)).length, 1);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('a finished book with no map yet offers to make one from its home page', async () => {
  const { ctx, page } = await openApp(browser, base);
  await seedFinished(page);
  await page.evaluate(() => { mindmapDB = {}; openBook('b1'); });
  await page.click('#bookHome .bh-tab:text-is("Breakdown")');
  assert.match(await page.textContent('#bhOpenMap'), /Make a mind map/);
  assert.equal(await page.locator('#bhReview').count(), 0, 'no cards without a map');
  await ctx.close();
});

// ── Today's practice ─────────────────────────────────────────────────────

test('Today’s practice: one card for words, the deep dive and book review, and Start runs them in turn', async () => {
  const { ctx, page, errors } = await openApp(browser, base);
  await page.evaluate(raw => {
    const today = localDateStr();
    books = [{ id: 'b1', title: 'The House in the Cerulean Sea', author: 'T. J. Klune', status: 'read', addedAt: 1, updatedAt: 1 }];
    mindmapDB = { b1: { map: normalizeMindmap(raw), createdAt: 1, updatedAt: 1, seen: [] } };
    vocabDB = [{ id: 'w1', word: 'terse', definition: 'Brief.', bookId: 'b1', addedAt: 1, box: 1, due: today, reviews: 1, lapses: 0 },
               { id: 'w2', word: 'lugubrious', definition: 'Gloomy.', bookId: 'b1', addedAt: 2, box: 1, due: today, reviews: 1, lapses: 0 }];
    const card = deckCards(mindmapDB.b1.map)[0];
    deckDB = { b1: { [card.key]: { box: 1, due: today, reviews: 1, lapses: 0 } } };
    save(SK.books, books); save(SK.maps, mindmapDB); save(SK.vocab, vocabDB); save(SK.deck, deckDB);
    showView('log'); renderLogSession();
  }, JSON.parse(MAP_REPLY));
  const card = page.locator('#practiceCard');
  assert.equal(await card.count(), 1);
  for (const id of ['#vocabNudge', '#deepDiveCard', '#deckNudge'])
    assert.equal(await card.locator(id).count(), 1, `${id} is a row of the practice card`);
  assert.match(await card.locator('.practice-sum').textContent(), /4 things · about 2 min/);
  await page.click('#practiceGo');
  assert.equal(await page.isVisible('#vocabQuiz'), true, 'words first');
  // Finish the words (as if reviewed), close: the deep dive opens next.
  await page.evaluate(() => { for (const w of vocabDB) w.due = ddAddDays(localDateStr(), 3); save(SK.vocab, vocabDB); closeVocabQuiz(); });
  await page.waitForFunction(() => document.getElementById('ddView') && document.getElementById('ddView').style.display === 'block');
  // Skip the deep dive: book review opens next.
  await page.click('#ddSheet .dd-btn.ghost:text-is("Not today")');
  await page.waitForFunction(() => document.getElementById('deckView') && document.getElementById('deckView').style.display === 'block');
  await page.click('#deckShow'); await page.click('#deckGot');
  await page.evaluate(() => closeDeck());
  await page.locator('.toast', { hasText: 'Practice done for today' }).waitFor();
  assert.match(await page.textContent('#practiceCard .practice-sum'), /All done for today ✓/);
  assert.equal(await page.locator('#practiceGo').count(), 0);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('closing a practice part before finishing it stops the run there', async () => {
  const { ctx, page } = await openApp(browser, base);
  await page.evaluate(raw => {
    const today = localDateStr();
    books = [{ id: 'b1', title: 'Cerulean', status: 'read', addedAt: 1, updatedAt: 1 }];
    mindmapDB = { b1: { map: normalizeMindmap(raw), createdAt: 1, updatedAt: 1, seen: [] } };
    vocabDB = [{ id: 'w1', word: 'terse', definition: 'Brief.', bookId: 'b1', addedAt: 1, box: 1, due: today, reviews: 1, lapses: 0 }];
    save(SK.books, books); save(SK.maps, mindmapDB); save(SK.vocab, vocabDB); showView('log'); renderLogSession();
  }, JSON.parse(MAP_REPLY));
  await page.click('#practiceGo');
  await page.evaluate(() => closeVocabQuiz());
  await page.waitForTimeout(400);
  assert.notEqual(await page.evaluate(() => document.getElementById('ddView') ? document.getElementById('ddView').style.display : 'none'), 'block');
  assert.equal(await page.evaluate(() => _practice), null);
  await ctx.close();
});

// ── How I have this book: own / borrowed per format ──────────────────────

test('adding a book records each format as owned or borrowed, and location follows an owned print copy', async () => {
  const { ctx, page, errors } = await openApp(browser, base);
  await page.evaluate(() => { showView('library'); openAddModal(); });
  await page.click('#addByHand');
  await page.fill('#bTitle', 'Fruit Fly');
  await page.fill('#bAuthor', 'Josh Silver');
  assert.deepEqual(await page.locator('#copyPick .copy-fmt').allTextContents(), ['📗Print', '📱eBook', '🎧Audio']);
  assert.equal(await page.locator('#copyRows .copy-row').count(), 0, 'nothing asked until a format is picked');
  assert.equal(await page.isVisible('#locationSection'), false, 'no print copy yet: no shelf to record');
  const row = k => page.locator(`#copyRows .copy-row[data-fmt="${k}"]`);
  await page.click('#copyPick [data-fmt="physical"]');
  assert.equal(await row('physical').locator('.copy-note-chip').count(), 0, 'edition asked only after own/borrowed');
  await row('physical').locator('.copy-opt[data-how="own"]').click();
  assert.equal(await page.isVisible('#locationSection'), true);
  assert.deepEqual(await row('physical').locator('.copy-note-chip').allTextContents(), ['Hardcover', 'Paperback', 'Signed', 'Other…']);
  await row('physical').locator('[data-other]').click();
  await page.fill('#copyNote-physical', 'Hardcover, signed');
  await page.click('#copyPick [data-fmt="audio"]');
  await row('audio').locator('.copy-opt[data-how="borrowed"]').click();
  await row('audio').locator('.copy-note-chip', { hasText: 'Libby' }).click();
  await page.click('#copyPick [data-fmt="ebook"]');
  await row('ebook').locator('.copy-opt[data-how="own"]').click();
  await page.click('#copyPick [data-fmt="ebook"]');
  assert.equal(await row('ebook').count(), 0, 'unpicking the format clears it');
  await page.evaluate(() => saveBook());
  const b = (await storedBooks(page))[0];
  assert.deepEqual(b.copies, { physical: { how: 'own', note: 'Hardcover, signed' }, audio: { how: 'borrowed', note: 'Libby' } });
  assert.deepEqual(b.formats, ['physical', 'audio', 'borrowed'], 'the flat list still follows, for filters and older backups');
  assert.equal(b.srcBorrowed, 'Libby');
  const id = b.id;
  await page.evaluate(() => { showView('library'); renderLibrary(); });
  const badges = await page.locator(`#bc-${id} .b-fmt`).allTextContents();
  assert.deepEqual(badges, ['📗', '🎧🏛']);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('old “Library Loan” books are read sensibly, and the unclear ones are listed in Settings to check', async () => {
  const { ctx, page } = await openApp(browser, base);
  await page.evaluate(() => {
    books = [{ id: 'a', title: 'Clear One', author: 'X', status: 'unread', formats: ['audio', 'borrowed'], srcBorrowed: 'Libby', addedAt: 1, updatedAt: 1 },
             { id: 'b', title: 'Unclear One', author: 'X', status: 'unread', formats: ['physical', 'ebook', 'borrowed'], addedAt: 2, updatedAt: 2 },
             { id: 'c', title: 'Owned One', author: 'X', status: 'unread', formats: ['physical'], addedAt: 3, updatedAt: 3 }];
    save(SK.books, books); showView('settings');
  });
  assert.equal(await page.isVisible('#copyReviewCard'), true);
  assert.deepEqual(await page.locator('#copyReviewList .next-text b').allTextContents(), ['Unclear One']);
  assert.match(await page.textContent('#copyReviewList'), /Print \(own\); eBook \(borrowed\)/);
  await page.click('#copyReviewList .copy-review-row');
  assert.match(await page.textContent('#beHead'), /Copies and loans/);
  await page.click('#beCopiesOk');
  assert.equal(await page.locator('#beCopiesOk').count(), 0);
  await page.click('#beBack');
  await page.waitForFunction(() => !bookEditOpen());
  assert.equal(await page.isVisible('#copyReviewCard'), false, 'once confirmed, it drops off the list');
  await ctx.close();
});
