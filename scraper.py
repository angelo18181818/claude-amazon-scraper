"""Asks the Tampermonkey script «claude-amazon-scraper» to open and read Amazon book pages in your browser.

Usage:  python scraper.py "<words, code or link>" <pages|all> <type>   [three more ...]

  "chair yoga" 3 search               results in the Books department (also with a link /s?k=...&i=stripbooks)
  "chair yoga" 3 newest               same results, newest first: do new books sell?
  "Jane Austen" 1 author              catalogue of one author
  "chair yoga" 1 suggestions          search box menu, read at every letter; with «all» also a-z
  "chair yoga" 1 variants             words + audience or format (for seniors, over 60, large print...)
  0141439513 1 book                   sales rank; every reading is added to rank_history.csv
  0141439513 2 related                «customers also read» lists; pages = clicks on the > arrow
  0141439513 2 reviews:1,2            10 per page, one reading per star; also critical (default), positive, all
  books 1 bestsellers                 50 per page, 2 pages at most; «books», a category number or a link
  books 1 new-releases                same, best-selling recent books

Amazon.com by default; add @it to the type for Amazon.it: search@it, reviews:1,2@it.  «all» = 30 pages at most for search, newest and
author, 10 for the other types, 2 for the lists.

Search, newest and author open the page once and also print how many results and pages exist. To know only the total
ask for 1 page. With «all» the count comes first; with more than 30 pages it stops and prints the total, so that you
can choose a number.

Keep one Amazon tab open and visible («Waiting for commands» at the bottom left). The local server lives only
during the request and listens only on this computer. Files are saved in results/. Python 3.8+, no packages.
"""
import csv, datetime, html, json, re, sys, threading, time, uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlencode, urlsplit

HERE = Path(__file__).resolve().parent
OUT = HERE / 'results'
HISTORY = HERE / 'rank_history.csv'
KEY = 'claude_amazon_scraper'   # same value as KEY in the .user.js file
PORT = 8767
MAX_PAGES = 10
MAX_SEARCH_PAGES = 30   # search, newest, author: needs userscript 2.5.0 or newer
CONFIRM = 4          # seconds to confirm a command, then it is offered to another tab
GAP = 20             # seconds between one reading and the next
PICKUP_WAIT = 180    # seconds for the waiting tab to take the command
START_WAIT = 60      # seconds for the opened page to give its first signal
JOB_WAIT = 5400      # seconds to scroll and send
HOSTS = {'': 'www.amazon.com', 'com': 'www.amazon.com', 'it': 'www.amazon.it'}
VARIANTS = {'www.amazon.it': ('per anziani', 'per nonni', 'per donne', 'per uomini', 'per bambini', 'per ragazzi', 'per coppie',
                              'per principianti', 'over 50', 'over 60', 'over 70', 'in casa', 'da seduti', 'con video',
                              'caratteri grandi', 'illustrato', 'a colori', 'facile'),
            'www.amazon.com': ('for seniors', 'for women', 'for men', 'for kids', 'for teens', 'for couples', 'for beginners',
                               'over 50', 'over 60', 'over 70', 'at home', 'seated', 'with videos', 'large print',
                               'illustrated', 'in color', 'easy', 'workbook')}
TYPES = {'search': 'search', 'newest': 'search', 'author': 'search', 'suggestions': 'suggest', 'variants': 'suggest',
         'book': 'book', 'related': 'related', 'reviews': 'reviews', 'bestsellers': 'list', 'new-releases': 'list'}
STARS = {'1': 'one_star', '2': 'two_star', '3': 'three_star', '4': 'four_star', '5': 'five_star',
         'critical': 'critical', 'positive': 'positive', 'all': 'all_stars'}

change = threading.Condition()
job = None           # command in progress


# ---------- from words, codes or links to commands ----------
def valid_link(url, kind):
    """The link ready to open, or None if it does not match the declared type."""
    u = urlsplit(url)
    if u.netloc in ('amazon.it', 'amazon.com'):
        u = u._replace(netloc='www.' + u.netloc)
    q = parse_qs(u.query)
    if kind in ('search', 'suggest'):
        ok = u.path == '/s' and q.get('k') and q.get('i') == ['stripbooks']
    elif kind in ('book', 'related'):
        ok = re.search(r'/dp/[A-Z0-9]{10}(/|$)', u.path)
    elif kind == 'reviews':
        ok = re.search(r'/product-reviews/[A-Z0-9]{10}(/|$)', u.path) and q.get('filterByStar', [''])[0] in STARS.values()
    else:
        ok = kind == 'list' and re.search(r'/(bestsellers|zgbs|new-releases|movers-and-shakers)/books(/|$)', u.path)
    return u.geturl() if u.scheme == 'https' and u.netloc in HOSTS.values() and ok else None


def prepare(text, n, name):
    name, _, store = name.partition('@')
    name, _, choice = name.partition(':')
    kind, link, host = TYPES.get(name), text.startswith('http'), HOSTS.get(store)
    if link:
        host = urlsplit(text).netloc
        host = 'www.' + host if host.startswith('amazon.') else host
    most = {'list': 2, 'search': MAX_SEARCH_PAGES}.get(kind, MAX_PAGES)
    n = 1 if kind == 'book' else most if n == 'all' else int(n) if n.isdigit() else 0
    if not kind or not host or not 1 <= n <= most:
        return None
    code = re.search(r'(?:/(?:dp|product-reviews)/|^)([A-Z0-9]{10})(?:[/?]|$)', text)
    terms, urls = None, [text]
    if kind in ('search', 'suggest'):
        words = parse_qs(urlsplit(text).query).get('k', [''])[0] if link else text.strip()
        words = re.sub(r'\s+', ' ', words).lower() if kind == 'suggest' else words
        extra = {'newest': {'s': 'date-desc-rank'}, 'author': {'rh': 'p_27:' + words}}.get(name, {})
        if not link or name != 'search':
            urls = [f'https://{host}/s?' + urlencode({'k': words, 'i': 'stripbooks', **extra})] if words else ['']
        if name == 'variants':
            terms = [f'{words} {v}' for v in VARIANTS.get(host, ())]
        elif name == 'suggestions':
            joiner = 'for' if host.endswith('.com') else 'per'
            terms = [words, words + ' ', f'{words} {joiner} '] + ([f'{words} {c}' for c in 'abcdefghijklmnopqrstuvwxyz'] if n > 1 else [])
    elif kind == 'list' and not link:
        node = '' if text.lower() == 'books' else '/' + text if text.isdigit() else None
        urls = [f'https://{host}/gp/{name}/books{node}'] if node is not None else ['']
    elif kind in ('book', 'related') and not link:
        urls = [f'https://{host}/dp/{code.group(1)}'] if code else ['']
    elif kind == 'reviews':
        urls = [f'https://{host}/product-reviews/{code.group(1)}/?sortBy=helpful&reviewerType=all_reviews'
                f"&filterByStar={STARS.get(s, '')}&formatType=all_formats&pageNumber=1"
                for s in (choice or 'critical').split(',')] if code else ['']
    commands = [(valid_link(u, kind), n, name, terms) for u in urls]
    return commands if all(c[0] for c in commands) else None


# ---------- local server ----------
class Bridge(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def answer(self, status, data=None):
        body = json.dumps(data).encode() if data is not None else b''
        self.send_response(status)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def allowed(self):
        # The custom header keeps ordinary web pages out, the Host check stops DNS rebinding.
        if self.headers.get('X-Scraper-Key') == KEY and self.headers.get('Host') == f'127.0.0.1:{PORT}':
            return True
        self.answer(403)
        return False

    def do_GET(self):
        if not self.allowed():
            return
        if self.path != '/command':
            return self.answer(404)
        end = time.monotonic() + 25
        with change:
            while not (job and not job['taken'] and time.monotonic() - job['offered'] > CONFIRM):
                if time.monotonic() > end:
                    return self.answer(204)
                change.wait(1)
            job['offered'] = time.monotonic()
            command = dict(id=job['id'], url=job['url'], pages=job['pages'], type=TYPES[job['name']], terms=job['terms'])
        try:
            self.answer(200, command)
        except OSError:       # tab closed: the command will be offered again
            pass

    def do_POST(self):
        if not self.allowed():
            return
        data = json.loads(self.rfile.read(int(self.headers.get('Content-Length', 0))))
        with change:
            if not job or data.get('id') != job['id']:
                return self.answer(409)
            state = data.get('state')
            if self.path == '/result':
                job['result'] = data
            elif self.path == '/status' and state == 'taken':
                if job['taken']:
                    return self.answer(409)
                job['taken'] = True
            elif self.path == '/status' and state == 'alive':
                pass   # the tab checks that the request is still active
            elif self.path == '/status':
                job['state'] = state
                now, last = time.monotonic(), job.get('last')
                spent = f" (previous one in {now - last:.0f} s)" if last and state == 'scrolling' else ''
                if state == 'scrolling':
                    job['last'] = now
                print('  ' + {'scrolling': f"page {data.get('page')} of {job['pages']}{spent}",
                              'hidden': 'the tab is hidden: keep it visible',
                              'lost': 'the tab moved to another page: reading stopped',
                              'error': f"error in the userscript: {data.get('page')}",
                              'check': 'Amazon asks for a check: the user completes it in the browser',
                              'rejected': 'command refused: the userscript in the browser may be an old version'}.get(state, '?'), flush=True)
            else:
                return self.answer(404)
            change.notify_all()
        self.answer(200, {})


# ---------- saving ----------
def price(text):
    """«2600€» -> «26,00€»: the page sometimes splits the cents without a comma."""
    return re.sub(r'^(\d+)(\d\d)(\s?€)$', r'\1,\2\3', text or '')


def write_csv(path, rows):
    rows = [{**x, 'price': price(x['price'])} if 'price' in x else x for x in rows]
    with open(path, 'w', encoding='utf-8-sig', newline='') as f:
        w = csv.DictWriter(f, rows[0].keys())
        w.writeheader()
        w.writerows(rows)
    print(f'  {path}')


def write_page(path, r, warning=None):
    Path(path).write_text(r['html'], encoding='utf-8')
    print((f'  WARNING: {warning}, page saved for checking\n' if warning else '') + f'  {path}')


def save_reviews(r, asked, base):
    star = parse_qs(urlsplit(asked).query)['filterByStar'][0]
    base, rows = f'{base}_reviews_{star}', r.get('reviews') or []
    print(f"  reviews read {len(rows)} ({r['reason']}); Amazon says: {r.get('total') or 'no total shown'}")
    if r['reason'] == 'none with this filter':
        return
    if not rows:
        return write_page(f'{base}.html', r, 'no review read')
    total = re.sub(r'\D', '', r.get('total') or '')
    if total and len(rows) < min(int(total), r['pages_requested'] * 10):
        print(f'  WARNING: read {len(rows)} of {total}')
    write_csv(f'{base}.csv', rows)


def save_related(r, base):
    rows, lists = r.get('related') or [], {}
    for x in rows:
        lists[x['carousel']] = lists.get(x['carousel'], 0) + 1
    print(f"  different items {len({x['asin'] for x in rows})}, with a book format {len({x['asin'] for x in rows if x['format']})} ({r['reason']})")
    for name, n in lists.items():
        print(f'    {n:3}  {name}')
    if not rows:
        return write_page(f'{base}_related.html', r, f"no list read, lists on the page: {r.get('headings')}")
    write_csv(f'{base}_related.csv', rows)


def save_suggestions(r, base):
    rows, found = r.get('suggestions') or [], {}
    for x in rows:
        if x['suggestion']:
            found.setdefault(x['suggestion'], x['typed'])   # the first letters that brought it up
    typed = list(dict.fromkeys(x['typed'] for x in rows))
    print(f"  different phrases {len(found)}, menu read at every letter: {len(typed)} readings ({r['reason']})")
    for t in typed:
        new = [s for s, first in found.items() if first == t]
        if new:
            print(f'    «{t}» +{len(new)}: ' + ', '.join(new))
    empty = [x['typed'] for x in rows if not x['suggestion']]
    if empty:
        print('  no suggestions: ' + ', '.join(f'«{t}»' for t in empty))
    unsure = [t for t in typed if not any(x['certain'] for x in rows if x['typed'] == t)]
    if unsure:
        print(f'  menu unchanged from the letter before in {len(unsure)} readings (column certain = False)')
    if not found:
        return write_page(f'{base}_suggestions.html', r, 'no suggestion read')
    write_csv(f'{base}_suggestions.csv', rows)


def save_list(r, base):
    rows, categories = r.get('list') or [], r.get('categories') or []
    print(f"  books in the list {len(rows)} ({r['reason']}); subcategories {len(categories)}")
    if not rows:
        return write_page(f'{base}.html', r, 'no book read')
    write_csv(f'{base}.csv', rows)
    if categories:
        write_csv(f'{base}_categories.csv', categories)


def save_book(r, code):
    """Rank from BookBeam if installed, otherwise from Amazon's own product details; then the history."""
    get = lambda pattern: (re.findall(pattern, r['text']) or [''])[0].strip()
    rank = get(r'\bBSR\s+(#?\d[\d.,]*)') or get(r'(?:Best ?Sellers Rank|Bestseller di Amazon)\s*:?\s*(?:#|n\.\s*)([\d.,]+)')
    row = dict(date=f'{datetime.datetime.now():%Y-%m-%d %H:%M}', store=urlsplit(r['url']).netloc.replace('www.', ''), asin=code,
               rank=rank.strip('#., ').replace('.', '').replace(',', ''), sales_day=get(r'Est Sales Dy\s+(\S[^\n]*)'),
               royalty_day=get(r'Est Royalty Dy\s+(\S[^\n]*)'), title=r['title'][:120])
    before = []
    if HISTORY.exists():
        with open(HISTORY, encoding='utf-8-sig', newline='') as f:
            before = [x for x in csv.DictReader(f) if (x['asin'], x['store']) == (code, row['store'])]
    new = not HISTORY.exists()
    with open(HISTORY, 'a', encoding='utf-8-sig' if new else 'utf-8', newline='') as f:
        w = csv.DictWriter(f, row)
        if new:
            w.writeheader()
        w.writerow(row)
    print(f"  rank {row['rank'] or 'not found (no sales yet, or not shown)'}; estimated sales/day {row['sales_day'] or '-'}; royalty/day {row['royalty_day'] or '-'}")
    print('  earlier readings: ' + ('; '.join(f"{x['date']} #{x['rank']}" for x in before[-6:]) or 'none'))


def plain(x):
    x = re.sub(r'<!--.*?-->', '', x, flags=re.S)
    x = re.sub(r'<(svg|script|style).*?</\1>', ' ', x, flags=re.S)
    return re.sub(r'\s+', ' ', html.unescape(re.sub(r'<[^>]+>', ' ', x))).strip()


DATE = (r'(\d{1,2} (?:gen|feb|mar|apr|mag|giu|lug|ago|set|ott|nov|dic)\w*\.? \d{4}'
        r'|(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\w* \d{1,2}, \d{4})')


def read_cards(page):
    """One row per search result. BookBeam columns stay empty without that extension."""
    starts = [m.start() for m in re.finditer(r'data-component-type="s-search-result"', page)] + [len(page)]
    rows = []
    for i, start in enumerate(starts[:-1]):
        c = page[start:starts[i + 1]]
        pick = lambda pattern, text=c: (re.findall(pattern, text, re.S) or [''])[0]
        asin = (re.findall(r'data-asin="([A-Z0-9]{10})"', page[max(0, start - 600):start]) or [''])[-1] or pick(r'/dp/([A-Z0-9]{10})')
        title = html.unescape(pick(r'<h2[^>]*aria-label="([^"]*)"')) or plain(pick(r'<h2[^>]*>(.*?)</h2>'))
        h = c.find('</h2>')
        right = plain(c[h:h + 40000]) if h > 0 else ''
        bsr = re.search(r'class="bsr">#?([\d.,]+)</span><span[^>]*>\s*in ([^<]+)<', c)
        rows.append(dict(
            pos=i + 1, asin=asin, sponsored=int('/sspa/' in c[:20000] or 'sp_atf' in c),
            title=re.sub(r'^(Sponsored Ad|Annuncio sponsorizzato)\s*[–-]\s*', '', title),
            byline=pick(r'\b(?:di|by) (.{2,150}?) \| (?=\d{1,2} \w{3}|\w{3,9} \d{1,2}, )', right)
            or pick(r'^\W*(?:di|by) (.{2,150}?) (?:Options:|\d[.,]\d |Paperback|Hardcover|Kindle|Copertina|Formato)', right),
            date=pick(DATE, right),
            price=pick(r'(\$\s?\d[\d,]*\.\d{2}|\d+,\d{2}\s?€)', right),
            format=pick(r'(Paperback|Hardcover|Spiral-bound|Copertina flessibile|Copertina rigida|Formato Kindle|Kindle|Tascabile)', right),
            reviews=re.sub(r'\D', '', pick(r'aria-label="([\d.,]+) (?:ratings?|valutazion[ei]|recension[ei])"')),
            rank=re.sub(r'\D', '', bsr.group(1)) if bsr else '', rank_in=bsr.group(2).strip() if bsr else '',
            sales_day=pick(r'class="est-sales-day">([^<]*)</span><span[^>]*>\s*Sales/Day'),
            royalty_day=pick(r'class="est-sales-day">([^<]*)</span><span[^>]*>\s*Royalty/Day'),
            pages=pick(r'mattooltip="Page Count"[^>]*>([^<]*)<').strip()))
    return rows


def save_search(r, base, name, words):
    print(f"  pages seen {r['pages_seen']} of {r['pages_requested']} ({r['reason']}); cards {r['cards']}")
    if r['pages_seen'] < r['pages_requested']:
        print('  WARNING: fewer pages than asked (results are over, or Infy Scroll is not installed)')
    rows = read_cards(r['html'])
    if not rows:
        return write_page(f'{base}.html', r, 'no result read')
    write_csv(f'{base}.csv', rows)
    books = list({x['asin']: x for x in rows}.values())
    if name == 'author':
        books = [x for x in books if words.lower() in x['byline'].lower()]
        print(f'  books by this author: {len(books)}')
    ranked = [x for x in books if x['rank']]
    print(f'  different books {len(books)}, with a sales rank from BookBeam {len(ranked)}')
    for x in sorted(ranked, key=lambda x: int(x['rank']))[:5]:
        print(f"    {x['asin']}  #{x['rank']} {x['rank_in']}  {x['royalty_day'] or '-'}/day  {x['reviews'] or '?'} reviews  {x['title'][:70]}")


def save(r, asked, name):
    OUT.mkdir(exist_ok=True)
    u, stamp = urlsplit(r['url']), f'{datetime.datetime.now():%Y-%m-%d_%H%M%S}'
    code = (re.findall(r'/(?:dp|product-reviews)/(\w{10})', urlsplit(asked).path) or [''])[0]
    words = parse_qs(urlsplit(asked).query).get('k', [''])[0]
    base = OUT / f"{stamp}_{re.sub(r'[^0-9A-Za-z_À-ÿ]+', '-', words or code).strip('-')[:60] or 'page'}"
    if r['type'] == 'list':
        node = re.search(r'/books/(\d+)', urlsplit(asked).path)
        save_list(r, OUT / f"{stamp}_{name}_{node.group(1) if node else 'books'}")
    elif r['type'] == 'suggest':
        save_suggestions(r, f'{base}_variants' if name == 'variants' else base)
    elif r['type'] == 'reviews':
        save_reviews(r, asked, base)
    elif r['type'] == 'related':
        save_related(r, base)
    elif r['type'] == 'book':
        save_book(r, code)
        Path(f'{base}.txt').write_text(f"{r['url']}\n{r['title']}\n\n{r['text']}", encoding='utf-8')
        print(f'  {base}.txt')
    else:
        save_search(r, f'{base}_{name}', name, words)


# ---------- one reading at a time ----------
def count(page):
    """From a results page: (total as written by Amazon, number of pages). None where it is not shown."""
    m = re.search(r'>\s*(?:[\d.,]+\s*-\s*[\d.,]+\s+(?:dei|di|of)\s+)?((?:(?:più di|oltre|over|more than)\s+)?\d[\d.,]*)'
                  r'\s+(?:risultat[oi]\s+(?:in|per)|results?\s+for)\b', page)
    bar = [int(x) for x in re.findall(r's-pagination-(?:item|disabled)[^>]*>\s*(\d+)\s*<', page)]
    total = re.sub(r'\s+', ' ', m.group(1)) if m else None
    return total, max(bar) if bar else 1 if total else None


def choose(pages, everything, real):
    """How many pages to scroll; 0 = stop and let the user choose."""
    if real is None:
        return 0 if everything else pages
    return 0 if everything and real > MAX_SEARCH_PAGES else min(pages, real)


def ask(url, pages, name, terms=None, everything=False):
    """Runs one command; searches also print how many pages exist. The page is opened once, except with «all»."""
    print(url, flush=True)
    if TYPES[name] != 'search':
        return save(run(url, pages, name, terms), url, name)
    r = run(url, 1 if everything else pages, name)
    total, real = count(r['html'])
    print(f"  TOTAL: results {total or 'not shown'}, pages on Amazon {real or 'not shown'}", flush=True)
    todo = choose(pages, everything, real)
    if not everything:
        if todo < pages:
            print(f'  asked for {pages} pages, only {real} exist: read {todo}')
    elif not todo:
        print(f'  STOPPED at the first page: choose how many to read ({MAX_SEARCH_PAGES} at most).')
    elif todo > 1:
        print(f'  reading {todo}')
        time.sleep(GAP)
        r = run(url, todo, name)
    save(r, url, name)


def run(url, pages, name, terms=None):
    """Hands one command to the waiting tab and returns its result."""
    global job
    with change:
        job = dict(id=uuid.uuid4().hex, url=url, pages=pages, name=name, terms=terms, offered=-CONFIRM - 1, taken=False, state=None, result=None)
        change.notify_all()
        if not change.wait_for(lambda: job['taken'] or job['state'] == 'rejected', timeout=PICKUP_WAIT):
            sys.exit('  No tab is waiting: open (or reload) an Amazon page and check that the userscript is on.')
        if not change.wait_for(lambda: job['state'], timeout=START_WAIT):
            sys.exit('  The command was taken, but the userscript did not start on the opened page (sign-in requested? the user does it).')
        change.wait_for(lambda: job['result'] or job['state'] in ('rejected', 'lost', 'error'), timeout=JOB_WAIT)
        r, job = job['result'], None
    if not r:
        sys.exit('  No result received.')
    return r


def main(args):
    if not args or len(args) % 3:
        sys.exit(__doc__)
    commands = []
    for text, n, name in zip(args[::3], args[1::3], args[2::3]):
        ready = prepare(text, n, name)
        if not ready:
            sys.exit(f'Not allowed: {text} {n} {name}\n\n{__doc__}')
        commands += [(*c, n == 'all') for c in ready]
    server = ThreadingHTTPServer(('127.0.0.1', PORT), Bridge)
    server.daemon_threads = True
    threading.Thread(target=server.serve_forever, daemon=True).start()
    try:
        for i, command in enumerate(commands):
            if i:
                time.sleep(GAP)
            ask(*command)
        time.sleep(0.5)   # lets the last answer leave
    finally:
        server.shutdown()


if __name__ == '__main__':
    for stream in (sys.stdout, sys.stderr):
        stream.reconfigure(encoding='utf-8')
    main(sys.argv[1:])
