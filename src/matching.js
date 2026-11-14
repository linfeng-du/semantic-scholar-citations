(function (root) {
  "use strict";

  const titleEntities = Object.freeze({
    amp: "&", quot: '"', apos: "'", lt: "<", gt: ">", nbsp: "\u00a0",
    ensp: "\u2002", emsp: "\u2003", thinsp: "\u2009",
    ndash: "\u2013", mdash: "\u2014", minus: "\u2212"
  });

  function plainTitle(value) {
    let text = String(value || "");
    // Preserve the text inside Zotero formatting without interpreting HTML.
    for (let pass = 0; pass < 2; pass++) {
      text = text.replace(/&(#x[\da-f]+|#\d+|[a-z]+);/gi, (entity, name) => {
        if (name[0] !== "#") {
          const decoded = titleEntities[name.toLowerCase()];
          return typeof decoded === "string" ? decoded : entity;
        }
        const hex = name[1].toLowerCase() === "x";
        const codePoint = Number.parseInt(name.slice(hex ? 2 : 1), hex ? 16 : 10);
        if (!Number.isSafeInteger(codePoint) || codePoint <= 0 || codePoint > 0x10ffff
            || (codePoint >= 0xd800 && codePoint <= 0xdfff)) return entity;
        return String.fromCodePoint(codePoint);
      });
      text = text.replace(/\\?<\/?(span|i|b|em|strong|sub|sup|small|big|u|s|strike|sc|br)(?=[\s/>])(?:[^<>"']|"[^"]*"|'[^']*')*>/gi,
        (tag, name) => name.toLowerCase() === "br" ? " " : "");
    }
    return text.replace(/\s+/g, " ").trim();
  }

  function normalizeTitle(value) {
    // This is also the persisted title signature. Keep it stable so old and
    // new plugin versions can share the same citation notes without migration.
    return plainTitle(value).normalize("NFKC").toLowerCase()
      // Keep model letters and version digits while allowing typography spaces.
      .replace(/(\p{L})(\p{N})/gu, "$1 $2")
      .replace(/(\p{N})(\p{L})/gu, "$1 $2")
      .replace(/[^\p{L}\p{N}]+/gu, " ").trim().replace(/\s+/g, " ");
  }

  function comparisonTitle(value) {
    // Word-internal apostrophes are optional only during comparison. Keep
    // the persisted signature and real word boundaries unchanged.
    return normalizeTitle(plainTitle(value).normalize("NFKC")
      .replace(/(\p{L})['\u2018\u2019\u02bc](?=\p{L})/gu, "$1"));
  }

  function titlesEqual(left, right) {
    const title = normalizeTitle(left);
    if (!title) return false;
    return title === normalizeTitle(right) || comparisonTitle(left) === comparisonTitle(right);
  }

  function decodeIdentifier(value) {
    try { return decodeURIComponent(value); }
    catch (_) { return ""; }
  }

  function doi(value) {
    let text = String(value || "").trim();
    const link = text.match(/^https?:\/\/(?:dx\.)?doi\.org\/([^?#]+)(?:[?#].*)?$/i);
    if (link) text = decodeIdentifier(link[1]);
    else if (/^https?:\/\//i.test(text)) return null;
    text = text.replace(/^doi\s*:\s*/i, "").trim();
    return /^10\.\d{4,9}\/[^\s<>]+$/i.test(text) ? text.toLowerCase() : null;
  }

  function arxiv(value) {
    let text = String(value || "").trim();
    const link = text.match(/^https?:\/\/(?:(?:www|export)\.)?arxiv\.org\/(?:abs|pdf|html)\/([^?#]+)(?:[?#].*)?$/i);
    if (link) text = decodeIdentifier(link[1]);
    else if (/^https?:\/\//i.test(text)) return null;
    text = text.replace(/^arxiv\s*:\s*/i, "").replace(/\.pdf$/i, "").replace(/v\d+$/i, "").trim();
    if (/^\d{2}(?:0[1-9]|1[0-2])\.\d{4,5}$/.test(text)
        || /^[a-z][a-z.-]*\/\d{2}(?:0[1-9]|1[0-2])\d{3}$/i.test(text)) return text;
    return null;
  }

  function identifiers(fields) {
    fields = fields || {};
    const result = [];
    const add = id => { if (id && !result.includes(id)) result.push(id); };
    const dois = [fields.DOI, fields.url].map(doi).filter(Boolean);
    for (const id of dois) add("DOI:" + id);
    const arxivValues = [fields.url, fields.archiveLocation, fields.archiveID];
    for (const id of dois) {
      const preprint = id.match(/^10\.48550\/arxiv\.(.+)$/i);
      if (preprint) arxivValues.push(preprint[1]);
    }
    for (const value of arxivValues) {
      const id = arxiv(value);
      if (id) add("ARXIV:" + id);
    }
    return result;
  }

  function matchesTitle(paper, result) {
    if (!paper || !result) return false;
    if (titlesEqual(paper.title, result.title)) return true;
    const left = comparisonTitle(paper.title).split(" ");
    const right = comparisonTitle(result.title).split(" ");
    const budget = left.length >= 13 ? 4 : Math.min(left.length, right.length) >= 6 ? 1 : 0;
    if (!budget || Math.abs(left.length - right.length) > budget) return false;
    // Count the minimum token insertions, deletions, and substitutions.
    // Only cells within the edit budget of the diagonal can qualify.
    const outside = budget + 1;
    let previous = new Map();
    for (let j = 0; j <= Math.min(right.length, budget); j++) previous.set(j, j);
    for (let i = 1; i <= left.length; i++) {
      const current = new Map();
      if (i <= budget) current.set(0, i);
      let best = outside;
      for (let j = Math.max(1, i - budget); j <= Math.min(right.length, i + budget); j++) {
        const edits = Math.min(
          (previous.get(j) ?? outside) + 1,
          (current.get(j - 1) ?? outside) + 1,
          (previous.get(j - 1) ?? outside) + (left[i - 1] === right[j - 1] ? 0 : 1)
        );
        current.set(j, edits);
        best = Math.min(best, edits);
      }
      if (best > budget) return false;
      previous = current;
    }
    return (previous.get(right.length) ?? outside) <= budget;
  }

  function chooseTitleMatch(paper, results) {
    if (!Array.isArray(results)) return null;
    const eligible = results.filter(result => result && typeof result.paperId === "string"
      && result.paperId.trim() && matchesTitle(paper, result));
    if (!eligible.length) return null;
    const exact = eligible.filter(result => titlesEqual(paper.title, result.title));
    const matches = exact.length ? exact : eligible;
    const first = matches[0];
    // Multiple matching records are still ambiguous unless the
    // API identifies them as the same paper and reports a consistent count.
    if (!matches.every(result => result.paperId === first.paperId
        && result.citationCount === first.citationCount)) return null;
    return first;
  }

  const api = Object.freeze({ plainTitle, normalizeTitle, titlesEqual, identifiers, matchesTitle, chooseTitleMatch });
  root.SSCitationMatch = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(globalThis);
