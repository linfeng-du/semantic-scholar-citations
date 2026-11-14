"use strict";

const assert = require("node:assert/strict");
const match = require("../src/matching.js");
const tests = [];
const test = (name, run) => tests.push({ name, run });
const paper = { title: "Attention Is All You Need", year: "2017", authors: ["Vaswani"] };
const candidate = (changes = {}) => ({
  paperId: "204e3073870fae3d05bcbc2f6a8e263d9b72e776", title: paper.title,
  year: 2017, authors: [{ name: "Ashish Vaswani" }], citationCount: 100, ...changes
});

test("markup is removed without losing k-parity or changing math text", () => {
  const original = 'Tuning the implicit regularizer: Insights from <span class="nocase">k</span>-parity';
  assert.equal(match.plainTitle(original), "Tuning the implicit regularizer: Insights from k-parity");
  assert.equal(match.plainTitle('<span data-x="a > b"><b>k</b></span>-parity'), "k-parity");
  assert.equal(match.plainTitle("&lt;span class=&quot;nocase&quot;&gt;k&lt;/span&gt;-parity"), "k-parity");
  assert.equal(match.plainTitle("a < b and c > d; <unknown>"), "a < b and c > d; <unknown>");
  assert.equal(match.plainTitle("&#xD800; &#x110000; &#0;"), "&#xD800; &#x110000; &#0;");
  assert.equal(match.plainTitle("A<br>B &amp; C"), "A B & C");
  assert.ok(match.matchesTitle({ title: original }, { title: "Tuning the implicit regularizer: Insights from k-Parity" }));
});

test("GLM typography spaces normalize and the word-count rule also applies to versions", () => {
  const title = "GLM-4.5V and GLM-4.1V-thinking: Towards versatile multimodal reasoning";
  assert.ok(match.matchesTitle({ title }, { title: "Glm-4.5 v and glm-4.1 v-thinking: Towards versatile multimodal reasoning" }));
  assert.ok(match.matchesTitle({ title }, { title: title.replace("4.5", "4.6") }), "long titles have no extra version-number restriction");
  assert.ok(!match.matchesTitle({ title: "Insights from k-parity" }, { title: "Insights from parity" }));
  assert.ok(match.matchesTitle({ title: "Olmo 3" }, { title: "OLMo3" }));
  assert.ok(!match.matchesTitle({ title: "Olmo 3" }, { title: "OLMo 3: New capabilities" }));
});

test("word-internal apostrophes match omitted punctuation without changing stored signatures", () => {
  const title = "Whats in my human feedback? Learning interpretable descriptions of preference data";
  for (const apostrophe of ["'", "\u2018", "\u2019", "\u02bc", "\uff07", "&apos;", "&#39;", "&#x2019;"]) {
    const remote = title.replace("Whats", "What" + apostrophe + "s");
    assert.ok(match.titlesEqual(title, remote), apostrophe);
    assert.ok(match.titlesEqual(remote, title), apostrophe);
    assert.ok(match.matchesTitle({ title, year: "2026", authors: ["Movva"] },
      candidate({ title: remote, year: 2025, authors: [{ name: "Rajiv Movva" }] })));
  }
  assert.equal(match.normalizeTitle("What's In My Human Feedback?"), "what s in my human feedback");
  assert.equal(match.normalizeTitle("Whats In My Human Feedback?"), "whats in my human feedback");
  assert.ok(match.titlesEqual("What's next", "What s next"), "retain previously accepted punctuation matches");
  assert.ok(match.titlesEqual("l'esprit d'entreprise", "lesprit dentreprise"));
  assert.ok(match.titlesEqual("a'b'c", "abc"));
});

test("apostrophe handling does not join real words or accept different title versions", () => {
  for (const [left, right] of [
    ["What s next", "Whats next"], ["'What' s next", "Whats next"],
    ["What-s next", "Whats next"], ["What’s next: A survey", "Whats next"],
    ["Resa: Efficient reasoning models via SAEs", "Resa: Transparent reasoning models via SAEs"],
    ["Large language models", "Large language model"],
    ["Optimization of LLM agents", "Optimization for LLM agents"]
  ]) assert.ok(!match.titlesEqual(left, right), left + " vs " + right);
  assert.ok(!match.titlesEqual("", ""));
  assert.ok(!match.titlesEqual("...", "!"));
});

test("apostrophe matches ignore author/year differences while conflicting results remain ambiguous", () => {
  const local = { title: "Whats next", year: "2026", authors: ["Movva"] };
  const found = candidate({ title: "What's next", year: 2025, authors: [{ name: "Rajiv Movva" }] });
  assert.equal(match.chooseTitleMatch(local, [found]), found);
  assert.equal(match.chooseTitleMatch(local, [found, candidate({ ...found, paperId: "another" })]), null);
  assert.ok(match.matchesTitle(local, { ...found, year: 2022 }));
  assert.ok(match.matchesTitle(local, { ...found, authors: [{ name: "Someone Else" }] }));
  assert.ok(match.matchesTitle({ ...local, authors: ["Anonymous"] }, found));
  assert.ok(match.matchesTitle({ title: "Exact title", authors: ["OBrien"] },
    candidate({ title: "Exact title", authors: [{ name: "Pat O'Brien" }] })), "author differences do not constrain title matching");
});

test("DOI, DOI URL and prefix normalize and duplicate DOI values collapse", () => {
  assert.deepEqual(match.identifiers({ DOI: " DOI: 10.1000/ABC(def) ", url: "https://doi.org/10.1000/ABC(def)?utm_source=x" }), ["DOI:10.1000/abc(def)"]);
  assert.deepEqual(match.identifiers({ DOI: "https://dx.doi.org/10.1000%2FX" }), ["DOI:10.1000/x"]);
  assert.deepEqual(match.identifiers({ url: "https://doi.org/10.1000/test" }), ["DOI:10.1000/test"]);
  assert.deepEqual(match.identifiers({ DOI: "not a DOI" }), []);
  assert.deepEqual(match.identifiers({ DOI: "10.1000/invalid value" }), []);
  assert.deepEqual(match.identifiers({ DOI: "https://evil.example/10.1000/test" }), []);
  assert.deepEqual(match.identifiers({ DOI: "https://doi.org/10.1000/%broken" }), []);
});

test("arXiv links, archive IDs, versions and historical identifiers normalize", () => {
  assert.deepEqual(match.identifiers({ url: "https://arxiv.org/abs/2512.13961v2" }), ["ARXIV:2512.13961"]);
  assert.deepEqual(match.identifiers({ url: "https://arxiv.org/pdf/2601.22450v3.pdf?download=1" }), ["ARXIV:2601.22450"]);
  assert.deepEqual(match.identifiers({ url: "https://arxiv.org/html/2601.22450v3" }), ["ARXIV:2601.22450"]);
  assert.deepEqual(match.identifiers({ archiveLocation: "arXiv: 2602.00959v1", archiveID: "2602.00959" }), ["ARXIV:2602.00959"]);
  assert.deepEqual(match.identifiers({ archiveID: "hep-th/9901001v2" }), ["ARXIV:hep-th/9901001"]);
  assert.deepEqual(match.identifiers({ url: "https://export.arxiv.org/abs/math.GT/0309136" }), ["ARXIV:math.GT/0309136"]);
  assert.deepEqual(match.identifiers({ DOI: "10.48550/arXiv.2601.22450" }), ["DOI:10.48550/arxiv.2601.22450", "ARXIV:2601.22450"]);
});

test("invalid or unrelated IDs are not guessed and Extra is not consulted", () => {
  for (const archiveID of ["Olmo 3", "2613.12345", "2600.12345", "2601.123", "2601.123456", "hep-th/9913001"]) {
    assert.deepEqual(match.identifiers({ archiveID }), []);
  }
  assert.deepEqual(match.identifiers({ url: "https://example.com/abs/2512.13961" }), []);
  assert.deepEqual(match.identifiers({ url: "https://arxiv.org.evil.example/abs/2512.13961" }), []);
  assert.deepEqual(match.identifiers({ extra: "DOI: 10.1000/test\narXiv: 2512.13961" }), []);
  assert.deepEqual(match.identifiers(null), []);
  assert.deepEqual(match.identifiers({ DOI: "10.1000/test", url: "https://arxiv.org/abs/2512.13961" }), ["DOI:10.1000/test", "ARXIV:2512.13961"]);
});

test("short titles require exact normalized text without author or year conditions", () => {
  assert.ok(match.matchesTitle(paper, candidate()));
  assert.ok(match.matchesTitle(paper, candidate({ year: 2019 })));
  assert.ok(match.matchesTitle(paper, candidate({ year: 2020 })));
  assert.ok(match.matchesTitle(paper, candidate({ authors: [{ name: "Someone Else" }] })));
  assert.ok(match.matchesTitle(paper, candidate({ authors: [{ name: "Vaswanian Researcher" }] })));
  assert.ok(!match.matchesTitle(paper, candidate({ title: "Attention Is All You Needed" })));
  assert.ok(!match.matchesTitle(paper, candidate({ title: "Attention Is All You Need: A Survey" })));
  assert.ok(match.matchesTitle(paper, candidate({ year: null, authors: [] })));
  assert.ok(match.matchesTitle({ title: paper.title }, candidate()));
  assert.ok(match.matchesTitle({ title: paper.title, authors: ["García"] }, candidate({ authors: [{ name: "Ana Garcia" }] })));
  assert.ok(!match.matchesTitle({ title: "" }, { title: "" }));
  assert.ok(!match.matchesTitle(paper, null));
});

test("the shorter title must reach six words before a one-word difference is allowed", () => {
  const five = "one two three four five";
  const six = five + " six";
  const seven = six + " seven";
  const eight = seven + " eight";
  const matches = (left, right) => match.matchesTitle({ title: left }, { title: right });
  assert.ok(matches(five, five));
  assert.ok(!matches(five, five.replace("five", "other")));
  assert.ok(!matches(five, six));
  assert.ok(!matches(six, five));
  assert.ok(matches(six, six));
  assert.ok(matches(six, six.replace("six", "other")));
  assert.ok(matches(six, seven));
  assert.ok(matches(seven, six));
  assert.ok(!matches(six, six.replace("five six", "other different")));
  assert.ok(!matches(six, eight));
  assert.ok(!matches(eight, six));
  assert.ok(matches(seven, seven.replace("seven", "other")));
  assert.ok(matches(seven, eight));
  assert.ok(matches(eight, seven));
  assert.ok(!matches(seven, eight + " nine"));
  assert.ok(!matches(eight + " nine", seven));
});

test("long titles allow one insertion deletion or substitution anywhere but not two changes", () => {
  const words = "one two three four five six seven eight nine ten eleven".split(" ");
  const title = words.join(" ");
  for (const index of [0, 5, 10]) {
    const replaced = [...words];
    replaced[index] = "different";
    assert.ok(match.matchesTitle({ title }, { title: replaced.join(" ") }));
  }
  for (const index of [0, 5, 11]) {
    const inserted = [...words];
    inserted.splice(index, 0, "additional");
    assert.ok(match.matchesTitle({ title }, { title: inserted.join(" ") }));
    assert.ok(match.matchesTitle({ title: inserted.join(" ") }, { title }));
  }
  const replacedTwice = [...words];
  replacedTwice[0] = "different";
  replacedTwice[10] = "additional";
  assert.ok(!match.matchesTitle({ title }, { title: replacedTwice.join(" ") }));
  const swapped = [...words];
  [swapped[5], swapped[6]] = [swapped[6], swapped[5]];
  assert.ok(!match.matchesTitle({ title }, { title: swapped.join(" ") }), "a transposition costs two word edits");
});

test("repeated words and apostrophes do not inflate the one-word allowance", () => {
  const repeated = Array(11).fill("alpha").join(" ");
  const once = [...Array(5).fill("alpha"), "beta", ...Array(5).fill("alpha")].join(" ");
  const twice = [...Array(4).fill("alpha"), "beta", "beta", ...Array(5).fill("alpha")].join(" ");
  assert.ok(match.matchesTitle({ title: repeated }, { title: once }));
  assert.ok(!match.matchesTitle({ title: repeated }, { title: twice }));
  assert.ok(match.matchesTitle({ title: repeated }, { title: repeated + " alpha" }));
  const five = "What's one two three four";
  assert.ok(match.matchesTitle({ title: five }, { title: five.replace("What's", "Whats") }));
  assert.ok(!match.matchesTitle({ title: five }, { title: five.replace("four", "other") }));
  const six = five + " five";
  assert.ok(match.matchesTitle({ title: six }, { title: six.replace("What's", "Whats") }));
  assert.ok(match.matchesTitle({ title: six }, { title: six.replace("five", "other") }));
  const seven = six + " six";
  assert.ok(match.matchesTitle({ title: seven }, { title: seven.replace("five", "other") }));
});

test("only the local title reaching thirteen words unlocks four edits", () => {
  const words = "one two three four five six seven eight nine ten eleven twelve thirteen".split(" ");
  const twelve = words.slice(0, 12).join(" ");
  const thirteen = words.join(" ");
  const fourChanges = tokens => tokens.map((word, index) => [0, 3, 6, 10].includes(index) ? "changed" : word).join(" ");
  const matches = (left, right) => match.matchesTitle({ title: left }, { title: right });
  assert.ok(!matches(twelve, fourChanges(words.slice(0, 12))));
  assert.ok(matches(thirteen, fourChanges(words)));
  assert.ok(matches(thirteen, words.slice(4).join(" ")), "a 13-word local title may delete four words even if the candidate has nine");
  assert.ok(!matches(words.slice(4).join(" "), thirteen), "the longer remote title does not unlock the top tier");
  assert.ok(!matches(twelve, twelve + " extra added more words"));
  assert.ok(!matches("one two three four five", "one two three four other"));
  assert.ok(!matches("one two three four five six", "one two three four five"), "the existing shorter-title six-word boundary remains unchanged");
  const apostropheTwelve = "What's one two three four five six seven eight nine ten eleven";
  const changedTwelve = apostropheTwelve.replace("one two three four", "first second third fourth");
  assert.ok(!matches(apostropheTwelve, changedTwelve), "a word-internal apostrophe must not inflate twelve comparison words into thirteen");
  assert.ok(matches(apostropheTwelve + " twelve", changedTwelve + " twelve"));
});

test("four-word tolerance counts the minimum mixed edits and rejects five", () => {
  const words = "one two three four five six seven eight nine ten eleven twelve thirteen".split(" ");
  const title = words.join(" ");
  const matches = remote => match.matchesTitle({ title }, { title: remote.join(" ") });
  for (const edits of [4, 5]) {
    const substitutions = words.map((word, index) => index < edits ? "changed" : word);
    const insertions = [...words.slice(0, 6), ...Array(edits).fill("added"), ...words.slice(6)];
    const deletions = [...words.slice(0, 3), ...words.slice(3 + edits)];
    for (const remote of [substitutions, insertions, deletions]) {
      assert.equal(matches(remote), edits === 4, remote.join(" "));
    }
  }
  const mixed = words.slice(2);
  mixed.splice(3, 0, "added");
  mixed.push("extra");
  assert.ok(matches(mixed), "two deletions and two insertions must not become a long sequence of greedy substitutions");
  const fifthEdit = [...mixed];
  fifthEdit[fifthEdit.indexOf("ten")] = "changed";
  assert.ok(!matches(fifthEdit));
  const repeated = "alpha beta alpha beta gamma delta epsilon zeta eta theta iota kappa lambda".split(" ");
  const shifted = [...repeated.slice(1), "omega"];
  assert.ok(match.matchesTitle({ title: repeated.join(" ") }, { title: shifted.join(" ") }));
});

test("Ohana's thirteen-word local title accepts its four-edit eleven-word candidate", () => {
  const local = "The agent ohana: Designing unified data and training pipeline for effective agent learning";
  const remote = "AgentOhana: Design Unified Data and Training Pipeline for Effective Agent Learning";
  assert.equal(match.normalizeTitle(local).split(" ").length, 13);
  assert.equal(match.normalizeTitle(remote).split(" ").length, 11);
  assert.ok(!match.titlesEqual(local, remote));
  assert.ok(match.matchesTitle({ title: local }, { title: remote }));
  assert.ok(!match.matchesTitle({ title: remote }, { title: local }), "an eleven-word local title still permits only one edit");
  assert.ok(!match.matchesTitle({ title: local }, { title: remote.replace("Effective", "Reliable") }));
});

test("long-title matching adds no author year numeric or single-letter restrictions", () => {
  const title = "one two three four five six seven eight nine ten k";
  const local = { title, year: "2026", authors: ["Anonymous"] };
  assert.ok(match.matchesTitle(local, candidate({ title: title.replace(/k$/, "q"), year: 1900,
    authors: [{ name: "A Different Author" }] })));
  const version = title.replace(/k$/, "3");
  assert.ok(match.matchesTitle({ title: version }, { title: version.replace(/3$/, "4") }));
  assert.ok(match.matchesTitle(local, { title, authors: [], year: null }));
});

test("exact candidates take priority and multiple fuzzy records remain ambiguous", () => {
  const local = { title: "one two three four five six seven eight nine ten eleven" };
  const exact = candidate({ title: local.title });
  const fuzzy = candidate({ title: local.title.replace("eleven", "other"), paperId: "another" });
  const alsoFuzzy = candidate({ title: local.title.replace("one", "different"), paperId: "third" });
  assert.ok(!match.titlesEqual(local.title, fuzzy.title), "exact helper remains exact");
  assert.equal(match.chooseTitleMatch(local, [fuzzy, exact]), exact);
  assert.equal(match.chooseTitleMatch(local, [exact, fuzzy]), exact);
  assert.equal(match.chooseTitleMatch(local, [fuzzy]), fuzzy);
  assert.equal(match.chooseTitleMatch(local, [fuzzy, { ...fuzzy }]), fuzzy);
  assert.equal(match.chooseTitleMatch(local, [fuzzy, alsoFuzzy]), null);
  assert.equal(match.chooseTitleMatch(local, [fuzzy, { ...fuzzy, citationCount: 101 }]), null);
  assert.equal(match.chooseTitleMatch(local, [exact, { ...exact, paperId: "duplicate-exact" }, fuzzy]), null);
  const longLocal = { title: local.title + " twelve thirteen" };
  const longExact = candidate({ title: longLocal.title });
  const fourEdit = candidate({ title: longLocal.title.replace("one two three four", "first second third fourth"), paperId: "four-edits" });
  const otherFourEdit = candidate({ title: longLocal.title.replace("five six seven eight", "fifth sixth seventh eighth"), paperId: "other-four-edits" });
  assert.equal(match.chooseTitleMatch(longLocal, [fourEdit, longExact, otherFourEdit]), longExact);
  assert.equal(match.chooseTitleMatch(longLocal, [fourEdit]), fourEdit);
  assert.equal(match.chooseTitleMatch(longLocal, [fourEdit, otherFourEdit]), null);
  assert.equal(match.chooseTitleMatch(longLocal, [fourEdit, { ...fourEdit, citationCount: 101 }]), null);
  assert.equal(match.chooseTitleMatch(longLocal, [fourEdit, candidate({ title: longLocal.title.replace("thirteen", "last"), paperId: "one-edit" })]), null,
    "a nearer fuzzy candidate must not silently win over another eligible record");
});

test("only one identified title match is accepted regardless of other results", () => {
  const found = candidate();
  assert.equal(match.chooseTitleMatch(paper, [candidate({ title: "Unrelated", paperId: "other" }), found]), found);
  assert.equal(match.chooseTitleMatch(paper, [found, { ...found }]), found);
  assert.equal(match.chooseTitleMatch(paper, [found, candidate({ paperId: "another" })]), null);
  assert.equal(match.chooseTitleMatch(paper, [found, candidate({ citationCount: 101 })]), null);
  assert.equal(match.chooseTitleMatch(paper, [candidate({ paperId: "" })]), null);
  assert.equal(match.chooseTitleMatch(paper, [null]), null);
  assert.equal(match.chooseTitleMatch(paper, null), null);
  assert.equal(match.chooseTitleMatch(paper, []), null);
});

test("zero is a valid match but no count is invented when missing", () => {
  const zero = candidate({ citationCount: 0 });
  assert.equal(match.chooseTitleMatch(paper, [zero]).citationCount, 0);
  const missing = candidate({ citationCount: undefined });
  assert.equal(match.chooseTitleMatch(paper, [missing]).citationCount, undefined);
});

for (const { name, run } of tests) {
  try { run(); }
  catch (error) { console.error("FAIL: " + name); throw error; }
}
console.log("SS matching tests passed (" + tests.length + " scenarios).");
