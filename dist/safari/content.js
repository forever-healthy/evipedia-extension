/*!
 * evipedia Chrome Extension — content script
 * (c) 2026 Forever Healthy Foundation — MIT License
 *
 * Adapted from evipedia-widget (widget.js). Highlights known intervention
 * terms on any web page and shows a hover card linking to evipedia.ai.
 */
(function () {
  "use strict";

  // Prevent double-injection on dynamic navigations.
  if (window.__evipediaExtension) return;
  window.__evipediaExtension = true;

  var BASE_URL = "https://evipedia.ai";
  var ATTR = "data-evipedia";

  var DEFAULTS = {
    enabled: true,
    excludedDomains: [],
    mode: "auto",
    minAutoLength: 3,
    autoLinkOnce: false,
    showDelay: 120,
    hideDelay: 220
  };

  // See widget.js for the rationale behind these two layers of false-positive control.
  // Layer 2, the ambiguous names, is held back by Evipedia's stop lists:
  // /reviews.json delivers them in `ambiguous_names`, which this file does not read.

  var config = null;
  var indexPromise = null;
  var ui = null;
  var linkedTerms = {};

  // Auto highlighting is paint-only via the CSS Custom Highlight API: we register
  // Ranges (no DOM mutation), so highlighting never changes page layout. Because
  // a highlight is not an element it has no hover events — a single pointer
  // listener hit-tests the pointer against each term's Range geometry instead.
  var highlightRanges = [];   // { range, review, nodes } for each auto-highlighted term
  var highlightObj = null;    // the CSS Highlight registered under HIGHLIGHT_NAME
  var hoverHit = null;        // range item the pointer is currently over
  var hoverShowTimer = null;
  var pointerX = 0, pointerY = 0, movePending = false, hoverEnabled = false;
  var HIGHLIGHT_NAME = "evipedia";

  // ---- data layer (identical to widget.js) ----------------------------------

  function norm(s) {
    return String(s == null ? "" : s).trim().toLowerCase().replace(/\s+/g, "-");
  }

  function isAcronymName(name) {
    var s = String(name == null ? "" : name).trim();
    if (!s || /\s/.test(s)) return false;
    var upper = (s.match(/[A-Z]/g) || []).length;
    var lower = (s.match(/[a-z]/g) || []).length;
    return upper > 0 && upper > lower;
  }

  function permalinkTail(permalink) {
    var parts = String(permalink || "").split(/[?#]/)[0].split("/").filter(Boolean);
    return parts.length ? parts[parts.length - 1] : "";
  }

  var PAGE_SUFFIX = /_(?:er_qa|qrs_qa|er|qrs)$/;
  function stripPageSuffix(pathname) {
    var p = String(pathname || "").replace(/\/+$/, "");
    var i = p.lastIndexOf("/");
    return p.slice(0, i + 1) + p.slice(i + 1).replace(PAGE_SUFFIX, "");
  }

  function reviewUrl(permalink) {
    try {
      var u = new URL(permalink, BASE_URL + "/");
      return (u.protocol === "https:" || u.protocol === "http:") ? u.href : BASE_URL;
    } catch (e) {
      return BASE_URL;
    }
  }

  function isLocalHost(hostname) {
    var h = String(hostname || "").toLowerCase();
    return h === "localhost" || h === "127.0.0.1" || h === "::1" || h === "[::1]" ||
           h.slice(-10) === ".localhost" || h.slice(-6) === ".local";
  }

  function pointsToCurrentPage(review) {
    try {
      var a = new URL(reviewUrl(review.permalink));
      var b = new URL(window.location.href);
      if (a.host.toLowerCase() !== b.host.toLowerCase() && !isLocalHost(b.hostname)) return false;
      var ap = a.pathname.replace(/\/+$/, "");
      var bp = b.pathname.replace(/\/+$/, "");
      return ap === bp || ap === stripPageSuffix(bp);
    } catch (e) {
      return false;
    }
  }

  // The card's title: the review's topic ("Topical NMN for Hair Regrowth"), so
  // the reader sees which review the sentence comes from when several reviews
  // share one name. Falls back to the bare name.
  function cardTitle(review) {
    return String(review.canonical_topic || review.canonical_name || "");
  }

  function buildIndex(reviews) {
    var data = { byKey: {}, names: [], acronymForms: {} };
    if (!Array.isArray(reviews)) return data;
    // Whether a review's topic is the general "… for Health & Longevity" one
    // (vs. a condition-specific angle like "… to Treat Cancer"). canonical_topic
    // is optional in reviews.json — absent → false, so this is a no-op until the
    // upstream field lands.
    function isGeneralTopic(review) {
      var t = String(review.canonical_topic || "").toLowerCase();
      return t.indexOf("health & longevity") !== -1 ||
             t.indexOf("health and longevity") !== -1;
    }
    var strong = {}; // keys claimed by Pass 1 — never overridden by an alternate
    function claim(k, review) {
      var key = norm(k);
      if (key && !data.byKey[key]) { data.byKey[key] = review; strong[key] = true; }
    }
    // Several reviews can share one CANONICAL name ("Fisetin" for Health &
    // Longevity and as a Senolytic Therapy). The general review takes the name
    // whatever the order in reviews.json; with no general review the first one
    // keeps it. A key held through a slug, id or permalink tail is never taken.
    var byName = {}; // keys claimed through a canonical name
    function claimName(k, review) {
      var key = norm(k);
      if (!key) return;
      var cur = data.byKey[key];
      if (!cur) { data.byKey[key] = review; strong[key] = true; byName[key] = true; }
      else if (byName[key] && isGeneralTopic(review) && !isGeneralTopic(cur))
        data.byKey[key] = review;
    }
    // When an ALTERNATE name matches two reviews, rank the candidates:
    //   1. the general health-&-longevity review over a condition-specific one
    //      (e.g. "Ascorbic Acid": "Vitamin C" over "High-Dose Vitamin C to Treat
    //      Cancer"; "Retinol": "Vitamin A" over "Topical Retinol" for skin).
    //   2. the review whose canonical name contains the term as a whole word —
    //      "Aspirin" is an alternate of both "ECA" (a combination stack) and
    //      "Low-Dose Aspirin"; the dedicated aspirin review should win.
    // Ties keep first-in-array order.
    function altScore(key, review) {
      var cn = norm(review.canonical_name);
      var named = new RegExp("(^|[^\\p{L}\\p{N}])" + escapeRegExp(key) + "($|[^\\p{L}\\p{N}])", "u").test(cn);
      return (isGeneralTopic(review) ? 2 : 0) + (named ? 1 : 0);
    }
    function claimAlt(k, review) {
      var key = norm(k);
      if (!key || strong[key]) return;                 // strong keys always win
      var cur = data.byKey[key];
      if (!cur || altScore(key, review) > altScore(key, cur))
        data.byKey[key] = review;
    }
    // Pass 1: strong keys — slug, id, canonical name, permalink tail.
    reviews.forEach(function (review) {
      [review.slug, review.id, permalinkTail(review.permalink)]
        .forEach(function (k) { claim(k, review); });
      claimName(review.canonical_name, review);
    });
    // Pass 2: alternate names — only for keys no strong key already took, with
    // the generic-preference tie-break above when two alternates collide.
    reviews.forEach(function (review) {
      (Array.isArray(review.alternate_names) ? review.alternate_names : [])
        .forEach(function (k) { claimAlt(k, review); });
    });
    reviews.forEach(function (review) {
      var humanNames = [review.canonical_name].concat(
        Array.isArray(review.alternate_names) ? review.alternate_names : []);
      humanNames.forEach(function (nm) {
        if (!nm) return;
        data.names.push(nm);
        if (isAcronymName(nm)) {
          var k = norm(nm);
          (data.acronymForms[k] || (data.acronymForms[k] = [])).push(String(nm).trim());
        }
      });
    });
    return data;
  }

  // The reviews come from Evipedia's compact index: per review the names, the
  // topic, the link and the one sentence the card shows. The extension keeps its
  // own copy in chrome.storage.local and fetches at most once a day, whatever
  // site the user is on: a fetch from a page lands in that site's own HTTP cache,
  // so without the copy every new site would download the file again.
  // NB: diverges from widget.js, which has no storage and fetches per page.
  var REVIEWS_URL = BASE_URL + "/reviews-compact.json";
  var REVIEWS_KEY = "reviewsCompact";
  var REVIEWS_MAX_AGE = 24 * 60 * 60 * 1000;

  function storedReviews() {
    return new Promise(function (resolve) {
      try {
        chrome.storage.local.get(REVIEWS_KEY, function (o) {
          resolve(chrome.runtime.lastError ? null : ((o && o[REVIEWS_KEY]) || null));
        });
      } catch (e) { resolve(null); }
    });
  }

  function fetchReviews() {
    return fetch(REVIEWS_URL)
      .then(function (r) {
        if (!r.ok) throw new Error("reviews-compact.json HTTP " + r.status);
        return r.json();
      })
      .then(function (raw) {
        if (!Array.isArray(raw) || !raw.length) throw new Error("reviews-compact.json is empty");
        try {
          var o = {}; o[REVIEWS_KEY] = { fetchedAt: Date.now(), reviews: raw };
          chrome.storage.local.set(o);
        } catch (e) {}
        return raw;
      });
  }

  function loadIndex() {
    if (!indexPromise) {
      indexPromise = storedReviews()
        .then(function (s) {
          var have = !!(s && Array.isArray(s.reviews) && s.reviews.length);
          var age = have ? Date.now() - s.fetchedAt : -1;
          if (have && age >= 0 && age < REVIEWS_MAX_AGE) return s.reviews;
          // No copy, or an old one: fetch. If that fails, an old copy still serves.
          return fetchReviews().catch(function (err) {
            if (have) return s.reviews;
            throw err;
          });
        })
        .then(function (raw) { return buildIndex(raw); })
        .catch(function () { return { byKey: {}, names: [] }; });
    }
    return indexPromise;
  }

  // ---- card UI (Shadow DOM) -------------------------------------------------
  // NB: diverges from widget.js — the card is built with DOM APIs/textContent
  // instead of innerHTML+escapeHtml (see render()), so escapeHtml is not needed.

  function createUI() {
    var host = document.createElement("div");
    host.setAttribute("data-evipedia-cardhost", "");
    document.body.appendChild(host);
    var root = host.attachShadow({ mode: "open" });
    root.innerHTML =
      "<style>" +
      ":host{all:initial}" +
      ".card{position:fixed;top:0;left:0;width:320px;max-width:calc(100vw - 24px);" +
        "background:#fff;color:#202122;border:1px solid #c8ccd1;border-radius:10px;" +
        "box-shadow:0 6px 24px rgba(0,0,0,.18);font:14px/1.5 -apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;" +
        "opacity:0;transform:translateY(4px);transition:opacity .13s,transform .13s;pointer-events:none;z-index:2147483647;overflow:hidden}" +
      ".card.on{opacity:1;transform:translateY(0);pointer-events:auto}" +
      ".body{padding:12px 14px 14px}" +
      ".kicker{font-size:11px;letter-spacing:.04em;text-transform:uppercase;color:#72777d;margin:0 0 4px}" +
      ".title{font-weight:700;font-size:16px;margin:0 0 6px}" +
      ".conclusion{margin:0 0 10px;color:#202122;display:-webkit-box;-webkit-line-clamp:5;-webkit-box-orient:vertical;overflow:hidden}" +
      ".more{color:#3366cc;text-decoration:none;font-weight:600;font-size:13px}" +
      ".more:hover{text-decoration:underline}" +
      "@media (prefers-color-scheme: dark){" +
        ".card{background:#1b1b1b;color:#e6e6e6;border-color:#3a3a3a}" +
        ".kicker{color:#9aa0a6}.conclusion{color:#e6e6e6}.more{color:#7aa7ec}}" +
      "</style>" +
      '<div class="card"><div class="content"></div></div>';

    var card = root.querySelector(".card");
    var content = root.querySelector(".content");
    var hideTimer;

    var anchorRect = null;  // rect of the term the card is showing, for inBridge()

    function position(anchor) {
      var r = anchor.getBoundingClientRect();
      anchorRect = r;
      var cw = card.offsetWidth, ch = card.offsetHeight, pad = 8;
      // Use fixed positioning — no scrollY/scrollX offset needed.
      var top = r.bottom + pad;
      if (r.bottom + ch + pad > window.innerHeight && r.top - ch - pad > 0) {
        top = r.top - ch - pad;
      }
      var left = r.left;
      left = Math.max(12, Math.min(left, window.innerWidth - cw - 12));
      card.style.top = top + "px";
      card.style.left = left + "px";
    }

    function render(review) {
      // Build with DOM APIs + textContent (no innerHTML) so untrusted review
      // fields can never be interpreted as markup — also silences AMO's
      // "unsafe innerHTML assignment" lint.
      function el(tag, cls, text) {
        var n = document.createElement(tag);
        if (cls) n.className = cls;
        if (text != null) n.textContent = text;
        return n;
      }
      var body = el("div", "body");
      body.appendChild(el("p", "kicker", "evipedia · evidence review"));
      body.appendChild(el("p", "title", cardTitle(review)));
      body.appendChild(el("p", "conclusion", review.er_conclusion_short || ""));
      var more = el("a", "more", "See the review →");
      more.href = reviewUrl(review.permalink);
      more.target = "_blank";
      more.rel = "noopener";
      body.appendChild(more);
      content.textContent = "";
      content.appendChild(body);
    }

    card.addEventListener("mouseenter", function () { clearTimeout(hideTimer); });
    card.addEventListener("mouseleave", function () { scheduleHide(); });

    // anchor is anything with getBoundingClientRect() — a term element (manual
    // mode) or a Range (auto mode via the Highlight API).
    function show(anchor, review) {
      clearTimeout(hideTimer);
      render(review);
      card.classList.add("on");
      position(anchor);
    }

    function hide() { card.classList.remove("on"); }
    // Clear first: an overwritten timer would be orphaned and could still fire,
    // closing the card under the pointer.
    function scheduleHide() {
      clearTimeout(hideTimer);
      hideTimer = setTimeout(hide, config.hideDelay);
    }
    function cancelHide() { clearTimeout(hideTimer); }
    function isShown() { return card.classList.contains("on"); }

    // The gap between the shown term and the card (below or above it), spanning
    // the card's width. Moving from a term to its card crosses this gap — and
    // often the next line's highlight — so the gap counts as part of the card.
    function inBridge(x, y) {
      if (!anchorRect || !card.classList.contains("on")) return false;
      var c = card.getBoundingClientRect();
      if (x < Math.min(c.left, anchorRect.left) || x > Math.max(c.right, anchorRect.right)) return false;
      return c.top >= anchorRect.bottom
        ? y >= anchorRect.bottom && y <= c.top
        : y >= c.bottom && y <= anchorRect.top;
    }

    return { show: show, hide: hide, scheduleHide: scheduleHide, cancelHide: cancelHide,
             inBridge: inBridge, isShown: isShown, host: host };
  }

  // ---- term binding & scanning (identical to widget.js) --------------------

  function bind(term, review) {
    var showTimer;
    term.addEventListener("mouseenter", function () {
      ui.cancelHide();  // keep the open card until this term's card replaces it
      showTimer = setTimeout(function () { ui.show(term, review); }, config.showDelay);
    });
    term.addEventListener("mouseleave", function () {
      clearTimeout(showTimer);
      ui.scheduleHide();
    });
    // Touch devices have no hover — a tap opens the card immediately (manual-mode
    // term elements; the auto/Range path is handled by onTap below).
    term.addEventListener("click", function () { ui.show(term, review); });
  }

  function ensureAffordanceStyles() {
    if (document.getElementById("evipedia-ext-style")) return;
    var style = document.createElement("style");
    style.id = "evipedia-ext-style";
    // .evipedia-term styles manual-mode term elements. ::highlight() paints the
    // auto-mode Ranges — only a limited property set is honoured there (color,
    // background, text-decoration, text-shadow); cursor is not, so auto terms
    // carry the dotted underline but not the help cursor.
    style.textContent =
      ".evipedia-term{text-decoration:underline;text-decoration-style:dotted;" +
      "text-decoration-thickness:1px;text-underline-offset:2px;cursor:help}" +
      "::highlight(" + HIGHLIGHT_NAME + "){text-decoration:underline dotted;" +
      "text-decoration-thickness:1px;text-underline-offset:2px}";
    (document.head || document.documentElement).appendChild(style);
  }

  function enhance(term, review) {
    term.__evipediaBound = true;
    term.classList.add("evipedia-term");
    bind(term, review);
  }

  function manualScan(data) {
    var terms = document.querySelectorAll("[" + ATTR + "]");
    var enhanced = 0;
    Array.prototype.forEach.call(terms, function (term) {
      if (term.__evipediaBound) return;
      var review = data.byKey[norm(term.getAttribute(ATTR))];
      if (!review || pointsToCurrentPage(review)) return;
      enhance(term, review);
      enhanced++;
    });
    return enhanced;
  }

  function escapeRegExp(s) {
    return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }

  // Build a regex fragment for one name that treats spaces and hyphens as
  // interchangeable separators, so "Medium-Chain Triglycerides" also matches
  // "medium chain triglycerides" on the page (and vice versa). norm() already
  // collapses both to the same key, so the byKey lookup still resolves.
  function namePattern(name) {
    return escapeRegExp(name).replace(/[\s-]+/g, "[\\s-]+");
  }

  var SKIP_TAGS = { SCRIPT: 1, STYLE: 1, NOSCRIPT: 1, TEXTAREA: 1, INPUT: 1,
    A: 1, BUTTON: 1, SELECT: 1, OPTION: 1, CODE: 1, PRE: 1, KBD: 1, SAMP: 1 };

  function autoPattern(data) {
    if (data.__pattern !== undefined) return data.__pattern;
    var uniq = {};
    data.names.forEach(function (n) {
      var t = String(n == null ? "" : n).trim();
      if (t.length >= config.minAutoLength) {
        uniq[t.toLowerCase()] = t;
      }
    });
    var list = Object.keys(uniq).map(function (k) { return uniq[k]; });
    list.sort(function (a, b) { return b.length - a.length; });
    // Kept alongside the regex (still longest-first) so a rejected match can be
    // retried against the shorter names nested inside it — see nameLenAt().
    data.__list = list;
    data.__lower = list.map(function (n) { return n.toLowerCase(); });
    // Word boundaries are Unicode-aware (\p{L}\p{N}), so "gegen" doesn't match
    // inside "gegenüber", and a term followed by a dash (any \p{Pd}, or U+2212
    // minus) plus a digit is part of a number
    // range/continuation ("C10-30 Alkyl Acrylate"), not the term. (s?) also
    // matches a plural — "GLP-1s", "statins" — looked up by the singular.
    data.__pattern = list.length
      ? new RegExp("(^|[^\\p{L}\\p{N}])(" + list.map(namePattern).join("|") + ")(s?)(?![\\p{L}\\p{N}]|[\\p{Pd}\u2212]\\p{N})", "giu")
      : null;
    return data.__pattern;
  }

  // Does a name ending at text[i] end on a word boundary? Mirrors the lookahead
  // in autoPattern(): no letter/digit next, and no dash + digit (number range).
  function endsAt(text, i) {
    var c = text.charAt(i);
    if (!c) return true;
    if (/[\p{L}\p{N}]/u.test(c)) return false;
    return !(/[\p{Pd}\u2212]/u.test(c) && /\p{N}/u.test(text.charAt(i + 1)));
  }

  // Plural suffix after the name at text[start, start+len): "s", "S" or "". An
  // uppercase "S" never pluralises an acronym ("AGES" is not "AGE"), so it
  // returns null there to reject the match.
  function pluralAt(text, start, len, data) {
    var c = text.charAt(start + len);
    if ((c !== "s" && c !== "S") || !endsAt(text, start + len + 1)) return "";
    if (c === "S" && data.acronymForms[norm(text.substr(start, len))]) return null;
    return c;
  }

  // Length of the longest known name SHORTER than maxLen that starts exactly at
  // `start` in `lowerText` and ends on a word boundary, optionally after a plural
  // "s" (see pluralAt) — or 0 if there is none.
  // data.__lower is longest-first, so the first hit is the longest candidate.
  function nameLenAt(lowerText, start, maxLen, data) {
    var lower = data.__lower;
    for (var i = 0; i < lower.length; i++) {
      var n = lower[i], len = n.length;
      if (len >= maxLen) continue;                       // longest-first: not there yet
      if (lowerText.substr(start, len) !== n) continue;
      if (!endsAt(lowerText, start + len) &&
          !(lowerText.charAt(start + len) === "s" && endsAt(lowerText, start + len + 1))) continue;
      return len;
    }
    return 0;
  }

  // The review an auto-matched surface form links to, or null when the match has
  // to be rejected: an acronym seen in the wrong casing, an unknown name, a link
  // back to the page we're on, or a term already linked under autoLinkOnce.
  function resolveAuto(name, data) {
    var key = norm(name);
    var forms = data.acronymForms[key];
    // Layer 1: an acronym name only counts in its exact casing, so the ordinary
    // lowercase word ("same", "age", "hit") never links to the supplement,
    // while the real acronym ("SAMe", "AGE", "HIT") does.
    if (forms && forms.indexOf(name) === -1) return null;
    var review = data.byKey[key];
    if (!review) return null;
    if (pointsToCurrentPage(review)) return null;        // don't link a page to itself
    // autoLinkOnce de-dupes on the TERM, not the review: a review referenced by
    // several names (e.g. "Evolocumab" and its brand "Repatha") highlights each
    // distinct word once, rather than only the first-seen surface form.
    if (config.autoLinkOnce && linkedTerms[key]) return null;
    return review;
  }

  // Every term in one stretch of text, as { start, end, key, review }.
  //
  // The regex matches longest-first, so the name it finds at a given spot may be
  // one we have to reject (self-link, wrong acronym casing, already linked). A
  // rejected match must NOT swallow the text it covers, or a longer name would
  // hide a perfectly good shorter one inside it and the term would only light up
  // at some later occurrence on the page — e.g. the entry "silymarin (milk
  // thistle); Bacopa monnieri" hiding both "silymarin" and "Bacopa monnieri".
  // So on a rejection we retry with the shorter names starting at the same spot,
  // and failing that resume one character in rather than past the whole match,
  // so names nested further inside it still get their turn.
  //
  // Kept identical in the Evipedia widget (widget.js) and the browser extension
  // (src/content.js): a change here is made in both.
  function autoMatches(text, data, pattern) {
    var out = [], lowerText = null, m; // lowerText is built on first rejection only
    pattern.lastIndex = 0;
    while ((m = pattern.exec(text))) {
      var start = m.index + m[1].length; // skip the boundary char captured in m[1]
      var name = m[2];
      var review = null, plural = "";
      while (name) {
        plural = pluralAt(text, start, name.length, data);
        review = plural === null ? null : resolveAuto(name, data);
        if (review) break;
        if (lowerText === null) lowerText = text.toLowerCase();
        var len = nameLenAt(lowerText, start, name.length, data);
        name = len ? text.substr(start, len) : null;
      }
      if (!name) { pattern.lastIndex = start + 1; continue; }
      var end = start + name.length + plural.length; // include a plural "s"
      pattern.lastIndex = end; // may be shorter than the raw match
      var key = norm(name);
      out.push({ start: start, end: end, key: key, review: review });
      if (config.autoLinkOnce) linkedTerms[key] = true;
    }
    return out;
  }

  // No layout/display checks are needed: the Highlight API paints Ranges without
  // touching the DOM, so highlighting inside flex, grid or -webkit-line-clamp
  // containers is safe. We only skip text where highlighting is unwanted or
  // meaningless (non-visual tags, editable regions, already-highlighted spans).
  // Whitespace-only nodes are eligible: they can sit inside a split term.
  function autoEligible(node) {
    if (!node.nodeValue) return false;
    for (var p = node.parentNode; p && p.nodeType === 1; p = p.parentNode) {
      if (SKIP_TAGS[p.tagName]) return false;
      if (p.isContentEditable) return false;
      if (p.classList && p.classList.contains("evipedia-term")) return false;
      if (p.hasAttribute && (p.hasAttribute(ATTR) ||
          p.hasAttribute("data-evipedia-cardhost"))) return false;
    }
    return true;
  }

  function highlightSupported() {
    return typeof Highlight !== "undefined" && window.CSS && CSS.highlights;
  }

  function ensureHighlight() {
    if (!highlightObj) {
      highlightObj = new Highlight();
      CSS.highlights.set(HIGHLIGHT_NAME, highlightObj);
    }
    return highlightObj;
  }

  // Map an offset in a run's joined text back to (text node, offset).
  function locate(run, idx, isEnd) {
    for (var i = 0; i < run.nodes.length; i++) {
      var st = run.starts[i], len = run.nodes[i].nodeValue.length;
      if (isEnd ? idx <= st + len : idx < st + len) {
        return { i: i, node: run.nodes[i], offset: idx - st };
      }
    }
    return null;
  }

  // Register a Range for every term match in this run of text. A match may span
  // several text nodes (Ranges can). No DOM mutation, so offsets stay valid
  // across matches and the page layout is untouched.
  function autoHighlight(run, data, pattern, hl) {
    var added = 0;
    autoMatches(run.text, data, pattern).forEach(function (mt) {
      var s = locate(run, mt.start, false), e = locate(run, mt.end, true);
      if (!s || !e) return;
      var range = document.createRange();
      range.setStart(s.node, s.offset);
      range.setEnd(e.node, e.offset);
      hl.add(range);
      highlightRanges.push({ range: range, review: mt.review, nodes: run.nodes.slice(s.i, e.i + 1) });
      added++;
    });
    return added;
  }

  // ---- pointer hit-testing for auto (Range) highlights ----------------------

  function rangeAt(x, y) {
    for (var i = 0; i < highlightRanges.length; i++) {
      var it = highlightRanges[i];
      var bb = it.range.getBoundingClientRect();
      if (!bb.width && !bb.height) continue;
      if (x < bb.left || x > bb.right || y < bb.top || y > bb.bottom) continue;
      var rects = it.range.getClientRects();
      for (var j = 0; j < rects.length; j++) {
        var r = rects[j];
        if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) return it;
      }
    }
    return null;
  }

  // With a card already open, switching to another term needs a longer rest on
  // it, so merely crossing highlights on the way into the card never flashes
  // their cards (reaching the card cancels the pending switch).
  var SWITCH_DELAY = 400;

  function processHover() {
    movePending = false;
    // On the way from a term into its card: keep the card, switch to nothing.
    if (ui.inBridge(pointerX, pointerY)) {
      clearTimeout(hoverShowTimer);
      ui.cancelHide();
      return;
    }
    var hit = rangeAt(pointerX, pointerY);
    if (hit) {
      if (hoverHit === hit) return;
      hoverHit = hit;
      clearTimeout(hoverShowTimer);
      // Switching: a hide pending from crossing empty space (hideDelay) would
      // fire before SWITCH_DELAY and make the card close and reopen.
      if (ui.isShown()) ui.cancelHide();
      hoverShowTimer = setTimeout(function () {
        ui.show(hit.range, hit.review);
      }, ui.isShown() ? SWITCH_DELAY : config.showDelay);
    } else if (hoverHit) {
      hoverHit = null;
      clearTimeout(hoverShowTimer);
      ui.scheduleHide();
    }
  }

  function onPointerMove(e) {
    if (!highlightRanges.length) return;
    // Movement over the card itself: cancel any pending switch to a term the
    // pointer crossed on its way in; the card manages its own hide timer.
    if (ui && ui.host && e.composedPath && e.composedPath().indexOf(ui.host) !== -1) {
      clearTimeout(hoverShowTimer);
      hoverHit = null;
      return;
    }
    pointerX = e.clientX;
    pointerY = e.clientY;
    if (movePending) return;
    movePending = true;
    requestAnimationFrame(processHover);
  }

  // Touch/pen have no hover — a tap on an auto (Range) highlight opens its card,
  // a tap elsewhere dismisses it. Mouse keeps using hover (onPointerMove), so
  // desktop is unchanged. Fixes iOS/iPadOS Safari and Firefox for Android, where
  // the hover-only card would otherwise never appear. Uses `pointerup` (not
  // `click`, which iOS doesn't reliably fire for taps on non-interactive text)
  // and the same rangeAt() geometry hit-test as hover.
  function onTap(e) {
    if (e.pointerType && e.pointerType !== "touch" && e.pointerType !== "pen") return;
    if (!highlightRanges.length || !ui) return;
    if (ui.host && e.composedPath && e.composedPath().indexOf(ui.host) !== -1) return;
    var hit = rangeAt(e.clientX, e.clientY);
    clearTimeout(hoverShowTimer);
    if (hit) {
      hoverHit = hit;
      ui.show(hit.range, hit.review);
    } else {
      hoverHit = null;
      ui.hide();
    }
  }

  function enableHover() {
    if (hoverEnabled) return;
    hoverEnabled = true;
    document.addEventListener("mousemove", onPointerMove, { passive: true });
    document.addEventListener("pointerup", onTap, { passive: true });
  }

  // Inline tags that don't break a line of text. Sites split words across
  // adjacent inline elements — x.com search results render the query "glp-1" as
  // <span>GLP</span><span>-</span><span>1</span> — so terms are matched over runs
  // of consecutive eligible text within one block, not per text node.
  var INLINE_TAGS = { SPAN: 1, B: 1, STRONG: 1, I: 1, EM: 1, U: 1, S: 1, MARK: 1,
    SMALL: 1, SUB: 1, SUP: 1, ABBR: 1, CITE: 1, Q: 1, DFN: 1, TIME: 1, VAR: 1,
    BDI: 1, BDO: 1, FONT: 1, INS: 1, DEL: 1, DATA: 1, WBR: 1 };

  function blockOf(node) {
    var p = node.nodeType === 1 ? node : node.parentNode;
    while (p && p.nodeType === 1 && INLINE_TAGS[p.tagName] && p !== document.body) p = p.parentNode;
    return p;
  }

  // Split root's text into runs: consecutive eligible text nodes in the same
  // block, broken by any non-inline element (br, img, a, nested block, …).
  function collectRuns(root) {
    var runs = [], cur = null, curBlock = null, node;
    function end() {
      if (cur && /\S/.test(cur.text)) runs.push(cur);
      cur = null;
    }
    var walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, null);
    while ((node = walker.nextNode())) {
      if (node.nodeType === 1) {
        if (!INLINE_TAGS[node.tagName]) end();
        continue;
      }
      if (!autoEligible(node)) { end(); continue; }
      var block = blockOf(node);
      if (!cur || block !== curBlock) {
        end();
        cur = { nodes: [], starts: [], text: "" };
        curBlock = block;
      }
      cur.starts.push(cur.text.length);
      cur.nodes.push(node);
      cur.text += node.nodeValue;
    }
    end();
    return runs;
  }

  // Text nodes already scanned. A run is rescanned (its old Ranges dropped
  // first) only when it contains a new or changed node, so the observer never
  // registers the same term twice.
  var scannedNodes = new WeakSet();

  function autoScan(data, root) {
    if (!highlightSupported()) return 0;
    var pattern = autoPattern(data);
    root = root || document.body;
    if (!pattern || !root) return 0;
    // Widen to the enclosing block so a new/changed piece is rejoined with its
    // neighbouring inline text.
    if (root.nodeType !== 1 || INLINE_TAGS[root.tagName]) root = blockOf(root);
    if (!root) return 0;
    var hl = ensureHighlight();
    var added = 0;
    collectRuns(root).forEach(function (run) {
      if (run.nodes.every(function (n) { return scannedNodes.has(n); })) return;
      var inRun = new Set(run.nodes);
      dropRanges(function (it) { return it.nodes.some(function (n) { return inRun.has(n); }); });
      run.nodes.forEach(function (n) { scannedNodes.add(n); });
      added += autoHighlight(run, data, pattern, hl);
    });
    if (added) enableHover();
    return added;
  }

  function dropRanges(shouldDrop) {
    if (!highlightObj) return;
    highlightRanges = highlightRanges.filter(function (it) {
      if (!shouldDrop(it)) return true;
      highlightObj.delete(it.range);
      it.nodes.forEach(function (n) { scannedNodes.delete(n); });  // rescan if re-inserted
      if (hoverHit === it) hoverHit = null;
      return false;
    });
  }

  // Drop Ranges whose text nodes left the DOM (SPA re-renders, virtualised feeds
  // like x.com recycle nodes) or whose text changed (stale offsets). Checks the
  // nodes themselves: a live Range whose node is removed collapses onto the
  // parent, so range.startContainer would still look connected.
  function pruneRanges(changed) {
    dropRanges(function (it) {
      return it.nodes.some(function (n) { return !n.isConnected || (changed && changed.has(n)); });
    });
  }

  // Single-page apps (x.com, etc.) render content after DOMContentLoaded and on
  // client-side navigation/infinite scroll. Watch for added or edited text and
  // scan just those subtrees, throttled so bursts of mutations cost one pass.
  var OBSERVE_DELAY = 250;

  function observe(data) {
    if (!window.MutationObserver || !document.body) return;
    var pendingRoots = new Set(), changedText = new Set(), removed = false, timer = null;

    function flush() {
      timer = null;
      var roots = pendingRoots, changed = changedText;
      pendingRoots = new Set();
      changedText = new Set();
      removed = false;
      changed.forEach(function (n) { scannedNodes.delete(n); });
      pruneRanges(changed);
      manualScan(data);
      if (config.mode !== "auto") return;
      roots.forEach(function (r) { if (r.isConnected) autoScan(data, r); });
    }

    new MutationObserver(function (records) {
      for (var i = 0; i < records.length; i++) {
        var rec = records[i];
        if (rec.type === "characterData") {
          changedText.add(rec.target);
          pendingRoots.add(rec.target);
        } else {
          if (rec.removedNodes.length) removed = true;
          for (var j = 0; j < rec.addedNodes.length; j++) {
            var n = rec.addedNodes[j];
            if (n.nodeType === 1 || n.nodeType === 3) pendingRoots.add(n);
          }
        }
      }
      if (!timer && (pendingRoots.size || changedText.size || removed)) {
        timer = setTimeout(flush, OBSERVE_DELAY);
      }
    }).observe(document.body, { childList: true, subtree: true, characterData: true });
  }

  // The evipedia widget (evipedia.ai/widget.js) does this very same highlighting
  // when a site embeds it. If a page already loads the widget, stand down
  // entirely so the two never fight over the same terms. Detection is DOM-based
  // on purpose: this content script runs in an isolated world and can't see the
  // page's window.evipedia global, but it CAN see the <script src=".../widget.js">
  // tag that puts the widget on the page in the first place.
  function widgetPresent() {
    var scripts = document.getElementsByTagName("script");
    for (var i = 0; i < scripts.length; i++) {
      var src = scripts[i].src;
      if (!src) continue;
      try {
        var u = new URL(src, location.href);
        if (/(^|\.)evipedia\.ai$/i.test(u.hostname) && /(^|\/)widget\.js$/i.test(u.pathname)) {
          return true;
        }
      } catch (e) { /* ignore unparseable src */ }
    }
    return false;
  }

  function scan() {
    return loadIndex().then(function (data) {
      manualScan(data);
      if (config.mode === "auto") autoScan(data);
      observe(data);
    });
  }

  // ---- bootstrap ------------------------------------------------------------

  function start(settings) {
    var hostname = window.location.hostname;
    var excluded = (settings.excludedDomains || []).indexOf(hostname) !== -1;
    if (!settings.enabled || excluded) return;

    config = {
      mode: settings.mode || DEFAULTS.mode,
      minAutoLength: settings.minAutoLength != null ? settings.minAutoLength : DEFAULTS.minAutoLength,
      autoLinkOnce: settings.autoLinkOnce != null ? settings.autoLinkOnce : DEFAULTS.autoLinkOnce,
      showDelay: settings.showDelay != null ? settings.showDelay : DEFAULTS.showDelay,
      hideDelay: settings.hideDelay != null ? settings.hideDelay : DEFAULTS.hideDelay
    };

    function run() {
      // Stand down entirely if the page already runs the evipedia widget, so the
      // two never fight over the same terms. Checked here (not in scan) so that on
      // a widget page the extension injects no style, no card host, nothing — its
      // inactivity is observable: none of our DOM markers appear.
      if (widgetPresent()) return;
      ensureAffordanceStyles();
      if (!ui) ui = createUI();
      scan();
    }

    if (document.readyState !== "loading") run();
    else document.addEventListener("DOMContentLoaded", run);
  }

  // Read settings once on injection, then start.
  chrome.storage.sync.get(DEFAULTS, start);

  // Allow popup to query whether the content script is alive on this tab.
  chrome.runtime.onMessage.addListener(function (msg, _sender, reply) {
    if (msg.action === "ping") reply({ active: !!config });
  });

})();
