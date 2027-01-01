#!/usr/bin/env python3
"""Which finished books in a Reading Room Drive backup still have no Breakdown?

The Google Drive connector's read_file_content returns the backup as one huge
markdown-escaped string and saves it to a file when it is too big to show.
Pass that saved file here:

    python3 -I tools/backup_books.py <saved-tool-result.txt> --since 2026-12-22

Prints a JSON list of books that were finished on or after --since (the
finish date the reader set) and are not yet in breakdowns.json and have no
Breakdown written in the app (the backup's "bd" section). Only titles, authors,
dates and ratings are read: never the reader's notes or journal.

With --reading, lists the books in progress instead, so a Breakdown can be
waiting when each is finished (the app only shows it then).
"""
import json, re, sys, os, argparse

def unescape(s):
    return re.sub(r'\\([\[\]_*#`~<>|!()+\-.{}])', r'\1', s)

def field(block, key):
    m = re.search(r'"%s": (?:"((?:[^"\\]|\\.)*)"|(-?\d+|null|true|false))' % key, block)
    if not m:
        return None
    return m.group(1) if m.group(1) is not None else m.group(2)

def books_in(text):
    i = text.index('"books"')
    ends = [text.find('\n "%s": ' % k, i + 10) for k in
            ['favQ', 'cacheQ', 'streak', 'progress', 'prog', 'covers', 'journal', 'rooms', 'goals',
             'deleted', 'vocab', 'maps', 'entryDel', 'streakAt', 'bd']]
    end = min(e for e in ends if e > 0)
    out = []
    for b in re.split(r'\{  \n\s*"title":', text[i:end])[1:]:
        out.append(dict(
            title=re.match(r'\s*"((?:[^"\\]|\\.)*)"', b).group(1),
            author=field(b, 'author') or '', status=field(b, 'status'), date=field(b, 'date') or '',
            type=field(b, 'itemType'), id=field(b, 'id'), rating=int(field(b, 'rating') or 0),
            genre=field(b, 'genre') or ''))
    return out

def in_app_breakdown_ids(text):
    j = text.find('\n "bd": ')
    if j < 0:
        return set()
    return set(re.findall(r'\n\s*"(b_[0-9a-z_]+)": \{\s*\n\s*"bd":', text[j:j + 600000]))

def key(title, author):
    k = lambda s: re.sub(r'[^a-z0-9]', '', str(s).lower())
    last = re.split(r',|&| and ', str(author or ''))[0].strip().split()
    return k(re.split(r'\s*:\s', title)[0]) + '|' + k(last[-1] if last else '')

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('saved'); ap.add_argument('--since')
    ap.add_argument('--reading', action='store_true')
    ap.add_argument('--breakdowns', default=os.path.join(os.path.dirname(__file__), '..', 'breakdowns.json'))
    a = ap.parse_args()
    if not a.reading and not a.since:
        ap.error('give --since YYYY-MM-DD or --reading')
    raw = json.load(open(a.saved, encoding='utf-8'))
    text = unescape(raw['fileContent'] if isinstance(raw, dict) else raw)
    shipped = {key(i['title'], i['author']) for i in json.load(open(a.breakdowns, encoding='utf-8'))['items']}
    in_app = in_app_breakdown_ids(text)
    books = books_in(text)
    todo = [b for b in books if b['type'] != 'article'
            and (b['status'] == 'reading' if a.reading else b['status'] == 'read' and b['date'] >= a.since)
            and key(b['title'], b['author']) not in shipped and b['id'] not in in_app]
    todo.sort(key=lambda b: b['date'])
    print(f"{len(books)} books in the backup; {len(todo)} {'in progress' if a.reading else 'finished since ' + a.since} without a Breakdown", file=sys.stderr)
    print(json.dumps([{k: b[k] for k in ('title', 'author', 'date', 'rating', 'genre')} for b in todo], indent=1, ensure_ascii=False))

if __name__ == '__main__':
    main()
