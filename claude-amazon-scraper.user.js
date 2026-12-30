// ==UserScript==
// @name         claude-amazon-scraper
// @namespace    https://github.com/angelo18181818/claude-amazon-scraper
// @version      2.5.3
// @description  Claude sends a link; your browser opens the Amazon page, scrolls it and sends the data back.
// @match        https://www.amazon.it/*
// @match        https://www.amazon.com/*
// @exclude      https://www.amazon.*/ap/*
// @exclude      https://www.amazon.*/checkout/*
// @exclude      https://www.amazon.*/gp/buy/*
// @exclude      https://www.amazon.*/gp/cart/*
// @run-at       document-idle
// @noframes
// @connect      127.0.0.1
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// ==/UserScript==

// Talks to this computer only (127.0.0.1). Job types on amazon.it and amazon.com:
//   search   https://www.amazon.com/s?k=yoga&i=stripbooks   (Books department only)
//   book     https://www.amazon.com/dp/0141439513
//   related  same page: reads the «customers also read» carousels with the > arrow
//   suggest  search page: types each term in the search box and reads the suggestions, never submits
//   list     https://www.amazon.com/gp/bestsellers/books (also new-releases), Books only
//   reviews  https://www.amazon.com/product-reviews/0141439513?filterByStar=one_star   (no reviewer names)
// Never seller or publisher accounts, sign-in, cart or payments.
// Works in the Amazon tab that is already open: it changes the address and opens no tabs.
// Clicks only the > arrow of a carousel, «more reviews» and «next page» of a list.
// If Amazon asks for a check, it stops: you complete it.

(function () {
  'use strict';

  /* ---------- settings ---------- */
  const SERVER = 'http://127.0.0.1:8767';
  const KEY = 'claude_amazon_scraper';
  const HOSTS = ['www.amazon.it', 'www.amazon.com'];
  const PROTOCOL = 'https:';
  const MAX_PAGES = 10;
  const MAX_SEARCH_PAGES = 30;   // search results only
  const MAX_TERMS = 40;          // terms typed in the search box per job
  const PACE = 1;                // pauses: 1 normal, 0.5 halved, 2 doubled
  const LAST_SCROLL = 1200;      // ms of scrolling on the last page: its books are already all there
  const DATA_TIMEOUT = 20000;    // ms at most for the BookBeam data of the last page
  const BOTTOM_WAIT = 12000;     // ms at the bottom with no new page: results are over
  const SETTLED = 3000;          // ms without new text: the data is loaded
  const SETTLED_FAST = 1200;     // the same, when most books of the last page already have data
  const BOOK_TIMEOUT = 30000;    // ms at most for the data of a book
  const CLICK_WAIT = 12000;      // ms at most for new content after a click
  const STARS = ['one_star', 'two_star', 'three_star', 'four_star', 'five_star', 'positive', 'critical', 'all_stars'];
  const JOB_TTL = 90 * 60000;    // ms: an older job is no longer valid

  let busy = false;    // this tab is working
  let stopped = false; // Claude ended the request: this tab stops too
  const halt = () => { if (stopped && busy) throw new Error('stopped'); };
  const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms)).then(halt);

  /* ---------- status badge, bottom left ---------- */
  const host = document.createElement('div');
  host.id = 'claude-amazon-scraper';
  host.style.cssText = 'all:initial;position:fixed;left:14px;bottom:14px;z-index:2147483647;';
  const badge = document.createElement('div');
  badge.style.cssText = 'padding:0 12px;height:30px;border-radius:15px;' +
    'font:600 13px/30px Arial,sans-serif;color:#fff;background:#232f3e;box-shadow:0 1px 5px rgba(0,0,0,.35);';
  host.attachShadow({ mode: 'open' }).append(badge);

  function show(text, color) {
    if (!host.isConnected) document.body.append(host);
    badge.textContent = text;
    badge.style.background = color;
  }

  /* ---------- local server ---------- */
  function request(method, path, data, timeout) {
    return new Promise((ok) => {
      GM_xmlhttpRequest({
        method,
        url: SERVER + path,
        headers: { 'X-Scraper-Key': KEY, 'Content-Type': 'application/json' },
        data: data ? JSON.stringify(data) : undefined,
        timeout: timeout || 30000,
        onload: (r) => ok({ status: r.status, text: r.responseText }),
        onerror: () => ok({ status: 0 }),
        ontimeout: () => ok({ status: 0 }),
      });
    });
  }
  const report = (id, state, page) => request('POST', '/status', { id, state, page });

  const bookCode = (u) => (u.pathname.match(/\/dp\/([A-Z0-9]{10})(?:\/|$)/) || [])[1];

  const reviewsCode = (u) => (u.pathname.match(/\/(?:product|customer)-reviews\/([A-Z0-9]{10})(?:\/|$)/) || [])[1];

  const listKind = (u) => (u.pathname.match(/\/(bestsellers|zgbs|new-releases|movers-and-shakers)\/books(?:\/|$)/) || [])[1]?.replace('zgbs', 'bestsellers');

  // Returns the link ready to open, or null if it does not match the declared type.
  function validLink(text, type) {
    try {
      const u = new URL(text);
      if (/^amazon\.(it|com)$/.test(u.host)) u.host = 'www.' + u.host;
      if (u.protocol !== PROTOCOL || !HOSTS.includes(u.host)) return null;
      const ok = type === 'book' || type === 'related' ? bookCode(u)
        : type === 'reviews' ? reviewsCode(u) && STARS.includes(u.searchParams.get('filterByStar'))
        : type === 'list' ? listKind(u)
        : (type === 'search' || type === 'suggest') && u.pathname === '/s' && u.searchParams.get('k') && u.searchParams.get('i') === 'stripbooks';
      return ok ? u : null;
    } catch (e) { return null; }
  }

  /* ---------- 1. idle tab ---------- */
  // Always on. With several Amazon tabs open only one answers: the last one you looked at.
  const JOB = 'claude_amazon_scraper_job';

  function listen() {
    let mine = true;
    navigator.locks.request('claude-amazon-scraper', { steal: !document.hidden, ifAvailable: false }, async () => {
      while (mine) {
        show('● Waiting for commands', '#0a7d3c');
        const r = await request('GET', '/command', null, 40000);
        if (!mine) return; // not confirmed: the command goes to the tab you are looking at now
        if (r.status === 200) await open(r.text);
        else if (r.status !== 204) await sleep(3000); // nobody is asking: retry
        if (busy) return;
      }
    }).catch(() => { // another tab took over
      mine = false;
      host.remove();
      if (!busy) listenWhenVisible();
    });
  }

  function listenWhenVisible() {
    const back = () => {
      if (document.hidden) return;
      document.removeEventListener('visibilitychange', back);
      if (!busy) listen();
    };
    document.addEventListener('visibilitychange', back);
  }

  async function open(text) {
    let c;
    try { c = JSON.parse(text); } catch (e) { return; }
    const u = validLink(c.url, c.type);
    const pages = Number(c.pages);
    const terms = Array.isArray(c.terms) ? c.terms.filter((t) => typeof t === 'string' && t.length < 80).slice(0, MAX_TERMS) : [];
    if (!u || !Number.isInteger(pages) || pages < 1 || pages > (c.type === 'search' ? MAX_SEARCH_PAGES : MAX_PAGES) || (c.type === 'suggest' && !terms.length)) {
      await report(c.id, 'rejected');
      return;
    }
    // Confirm the command: without confirmation the server offers it again.
    if ((await report(c.id, 'taken')).status !== 200) return;
    busy = true;
    const job = { id: c.id, pages, terms, type: c.type, url: u.href, created: Date.now() };
    host.remove(); // nothing on screen while working
    if (u.host === location.host) {
      sessionStorage.setItem(JOB, JSON.stringify(job));
    } else { // tab storage does not cross amazon.it and amazon.com
      GM_setValue('handoff', job);
      await sleep(300);
    }
    location.assign(u.href);
  }

  /* ---------- 2. job on the opened page ---------- */
  // Amazon may rewrite the address: compare only the search terms or the book code.
  function linkKey(text) {
    const u = new URL(text);
    if (listKind(u)) return 'list ' + listKind(u);
    if (reviewsCode(u)) return 'reviews ' + reviewsCode(u);
    return bookCode(u) || u.pathname + '?' + (u.searchParams.get('k') || '').trim().toLowerCase();
  }

  const checkRequested = () =>
    !!document.querySelector('form[action*="validateCaptcha"], #captchacharacters') ||
    /robot check/i.test(document.title);

  function currentJob() {
    let job = null;
    try { job = JSON.parse(sessionStorage.getItem(JOB)); } catch (e) { /* no job */ }
    if (!job) {
      const h = GM_getValue('handoff', null);
      if (!h || Date.now() - h.created > 60000 || new URL(h.url).host !== location.host) return null;
      if (!checkRequested() && linkKey(h.url) !== linkKey(location.href)) return null;
      GM_setValue('handoff', null); // valid once
      sessionStorage.setItem(JOB, JSON.stringify(h));
      job = h;
    }
    const right = checkRequested() || linkKey(job.url) === linkKey(location.href);
    if (right && Date.now() - job.created < JOB_TTL) return job;
    sessionStorage.removeItem(JOB);
    report(job.id, 'lost'); // you moved to another page: never send the wrong content
    return null;
  }

  // Infy Scroll divider «∞ PAGE n»: it appears when page n has been appended.
  // Once one is found by its id, the slow search through the whole page is never needed again.
  let dividerIds = false;
  function divider(n) {
    const byId = document.getElementById('infy-scroll-divider-' + n);
    if (byId) dividerIds = true;
    if (byId || dividerIds) return byId;
    return [...document.querySelectorAll('div, li, span')].find((e) =>
        e.childElementCount <= 3 && e.textContent.length < 20 &&
        new RegExp('^\\W*PAGE\\s*' + n + '$', 'i').test(e.textContent.trim())) || null;
  }

  const REVIEW = '[data-testid="arp-review"], [data-hook="review"], [data-hook="cmps-review"]';
  const scroller = () => document.scrollingElement || document.documentElement;
  const cardCount = () => document.querySelectorAll('[data-component-type="s-search-result"]').length;

  /* ---------- two-finger touchpad scroll, easy to follow by eye ----------
     The rhythm depends on what is on screen:
     - a book that sells (BookBeam data): shorter swipes and a brief pause;
     - nothing that sells: stronger swipes and now and then a fast run, which ends as soon as a selling book shows up.
     Gestures: single swipe, two or three quick flicks, slow drag, finger brake.
     A «tempo» that drifts slowly makes some stretches quicker and others calmer. */
  const between = (a, b) => a + Math.random() * (b - a);
  const chance = (p) => Math.random() < p;
  // Natural variation around 1: usually small, sometimes large.
  const vary = (amount) => Math.exp(amount * Math.sqrt(-2 * Math.log(1 - Math.random())) * Math.cos(2 * Math.PI * Math.random()));
  const clamp = (x, min, max) => Math.min(max, Math.max(min, x));
  const frame = () => new Promise(requestAnimationFrame).then(halt);

  // If you scroll, the script steps aside and resumes 2 seconds after your last gesture.
  let lastInput = -Infinity;
  const onInput = () => { lastInput = performance.now(); };
  addEventListener('wheel', onInput, { passive: true });
  addEventListener('touchmove', onInput, { passive: true });
  addEventListener('keydown', (e) => {
    if (['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '].includes(e.key)) onInput();
  });
  const userScrolling = () => performance.now() - lastInput < 2000;

  // Moves the page along a curve: position(ms) is the distance in pixels since the gesture began.
  async function move(position, duration, direction) {
    let t = 0;
    let done = 0;
    let previous = performance.now();
    while (t < duration) {
      await frame();
      if (userScrolling()) return false;
      const now = performance.now();
      t += Math.min(250, now - previous); // real time even when the page is heavy, no jumps if the tab was hidden
      previous = now;
      const step = Math.round(position(Math.min(t, duration))) - done;
      if (step) { window.scrollBy({ top: step * direction, left: 0, behavior: 'instant' }); done += step; }
    }
    return true;
  }

  // Swipe: finger push, then momentum. «cut» < 1: a finger touches down again and stops it early.
  function swipe(screens, direction = 1, cut = 1) {
    const distance = innerHeight * screens;
    const contact = between(60, 170);
    const curve = between(1.6, 2.6);                                   // sharper or softer push
    const momentum = (190 + 200 * Math.min(1, screens)) * vary(0.15);
    const speed = distance / (contact / curve + momentum);             // px per ms at release
    // Stops at 0.05 px per ms: slower than that the page creeps one pixel at a time and flickers.
    const end = contact + momentum * Math.log(Math.max(2, speed / 0.05));
    return move((t) => (t < contact ? (speed * contact / curve) * (t / contact) ** curve
      : speed * (contact / curve + momentum * (1 - Math.exp((contact - t) / momentum)))), end * cut, direction);
  }

  // Slow drag: the fingers stay down, with slight hesitations.
  function drag(screens) {
    const distance = innerHeight * screens;
    const duration = between(500, 1100);
    const wave = between(0.02, 0.06);
    const cycles = between(1, 2.2);
    return move((t) => {
      const x = t / duration;
      return distance * (x * x * (3 - 2 * x) + wave * Math.sin(2 * Math.PI * cycles * x) * x * (1 - x));
    }, duration, 1);
  }

  async function pause(ms) {
    const end = performance.now() + ms * PACE;
    while (performance.now() < end && !userScrolling()) await sleep(clamp(end - performance.now(), 1, 60));
  }

  const LISTED = '[id^="gridItemRoot"]';
  const ITEMS = ['[data-component-type="s-search-result"]', REVIEW, LISTED].join(',');
  const seen = new Set();
  const sold = new Set();
  let interest = 0; // rises with selling books, then fades

  // New books (or reviews) fully shown on screen since the last look, and how many of them sell.
  function look() {
    let fresh = 0;
    let selling = 0;
    for (const c of document.querySelectorAll(ITEMS)) {
      const q = c.getBoundingClientRect();
      const visible = q.height > 0 && q.bottom > 0 && q.top < innerHeight && (q.bottom <= innerHeight || q.top <= 0);
      if (!visible) continue;
      if (!seen.has(c)) { seen.add(c); fresh += 1; }
      if (!sold.has(c) && /[1-9]/.test(c.querySelector('.est-sales-day')?.textContent || '')) { sold.add(c); selling += 1; }
    }
    interest = selling ? Math.min(2, interest * 0.5 + selling) : interest * 0.45;
    return { fresh, selling };
  }

  let tempo = 1; // above 1 quicker, below 1 calmer
  let steppedBack = false;
  let reading = false; // reviews: calmer, there is text to read

  // One gesture and its pause.
  async function gesture() {
    if (userScrolling()) { await sleep(200); return; }
    tempo = clamp(tempo * vary(0.14) * (1 / tempo) ** 0.12, 0.65, 1.6);
    const calm = reading || interest > 0.4;

    // Small step back to see something again, never twice in a row.
    if (!steppedBack && scroller().scrollTop > innerHeight && chance(reading ? 0.08 : 0.01)) {
      steppedBack = true;
      await swipe(between(0.10, 0.28), -1);
      await pause(clamp(500 * vary(0.4), 250, 1200));
      return;
    }
    steppedBack = false;

    // Fast run: strong swipes in a row until a selling book shows up.
    if (!calm && chance(0.22 * tempo)) {
      const count = 2 + Math.floor(between(0, 3.2));
      for (let i = 0; i < count; i++) {
        if (!await swipe(between(0.55, 0.92), 1, between(0.45, 0.8))) return;
        if (look().selling) break;
        await pause(between(30, 190) / tempo);
      }
      await pause(clamp((interest > 0.4 ? 450 : 250) * vary(0.35) / tempo, 120, 900));
      return;
    }

    const x = Math.random();
    if (x < (calm ? 0.22 : 0.08)) {
      await drag(between(0.08, 0.24));
    } else if (x < (calm ? 0.36 : 0.34)) { // two or three quick flicks
      const flicks = chance(0.3) ? 3 : 2;
      for (let i = 0; i < flicks; i++) {
        const last = i === flicks - 1;
        if (!await swipe(between(0.12, 0.30), 1, last ? 1 : between(0.25, 0.5))) return;
        if (!last) await pause(between(15, 110));
      }
    } else {
      const base = reading ? between(0.16, 0.42) : calm ? between(0.30, 0.60) : between(0.35, 0.80);
      await swipe(clamp(base * tempo ** 0.5 * vary(0.12), 0.12, 0.92), 1, chance(0.14) ? between(0.3, 0.6) : 1);
    }

    const v = look();
    let rest = (reading ? 180 + 900 * v.fresh : 120 + 50 * v.fresh + 180 * v.selling) * vary(0.38) / tempo;
    if (chance(0.18)) rest *= 0.3;
    await pause(clamp(rest, 90, reading ? 5000 : 900)); // never a long stop on the results
  }

  // Pages Amazon shows for this search: asking for more would only wait at the bottom.
  const existingPages = () => Math.max(0, ...[...document.querySelectorAll('.s-pagination-item')].map((e) => Number(e.textContent.trim()) || 0));

  // Books of page n only: Infy Scroll may already be adding the next one.
  function cardsOf(n) {
    const after = (d, c) => d.compareDocumentPosition(c) & Node.DOCUMENT_POSITION_FOLLOWING;
    const start = n > 1 ? divider(n) : null;
    const end = divider(n + 1);
    return [...document.querySelectorAll('[data-component-type="s-search-result"]')].filter((c) => (!start || after(start, c)) && (!end || !after(end, c)));
  }

  // Pages already passed: Chrome stops drawing them until they are needed, so a long search stays quick.
  // Nothing is removed: books and data stay in the page.
  function restPage(n) {
    const cards = cardsOf(n).map((c) => {
      const s = getComputedStyle(c);
      const edges = ['paddingTop', 'paddingBottom', 'borderTopWidth', 'borderBottomWidth'].reduce((t, k) => t + (parseFloat(s[k]) || 0), 0);
      return [c, c.getBoundingClientRect().height - edges];
    });
    for (const [c, height] of cards) {
      if (height <= 0) continue;
      c.style.containIntrinsicSize = 'auto ' + height + 'px';
      c.style.contentVisibility = 'auto';
    }
  }

  // Before sending: every page back to normal.
  function wakePages() {
    for (const c of document.querySelectorAll('[data-component-type="s-search-result"]')) {
      c.style.removeProperty('contain-intrinsic-size');
      c.style.removeProperty('content-visibility');
      if (!c.getAttribute('style')) c.removeAttribute('style');
    }
  }

  // Waits until BookBeam has filled page n: some data is there and nothing changes any more.
  async function settled(n) {
    let before = '';
    let stableSince = Date.now();
    let deadline = Date.now() + DATA_TIMEOUT;
    while (Date.now() < deadline) {
      await sleep(200);
      if (document.hidden) { stableSince = Date.now(); deadline = Date.now() + DATA_TIMEOUT; continue; }
      const cards = cardsOf(n);
      const filled = cards.filter((c) => c.querySelector('.est-sales-day')?.textContent.trim()).length;
      const now = filled + ':' + cards.reduce((n, c) => n + c.textContent.length, 0);
      if (now !== before) { before = now; stableSince = Date.now(); }
      if (filled && Date.now() - stableSince > (filled >= cards.length * 0.6 ? SETTLED_FAST : SETTLED)) return;
    }
  }

  async function scrollResults(job) {
    job.pages = Math.min(job.pages, existingPages() || job.pages);
    let current = 1;
    let bottomSince = 0;
    let hidden = false;
    while (true) {
      if (document.hidden) { // Chrome pauses loading: wait until the tab is visible again
        if (!hidden) { hidden = true; report(job.id, 'hidden', current); }
        bottomSince = 0;
        await sleep(500);
        continue;
      }
      hidden = false;

      // Last page: a short scroll is enough, BookBeam also fills the books below the screen.
      if (current >= job.pages) {
        const end = Date.now() + LAST_SCROLL;
        while (Date.now() < end && !document.hidden) await gesture();
        await settled(current);
        return { seen: current, reason: 'complete' };
      }

      // Page n has been seen when divider n+1 enters the screen.
      const next = divider(current + 1);
      if (next && next.getBoundingClientRect().top <= innerHeight) {
        current += 1;
        report(job.id, 'scrolling', current);
        if (current > 3) restPage(current - 3); // two pages back stay ready: BookBeam may still be filling them
        continue;
      }
      const el = scroller();
      if (el.scrollTop + innerHeight >= el.scrollHeight - 5) {
        bottomSince = bottomSince || Date.now();
        if (Date.now() - bottomSince > BOTTOM_WAIT) {
          await settled(current);
          return { seen: current, reason: 'no more pages' };
        }
        await sleep(500);
      } else {
        bottomSince = 0;
        await gesture();
      }
    }
  }

  // Book page: scroll to the product details, then wait until the data stops changing.
  async function readBook() {
    const bookbeam = () => /Est Sales Dy\s+\d/.test(document.body.innerText);
    const details = () => document.querySelector('#detailBulletsWrapper_feature_div, #detailBullets_feature_div, #productDetails_feature_div');
    let length = 0;
    let stableSince = Date.now();
    let deadline = 0;
    while (true) {
      if (document.hidden) { stableSince = Date.now(); await sleep(500); continue; }
      const el = scroller();
      const d = details();
      const arrived = el.scrollTop + innerHeight >= el.scrollHeight - 5 || el.scrollTop > 12000 ||
        (d && d.getBoundingClientRect().bottom <= innerHeight);
      if (!deadline && !arrived) {
        await gesture();
        continue;
      }
      deadline = deadline || Date.now() + BOOK_TIMEOUT;
      const now = document.body.innerText.length;
      if (now !== length) { length = now; stableSince = Date.now(); }
      if (bookbeam() && Date.now() - stableSince > SETTLED) return { seen: 1, reason: 'complete' };
      if (Date.now() > deadline) return { seen: 1, reason: bookbeam() ? 'complete' : 'BookBeam data did not appear' };
      await sleep(500);
    }
  }

  const visibleTab = async () => { while (document.hidden) await sleep(500); };
  const clean = (e) => (e ? e.textContent.replace(/\s+/g, ' ').trim() : '');

  /* ---------- reviews ---------- */
  function readReviewCard(c) {
    const get = (name, ...hooks) => c.querySelector([`[data-testid="arp-review-${name}"]`, ...hooks.map((h) => `[data-hook="${h}"]`)].join(','));
    const link = c.querySelector('a[href*="customer-reviews/"]');
    const title = get('title', 'review-title', 'reviewTitle')?.cloneNode(true);
    title?.querySelectorAll('.a-icon-alt, i').forEach((e) => e.remove());
    const body = get('body', 'review-body', 'reviewText', 'reviewRichContentContainer')?.cloneNode(true);
    body?.querySelectorAll('script, style').forEach((e) => e.remove());
    body?.querySelectorAll('br').forEach((e) => e.replaceWith(' '));
    const stars = get('stars', 'review-star-rating', 'cmps-review-star-rating') || c.querySelector('.review-rating, .a-icon-star');
    const rating = stars?.querySelector('[aria-label]')?.getAttribute('aria-label') || clean(stars);
    return {
      id: (c.id.match(/R[A-Z0-9]{9,}/) || (link?.href || '').match(/R[A-Z0-9]{9,}/) || [clean(title) + clean(body).slice(0, 80)])[0],
      stars: Number((rating.match(/\d/) || [0])[0]),
      title: clean(title),
      date: clean(get('date', 'review-date')),
      format: clean(get('variation', 'format-strip')),
      verified: !!get('verified', 'avp-badge', 'avp-badge-linkless'),
      helpful: clean(get('helpful-count', 'helpful-vote-statement')),
      text: clean(body),
    };
  }

  // «13 recensioni dei clienti corrispondenti»: how many reviews match the filter.
  function matching() {
    const m = document.body.innerText.match(/([\d.,]+) (?:recension\w+ dei clienti corrispondent\w+|(?:matching )?customer reviews?(?: matching)?)/i);
    return m ? { text: m[0], n: Number(m[1].replace(/\D/g, '')) } : { text: '', n: null };
  }

  // «Show 10 more reviews» or the classic «Next» link, only if visible and active.
  function moreReviews() {
    const wide = [...document.querySelectorAll('a, button, [role="button"]')].filter((e) =>
      /^(mostra|show)\b.{0,20}\b(recensioni|reviews)$/i.test(clean(e)));
    return [...document.querySelectorAll('[data-hook="show-more-button"], li.a-last:not(.a-disabled) a[href*="reviews"]'), ...wide]
      .find((e) => e.getClientRects().length && !e.closest('.a-disabled, .a-button-disabled')) || null;
  }

  // Reads cards page after page. The cards found so far travel with the job, because «next» may load a new page.
  async function readPaged(job, selector, read, limit, more, total = () => null) {
    const found = new Map((job.saved || []).map((x) => [x.id, x]));
    const cards = () => [...document.querySelectorAll(selector)];
    const collect = () => {
      for (const c of cards()) {
        const x = read(c);
        if (x.id && !found.has(x.id)) found.set(x.id, x);
      }
      return found.size;
    };
    const done = (reason) => ({ reason, items: [...found.values()].slice(0, limit) });
    const already = found.size;
    for (let i = 0; collect() === already && total() !== 0 && i < 20; i++) await sleep(500);
    if (!found.size) return done(total() === 0 ? 'none with this filter' : 'nothing found');
    if (found.size === already) return done('next page did not load');
    while (true) {
      await visibleTab();
      collect();
      const last = cards().pop();
      const el = scroller();
      const atEnd = !last || last.getBoundingClientRect().bottom <= innerHeight || el.scrollTop + innerHeight >= el.scrollHeight - 5;
      if (!atEnd) { await gesture(); continue; }
      if (found.size >= limit) return done('complete');
      const before = found.size;
      await sleep(1500); // lazy cards
      if (collect() > before) continue;
      const button = more();
      if (button) {
        await bring(button);
        await pause(between(500, 1300));
        sessionStorage.setItem(JOB, JSON.stringify({ ...job, saved: [...found.values()] }));
        button.click();
      }
      const end = Date.now() + (button ? CLICK_WAIT : 4000); // without a button Infy Scroll may still add a page
      while (collect() === before && Date.now() < end) await sleep(300);
      if (found.size === before) {
        if (button || !(total() > found.size)) return done(button ? 'next page did not load' : 'complete');
        // More exist but there is no button: open the next page number.
        const u = new URL(location.href);
        u.searchParams.set('pageNumber', Math.floor(found.size / job.size) + 1);
        sessionStorage.setItem(JOB, JSON.stringify({ ...job, saved: [...found.values()] }));
        location.assign(u.href);
        await sleep(CLICK_WAIT);
        return done('next page did not load');
      }
      report(job.id, 'scrolling', Math.ceil(found.size / job.size));
    }
  }

  async function readReviews(job) {
    reading = true;
    const r = await readPaged(job, REVIEW, readReviewCard, job.pages * job.size, moreReviews, () => matching().n);
    return { seen: Math.ceil(r.items.length / job.size), reason: r.reason, reviews: r.items,
      total: matching().text };
  }

  /* ---------- bestsellers and new releases ---------- */
  async function readList(job) {
    const read = (c) => {
      const b = readBookCard(c);
      return { id: b.asin, rank: clean(c.querySelector('.zg-bdg-text')).replace(/\D/g, ''), ...b };
    };
    const more = () => [...document.querySelectorAll('li.a-last:not(.a-disabled) a')].find((e) => e.getClientRects().length) || null;
    const r = await readPaged(job, LISTED, read, job.pages * job.size, more);
    const categories = [...document.querySelectorAll('[role="treeitem"] a[href], #zg_browseRoot a[href], #zg-left-col a[href]')]
      .filter((e) => listKind(new URL(e.href))).map((e) => ({ name: clean(e), url: e.href.replace(/\/ref=.*/, '') }));
    return { seen: Math.ceil(r.items.length / job.size), reason: r.reason, list: r.items, categories };
  }

  /* ---------- search suggestions ---------- */
  async function readSuggestions(job) {
    const box = document.querySelector('#twotabsearchtextbox, #nav-bb-search');
    if (!box) return { seen: 0, reason: 'search box not found', suggestions: [] };
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    const shown = () => {
      let rows = [...document.querySelectorAll('.s-suggestion')];
      if (!rows.length) rows = [...document.querySelectorAll('[id^="sac-suggestion-row"], [id^="sac-"] [role="option"], #nav-flyout-searchAjax [role="option"]')];
      return [...new Set(rows.filter((e) => e.getClientRects().length).map((e) => (e.getAttribute('aria-label') || clean(e)).trim().toLowerCase())
        .filter((t) => t && !/(mostra|visualizza) dettagli|show (book )?details/.test(t)))];
    };
    const put = (value, key) => {
      box.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
      setValue.call(box, value);
      box.dispatchEvent(new InputEvent('input', { bubbles: true }));
      box.dispatchEvent(new KeyboardEvent('keyup', { key, bubbles: true }));
    };
    // Amazon's own menu requests: the end of the one for these letters means the menu is the right one.
    const answers = [];
    const watch = new PerformanceObserver((l) => {
      for (const e of l.getEntries()) {
        if (!/suggestions|completion/.test(e.name)) continue;
        const prefix = new URL(e.name).searchParams.get('prefix');
        if (prefix !== null) answers.push({ prefix: prefix.trim().toLowerCase(), start: e.startTime });
      }
    });
    watch.observe({ type: 'resource' });
    const suggestions = [];
    const read = new Set(); // letters already read: never twice
    let before = '';
    // Waits for the menu of the letters just typed; «certain» = it belongs to them, not to the letter before.
    const menu = async (typed, since) => {
      let text = shown().join('|');
      let still = performance.now();
      let certain = false;
      while (performance.now() - since < 1800) {
        await sleep(70);
        const now = shown().join('|');
        if (now !== text) { text = now; still = performance.now(); }
        const quiet = performance.now() - still;
        const answered = answers.some((x) => x.prefix === typed.trim().toLowerCase() && x.start >= since - 20);
        certain = answered || text !== before;
        if ((answered && quiet > 220) || (text !== before && quiet > 500)) break;
      }
      before = text;
      return { list: shown(), certain };
    };
    const back = async (to) => { while (box.value.length > to) { put(box.value.slice(0, -1), 'Backspace'); await sleep(between(25, 60)); } };
    box.focus();
    box.click();
    await sleep(1200);
    await back(0); // the page opens with the word already typed
    // The menu may ignore the first letters after the page has loaded.
    for (let i = 0; !shown().length && i < 8; i++) {
      put(job.terms[0][0], job.terms[0][0]);
      for (let k = 0; !shown().length && k < 8; k++) await sleep(150);
      if (!shown().length) await back(0);
    }
    await back(0);
    await sleep(400);
    for (const term of job.terms) {
      await visibleTab();
      let same = 0;
      while (same < box.value.length && box.value[same] === term[same]) same++;
      await back(same);
      while (box.value.length < term.length) {
        const typed = term.slice(0, box.value.length + 1);
        const since = performance.now();
        put(typed, typed.slice(-1));
        if (read.has(typed)) { await sleep(between(60, 170)); continue; }
        read.add(typed);
        const { list, certain } = await menu(typed, since);
        const row = { typed, word: term, certain };
        if (!list.length) suggestions.push({ ...row, position: 0, suggestion: '' });
        list.forEach((x, i) => suggestions.push({ ...row, position: i + 1, suggestion: x }));
        await sleep(between(40, 180));
      }
      await pause(between(250, 800));
    }
    watch.disconnect();
    put('', 'Backspace');
    box.blur();
    return { seen: read.size, reason: suggestions.some((x) => x.suggestion) ? 'complete' : 'no suggestions shown', suggestions };
  }

  /* ---------- related books ---------- */
  const RELATED = /clienti che hanno|(letto|acquistato|comprato|visto|visualizzato) anche|correlat|simil|spesso (comprat|acquistat)|customers who|also (read|bought|viewed|enjoyed)|related to|similar/i;
  const PERSONAL = /cronologia|articoli visualizzati|browsing history|you.ve viewed|items you viewed/i; // about you, not about the niche
  // The title may sit just outside the carousel.
  function heading(c) {
    for (let e = c, i = 0; e && i < 5; e = e.parentElement, i++) {
      if (i && e.querySelectorAll('.a-carousel-container').length > 1) break;
      const h = e.querySelector('.a-carousel-heading, h2, h3');
      if (h) return clean(h);
    }
    return '';
  }
  const carousels = () => [...document.querySelectorAll('.a-carousel-container')].filter((c) => c.getBoundingClientRect().height > 0);

  // Swipes until the element is comfortably on screen.
  async function bring(e) {
    for (let i = 0; i < 12; i++) {
      const q = e.getBoundingClientRect();
      const off = q.top + Math.min(q.height, innerHeight * 0.6) / 2 - innerHeight * 0.5;
      if (Math.abs(off) < innerHeight * 0.22) return;
      const at = scroller().scrollTop;
      await swipe(clamp(Math.abs(off) / innerHeight, 0.08, 0.75), Math.sign(off));
      if (userScrolling()) await sleep(2000);
      else if (Math.abs(scroller().scrollTop - at) < 2) return; // top or bottom of the page
      await pause(between(120, 420));
    }
  }

  const FORMAT = /^(copertina (flessibile|rigida)|formato kindle|brossura|tascabile|rilegato|cartonato|spirale|audiolibro.*|calendario|agenda|diario|paperback|mass market paperback|hardcover|kindle( edition)?|spiral-bound|board book|audible.*|audiobook|calendar|diary)$/i;

  function readBookCard(c) {
    const link = c.querySelector('a[href*="/dp/"]');
    const asin = (c.querySelector('[data-asin]')?.dataset.asin || (link?.href.match(/\/dp\/([A-Z0-9]{10})/) || [])[1] || '');
    const rating = clean(c.querySelector('.a-icon-alt'));
    // «4,4 su 5 stelle, 1.028 valutazioni» or the bare number next to the stars
    const label = [...c.querySelectorAll('[aria-label]')].map((e) => e.getAttribute('aria-label').match(/([\d.,]+)\s+(?:valutazion|recension|ratings?|reviews?)/i)).find(Boolean);
    const bare = [...c.querySelectorAll('a[href*="product-reviews"]')].map(clean).find((t) => /^\(?[\d.,]+\)?$/.test(t));
    // Text of every leaf, also when the card is not on screen yet.
    const words = [];
    const walk = document.createTreeWalker(c, NodeFilter.SHOW_TEXT);
    while (walk.nextNode()) {
      const t = walk.currentNode.textContent.replace(/\s+/g, ' ').trim();
      if (t && !walk.currentNode.parentElement.closest('script, style, .a-offscreen')) words.push(t);
    }
    return {
      asin,
      title: c.querySelector('img[alt]')?.alt.trim() || clean(link),
      rating: (rating.match(/^[\d.,]+/) || [''])[0],
      reviews: (label ? label[1] : bare || '').replace(/\D/g, ''),
      price: clean(c.querySelector('.a-price .a-offscreen, .a-color-price, .p13n-sc-price, [class*="p13n-sc-price"]')),
      format: words.find((t) => FORMAT.test(t)) || '',
      text: words.join(' | '),
    };
  }

  async function readCarousel(c, pages, found) {
    await bring(c);
    const name = heading(c);
    const sponsored = /sponsor/i.test(name) || !!c.querySelector('[class*="sponsored" i], [aria-label*="sponsor" i]');
    const collect = () => {
      for (const li of c.querySelectorAll('.a-carousel-card')) {
        const b = readBookCard(li);
        const key = name + ' ' + b.asin;
        const old = found.get(key);
        // A card may show its title first and the rest later: keep the fuller reading.
        if (b.asin && b.title && !/^(acquista nell|shop )/i.test(b.title) && !(old && old.text.length >= b.text.length)) found.set(key, { carousel: name, sponsored, position: 0, ...b });
      }
      return found.size;
    };
    const number = (s) => Number(clean(c.querySelector(s)).replace(/\D/g, '')) || 0;
    const start = found.size;
    for (let i = 0; collect() === start && i < 12; i++) await sleep(400);
    const last = Math.min(pages, number('.a-carousel-page-max') || pages);
    for (let page = 1; page < last; page++) {
      await pause(clamp(1300 * vary(0.35) / tempo, 600, 3500));
      await visibleTab();
      const next = c.querySelector('.a-carousel-goto-nextpage');
      if (!next || !next.getClientRects().length || next.closest('.a-disabled')) break;
      const before = found.size;
      next.click();
      const end = Date.now() + CLICK_WAIT / 2;
      while (collect() === before && Date.now() < end) await sleep(250);
      if (found.size === before) break; // nothing new: end of the carousel
      await sleep(400);
      collect();
    }
    let n = 0;
    for (const b of found.values()) if (b.carousel === name) b.position = ++n;
    await pause(between(500, 1400));
  }

  async function readRelated(job) {
    const found = new Map();
    const done = new Set();
    let bottomSince = 0;
    while (true) {
      await visibleTab();
      const c = carousels().find((x) => !done.has(x) && RELATED.test(heading(x)) && !PERSONAL.test(heading(x)) && x.getBoundingClientRect().top < innerHeight * 0.8);
      if (c && done.size < 12) {
        done.add(c);
        await readCarousel(c, job.pages, found);
        bottomSince = 0;
        continue;
      }
      const el = scroller();
      if (el.scrollTop + innerHeight >= el.scrollHeight - 5 || el.scrollTop > 25000) {
        bottomSince = bottomSince || Date.now();
        if (Date.now() - bottomSince > SETTLED) break;
        await sleep(500);
      } else {
        bottomSince = 0;
        await gesture();
      }
    }
    return { seen: done.size, reason: found.size ? 'complete' : 'no related carousel found',
      related: [...found.values()], headings: carousels().map(heading).filter(Boolean) };
  }

  function snapshot() {
    host.remove();
    wakePages();
    const text = document.body.innerText;
    const copy = document.documentElement.cloneNode(true);
    copy.querySelectorAll('script, style, noscript, link, iframe').forEach((e) => e.remove());
    return { text, html: copy.outerHTML };
  }

  async function run(job) {
    let silent = 0;
    const beat = setInterval(async () => {
      silent = (await report(job.id, 'alive')).status === 200 ? 0 : silent + 1;
      if (silent > 1) stopped = true;
    }, 3000);
    try {
      await work(job, () => clearInterval(beat));
    } catch (e) {
      if (!stopped) { console.error('claude-amazon-scraper', e); await report(job.id, 'error', String(e.message)); }
      release();
    } finally { clearInterval(beat); }
  }

  // Back to waiting for commands.
  function release() {
    sessionStorage.removeItem(JOB);
    stopped = false;
    busy = false;
    listen();
  }

  async function work(job, sending) {
    if (checkRequested()) {
      show('Complete the check yourself: the job resumes afterwards', '#b12704');
      await report(job.id, 'check');
      return;
    }
    job.size = job.type === 'list' ? 50 : 10; // items Amazon shows per page
    const alive = await report(job.id, 'scrolling', 1 + Math.ceil((job.saved || []).length / job.size));
    if (alive.status !== 200) { release(); return; } // old job: Claude is no longer waiting for it
    let outcome;
    if (job.type === 'book') {
      outcome = await readBook();
    } else if (job.type === 'related') {
      outcome = await readRelated(job);
    } else if (job.type === 'reviews') {
      outcome = await readReviews(job);
    } else if (job.type === 'list') {
      outcome = await readList(job);
    } else if (job.type === 'suggest') {
      outcome = await readSuggestions(job);
    } else {
      for (let i = 0; !cardCount() && i < 30; i++) await sleep(500);
      outcome = await scrollResults(job);
    }

    const result = {
      id: job.id, type: job.type, url: location.href, title: document.title, cards: cardCount(),
      pages_requested: job.pages, pages_seen: outcome.seen, reason: outcome.reason,
      reviews: outcome.reviews, total: outcome.total, related: outcome.related, headings: outcome.headings,
      list: outcome.list, categories: outcome.categories, suggestions: outcome.suggestions,
      ...(outcome.reviews?.length ? { text: '', html: '' } : snapshot()), // reviews: only the extracted data, no names
    };
    result.bookbeam = (result.text.match(/Sales\/Day/g) || []).length;
    sending();
    const r = await request('POST', '/result', result, 120000);
    if (r.status !== 200) {
      show('Sending failed: reload the page to retry', '#b12704');
      return;
    }
    release();
  }

  /* ---------- start ---------- */
  const job = currentJob();
  if (job) { busy = true; run(job); }
  else listen();
})();
