"use strict";

const assert = require("node:assert/strict");
const SSCitationColumn = require("../src/main.js");
const match = require("../src/matching.js");

const tests = [];
const test = (name, run) => tests.push({ name, run });
const tick = () => new Promise(resolve => setImmediate(resolve));
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};
const noteStorePath = "managed-citation-note";
const apiKeyPref = "ssCitationColumn.apiKey";
const paperID = number => number.toString(16).padStart(40, "0");

function makeItem(key = "ITEM1", overrides = {}) {
  const fields = {
    title: "Attention Is All You Need", date: "2017", DOI: "10.1000/attention",
    ...overrides.fields
  };
  return {
    key, libraryID: overrides.libraryID ?? 1, itemTypeID: overrides.itemTypeID ?? 1,
    id: overrides.id, deleted: !!overrides.deleted, isFeedItem: !!overrides.feed,
    fields, reads: [],
    isRegularItem: () => overrides.regular !== false,
    getField(field) {
      this.reads.push(field);
      assert.notEqual(field.toLowerCase(), "extra", "must not read or write Extra");
      return fields[field] || "";
    },
    getCreators: () => overrides.creators || [{ creatorTypeID: 1, lastName: "Vaswani" }],
    setField() { assert.fail("must not modify any Zotero bibliography field"); },
    save() { assert.fail("must not save a Zotero item"); },
    saveTx() { assert.fail("must not save a Zotero item"); }
  };
}

function resultFor(item, count = 42, id = paperID(1)) {
  const externalIds = {};
  for (const external of match.identifiers(item.fields)) {
    if (external.startsWith("DOI:")) externalIds.DOI = external.slice(4);
    if (external.startsWith("ARXIV:")) externalIds.ArXiv = external.slice(6);
  }
  return {
    paperId: id, title: item.fields.title, year: Number(item.fields.date.slice(0, 4)),
    authors: item.getCreators().map(author => ({ name: author.lastName })),
    externalIds, citationCount: count
  };
}

function seed(item, count = 17, id = paperID(1)) {
  return {
    version: 1, source: "semantic-scholar", items: {
      [item.libraryID + ":" + item.key]: {
        title: match.normalizeTitle(item.fields.title), identifiers: match.identifiers(item.fields),
        paperId: id, count, updatedAt: "2026-01-01T00:00:00.000Z"
      }
    }
  };
}

function response(status, data, retryAfter) {
  return {
    status, response: data,
    getResponseHeader(name) { return name.toLowerCase() === "retry-after" ? retryAfter ?? null : null; }
  };
}

function noTitleCandidate(call) {
  assert.equal(call.method, "GET");
  if (call.parsed.pathname === "/graph/v1/paper/search/match") {
    return response(404, { error: "Title match not found" });
  }
  assert.equal(call.parsed.pathname, "/graph/v1/paper/search");
  return response(200, { total: 0, offset: 0 });
}

function makeHarness({ notes = new Map(), prefs = new Map(), initialNote, readError, writeError } = {}) {
  if (initialNote !== undefined) notes.set(noteStorePath, JSON.stringify(initialNote));
  const calls = {
    read: [], write: [], http: [], errors: [], alerts: [], delays: [], refresh: 0,
    unregisterMenus: [], unregisterColumns: [], cancelled: 0,
    prefReads: [], prefWrites: [], registerPanes: [], unregisterPanes: [],
    storeStops: 0, legacyReads: 0, legacyWrites: 0, prompts: [], confirms: [],
    registerObservers: [], unregisterObservers: [], getItems: [], loadDataTypes: []
  };
  const h = {
    notes, prefs, calls, writeError, beforeWrite: null, clock: 1000000,
    nativeItems: new Map(), observers: new Map(),
    libraries: new Map([[1, { libraryType: "user", editable: true }]])
  };
  h.addItem = item => {
    item.id ??= h.nativeItems.size + 1;
    h.nativeItems.set(item.id, item);
    return item;
  };
  h.notify = async (event, ids, extraData = {}, type = "item") => {
    for (const observer of [...h.observers.values()]) await observer.notify(event, type, ids, extraData);
  };
  const Zotero = {
    Items: {
      get(ids) {
        if (h.unloadedItems) throw new Error("Item data is not loaded; use getAsync");
        return Array.isArray(ids) ? ids.map(id => h.nativeItems.get(id)).filter(Boolean) : h.nativeItems.get(ids);
      },
      async getAsync(ids) {
        calls.getItems.push(Array.isArray(ids) ? [...ids] : ids);
        if (h.beforeGetItems) await h.beforeGetItems(ids);
        return Array.isArray(ids) ? ids.map(id => h.nativeItems.get(id)).filter(Boolean) : h.nativeItems.get(ids);
      },
      async loadDataTypes(items, types) {
        calls.loadDataTypes.push({ ids: items.map(item => item.id), types: [...types] });
        if (h.beforeLoadDataTypes) await h.beforeLoadDataTypes(items, types);
      }
    },
    Libraries: { get: id => h.libraries.get(id) },
    Notifier: {
      registerObserver(observer, types, name) {
        const id = "test-observer-" + (calls.registerObservers.length + 1);
        calls.registerObservers.push({ id, types, name });
        h.observers.set(id, observer);
        return id;
      },
      unregisterObserver(id) { calls.unregisterObservers.push(id); h.observers.delete(id); }
    },
    Prefs: {
      get(name) { calls.prefReads.push(name); return prefs.get(name); },
      set(name, value) { calls.prefWrites.push({ name, value }); prefs.set(name, value); }
    },
    PreferencePanes: {
      async register(config) { calls.registerPanes.push(config); return "test-preference-pane"; },
      unregister(id) { calls.unregisterPanes.push(id); }
    },
    CreatorTypes: { getPrimaryIDForType: type => type === 8 ? 8 : 1 },
    ItemTreeManager: {
      registerColumn(config) {
        if (config.dataKey === "ssCitationsUpdated") {
          h.updatedColumn = config;
          return "test-updated-column";
        }
        assert.equal(config.dataKey, "ssCitations");
        h.column = config;
        return "test-column";
      },
      unregisterColumn(key) { calls.unregisterColumns.push(key); },
      refreshColumns() { calls.refresh++; }
    },
    MenuManager: {
      registerMenu(config) { h.menu = config; return "test-menu"; },
      unregisterMenu(key) { calls.unregisterMenus.push(key); }
    },
    HTTP: {
      async request(method, url, options) {
        const parsed = new URL(url);
        assert.equal(parsed.protocol, "https:");
        assert.equal(parsed.hostname, "api.semanticscholar.org");
        assert.equal(options.responseType, "json");
        assert.equal(options.successCodes, false);
        assert.equal(options.debug, false, "HTTP debugging must not expose the API key");
        assert.equal(options.followRedirects, false, "credentials must not follow redirects to another host");
        const call = {
          method, url, parsed, options, time: h.clock,
          body: options.body ? JSON.parse(options.body) : undefined
        };
        calls.http.push(call);
        options.cancellerReceiver?.(() => { calls.cancelled++; h.onCancel?.(); });
        assert.ok(h.respond, "unexpected HTTP request");
        return h.respond(call, calls.http.length - 1);
      }
    },
    openInViewer() { assert.fail("Semantic Scholar must never open a browser window"); },
    logError(error) { calls.errors.push(error); },
    alert(window, title, message) { calls.alerts.push({ title, message }); },
    getMainWindow: () => ({})
  };
  // This fake models the NoteStore boundary, not disk files. Real note
  // encoding, native transactions, and sync notifications have their own tests.
  const readNote = () => {
    if (!notes.has(noteStorePath)) return {};
    const snapshot = JSON.parse(notes.get(noteStorePath));
    if (snapshot.version !== 1 || snapshot.source !== "semantic-scholar"
        || !snapshot.items || typeof snapshot.items !== "object" || Array.isArray(snapshot.items)) {
      throw new Error("The citation data note is invalid.");
    }
    return structuredClone(snapshot.items);
  };
  h.noteStore = {
    async start() {
      calls.read.push(noteStorePath);
      if (readError) throw readError;
      return readNote();
    },
    async write(changes) {
      calls.write.push({ changes: structuredClone(changes) });
      if (h.beforeWrite) await h.beforeWrite();
      if (h.writeError) throw h.writeError;
      const records = { ...readNote(), ...changes };
      notes.set(noteStorePath, JSON.stringify({ version: 1, source: "semantic-scholar", items: records }));
      return structuredClone(records);
    },
    async stop() { calls.storeStops++; },
    receiveSyncedRecords(records) {
      notes.set(noteStorePath, JSON.stringify({ version: 1, source: "semantic-scholar", items: records }));
      this.onChange(structuredClone(records));
    }
  };
  const promptService = {
    prompt(window, title, message, input, checkboxLabel, checkboxState) {
      calls.prompts.push({ title, message, initialValue: input.value });
      assert.ok(h.onPrompt, "unexpected record-link prompt");
      return h.onPrompt({ title, message, input, checkboxLabel, checkboxState });
    },
    confirm(window, title, message) {
      calls.confirms.push({ title, message });
      assert.ok(h.onConfirm, "unexpected record-link confirmation");
      return h.onConfirm({ title, message });
    }
  };
  h.plugin = new SSCitationColumn({
    Zotero, noteStore: h.noteStore, promptService,
    IOUtils: {
      readJSON() { calls.legacyReads++; assert.fail("must not read or migrate a legacy JSON cache"); },
      writeUTF8() { calls.legacyWrites++; assert.fail("must not create a separate cache file"); },
      remove() { assert.fail("must not delete the existing legacy JSON cache"); }
    },
    pluginID: "test-ss@example.invalid", match, URL, setTimeout, clearTimeout
  });
  h.plugin.now = () => h.clock;
  h.plugin.delay = async ms => { calls.delays.push(ms); h.clock += ms; };
  return h;
}

// Only auto-import tests install this clock. Existing request/backoff tests keep
// their independent delay and cancellation controls.
function controlAutoTimers(h) {
  h.timers = new Map();
  let nextTimer = 1;
  h.plugin.setTimeout = (callback, ms) => {
    const id = nextTimer++;
    h.timers.set(id, { callback, ms });
    return id;
  };
  h.plugin.clearTimeout = id => h.timers.delete(id);
  h.fireAutoTimer = () => {
    assert.equal(h.timers.size, 1, "imports should share one debounce timer");
    const [id, timer] = h.timers.entries().next().value;
    assert.equal(timer.ms, 2000, "allow a quiet period for import metadata");
    h.timers.delete(id);
    h.clock += timer.ms;
    timer.callback();
    return h.plugin.autoTask;
  };
  return h;
}

function menuEnabled(h, items) {
  let enabled;
  h.menu.menus[0].onShowing({}, {
    items, menuElem: { setAttribute() {} }, setEnabled(value) { enabled = value; }
  });
  return enabled;
}

function submenuState(h, index, items) {
  const state = {};
  h.menu.menus[0].menus[index].onShowing({}, {
    items, menuElem: { setAttribute(name, value) { state[name] = value; } },
    setEnabled(value) { state.enabled = value; }
  });
  return state;
}

function display(h, item) {
  return h.column.renderCell(0, h.column.dataProvider(item), { className: "test-column" }, false,
    { createElement: () => ({}) }).textContent;
}

function updatedDisplay(h, item) {
  return h.updatedColumn.renderCell(0, h.updatedColumn.dataProvider(item), { className: "test-updated-column" }, false,
    { createElement: () => ({}) }).textContent;
}

async function inToronto(run) {
  const previous = process.env.TZ;
  process.env.TZ = "America/Toronto";
  try { await run(); }
  finally {
    if (previous === undefined) delete process.env.TZ;
    else process.env.TZ = previous;
  }
}

// Zotero 10 ItemTreeRowProvider._compareField handles empty strings before
// applying locale collation; _compareRows then applies the sort direction.
function nativeColumnCompare(a, b, collation, direction) {
  let comparison;
  if (a === "" && b !== "") comparison = 1;
  else if (a !== "" && b === "") comparison = -1;
  else comparison = collation.compare(String(a), String(b));
  return comparison * direction;
}

test("API key preference defaults and pane lifecycle preserve previously configured values", async () => {
  const first = makeHarness();
  await first.plugin.start();
  assert.equal(first.prefs.get(apiKeyPref), "");
  assert.deepEqual(first.calls.prefWrites, [{ name: apiKeyPref, value: "" }]);
  assert.equal(first.calls.registerPanes.length, 1);
  const pane = first.calls.registerPanes[0];
  assert.equal(pane.pluginID, "test-ss@example.invalid");
  assert.equal(pane.id, "ss-citation-column-preferences");
  assert.equal(pane.label, "Semantic Scholar");
  assert.ok(pane.src.endsWith("preferences.xhtml"));
  first.prefs.set(apiKeyPref, "fake-key-kept-across-restarts");
  await first.plugin.stop();
  assert.deepEqual(first.calls.unregisterPanes, ["test-preference-pane"]);

  const restarted = makeHarness({ prefs: first.prefs });
  await restarted.plugin.start();
  assert.equal(restarted.prefs.get(apiKeyPref), "fake-key-kept-across-restarts");
  assert.deepEqual(restarted.calls.prefWrites, [], "starting the plugin must not overwrite a configured key");
  await restarted.plugin.stop();
  assert.deepEqual(restarted.calls.unregisterPanes, ["test-preference-pane"]);
});

test("note-only startup restores column data without API traffic or legacy file access", async () => {
  const item = makeItem();
  const h = makeHarness({ initialNote: seed(item, 0) });
  await h.plugin.start();
  assert.equal(display(h, item), "0");
  assert.equal(h.calls.http.length, 0);
  assert.equal(h.calls.write.length, 0);
  assert.equal(h.calls.legacyReads, 0);
  assert.equal(h.calls.legacyWrites, 0);
  await h.plugin.stop();
  assert.equal(h.calls.storeStops, 1);

  const empty = makeHarness();
  await empty.plugin.start();
  assert.equal(display(empty, item), "");
  assert.equal(empty.notes.size, 0, "startup must not create an empty data note");
  assert.equal(empty.calls.legacyReads, 0);
  await empty.plugin.stop();
});

test("synced note changes refresh the column without a new Semantic Scholar request", async () => {
  const item = makeItem();
  const h = makeHarness();
  await h.plugin.start();
  const refreshes = h.calls.refresh;
  h.noteStore.receiveSyncedRecords(seed(item, 31).items);
  assert.equal(display(h, item), "31");
  assert.ok(h.calls.refresh > refreshes);
  const marker = { ...seed(item, 31).items["1:ITEM1"], status: "no-match" };
  h.noteStore.receiveSyncedRecords({ "1:ITEM1": marker });
  assert.equal(display(h, item), "-");
  assert.equal(h.calls.http.length, 0);
  assert.equal(h.calls.write.length, 0);
  assert.equal(h.calls.errors.length, 0);
  assert.equal(h.calls.alerts.length, 0);
  await h.plugin.stop();
});

test("a lookup writes only its changed records and preserves incoming synchronized entries", async () => {
  const item = makeItem();
  const incoming = makeItem("SYNCED", { fields: { title: "Arrived from another device" } });
  const h = makeHarness();
  const gate = deferred();
  h.respond = () => gate.promise;
  await h.plugin.start();
  const lookup = h.plugin.updateItems([item]);
  await tick();
  h.noteStore.receiveSyncedRecords(seed(incoming, 86, paperID(2)).items);
  gate.resolve(response(200, [resultFor(item, 7)]));
  await lookup;
  assert.deepEqual(Object.keys(h.calls.write[0].changes), ["1:ITEM1"]);
  assert.equal(display(h, item), "7");
  assert.equal(display(h, incoming), "86");
  assert.equal(h.calls.legacyWrites, 0);
  await h.plugin.stop();
});

test("a note reload error blocks updates until a valid synchronized snapshot arrives", async () => {
  const item = makeItem();
  const h = makeHarness({ initialNote: seed(item, 13) });
  await h.plugin.start();
  h.noteStore.onError(new Error("The citation data note is invalid."));
  await h.plugin.updateItems([item]);
  assert.equal(h.calls.http.length, 0);
  assert.equal(display(h, item), "13");
  assert.equal(h.calls.alerts.length, 1);
  h.noteStore.receiveSyncedRecords(seed(item, 14).items);
  h.respond = () => response(200, [resultFor(item, 15)]);
  await h.plugin.updateItems([item]);
  assert.equal(h.calls.http.length, 1);
  assert.equal(display(h, item), "15");
  await h.plugin.stop();
});

test("configured API key authenticates both batch and title requests without entering saved paper data", async () => {
  const secret = "fake-private-key-for-header-test";
  const h = makeHarness({ prefs: new Map([[apiKeyPref, "  " + secret + "  "]]) });
  const identified = makeItem("IDENTIFIED");
  const titleOnly = makeItem("TITLE_ONLY", { fields: { DOI: "", title: "A second paper" } });
  h.respond = call => {
    assert.equal(call.options.headers["x-api-key"], secret);
    assert.ok(!call.url.includes(secret));
    assert.ok(!(call.options.body || "").includes(secret));
    if (call.method === "POST") return response(200, [resultFor(identified, 11)]);
    return response(200, { data: [resultFor(titleOnly, 12, paperID(2))] });
  };
  await h.plugin.start();
  await h.plugin.updateItems([identified, titleOnly]);
  assert.deepEqual(h.calls.http.map(call => call.method), ["POST", "GET"]);
  assert.equal(display(h, identified), "11");
  assert.equal(display(h, titleOnly), "12");
  assert.ok(!h.notes.get(noteStorePath).includes(secret));
  assert.ok(!JSON.stringify(h.calls.alerts).includes(secret));
  assert.ok(!h.calls.errors.some(error => String(error).includes(secret)));
  await h.plugin.stop();
});

test("empty or whitespace keys stay anonymous and changing or clearing a key applies to the next request", async () => {
  for (const value of ["", "   ", "\t \n"]) {
    const h = makeHarness({ prefs: new Map([[apiKeyPref, value]]) });
    const item = makeItem();
    h.respond = call => {
      assert.equal(Object.hasOwn(call.options.headers, "x-api-key"), false);
      return response(200, [resultFor(item)]);
    };
    await h.plugin.start();
    await h.plugin.updateItems([item]);
    await h.plugin.stop();
  }

  const h = makeHarness({ prefs: new Map([[apiKeyPref, "fake-first-key"]]) });
  const item = makeItem();
  const observed = [];
  h.respond = call => {
    observed.push(call.options.headers["x-api-key"]);
    return response(200, [resultFor(item)]);
  };
  await h.plugin.start();
  await h.plugin.updateItems([item]);
  h.prefs.set(apiKeyPref, "fake-second-key");
  await h.plugin.updateItems([item]);
  h.prefs.set(apiKeyPref, "");
  await h.plugin.updateItems([item]);
  assert.deepEqual(observed, ["fake-first-key", "fake-second-key", undefined]);
  await h.plugin.stop();
});

test("an invalid multiline key is rejected before sending a request and is not disclosed", async () => {
  for (const secret of ["fake-key\r\nInjected: value", "fake-key\nsecond-line"]) {
    const h = makeHarness({ prefs: new Map([[apiKeyPref, secret]]) });
    const item = makeItem();
    await h.plugin.start();
    await h.plugin.updateItems([item]);
    assert.equal(h.calls.http.length, 0);
    assert.equal(h.calls.write.length, 0);
    assert.equal(h.calls.alerts.length, 1);
    assert.ok(!JSON.stringify(h.calls.alerts).includes("fake-key"));
    assert.ok(!h.calls.errors.some(error => String(error).includes("fake-key")));
    assert.equal(display(h, item), "");
    await h.plugin.stop();
  }
});

test("rejected API keys stop without anonymous fallback or exposing a server-echoed key", async () => {
  for (const status of [401, 403]) {
    const secret = "fake-secret-rejected-key";
    const item = makeItem();
    const h = makeHarness({ prefs: new Map([[apiKeyPref, secret]]), initialNote: seed(item, 19) });
    h.respond = call => {
      assert.equal(call.options.headers["x-api-key"], secret);
      return response(status, { message: "Rejected credential: " + secret });
    };
    await h.plugin.start();
    const old = h.notes.get(noteStorePath);
    await h.plugin.updateItems([item, makeItem("LATER", { fields: { DOI: "" } })]);
    assert.equal(h.calls.http.length, 1);
    assert.equal(h.calls.write.length, 0);
    assert.equal(h.notes.get(noteStorePath), old);
    assert.equal(display(h, item), "19");
    assert.equal(h.calls.alerts.length, 1);
    assert.match(h.calls.alerts[0].message, /preferences|settings/i);
    assert.ok(!JSON.stringify(h.calls.alerts).includes(secret));
    assert.ok(!h.calls.errors.some(error => String(error).includes(secret)));
    await h.plugin.stop();
  }
});

test("a single ID uses the batch API and stores explicit zero without touching item metadata", async () => {
  const h = makeHarness();
  const item = makeItem();
  h.respond = call => {
    assert.equal(call.method, "POST");
    assert.equal(call.parsed.pathname, "/graph/v1/paper/batch");
    assert.deepEqual(call.body.ids, ["DOI:10.1000/attention"]);
    return response(200, [resultFor(item, 0)]);
  };
  await h.plugin.start();
  assert.equal(h.column.label, "Cited By");
  await h.plugin.updateItems([item]);
  assert.equal(display(h, item), "0");
  assert.notEqual(h.column.dataProvider(item), "");
  const saved = JSON.parse(h.notes.get(noteStorePath));
  assert.equal(saved.source, "semantic-scholar");
  assert.equal(saved.items["1:ITEM1"].count, 0);
  assert.equal(saved.items["1:ITEM1"].paperId, undefined);
  assert.deepEqual(Object.keys(h.calls.write[0].changes), ["1:ITEM1"]);
  assert.ok(item.reads.every(field => field.toLowerCase() !== "extra"));
  assert.equal(h.calls.alerts.length, 0);
  await h.plugin.stop();
});

test("501 distinct ID selections split at 500 and preserve each result", async () => {
  const h = makeHarness();
  const items = Array.from({ length: 501 }, (_, i) => makeItem("N" + i, {
    fields: { title: "Paper " + i, DOI: "10.1000/" + i }
  }));
  const byDOI = new Map(items.map((item, i) => ["DOI:" + item.fields.DOI, resultFor(item, i, paperID(i + 1))]));
  h.respond = call => response(200, call.body.ids.map(id => byDOI.get(id)));
  await h.plugin.start();
  await h.plugin.updateItems(items);
  assert.deepEqual(h.calls.http.map(call => call.body.ids.length), [500, 1]);
  assert.ok(h.calls.http[1].time - h.calls.http[0].time >= 1000);
  const saved = JSON.parse(h.notes.get(noteStorePath)).items;
  for (let i = 0; i < items.length; i++) assert.equal(saved["1:N" + i].count, i);
  assert.equal(h.calls.alerts.length, 0);
  await h.plugin.stop();
});

test("duplicates share a request while library and item cache keys stay distinct", async () => {
  const h = makeHarness();
  const first = makeItem("SAME");
  const second = makeItem("SAME", { libraryID: 2 });
  h.respond = call => {
    assert.equal(call.body.ids.length, 1);
    return response(200, [resultFor(first, 73)]);
  };
  await h.plugin.start();
  await h.plugin.updateItems([first, first, second]);
  const saved = JSON.parse(h.notes.get(noteStorePath)).items;
  assert.equal(saved["1:SAME"].count, 73);
  assert.equal(saved["2:SAME"].count, 73);
  assert.equal(h.calls.http.length, 1);
  await h.plugin.stop();
  const restored = makeHarness({ notes: h.notes });
  await restored.plugin.start();
  assert.equal(display(restored, first), "73");
  assert.equal(display(restored, second), "73");
  assert.equal(restored.calls.http.length, 0);
  await restored.plugin.stop();
});

test("title-only updates search again after a restart and prefer a newly exact record over a former fuzzy match", async () => {
  const h = makeHarness();
  const title = "Benchmarking knowledge boundary for large language models: a different perspective on model evaluation";
  const item = makeItem("TITLE", { fields: { DOI: "", title } });
  const found = { ...resultFor(item, 30), title: title.replace("models", "model") };
  h.respond = call => {
    assert.equal(call.method, "GET");
    assert.equal(call.parsed.pathname, "/graph/v1/paper/search/match");
    assert.equal(call.parsed.searchParams.get("query"), title);
    return response(200, { data: [found] });
  };
  await h.plugin.start();
  await h.plugin.updateItems([item]);
  assert.equal(display(h, item), "30");
  assert.equal(h.plugin.cached(item).paperId, undefined);
  const firstTime = h.plugin.cached(item).updatedAt;
  await h.plugin.stop();

  const restarted = makeHarness({ notes: h.notes });
  restarted.clock = h.clock + 5000;
  await restarted.plugin.start();
  assert.equal(display(restarted, item), "30");
  assert.equal(restarted.calls.http.length, 0);
  restarted.respond = call => {
    assert.equal(call.method, "GET");
    assert.equal(call.parsed.pathname, "/graph/v1/paper/search/match");
    assert.equal(call.parsed.searchParams.get("query"), title);
    return response(200, { data: [{ ...found, citationCount: 31 }, resultFor(item, 70, paperID(2))] });
  };
  await restarted.plugin.updateItems([item]);
  assert.equal(display(restarted, item), "70", "the newly exact title must win over the previous fuzzy record");
  assert.equal(restarted.plugin.cached(item).paperId, undefined);
  assert.notEqual(restarted.plugin.cached(item).updatedAt, firstTime);
  assert.equal(restarted.calls.http.length, 1);
  assert.equal(restarted.calls.alerts.length, 0);
  await restarted.plugin.stop();
});

test("old saved paper IDs are ignored while current DOI and arXiv identifiers retain batch lookup", async () => {
  const doiItem = makeItem("DOI");
  const arxivItem = makeItem("ARXIV", { fields: { DOI: "", url: "https://arxiv.org/abs/2512.13961v2" } });
  const initial = seed(doiItem, 11, paperID(99));
  Object.assign(initial.items, seed(arxivItem, 12, paperID(98)).items);
  const h = makeHarness({ initialNote: initial });
  await h.plugin.start();
  assert.equal(display(h, doiItem), "11");
  assert.equal(display(h, arxivItem), "12");
  assert.equal(h.calls.write.length, 0);
  h.respond = call => {
    assert.equal(call.method, "POST");
    assert.deepEqual(call.body.ids, ["DOI:10.1000/attention", "ARXIV:2512.13961"]);
    return response(200, [resultFor(doiItem, 21, paperID(1)), resultFor(arxivItem, 22, paperID(2))]);
  };
  await h.plugin.updateItems([doiItem, arxivItem]);
  assert.equal(h.calls.http.length, 1);
  assert.equal(h.calls.alerts.length, 0);
  assert.equal(display(h, doiItem), "21");
  assert.equal(display(h, arxivItem), "22");
  for (const item of [doiItem, arxivItem]) assert.equal(h.plugin.cached(item).paperId, undefined);
  await h.plugin.stop();
});

test("a missing DOI falls back to an arXiv ID before trying title search", async () => {
  const h = makeHarness();
  const item = makeItem("ARXIV", {
    fields: { title: "Olmo 3", DOI: "10.1000/unknown", url: "https://arxiv.org/abs/2512.13961v2" }
  });
  h.respond = call => {
    if (call.body.ids[0].startsWith("DOI:")) return response(200, [null]);
    assert.deepEqual(call.body.ids, ["ARXIV:2512.13961"]);
    return response(200, [resultFor(item, 0)]);
  };
  await h.plugin.start();
  await h.plugin.updateItems([item]);
  assert.equal(h.calls.http.length, 2);
  assert.equal(display(h, item), "0");
  assert.equal(h.calls.alerts.length, 0);
  await h.plugin.stop();
});

test("NATS-Bench's all-unknown DOI batch falls back to an authenticated, strictly matched title lookup", async () => {
  const item = makeItem("NATS", {
    itemTypeID: 8,
    fields: {
      title: "NATS-bench: Benchmarking NAS algorithms for architecture topology and size",
      DOI: "10.1109/TPAMI.2021.3054824", date: "2022-00-00 2022"
    },
    creators: [{ creatorTypeID: 8, lastName: "Dong" }]
  });
  const found = {
    paperId: "3259c9ab1714a4cfdf6439cca6bdc5f78d78fda3",
    title: "NATS-Bench: Benchmarking NAS Algorithms for Architecture Topology and Size",
    year: 2020, authors: [{ name: "Xuanyi Dong" }], citationCount: 229
  };
  const h = makeHarness({ prefs: new Map([[apiKeyPref, "test-nats-key"]]) });
  h.respond = (call, index) => {
    assert.equal(call.options.headers["x-api-key"], "test-nats-key");
    if (index === 0) {
      assert.equal(call.method, "POST");
      assert.deepEqual(call.body.ids, ["DOI:10.1109/tpami.2021.3054824"]);
      return response(400, { error: "No valid paper ids given" });
    }
    assert.equal(index, 1, "the rejected batch must not be retried");
    assert.equal(call.method, "GET");
    assert.equal(call.parsed.searchParams.get("query"), item.fields.title);
    assert.equal(display(h, item), "…", "a rejected ID lookup cannot produce a no-match marker");
    assert.equal(h.calls.write.length, 0);
    return response(200, { data: [found] });
  };
  await h.plugin.start();
  await h.plugin.updateItems([item]);
  assert.equal(h.calls.http.length, 2);
  assert.ok(h.calls.http[1].time - h.calls.http[0].time >= 1100);
  assert.equal(display(h, item), "229");
  assert.equal(h.calls.alerts.length, 0);
  const saved = JSON.parse(h.notes.get(noteStorePath)).items["1:NATS"];
  assert.equal(saved.paperId, undefined);
  assert.equal(saved.count, 229);
  assert.equal(saved.status, undefined);
  assert.deepEqual(saved.identifiers, ["DOI:10.1109/tpami.2021.3054824"]);
  await h.plugin.stop();
});

test("an all-unknown batch resolves each title and only a completed no-match lookup creates a dash", async () => {
  const found = makeItem("FOUND", { fields: { title: "Found paper", DOI: "10.1000/found" } });
  const missing = makeItem("MISSING", { fields: { title: "Missing paper", DOI: "10.1000/missing" } });
  const rejected = makeItem("REJECTED", { fields: { title: "Rejected paper", DOI: "10.1000/rejected" } });
  const h = makeHarness();
  h.respond = call => {
    if (call.method === "POST") {
      assert.equal(call.body.ids.length, 3);
      return response(400, { error: "No valid paper ids given" });
    }
    const query = call.parsed.searchParams.get("query");
    if (query === found.fields.title) return response(200, { data: [resultFor(found, 5)] });
    if (query === missing.fields.title) return noTitleCandidate(call);
    assert.equal(query, rejected.fields.title);
    // Even the identical error message on GET remains an item query error.
    return response(400, { error: "No valid paper ids given" });
  };
  await h.plugin.start();
  await h.plugin.updateItems([found, missing, rejected]);
  assert.deepEqual(h.calls.http.map(call => call.method), ["POST", "GET", "GET", "GET", "GET"]);
  for (let i = 1; i < h.calls.http.length; i++) {
    assert.ok(h.calls.http[i].time - h.calls.http[i - 1].time >= 1100);
  }
  assert.equal(display(h, found), "5");
  assert.equal(display(h, missing), "-");
  assert.equal(display(h, rejected), "");
  const saved = JSON.parse(h.notes.get(noteStorePath)).items;
  assert.equal(saved["1:MISSING"].status, "no-match");
  assert.equal(saved["1:REJECTED"], undefined);
  assert.equal(h.calls.alerts.length, 1);
  assert.ok(h.calls.alerts[0].message.includes("400"));
  assert.ok(h.calls.alerts[0].message.includes("Updated: 1. Failed: 2."));
  assert.ok(h.calls.alerts[0].message.includes("\n\nRejected paper:\n"));
  assert.ok(h.calls.alerts[0].message.includes("Missing paper:\nSemantic Scholar returned no matching paper for this title."));
  assert.ok(h.calls.errors.some(error => error.message.includes("Missing paper")));
  await h.plugin.stop();
});

test("an all-unknown DOI batch still tries the next arXiv identifier before any title lookup", async () => {
  const item = makeItem("NEXTID", {
    fields: { DOI: "10.1000/unknown", url: "https://arxiv.org/abs/2009.00437" }
  });
  const h = makeHarness();
  h.respond = (call, index) => {
    assert.equal(call.method, "POST");
    if (index === 0) return response(400, { error: "No valid paper ids given" });
    assert.equal(index, 1);
    assert.deepEqual(call.body.ids, ["ARXIV:2009.00437"]);
    return response(200, [resultFor(item, 0)]);
  };
  await h.plugin.start();
  await h.plugin.updateItems([item]);
  assert.equal(h.calls.http.length, 2);
  assert.ok(h.calls.http[1].time - h.calls.http[0].time >= 1100);
  assert.equal(display(h, item), "0");
  assert.equal(h.calls.alerts.length, 0);
  await h.plugin.stop();
});

test("null batch result followed by a missing title result displays a dash while other papers succeed", async () => {
  const h = makeHarness();
  const missing = makeItem("MISSING", { fields: { title: "Missing paper", DOI: "10.1000/missing" } });
  const success = makeItem("FOUND");
  h.respond = call => call.method === "POST"
    ? response(200, call.body.ids.map(id => id.endsWith("/missing") ? null : resultFor(success, 18)))
    : noTitleCandidate(call);
  await h.plugin.start();
  await h.plugin.updateItems([missing, success]);
  assert.equal(display(h, missing), "-");
  assert.equal(display(h, success), "18");
  const saved = JSON.parse(h.notes.get(noteStorePath)).items;
  assert.equal(saved["1:MISSING"].status, "no-match");
  assert.equal(saved["1:MISSING"].count, undefined);
  assert.equal(saved["1:MISSING"].paperId, undefined);
  assert.equal(h.calls.alerts.length, 1);
  assert.equal(h.calls.errors.length, 1);
  assert.ok(h.calls.alerts[0].message.includes("Updated: 1. Failed: 1."));
  assert.ok(h.calls.alerts[0].message.includes("Missing paper:\nSemantic Scholar returned no matching paper for this title."));
  await h.plugin.stop();
});

test("missing or invalid citationCount on an exact title never becomes zero or a no-match dash", async () => {
  for (const invalid of [
    result => ({ ...result, citationCount: null }),
    result => ({ ...result, citationCount: -1 }),
    result => ({ ...result, citationCount: "12" }),
    result => { const value = { ...result }; delete value.citationCount; return value; }
  ]) {
    const h = makeHarness();
    const item = makeItem("TITLE", { fields: { DOI: "" } });
    h.respond = () => response(200, { data: [invalid(resultFor(item))] });
    await h.plugin.start();
    await h.plugin.updateItems([item]);
    assert.equal(display(h, item), "");
    assert.equal(h.calls.write.length, 0);
    assert.equal(h.calls.alerts.length, 1);
    await h.plugin.stop();
  }
});

test("unmatched title lookups continue to the following title and report the reason after the batch", async () => {
  const h = makeHarness();
  const first = makeItem("FAIL", { fields: { title: "No such paper", DOI: "" } });
  const second = makeItem("SUCCESS", { fields: { DOI: "" } });
  h.respond = call => call.parsed.searchParams.get("query").includes("No such")
    ? noTitleCandidate(call) : response(200, { data: [resultFor(second, 55)] });
  await h.plugin.start();
  await h.plugin.updateItems([first, second]);
  assert.equal(h.calls.http.length, 3);
  assert.equal(display(h, first), "-");
  assert.equal(display(h, second), "55");
  assert.equal(h.calls.alerts.length, 1);
  assert.equal(h.calls.errors.length, 1);
  assert.ok(h.calls.alerts[0].message.includes("Updated: 1. Failed: 1."));
  assert.ok(h.calls.alerts[0].message.includes("No such paper:\nSemantic Scholar returned no matching paper for this title."));
  await h.plugin.stop();
});

test("item-specific title request errors preserve the old value and continue to the next title", async () => {
  for (const status of [400, 414, 422]) {
    const first = makeItem("BADQUERY", { fields: { title: "Rejected title query", DOI: "" } });
    const second = makeItem("SUCCESS", { fields: { DOI: "" } });
    const previous = seed(first, 27);
    const h = makeHarness({ initialNote: previous });
    h.respond = call => {
      assert.equal(call.method, "GET", "a legacy saved SS ID must not cause a batch request");
      if (call.parsed.searchParams.get("query").includes("Rejected")) {
        return response(status, { error: "Invalid title query" });
      }
      return response(200, { data: [resultFor(second, 55, paperID(2))] });
    };
    await h.plugin.start();
    await h.plugin.updateItems([first, second]);
    assert.equal(h.calls.http.length, 2);
    assert.equal(display(h, first), "27");
    assert.equal(display(h, second), "55");
    const saved = JSON.parse(h.notes.get(noteStorePath)).items;
    assert.deepEqual(saved["1:BADQUERY"], previous.items["1:BADQUERY"]);
    assert.equal(saved["1:SUCCESS"].count, 55);
    assert.equal(h.calls.alerts.length, 1);
    assert.ok(h.calls.alerts[0].message.includes("Rejected title query"));
    assert.ok(h.calls.alerts[0].message.includes(String(status)));
    assert.equal(h.plugin.pending.size, 0);
    await h.plugin.stop();
  }
});

test("no title match displays a dash while retaining the old count, and a successful refresh clears the status", async () => {
  const item = makeItem();
  const h = makeHarness({ initialNote: seed(item, 67) });
  await h.plugin.start();
  const old = JSON.parse(h.notes.get(noteStorePath)).items["1:ITEM1"];
  h.respond = call => call.method === "POST" ? response(200, [null]) : noTitleCandidate(call);
  await h.plugin.updateItems([item]);
  assert.equal(display(h, item), "-");
  const marked = JSON.parse(h.notes.get(noteStorePath)).items["1:ITEM1"];
  assert.equal(marked.status, "no-match");
  assert.equal(marked.count, old.count);
  assert.equal(marked.paperId, undefined, "a no-match save must also remove any old SS ID");
  assert.equal(h.calls.alerts.length, 1);
  assert.equal(h.calls.errors.length, 1);
  assert.ok(h.calls.alerts[0].message.includes("Semantic Scholar returned no matching paper for this title."));
  await h.plugin.stop();
  const restored = makeHarness({ notes: h.notes });
  await restored.plugin.start();
  assert.equal(display(restored, item), "-");
  assert.equal(restored.plugin.records["1:ITEM1"].count, 67);
  assert.equal(restored.calls.alerts.length, 0, "loading an existing dash must stay silent");
  assert.equal(restored.calls.errors.length, 0);
  const markedNote = restored.notes.get(noteStorePath);
  restored.respond = () => response(429, {});
  await restored.plugin.updateItems([item]);
  assert.equal(display(restored, item), "-", "a later transport error must preserve the prior confirmed status");
  assert.equal(restored.notes.get(noteStorePath), markedNote);
  restored.respond = call => {
    assert.deepEqual(call.body.ids, ["DOI:10.1000/attention"], "retries resolve the current DOI instead of the old SS ID");
    return response(200, [resultFor(item, 68)]);
  };
  await restored.plugin.updateItems([item]);
  assert.equal(display(restored, item), "68");
  assert.equal(JSON.parse(restored.notes.get(noteStorePath)).items["1:ITEM1"].count, 68);
  assert.equal(JSON.parse(restored.notes.get(noteStorePath)).items["1:ITEM1"].status, undefined);
  await restored.plugin.stop();
});

test("retrying an old Whats no-match marker accepts the apostrophized title and persists the count", async () => {
  const title = "Whats in my human feedback? Learning interpretable descriptions of preference data";
  const item = makeItem("SLMQVQFC", { fields: { title, date: "2026", DOI: "" },
    creators: [{ creatorTypeID: 8, lastName: "Movva" }], itemTypeID: 8 });
  // Literal pre-0.3.5 persisted signature, not generated with the new matcher.
  const old = { version: 1, source: "semantic-scholar", items: { "1:SLMQVQFC": {
    title: "whats in my human feedback learning interpretable descriptions of preference data",
    identifiers: [], status: "no-match", updatedAt: "2026-01-01T00:00:00.000Z"
  } } };
  const h = makeHarness({ initialNote: old });
  h.respond = call => {
    assert.equal(call.method, "GET");
    assert.equal(call.parsed.searchParams.get("query"), title);
    return response(200, { data: [{ ...resultFor(item, 30),
      title: "What's In My Human Feedback? Learning Interpretable Descriptions of Preference Data",
      year: 2025, authors: [{ name: "Rajiv Movva" }]
    }] });
  };
  await h.plugin.start();
  assert.equal(display(h, item), "-");
  assert.equal(h.calls.write.length, 0);
  await h.plugin.updateItems([item]);
  assert.equal(display(h, item), "30");
  assert.equal(h.calls.http.length, 1);
  assert.equal(h.calls.alerts.length, 0);
  const saved = JSON.parse(h.notes.get(noteStorePath)).items["1:SLMQVQFC"];
  assert.equal(saved.status, undefined);
  assert.equal(saved.count, 30);
  assert.equal(saved.title, old.items["1:SLMQVQFC"].title, "stored signatures must remain compatible with older devices");
  await h.plugin.stop();
  const restarted = makeHarness({ notes: h.notes });
  await restarted.plugin.start();
  assert.equal(display(restarted, item), "30");
  assert.equal(restarted.calls.http.length, 0);
  await restarted.plugin.stop();
});

test("old apostrophized title signatures display immediately but refresh by title rather than the saved paper ID", async () => {
  const item = makeItem("APOSTROP", { fields: { title: "What's in my human feedback?", DOI: "", date: "2026" } });
  const storedTitle = "what s in my human feedback";
  const old = { version: 1, source: "semantic-scholar", items: { "1:APOSTROP": {
    title: storedTitle, identifiers: [], paperId: paperID(55), count: 29,
    updatedAt: "2026-01-01T00:00:00.000Z"
  } } };
  const h = makeHarness({ initialNote: old });
  h.respond = call => {
    assert.equal(call.method, "GET");
    assert.equal(call.parsed.pathname, "/graph/v1/paper/search/match");
    assert.equal(call.parsed.searchParams.get("query"), item.fields.title);
    return response(200, { data: [resultFor(item, 30, paperID(56))] });
  };
  await h.plugin.start();
  assert.equal(display(h, item), "29");
  assert.equal(h.calls.write.length, 0, "upgrade startup must not migrate old notes");
  await h.plugin.updateItems([item]);
  assert.equal(display(h, item), "30");
  assert.equal(h.calls.http.length, 1);
  assert.equal(h.calls.alerts.length, 0);
  assert.equal(JSON.parse(h.notes.get(noteStorePath)).items["1:APOSTROP"].title, storedTitle);
  assert.equal(h.plugin.cached(item).paperId, undefined);
  item.fields.title = "What's in my human feedback? A survey";
  assert.equal(display(h, item), "", "substantive title edits still invalidate the signature");
  assert.equal(h.plugin.cached(item), null);
  item.fields.title = "What's in my human feedback?";
  item.fields.DOI = "10.1000/new-identity";
  assert.equal(display(h, item), "", "new identifiers still invalidate the signature");
  assert.equal(h.plugin.cached(item), null);
  await h.plugin.stop();
});

test("apostrophe-equivalent titles still report ambiguity and count failures without a dash", async () => {
  const cases = [
    { change: r => [r, { ...r, paperId: paperID(2) }], message: "Could not uniquely verify" },
    { change: r => [{ ...r, citationCount: undefined }], message: "no valid citation count" }
  ];
  for (const { change, message } of cases) {
    const item = makeItem("APOSTROP", { fields: { title: "Whats in my human feedback?", date: "2026", DOI: "" },
      creators: [{ creatorTypeID: 1, lastName: "Movva" }] });
    const found = { ...resultFor(item, 30), title: "What's in my human feedback?", authors: [{ name: "Rajiv Movva" }] };
    const h = makeHarness();
    h.respond = () => response(200, { data: change(found) });
    await h.plugin.start();
    await h.plugin.updateItems([item]);
    assert.equal(display(h, item), "");
    assert.equal(h.calls.write.length, 0);
    assert.equal(h.plugin.records["1:APOSTROP"], undefined);
    assert.equal(h.calls.alerts.length, 1);
    assert.ok(h.calls.alerts[0].message.includes(message), h.calls.alerts[0].message);
    assert.ok(!h.calls.alerts[0].message.includes("No title match"));
    await h.plugin.stop();
  }
});

test("confirmed no-match results persist a dash across restart and can be queried again", async () => {
  for (const kind of ["404", "empty", "different-title", "multiple-titles"]) {
    const item = makeItem("NOMATCH", { fields: { DOI: "", title: "Resa: Efficient Reasoning Models via SAEs" } });
    const returnedTitle = "Resa: Transparent Generation Models via SAEs";
    const otherTitle = "A different paper about reasoning";
    const candidates = kind === "multiple-titles"
      ? [{ ...resultFor(item), title: returnedTitle }, { ...resultFor(item, 3, paperID(2)), title: otherTitle }]
      : [{ ...resultFor(item), title: returnedTitle }, { ...resultFor(item), title: "<span>" + returnedTitle + "</span>" }];
    const h = makeHarness();
    h.respond = call => kind === "404" ? noTitleCandidate(call) : response(200, {
      data: kind === "empty" ? [] : candidates
    });
    await h.plugin.start();
    assert.equal(display(h, item), "");
    await h.plugin.updateItems([item]);
    assert.equal(display(h, item), "-", kind);
    const record = JSON.parse(h.notes.get(noteStorePath)).items["1:NOMATCH"];
    assert.equal(record.status, "no-match");
    assert.equal(record.title, match.normalizeTitle(item.fields.title));
    assert.deepEqual(record.identifiers, []);
    assert.equal(record.count, undefined);
    assert.equal(record.paperId, undefined);
    assert.ok(Number.isFinite(Date.parse(record.updatedAt)));
    assert.equal(h.calls.alerts.length, 1, kind);
    assert.equal(h.calls.errors.length, 1, kind);
    const message = h.calls.alerts[0].message;
    assert.ok(message.includes(item.fields.title), kind);
    if (kind === "404" || kind === "empty") {
      assert.ok(message.includes("Semantic Scholar returned no matching paper for this title."), kind);
      assert.ok(!message.includes("Returned title"), kind);
    }
    else if (kind === "different-title") {
      assert.ok(message.includes('No title match was found on Semantic Scholar. Returned title: "' + returnedTitle + '".'), kind);
      assert.ok(!message.includes("Returned titles:"), "duplicate formatting variants must not count as multiple returned titles");
    }
    else {
      assert.ok(message.includes("No title match was found on Semantic Scholar. Returned titles:"));
      assert.ok(message.includes('"' + returnedTitle + '"'));
      assert.ok(message.includes('"' + otherTitle + '"'));
    }
    await h.plugin.stop();

    const restored = makeHarness({ notes: h.notes });
    await restored.plugin.start();
    assert.equal(display(restored, item), "-");
    assert.equal(restored.calls.http.length, 0);
    assert.equal(restored.calls.alerts.length, 0);
    assert.equal(restored.calls.errors.length, 0);
    restored.respond = call => {
      assert.equal(call.method, "GET", "a no-match marker must not prevent future title lookup");
      return response(200, { data: [resultFor(item, 0)] });
    };
    await restored.plugin.updateItems([item]);
    assert.equal(display(restored, item), "0");
    assert.equal(restored.plugin.records["1:NOMATCH"].status, undefined);
    assert.equal(JSON.parse(restored.notes.get(noteStorePath)).items["1:NOMATCH"].status, undefined);
    assert.equal(restored.calls.alerts.length, 0);
    await restored.plugin.stop();
  }
});

test("ambiguity and malformed candidates do not create no-match markers", async () => {
  const cases = [
    result => [result, { ...result, paperId: paperID(2) }],
    result => [result, { ...result, citationCount: result.citationCount + 1 }],
    () => [null],
    () => [{}],
    result => [{ ...result, title: null }],
    result => [{ ...result, paperId: "invalid" }],
    result => [{ ...result, paperId: "invalid", title: "Different title" }]
  ];
  for (const candidates of cases) {
    const item = makeItem("UNVERIFIED", { fields: { DOI: "" } });
    const h = makeHarness();
    h.respond = () => response(200, { data: candidates(resultFor(item)) });
    await h.plugin.start();
    await h.plugin.updateItems([item]);
    assert.equal(display(h, item), "");
    assert.equal(h.calls.write.length, 0);
    assert.equal(h.plugin.records["1:UNVERIFIED"], undefined);
    assert.equal(h.calls.alerts.length, 1);
    await h.plugin.stop();
  }
});

test("title matching no longer imposes author or year conditions", async () => {
  const long = "Benchmarking knowledge boundary for large language models: a different perspective on model evaluation";
  for (const [title, remoteTitle] of [
    ["Attention Is All You Need", "Attention Is All You Need"],
    ["Whats in my human feedback?", "What's in my human feedback?"],
    [long, long.replace("models", "model")]
  ]) {
    for (const metadata of [
      { year: 1900, authors: [{ name: "Someone Unrelated" }] },
      { year: null, authors: [] }
    ]) {
      const item = makeItem("METADATA", { fields: { title, DOI: "", date: "2026" },
        creators: [{ creatorTypeID: 1, lastName: "Anonymous" }] });
      const h = makeHarness();
      h.respond = () => response(200, { data: [{ ...resultFor(item, 96), title: remoteTitle, ...metadata }] });
      await h.plugin.start();
      await h.plugin.updateItems([item]);
      assert.equal(display(h, item), "96");
      assert.equal(h.calls.alerts.length, 0);
      assert.equal(h.calls.write.length, 1);
      await h.plugin.stop();
    }
  }
});

test("one-word tolerance applies when both normalized titles have at least six words", async () => {
  const five = "one two three four five";
  const six = five + " six";
  const seven = six + " seven";
  const eight = seven + " eight";
  for (const [title, remoteTitle, accepted] of [
    [five, five, true],
    [five, five.replace("five", "other"), false],
    [five, six, false],
    [six, five, false],
    [six, six, true],
    [six, six.replace("five", "other"), true],
    [six, seven, true],
    [seven, six, true],
    [six, six.replace("five six", "other different"), false],
    [six, eight, false],
    ["Resa: Efficient reasoning models via SAEs", "Resa: Transparent reasoning models via SAEs", true],
    [seven, seven.replace("five", "other"), true],
    [seven, eight, true],
    [eight, seven, true],
    [seven, seven.replace("five six", "other different"), false]
  ]) {
    const item = makeItem("BOUNDARY", { fields: { title, DOI: "" } });
    const h = makeHarness();
    h.respond = () => response(200, { data: [{ ...resultFor(item, 7), title: remoteTitle }] });
    await h.plugin.start();
    await h.plugin.updateItems([item]);
    assert.equal(display(h, item), accepted ? "7" : "-", title + " / " + remoteTitle);
    assert.equal(h.calls.http.length, 1, "matching changes do not add a new search endpoint");
    assert.equal(h.calls.alerts.length, accepted ? 0 : 1);
    assert.equal(h.plugin.records["1:BOUNDARY"].status, accepted ? undefined : "no-match");
    await h.plugin.stop();
  }
});

test("Resa's six-word variant replaces a prior dash through relevance search after title-match 404", async () => {
  const title = "Resa: Efficient reasoning models via SAEs";
  const item = makeItem("5DHD3373", { fields: { title, DOI: "", date: "2026" } });
  const found = { ...resultFor(item, 4), title: "Resa: Transparent Reasoning Models via SAEs" };
  const h = makeHarness();
  h.respond = call => {
    assert.equal(call.method, "GET");
    assert.ok([title, title.split(":").slice(1).join(":").trim()].includes(call.parsed.searchParams.get("query")));
    return noTitleCandidate(call);
  };
  await h.plugin.start();
  await h.plugin.updateItems([item]);
  assert.equal(display(h, item), "-", "a relaxed matcher cannot invent a missing candidate");
  const missingTime = h.plugin.cached(item).updatedAt;
  assert.equal(h.calls.http.length, 3);
  assert.equal(h.calls.alerts.length, 1);
  await h.plugin.stop();

  const restored = makeHarness({ notes: h.notes });
  restored.clock = h.clock + 5000;
  await restored.plugin.start();
  assert.equal(display(restored, item), "-");
  restored.respond = call => {
    assert.equal(call.method, "GET");
    assert.equal(call.parsed.searchParams.get("query"), title);
    if (call.parsed.pathname === "/graph/v1/paper/search/match") return response(404, {});
    assert.equal(call.parsed.pathname, "/graph/v1/paper/search");
    assert.equal(call.parsed.searchParams.get("limit"), "100");
    assert.equal(call.parsed.searchParams.get("fields"), "title,year,authors,citationCount");
    return response(200, { total: 2, offset: 0, data: [
      { ...found, paperId: paperID(88), title: "Unrelated search result" }, found
    ] });
  };
  await restored.plugin.updateItems([item]);
  assert.equal(display(restored, item), "4");
  assert.equal(restored.calls.http.length, 2);
  assert.equal(restored.calls.alerts.length, 0);
  const saved = restored.plugin.cached(item);
  assert.equal(saved.title, match.normalizeTitle(title));
  assert.deepEqual(saved.identifiers, []);
  assert.equal(saved.paperId, undefined);
  assert.equal(saved.status, undefined);
  assert.notEqual(saved.updatedAt, missingTime);
  assert.equal(item.fields.title, title);
  await restored.plugin.stop();
});

test("Ohana's four-edit candidate is found by subtitle relevance search after both full-title searches are empty", async () => {
  const title = "The agent ohana: Designing unified data and training pipeline for effective agent learning";
  const item = makeItem("6TWA8LVK", { fields: { title, DOI: "", date: "2024" } });
  const initial = { version: 1, source: "semantic-scholar", items: { "1:6TWA8LVK": {
    title: match.normalizeTitle(title), identifiers: [], status: "no-match",
    updatedAt: "2026-01-01T00:00:00.000Z"
  } } };
  const found = { ...resultFor(item, 58),
    title: "AgentOhana: Design Unified Data and Training Pipeline for Effective Agent Learning" };
  const h = makeHarness({ initialNote: initial });
  h.respond = call => {
    assert.equal(call.method, "GET");
    assert.ok([title, title.split(":").slice(1).join(":").trim()].includes(call.parsed.searchParams.get("query")));
    return noTitleCandidate(call);
  };
  await h.plugin.start();
  assert.equal(display(h, item), "-");
  await h.plugin.updateItems([item]);
  assert.equal(display(h, item), "-", "four-edit matching still requires a returned candidate");
  assert.equal(h.calls.alerts.length, 1);
  assert.ok(h.calls.alerts[0].message.includes("returned no matching paper"));
  const missingTime = h.plugin.cached(item).updatedAt;
  h.respond = call => {
    assert.equal(call.method, "GET");
    const query = call.parsed.searchParams.get("query");
    if (call.parsed.pathname === "/graph/v1/paper/search/match") {
      assert.equal(query, title);
      return response(404, {});
    }
    if (query === title) return response(200, { total: 0, offset: 0 });
    assert.equal(query, "Designing unified data and training pipeline for effective agent learning");
    assert.equal(call.parsed.pathname, "/graph/v1/paper/search");
    assert.equal(call.parsed.searchParams.get("limit"), "100");
    assert.equal(call.parsed.searchParams.get("fields"), "title,year,authors,citationCount");
    return response(200, { total: 2, offset: 0, data: [
      { ...found, paperId: paperID(88), title: "Unrelated search result" }, found
    ] });
  };
  await h.plugin.updateItems([item]);
  assert.equal(display(h, item), "58");
  assert.equal(h.calls.http.length, 6);
  assert.equal(h.calls.alerts.length, 1, "a successful four-edit match adds no error");
  const saved = h.plugin.cached(item);
  assert.equal(saved.title, match.normalizeTitle(title));
  assert.deepEqual(saved.identifiers, []);
  assert.equal(saved.paperId, undefined);
  assert.equal(saved.status, undefined);
  assert.notEqual(saved.updatedAt, missingTime);
  assert.equal(item.fields.title, title);
  await h.plugin.stop();
});

test("empty title-match results use one paced authenticated relevance page and share it across duplicate titles", async () => {
  const title = "One-two three–four five—six seven";
  const first = makeItem("FALLONE", { fields: { title, DOI: "" } });
  const second = makeItem("FALLTWO", { fields: { title, DOI: "" } });
  const h = makeHarness({ prefs: new Map([[apiKeyPref, "  fake-fallback-key  "]]) });
  const candidates = Array.from({ length: 99 }, (_, index) => ({
    ...resultFor(first, index, paperID(index + 2)), title: "Unrelated result " + index
  }));
  candidates.push(resultFor(first, 0));
  h.respond = call => {
    assert.equal(call.options.headers["x-api-key"], "fake-fallback-key");
    assert.ok(!call.url.includes("fake-fallback-key"));
    assert.equal(call.body, undefined);
    if (call.parsed.pathname === "/graph/v1/paper/search/match") {
      assert.equal(call.parsed.searchParams.get("query"), title);
      return response(200, { data: [] });
    }
    assert.equal(call.parsed.pathname, "/graph/v1/paper/search");
    assert.equal(call.parsed.searchParams.get("query"), "One two three four five six seven");
    assert.equal(call.parsed.searchParams.get("limit"), "100");
    assert.equal(call.parsed.searchParams.get("fields"), "title,year,authors,citationCount");
    assert.equal(call.parsed.searchParams.get("offset"), null);
    return response(200, { total: 2854, offset: 0, next: 100, data: candidates });
  };
  await h.plugin.start();
  await h.plugin.updateItems([first, second]);
  assert.equal(h.calls.http.length, 2, "only one bounded relevance page is fetched and duplicate titles share the result");
  assert.ok(h.calls.http[1].time - h.calls.http[0].time >= 1100);
  assert.equal(display(h, first), "0");
  assert.equal(display(h, second), "0");
  assert.equal(h.calls.alerts.length, 0);
  for (const item of [first, second]) {
    assert.equal(h.plugin.cached(item).paperId, undefined);
    assert.equal(h.plugin.cached(item).title, match.normalizeTitle(title));
  }
  await h.plugin.stop();
});

test("subtitle refinement is bounded to a nonempty suffix after the first colon and only follows empty full-title results", async () => {
  for (const { title, subtitle, fullCandidate } of [
    { title: "A title without any colon" },
    { title: "A title with an empty suffix:" },
    { title: "A title with an empty suffix：" },
    { title: "Prefix: A subtitle with useful words", subtitle: "A subtitle with useful words" },
    { title: "Prefix：A subtitle: with an internal colon", subtitle: "A subtitle: with an internal colon" },
    { title: "Prefix: A subtitle with useful words", fullCandidate: true }
  ]) {
    const item = makeItem("SUBBOUND", { fields: { title, DOI: "" } });
    const h = makeHarness();
    h.respond = call => {
      if (call.parsed.pathname === "/graph/v1/paper/search/match") return response(404, {});
      const data = fullCandidate ? [{ ...resultFor(item), title: "Unrelated candidate" }] : [];
      return response(200, { total: data.length, offset: 0, data });
    };
    await h.plugin.start();
    await h.plugin.updateItems([item]);
    const expected = [title, title, ...(subtitle ? [subtitle] : [])];
    assert.deepEqual(h.calls.http.map(call => call.parsed.searchParams.get("query")), expected);
    assert.equal(display(h, item), "-");
    assert.equal(h.calls.alerts.length, 1);
    await h.plugin.stop();
  }
});

test("subtitle queries retrieve candidates but verification always uses the full local title", async () => {
  const title = "Two Brands：one two three four five six";
  const subtitle = "one two three four five six";
  const first = makeItem("SUBFULL", { fields: { title, DOI: "" } });
  const duplicate = makeItem("SUBDUP", { fields: { title, DOI: "" } });
  const h = makeHarness();
  let candidate = { ...resultFor(first, 99), title: subtitle };
  h.respond = call => {
    if (call.parsed.pathname === "/graph/v1/paper/search/match") return response(404, {});
    const query = call.parsed.searchParams.get("query");
    if (query === title) return response(200, { total: 0, offset: 0, data: [] });
    assert.equal(query, subtitle);
    return response(200, { total: 1, offset: 0, data: [candidate] });
  };
  await h.plugin.start();
  await h.plugin.updateItems([first, duplicate]);
  assert.equal(h.calls.http.length, 3, "duplicate local titles share all three query stages");
  assert.equal(display(h, first), "-", "a subtitle-exact candidate still differs too much from the original local title");
  assert.equal(display(h, duplicate), "-");
  candidate = resultFor(first, 0);
  await h.plugin.updateItems([first]);
  assert.equal(h.calls.http.length, 6);
  assert.equal(display(h, first), "0");
  assert.equal(h.plugin.cached(first).title, match.normalizeTitle(title));
  assert.equal(h.plugin.cached(first).paperId, undefined);
  for (let i = 1; i < h.calls.http.length; i++) {
    assert.ok(h.calls.http[i].time - h.calls.http[i - 1].time >= 1100);
  }
  await h.plugin.stop();
});

test("failed relevance lookups never convert old counts or times to a no-match result", async () => {
  const cases = [
    { status: 404, value: {}, attempts: 1 },
    { status: 429, value: {}, attempts: 5 },
    { status: 401, value: {}, attempts: 1 },
    { status: 403, value: {}, attempts: 1 },
    { status: 503, value: {}, attempts: 3 },
    { status: 200, value: null, attempts: 1 },
    { status: 200, value: {}, attempts: 1 },
    { status: 200, value: { total: "0", offset: 0 }, attempts: 1 },
    { status: 200, value: { total: 0, offset: 0, data: null }, attempts: 1 },
    { status: 200, value: { data: {} }, attempts: 1 },
    { status: 200, value: { data: [null] }, attempts: 1 }
  ];
  for (const subtitleStage of [false, true]) for (const { status, value, attempts } of cases) {
    const item = makeItem("FAILFALL", { fields: { DOI: "", ...(subtitleStage ? { title: "Prefix: Attention Is All You Need" } : {}) } });
    const initial = seed(item, 43);
    const h = makeHarness({ initialNote: initial });
    h.respond = call => {
      if (call.parsed.pathname === "/graph/v1/paper/search/match") return response(404, {});
      if (subtitleStage && call.parsed.searchParams.get("query") === item.fields.title) {
        return response(200, { total: 0, offset: 0, data: [] });
      }
      return response(status, value);
    };
    await h.plugin.start();
    await h.plugin.updateItems([item]);
    assert.equal(h.calls.http.length, 1 + Number(subtitleStage) + attempts, String(status));
    assert.equal(h.calls.write.length, 0, String(status));
    assert.equal(display(h, item), "43", String(status));
    assert.deepEqual(h.plugin.cached(item), initial.items["1:FAILFALL"]);
    assert.equal(h.calls.alerts.length, 1);
    assert.ok(!h.calls.alerts[0].message.includes("returned no matching paper"));
    if (status !== 200) assert.ok(h.calls.alerts[0].message.includes(String(status)));
    await h.plugin.stop();
  }
});

test("rejected relevance queries skip the item and continue without overwriting its saved result", async () => {
  for (const subtitleStage of [false, true]) for (const status of [400, 414, 422]) {
    const first = makeItem("RELFALL", { fields: { title: subtitleStage ? "Prefix: Rejected fallback title" : "Rejected fallback title", DOI: "" } });
    const second = makeItem("NEXTFALL", { fields: { title: "Next successful title", DOI: "" } });
    const initial = seed(first, 33);
    const h = makeHarness({ initialNote: initial });
    h.respond = call => {
      if (call.parsed.searchParams.get("query") === second.fields.title) {
        assert.equal(call.parsed.pathname, "/graph/v1/paper/search/match");
        return response(200, { data: [resultFor(second, 19, paperID(2))] });
      }
      if (call.parsed.pathname === "/graph/v1/paper/search/match") return response(404, {});
      if (subtitleStage && call.parsed.searchParams.get("query") === first.fields.title) {
        return response(200, { total: 0, offset: 0, data: [] });
      }
      return response(status, { error: "Rejected query" });
    };
    await h.plugin.start();
    await h.plugin.updateItems([first, second]);
    assert.equal(h.calls.http.length, 3 + Number(subtitleStage));
    assert.equal(display(h, first), "33");
    assert.deepEqual(h.plugin.cached(first), initial.items["1:RELFALL"]);
    assert.equal(display(h, second), "19");
    assert.equal(h.calls.alerts.length, 1);
    assert.ok(h.calls.alerts[0].message.includes(first.fields.title + ":\n"));
    assert.ok(h.calls.alerts[0].message.includes(String(status)));
    await h.plugin.stop();
  }
});

test("relevance candidates keep exact priority and never resolve conflicting fuzzy records by rank", async () => {
  const title = "one two three four five six seven eight nine ten eleven twelve thirteen";
  const item = makeItem("RELAMBIG", { fields: { title, DOI: "" } });
  const initial = seed(item, 17);
  const fuzzy = { ...resultFor(item, 7, paperID(2)), title: title.replace("one two three four", "a b c d") };
  const other = { ...resultFor(item, 8, paperID(3)), title: title.replace("one two three", "a b c") };
  const h = makeHarness({ initialNote: initial });
  let candidates = [fuzzy, other];
  h.respond = call => call.parsed.pathname === "/graph/v1/paper/search/match"
    ? response(404, {}) : response(200, { total: candidates.length, offset: 0, data: candidates });
  await h.plugin.start();
  await h.plugin.updateItems([item]);
  assert.equal(h.calls.http.length, 2);
  assert.equal(h.calls.write.length, 0);
  assert.deepEqual(h.plugin.cached(item), initial.items["1:RELAMBIG"]);
  assert.ok(h.calls.alerts[0].message.includes("Could not uniquely verify"));
  candidates = [fuzzy, other, resultFor(item, 0, paperID(4))];
  await h.plugin.updateItems([item]);
  assert.equal(h.calls.http.length, 4);
  assert.equal(display(h, item), "0");
  assert.equal(h.plugin.cached(item).paperId, undefined);
  assert.equal(h.calls.alerts.length, 1);
  await h.plugin.stop();
});

test("nonempty title-match responses are verified without a relevance fallback", async () => {
  const item = makeItem("PRIMARY", { fields: { DOI: "" } });
  for (const candidates of [
    [resultFor(item, 5)],
    [{ ...resultFor(item), title: "Entirely unrelated paper" }],
    [resultFor(item, 5), resultFor(item, 5, paperID(2))],
    [{ ...resultFor(item), citationCount: null }],
    [null]
  ]) {
    const h = makeHarness();
    h.respond = call => {
      assert.equal(call.parsed.pathname, "/graph/v1/paper/search/match");
      return response(200, { data: candidates });
    };
    await h.plugin.start();
    await h.plugin.updateItems([item]);
    assert.equal(h.calls.http.length, 1);
    await h.plugin.stop();
  }
});

test("relevance no-match diagnostics preview only three distinct titles", async () => {
  const item = makeItem("PREVIEW", { fields: { DOI: "" } });
  const candidates = Array.from({ length: 100 }, (_, index) => ({
    ...resultFor(item, index, paperID(index + 1)), title: "Unrelated fallback candidate " + index
  }));
  const h = makeHarness();
  h.respond = call => call.parsed.pathname === "/graph/v1/paper/search/match"
    ? response(404, {}) : response(200, { total: 500, offset: 0, next: 100, data: candidates });
  await h.plugin.start();
  await h.plugin.updateItems([item]);
  assert.equal(display(h, item), "-");
  const message = h.calls.alerts[0].message;
  assert.ok(message.includes('"Unrelated fallback candidate 0"'));
  assert.ok(message.includes('"Unrelated fallback candidate 2"'));
  assert.ok(!message.includes('"Unrelated fallback candidate 3"'));
  assert.ok(message.includes("97 more titles"));
  await h.plugin.stop();
});

test("only local titles with thirteen words receive the four-edit lookup allowance", async () => {
  const twelve = "one two three four five six seven eight nine ten eleven twelve";
  const thirteen = twelve + " thirteen";
  const fourChanges = title => title.replace("one two three four", "alpha beta gamma delta");
  const fiveChanges = title => title.replace("one two three four five", "alpha beta gamma delta epsilon");
  for (const [title, remoteTitle, accepted] of [
    [twelve, fourChanges(twelve), false],
    [thirteen, fourChanges(thirteen), true],
    [thirteen, fiveChanges(thirteen), false],
    [twelve, twelve + " alpha beta gamma delta", false]
  ]) {
    const item = makeItem("FOUREDIT", { fields: { title, DOI: "" } });
    const h = makeHarness();
    h.respond = () => response(200, { data: [{ ...resultFor(item, 7), title: remoteTitle }] });
    await h.plugin.start();
    await h.plugin.updateItems([item]);
    assert.equal(display(h, item), accepted ? "7" : "-", title + " / " + remoteTitle);
    assert.equal(h.calls.http.length, 1);
    assert.equal(h.calls.alerts.length, accepted ? 0 : 1);
    assert.equal(h.plugin.cached(item).paperId, undefined);
    assert.equal(h.plugin.cached(item).status, accepted ? undefined : "no-match");
    await h.plugin.stop();
  }
});

test("ambiguous four-edit results preserve old data while an exact candidate takes priority", async () => {
  const title = "one two three four five six seven eight nine ten eleven twelve thirteen";
  const item = makeItem("FOURPREF", { fields: { title, DOI: "" } });
  const h = makeHarness({ initialNote: seed(item, 17) });
  const first = { ...resultFor(item, 30), title: title.replace("one two three four", "alpha beta gamma delta") };
  const second = { ...resultFor(item, 31, paperID(2)), title: title.replace("ten eleven twelve thirteen", "alpha beta gamma delta") };
  h.respond = () => response(200, { data: [first, second] });
  await h.plugin.start();
  const before = h.notes.get(noteStorePath);
  await h.plugin.updateItems([item]);
  assert.equal(display(h, item), "17");
  assert.equal(h.notes.get(noteStorePath), before);
  assert.equal(h.calls.write.length, 0);
  assert.equal(h.calls.alerts.length, 1);
  assert.ok(h.calls.alerts[0].message.includes("Could not uniquely verify"));
  h.respond = () => response(200, { data: [first, resultFor(item, 90, paperID(3)), second] });
  await h.plugin.updateItems([item]);
  assert.equal(display(h, item), "90");
  assert.equal(h.calls.alerts.length, 1);
  assert.equal(h.calls.write.length, 1);
  assert.equal(h.plugin.cached(item).paperId, undefined);
  await h.plugin.stop();
});

test("Trial and error's ten-word title replaces a dash after an unrecognized DOI falls back to its one-word variant", async () => {
  const title = "Trial and error: Exploration-based trajectory optimization of LLM agents";
  const doi = "10.18653/v1/2024.acl-long.409";
  const item = makeItem("VPHHNQ6M", { fields: { title, DOI: doi, date: "2024" } });
  const initial = { version: 1, source: "semantic-scholar", items: { "1:VPHHNQ6M": {
    title: match.normalizeTitle(title), identifiers: ["DOI:" + doi], status: "no-match",
    updatedAt: "2026-01-01T00:00:00.000Z"
  } } };
  const found = { ...resultFor(item, 229), title: title.replace(" of ", " for ") };
  const h = makeHarness({ initialNote: initial });
  h.respond = call => {
    if (call.method === "POST") {
      assert.deepEqual(call.body.ids, ["DOI:" + doi]);
      return response(400, { error: "No valid paper ids given" });
    }
    assert.equal(call.parsed.pathname, "/graph/v1/paper/search/match");
    assert.equal(call.parsed.searchParams.get("query"), title);
    return response(200, { data: [found] });
  };
  await h.plugin.start();
  assert.equal(display(h, item), "-");
  await h.plugin.updateItems([item]);
  assert.equal(display(h, item), "229");
  assert.equal(h.calls.http.length, 2);
  assert.equal(h.calls.alerts.length, 0);
  const saved = h.plugin.cached(item);
  assert.equal(saved.title, initial.items["1:VPHHNQ6M"].title);
  assert.deepEqual(saved.identifiers, ["DOI:" + doi]);
  assert.equal(saved.paperId, undefined);
  assert.equal(saved.status, undefined);
  assert.notEqual(saved.updatedAt, initial.items["1:VPHHNQ6M"].updatedAt);
  assert.equal(item.fields.title, title);
  await h.plugin.stop();
});

test("a long one-word match replaces a dash with zero while preserving the local signature and identifiers", async () => {
  const title = "Benchmarking knowledge boundary for large language models: a different perspective on model evaluation";
  const item = makeItem("LONGZERO", { fields: { title, DOI: "10.1000/local", date: "2024" } });
  const initial = { version: 1, source: "semantic-scholar", items: { "1:LONGZERO": {
    title: match.normalizeTitle(title), identifiers: ["DOI:10.1000/local"], status: "no-match",
    updatedAt: "2026-01-01T00:00:00.000Z"
  } } };
  const found = { ...resultFor(item, 0, paperID(9)), title: title.replace("models", "model"),
    year: 1900, authors: [{ name: "Different Author" }] };
  const h = makeHarness({ initialNote: initial });
  h.respond = call => call.method === "POST" ? response(200, [null]) : response(200, { data: [found] });
  await h.plugin.start();
  assert.equal(display(h, item), "-");
  await h.plugin.updateItems([item]);
  assert.equal(display(h, item), "0");
  assert.equal(h.calls.alerts.length, 0);
  const saved = JSON.parse(h.notes.get(noteStorePath)).items["1:LONGZERO"];
  assert.equal(saved.title, initial.items["1:LONGZERO"].title);
  assert.notEqual(saved.title, match.normalizeTitle(found.title));
  assert.deepEqual(saved.identifiers, ["DOI:10.1000/local"]);
  assert.equal(saved.paperId, undefined);
  assert.equal(saved.status, undefined);
  assert.equal(item.fields.title, title);
  await h.plugin.stop();
  const restarted = makeHarness({ notes: h.notes });
  await restarted.plugin.start();
  assert.equal(display(restarted, item), "0");
  restarted.respond = call => {
    assert.equal(call.method, "POST");
    assert.deepEqual(call.body.ids, ["DOI:10.1000/local"]);
    return response(200, [{ ...found, citationCount: 1 }]);
  };
  await restarted.plugin.updateItems([item]);
  assert.equal(display(restarted, item), "1");
  assert.equal(restarted.calls.http.length, 1);
  await restarted.plugin.stop();
});

test("long approximate matches with invalid counts or ambiguous records remain failures rather than dashes", async () => {
  const title = "one two three four five six seven eight nine ten eleven";
  const cases = [
    { candidates: r => [{ ...r, citationCount: undefined }], message: "no valid citation count" },
    { candidates: r => [r, { ...r, title: title.replace("six", "different"), paperId: paperID(2) }], message: "Could not uniquely verify" },
    { candidates: r => [r, { ...r, citationCount: r.citationCount + 1 }], message: "Could not uniquely verify" }
  ];
  for (const { candidates, message } of cases) {
    const item = makeItem("FUZZYERR", { fields: { title, DOI: "" } });
    const h = makeHarness();
    const found = { ...resultFor(item, 8), title: title.replace("five", "other") };
    h.respond = () => response(200, { data: candidates(found) });
    await h.plugin.start();
    await h.plugin.updateItems([item]);
    assert.equal(display(h, item), "");
    assert.equal(h.calls.write.length, 0);
    assert.equal(h.plugin.records["1:FUZZYERR"], undefined);
    assert.equal(h.calls.alerts.length, 1);
    assert.ok(h.calls.alerts[0].message.includes(message), h.calls.alerts[0].message);
    assert.ok(!h.calls.alerts[0].message.includes("No title match"));
    await h.plugin.stop();
  }
});

test("title API and network failures never create a dash for new or previously counted items", async () => {
  for (const previousCount of [undefined, 17]) {
    for (const failure of [400, 401, 403, 414, 422, 429, 500, "network", "malformed"]) {
      const item = makeItem("ERROR", { fields: { DOI: "" } });
      const h = makeHarness({ initialNote: previousCount === undefined ? undefined : seed(item, previousCount) });
      h.respond = call => {
        assert.equal(call.method, "GET", "old SS IDs must not be tried before a fresh title search");
        assert.equal(call.parsed.searchParams.get("query"), item.fields.title);
        if (failure === "network") throw new Error("Network unavailable");
        return failure === "malformed" ? response(200, { data: {} }) : response(failure, {});
      };
      await h.plugin.start();
      const old = h.notes.get(noteStorePath);
      await h.plugin.updateItems([item]);
      assert.equal(display(h, item), previousCount === undefined ? "" : String(previousCount), String(failure));
      assert.equal(h.calls.write.length, 0);
      assert.equal(h.notes.get(noteStorePath), old);
      if (previousCount !== undefined) {
        assert.deepEqual(h.plugin.cached(item), seed(item, previousCount).items["1:ERROR"],
          "failed fresh searches must keep the prior count and update time");
      }
      assert.equal(h.calls.alerts.length, 1);
      await h.plugin.stop();
    }
  }
});

test("changed identities invalidate no-match markers without changing stored paper metadata", async () => {
  for (const fields of [{ title: "A Changed Title" }, { DOI: "10.1000/changed" }]) {
    const item = makeItem("CHANGED", { fields: { DOI: "" } });
    const h = makeHarness();
    h.respond = () => response(200, { data: [] });
    await h.plugin.start();
    await h.plugin.updateItems([item]);
    assert.equal(display(h, item), "-");
    const marker = { ...h.plugin.records["1:CHANGED"] };
    Object.assign(item.fields, fields);
    assert.equal(display(h, item), "");
    assert.deepEqual(h.plugin.records["1:CHANGED"], marker);
    await h.plugin.stop();
  }
});

test("failed no-match writes and edits during lookup cannot replace existing values", async () => {
  const item = makeItem("WRITEFAIL", { fields: { DOI: "" } });
  const h = makeHarness({ initialNote: seed(item, 67), writeError: new Error("Disk full") });
  h.respond = call => call.method === "POST" ? response(200, [null]) : response(200, { data: [] });
  await h.plugin.start();
  const before = h.notes.get(noteStorePath);
  await h.plugin.updateItems([item]);
  assert.equal(display(h, item), "67");
  assert.equal(h.plugin.records["1:WRITEFAIL"].status, undefined);
  assert.equal(h.notes.get(noteStorePath), before);
  assert.equal(h.calls.alerts.length, 1);
  await h.plugin.stop();

  const changed = makeItem("LATE", { fields: { DOI: "" } });
  const late = makeHarness();
  const gate = deferred();
  late.respond = () => gate.promise;
  await late.plugin.start();
  const update = late.plugin.updateItems([changed]);
  await tick();
  changed.fields.title = "A different paper";
  gate.resolve(response(200, { data: [] }));
  await update;
  assert.equal(display(late, changed), "");
  assert.equal(late.calls.write.length, 0);
  await late.plugin.stop();
});

test("changed title or native DOI invalidates display and refresh resolves the current native identifier", async () => {
  for (const changes of [{ title: "A Different Paper" }, { DOI: "10.1000/changed" }]) {
    const oldItem = makeItem();
    const item = makeItem("ITEM1", { fields: changes });
    const h = makeHarness({ initialNote: seed(oldItem, 67) });
    h.respond = call => {
      assert.notEqual(call.body.ids[0], paperID(1));
      return response(200, [resultFor(item, 10, paperID(2))]);
    };
    await h.plugin.start();
    assert.equal(display(h, item), "");
    await h.plugin.updateItems([item]);
    assert.equal(display(h, item), "10");
    await h.plugin.stop();
  }
});

test("shuffled batch rows cannot assign one paper's count to another paper", async () => {
  const h = makeHarness();
  const first = makeItem("FIRST", { fields: { title: "First", DOI: "10.1000/first" } });
  const second = makeItem("SECOND", { fields: { title: "Second", DOI: "10.1000/second" } });
  h.respond = call => call.method === "POST"
    ? response(200, [resultFor(second, 22, paperID(2)), resultFor(first, 11)])
    : noTitleCandidate(call);
  await h.plugin.start();
  await h.plugin.updateItems([first, second]);
  const a = display(h, first), b = display(h, second);
  assert.ok(a === "-" || Number(a) === 11);
  assert.ok(b === "-" || Number(b) === 22);
  await h.plugin.stop();
});

test("persistent 429 retries a bounded number of times then stops the entire selection", async () => {
  const item = makeItem();
  const h = makeHarness({ initialNote: seed(item, 45) });
  const second = makeItem("SECOND", { fields: { DOI: "", title: "Should not be queried" } });
  h.respond = () => response(429, { error: "Too many requests" });
  await h.plugin.start();
  const old = h.notes.get(noteStorePath);
  await h.plugin.updateItems([item, second]);
  const first = h.calls.http[0].time;
  assert.deepEqual(h.calls.http.map(call => call.time - first), [0, 4000, 12000, 28000, 52000]);
  assert.ok(h.calls.http.every(call => call.method === "POST"));
  assert.equal(h.notes.get(noteStorePath), old);
  assert.equal(display(h, item), "45");
  assert.equal(h.calls.alerts.length, 1);
  assert.equal(h.plugin.busy, false);
  assert.equal(h.plugin.pending.size, 0);
  h.respond = () => response(200, [resultFor(item, 46)]);
  await h.plugin.updateItems([item]);
  assert.ok(h.calls.http[5].time - h.calls.http[4].time >= 24000, "another click must respect the cooldown");
  assert.equal(display(h, item), "46");
  await h.plugin.stop();
});

test("the last 429 retry can recover the original request within one minute", async () => {
  const h = makeHarness(), item = makeItem();
  h.respond = (call, index) => {
    h.clock += 1000;
    return index < 4 ? response(429, {}) : response(200, [resultFor(item, 87)]);
  };
  await h.plugin.start();
  const start = h.clock;
  await h.plugin.updateItems([item]);
  assert.equal(h.calls.http.length, 5);
  assert.ok(h.calls.http.every(call => call.url === h.calls.http[0].url));
  assert.ok(h.clock - start <= 60000);
  assert.equal(display(h, item), "87");
  assert.equal(h.calls.write.length, 1);
  assert.equal(h.calls.alerts.length, 0);
  await h.plugin.stop();
});

test("Retry-After controls retries, and a long server wait stops without sending sooner", async () => {
  const item = makeItem();
  const h = makeHarness();
  h.respond = (call, index) => index === 0
    ? response(429, {}, "12") : response(200, [resultFor(item, 9)]);
  await h.plugin.start();
  await h.plugin.updateItems([item]);
  assert.equal(h.calls.http.length, 2);
  assert.ok(h.calls.http[1].time - h.calls.http[0].time >= 12000);
  assert.equal(display(h, item), "9");
  await h.plugin.stop();

  const long = makeHarness();
  long.respond = () => response(429, {}, "120");
  await long.plugin.start();
  const start = long.clock;
  await long.plugin.updateItems([item]);
  assert.equal(long.calls.http.length, 1);
  assert.equal(long.calls.write.length, 0);
  assert.equal(long.calls.alerts.length, 1);
  await long.plugin.updateItems([item]);
  assert.equal(long.calls.http.length, 1, "another click cannot bypass Retry-After");
  assert.equal(long.clock, start, "do not wait for an unattainable deadline");
  long.clock += 120000;
  long.respond = () => response(200, [resultFor(item, 10)]);
  await long.plugin.updateItems([item]);
  assert.equal(display(long, item), "10");
  await long.plugin.stop();
});

test("an HTTP-date cooldown and a slow response leave only the remaining time for the retry", async () => {
  const h = makeHarness(), item = makeItem();
  await h.plugin.start();
  const start = h.clock;
  h.respond = (call, index) => {
    if (!index) {
      h.clock += 9000;
      return response(429, {}, new Date(start + 55000).toUTCString());
    }
    h.clock += call.options.timeout;
    throw new Error("timed out");
  };
  await h.plugin.updateItems([item]);
  assert.equal(h.calls.http.length, 2);
  const retry = h.calls.http[1];
  assert.ok(retry.time >= start + 55000);
  assert.ok(retry.options.timeout > 0 && retry.options.timeout <= 5000);
  assert.ok(h.clock - start <= 60000);
  assert.equal(h.calls.alerts.length, 1);
  assert.equal(h.calls.write.length, 0);
  await h.plugin.stop();
});

test("a timer waking after the deadline cannot send a late retry", async () => {
  const h = makeHarness();
  h.plugin.delay = async () => { h.clock += 61000; };
  h.respond = () => response(429, {});
  await h.plugin.start();
  await h.plugin.updateItems([makeItem()]);
  assert.equal(h.calls.http.length, 1);
  assert.equal(h.calls.alerts.length, 1);
  await h.plugin.stop();
});

test("a late response after mixed transient failures cannot overwrite a saved count", async () => {
  const item = makeItem(), h = makeHarness({ initialNote: seed(item, 7) });
  await h.plugin.start();
  const saved = h.notes.get(noteStorePath);
  h.respond = (call, index) => {
    if (index === 0) return response(503, {}, "20");
    if (index === 1) return response(429, {}, "35");
    h.clock += 5001;
    return response(200, [resultFor(item, 15)]);
  };
  await h.plugin.updateItems([item]);
  assert.deepEqual(h.calls.http.map(call => call.options.timeout), [30000, 30000, 5000]);
  assert.equal(h.notes.get(noteStorePath), saved);
  assert.equal(h.calls.alerts.length, 1);
  await h.plugin.stop();
});

test("a new import waits for a manual lookup's cooldown and receives a fresh retry budget", async () => {
  const h = controlAutoTimers(makeHarness());
  const item = h.addItem(makeItem("NEW"));
  await h.plugin.start();
  h.respond = () => response(429, {});
  await h.plugin.updateItems([makeItem("OLD")]);
  const last = h.clock;
  h.respond = () => response(200, [resultFor(item, 17)]);
  await h.notify("add", [item.id]);
  await h.fireAutoTimer();
  assert.equal(h.calls.http.at(-1).time - last, 24000);
  assert.equal(display(h, item), "17");
  assert.equal(h.calls.alerts.length, 1);
  await h.plugin.stop();
});

test("batch and title retries share one budget including time spent on successful retries", async () => {
  const h = makeHarness(), first = makeItem();
  const second = makeItem("TITLE", { fields: { DOI: "", title: "Another research paper" } });
  h.respond = (call, index) => {
    if (index === 0) return response(429, {}, "40");
    if (index === 1) {
      h.clock += 8000;
      return response(200, [resultFor(first, 36)]);
    }
    return response(429, {}, "14");
  };
  await h.plugin.start();
  const start = h.clock;
  await h.plugin.updateItems([first, second]);
  assert.deepEqual(h.calls.http.map(call => call.method), ["POST", "POST", "GET"]);
  assert.ok(h.clock - start <= 60000);
  assert.equal(display(h, first), "36");
  assert.equal(display(h, second), "");
  assert.equal(h.calls.alerts.length, 1);
  await h.plugin.stop();
});

test("ordinary title lookups can take more than a minute without consuming the retry budget", async () => {
  const h = makeHarness();
  const items = Array.from({ length: 5 }, (_, i) =>
    makeItem("SLOW" + i, { fields: { DOI: "", title: "Paper number " + i } }));
  h.respond = (call, index) => {
    if (index === 4) return response(429, {});
    h.clock += 16000;
    return response(200, { data: [resultFor(items[Math.min(index, 4)], 18)] });
  };
  await h.plugin.start();
  await h.plugin.updateItems(items);
  assert.equal(h.calls.http.length, 6);
  assert.ok(items.every(item => display(h, item) === "18"));
  assert.equal(h.calls.alerts.length, 0);
  await h.plugin.stop();
});

test("unrelated batch rejection, authorization failure and malformed responses stop without making up results", async () => {
  for (const reply of [response(400, { error: "Invalid fields" }), response(400, {}),
    response(401, {}), response(403, {}), response(200, {}), response(200, [])]) {
    const h = makeHarness();
    const item = makeItem();
    h.respond = () => reply;
    await h.plugin.start();
    await h.plugin.updateItems([item, makeItem("TITLE", { fields: { DOI: "" } })]);
    assert.equal(h.calls.http.length, 1);
    assert.equal(h.calls.write.length, 0);
    assert.equal(h.calls.alerts.length, 1);
    await h.plugin.stop();
  }
});

test("an invalid citation note blocks requests and is never overwritten", async () => {
  for (const initialNote of [
    { version: 99, source: "semantic-scholar", items: {} },
    { version: 1, source: "google-scholar", items: {} },
    { version: 1, source: "semantic-scholar", items: [] }
  ]) {
    const h = makeHarness({ initialNote });
    await h.plugin.start();
    const before = h.notes.get(noteStorePath);
    await h.plugin.updateItems([makeItem()]);
    assert.equal(h.calls.http.length, 0);
    assert.equal(h.calls.write.length, 0);
    assert.equal(h.notes.get(noteStorePath), before);
    assert.equal(h.calls.alerts.length, 1);
    await h.plugin.stop();
  }
});

test("a note write failure preserves both memory and saved note data and stops subsequent title work", async () => {
  const item = makeItem();
  const h = makeHarness({ initialNote: seed(item, 67), writeError: new Error("Disk full") });
  h.respond = () => response(200, [resultFor(item, 99)]);
  await h.plugin.start();
  const before = h.notes.get(noteStorePath);
  await h.plugin.updateItems([item, makeItem("TITLE", { fields: { DOI: "" } })]);
  assert.equal(h.calls.http.length, 1);
  assert.equal(h.notes.get(noteStorePath), before);
  assert.equal(display(h, item), "67");
  assert.equal(h.calls.alerts.length, 1);
  await h.plugin.stop();
});

test("repeated clicks cannot overlap, and stopping an in-flight request prevents a late write", async () => {
  const h = makeHarness();
  const item = makeItem();
  const gate = deferred();
  h.respond = () => gate.promise;
  await h.plugin.start();
  const update = h.plugin.updateItems([item]);
  await tick();
  assert.equal(h.plugin.busy, true);
  assert.equal(menuEnabled(h, [item]), false);
  await h.plugin.updateItems([item]);
  assert.equal(h.calls.http.length, 1);
  const stopping = h.plugin.stop();
  gate.resolve(response(200, [resultFor(item, 100)]));
  await Promise.all([update, stopping]);
  assert.equal(h.calls.cancelled, 1);
  assert.equal(h.calls.write.length, 0);
  assert.equal(h.calls.alerts.length, 0);
  assert.equal(h.plugin.pending.size, 0);
  assert.deepEqual(h.calls.unregisterMenus, ["test-menu"]);
  assert.deepEqual(new Set(h.calls.unregisterColumns), new Set(["test-column", "test-updated-column"]));
  assert.equal(h.calls.unregisterColumns.length, 2);
});

test("shutdown waits for a note write already started and starts no further requests", async () => {
  const h = makeHarness();
  const first = makeItem();
  const next = makeItem("NEXT", { fields: { DOI: "" } });
  const gate = deferred();
  h.beforeWrite = () => gate.promise;
  h.respond = () => response(200, [resultFor(first, 14)]);
  await h.plugin.start();
  const update = h.plugin.updateItems([first, next]);
  await tick();
  assert.equal(h.calls.write.length, 1);
  let didStop = false;
  const stopping = h.plugin.stop().then(() => { didStop = true; });
  await tick();
  assert.equal(didStop, false);
  gate.resolve();
  await Promise.all([update, stopping]);
  assert.equal(didStop, true);
  assert.equal(h.calls.http.length, 1);
  assert.equal(JSON.parse(h.notes.get(noteStorePath)).items["1:ITEM1"].count, 14);
});

test("column sorts counts numerically and renders zero distinctly from unknown", async () => {
  const h = makeHarness();
  await h.plugin.start();
  const values = [0, 2, 10, 100, 999999, Number.MAX_SAFE_INTEGER].map((count, index) => {
    const item = makeItem("N" + index);
    h.plugin.records[h.plugin.key(item)] = seed(item, count).items["1:N" + index];
    const data = h.column.dataProvider(item);
    const cell = h.column.renderCell(index, data, { className: "ss-class" }, false, { createElement: () => ({}) });
    assert.equal(cell.textContent, String(count));
    return data;
  });
  assert.deepEqual([...values].reverse().sort(), values);
  assert.equal(display(h, makeItem("UNKNOWN")), "");
  assert.equal(display(h, makeItem("NOTE", { regular: false })), "");
  assert.equal(menuEnabled(h, []), false);
  assert.equal(menuEnabled(h, [makeItem("NOTE", { regular: false })]), false);
  assert.equal(menuEnabled(h, [makeItem()]), true);
  assert.equal(h.calls.http.length, 0);
  await h.plugin.stop();
});

test("native descending sort places all missing values after zero and preserves cached positions while pending", async () => {
  const h = makeHarness();
  await h.plugin.start();
  const counts = [Number.MAX_SAFE_INTEGER, 100, 20, 2, 0];
  const known = counts.map((count, index) => {
    const item = makeItem("KNOWN" + index);
    h.plugin.records[h.plugin.key(item)] = seed(item, count).items[h.plugin.key(item)];
    return item;
  });
  h.plugin.pending.add(h.plugin.key(known[2]));
  const unknown = makeItem("UNKNOWN");
  const pendingUnknown = makeItem("PENDING_UNKNOWN");
  h.plugin.pending.add(h.plugin.key(pendingUnknown));
  const nonRegular = makeItem("ATTACHMENT", { regular: false });
  const noMatch = makeItem("NO_MATCH");
  h.plugin.records[h.plugin.key(noMatch)] = { ...seed(noMatch, 9999).items[h.plugin.key(noMatch)], status: "no-match" };
  const pendingNoMatch = makeItem("PENDING_NO_MATCH");
  h.plugin.records[h.plugin.key(pendingNoMatch)] = {
    title: match.normalizeTitle(pendingNoMatch.fields.title), identifiers: match.identifiers(pendingNoMatch.fields),
    status: "no-match", updatedAt: "2026-01-01T00:00:00.000Z"
  };
  h.plugin.pending.add(h.plugin.key(pendingNoMatch));
  const changedTitle = makeItem("CHANGED_TITLE");
  const changedDOI = makeItem("CHANGED_DOI");
  for (const item of [changedTitle, changedDOI]) {
    h.plugin.records[h.plugin.key(item)] = seed(item, 9999).items[h.plugin.key(item)];
  }
  changedTitle.fields.title = "A different paper";
  changedDOI.fields.DOI = "10.1000/different";
  const missing = [unknown, pendingUnknown, nonRegular, changedTitle, changedDOI, noMatch, pendingNoMatch];
  assert.equal(display(h, known[0]), String(Number.MAX_SAFE_INTEGER));
  assert.equal(display(h, known[4]), "0");
  assert.equal(display(h, known[2]), "…");
  assert.equal(display(h, pendingUnknown), "…");
  assert.equal(display(h, noMatch), "-");
  assert.equal(display(h, pendingNoMatch), "…");
  for (const item of [unknown, nonRegular, changedTitle, changedDOI]) assert.equal(display(h, item), "");

  for (const locale of ["en-US", "zh-CN", "sv-SE", "de-DE", "tr-TR", "ar"]) {
    for (const numeric of [false, true]) {
      const collation = new Intl.Collator(locale, { numeric, sensitivity: "base" });
      // Reproduce the old bug: a raw blank sorts before a real zero descending.
      assert.ok(nativeColumnCompare("", "0000000000000000", collation, -1) < 0);
      const shuffled = [pendingUnknown, known[4], changedTitle, known[1], unknown,
        known[0], noMatch, nonRegular, known[3], pendingNoMatch, changedDOI, known[2]];
      const sorted = shuffled.sort((a, b) => nativeColumnCompare(
        h.column.dataProvider(a), h.column.dataProvider(b), collation, -1));
      assert.deepEqual(sorted.slice(0, known.length).map(item => item.key), known.map(item => item.key),
        locale + " numeric=" + numeric + ": known values must stay in descending numeric order");
      assert.deepEqual(new Set(sorted.slice(known.length).map(item => item.key)), new Set(missing.map(item => item.key)));
    }
  }
  assert.equal(h.calls.http.length, 0);
  await h.plugin.stop();
});

test("completed batch chunks remain saved if a subsequent chunk is persistently throttled", async () => {
  const h = makeHarness();
  const items = Array.from({ length: 501 }, (_, i) => makeItem("PART" + i, {
    fields: { title: "Paper " + i, DOI: "10.1000/part" + i }
  }));
  const byDOI = new Map(items.map((item, i) => ["DOI:" + item.fields.DOI, resultFor(item, i + 1, paperID(i + 1))]));
  h.respond = call => call.body.ids.length === 500
    ? response(200, call.body.ids.map(id => byDOI.get(id))) : response(429, {});
  await h.plugin.start();
  await h.plugin.updateItems(items);
  assert.equal(h.calls.http.length, 6);
  const saved = JSON.parse(h.notes.get(noteStorePath)).items;
  assert.equal(Object.keys(saved).length, 500);
  assert.equal(saved["1:PART499"].count, 500);
  assert.equal(saved["1:PART500"], undefined);
  assert.equal(h.calls.alerts.length, 1);
  assert.equal(h.plugin.pending.size, 0);
  await h.plugin.stop();
});

test("stopping during a backoff clears the actual timer without retrying", async () => {
  const h = makeHarness();
  h.plugin.delay = SSCitationColumn.prototype.delay.bind(h.plugin);
  const timers = new Set();
  h.plugin.setTimeout = (callback, ms) => {
    const timer = { callback, ms };
    timers.add(timer);
    return timer;
  };
  h.plugin.clearTimeout = timer => { timers.delete(timer); };
  h.respond = () => response(429, {});
  await h.plugin.start();
  const update = h.plugin.updateItems([makeItem()]);
  await tick();
  assert.equal(timers.size, 1);
  await h.plugin.stop();
  await update;
  assert.equal(timers.size, 0);
  assert.equal(h.calls.http.length, 1);
  assert.equal(h.calls.alerts.length, 0);
  assert.equal(h.calls.write.length, 0);
});

test("editing an item's identity while its request is in flight cannot save a stale match", async () => {
  const item = makeItem();
  const oldResult = resultFor(item, 123);
  const h = makeHarness();
  const gate = deferred();
  h.respond = () => gate.promise;
  await h.plugin.start();
  const update = h.plugin.updateItems([item]);
  await tick();
  item.fields.DOI = "10.1000/new-identity";
  gate.resolve(response(200, [oldResult]));
  await update;
  assert.equal(h.calls.http.length, 1);
  assert.equal(h.calls.write.length, 0);
  assert.equal(display(h, item), "");
  assert.equal(h.calls.alerts.length, 1);
  await h.plugin.stop();
});

test("citation submenu keeps batch updating available and linking limited to one selected paper", async () => {
  const h = makeHarness();
  await h.plugin.start();
  const item = makeItem(), second = makeItem("SECOND"), note = makeItem("NOTE", { regular: false });
  assert.equal(h.menu.menus[0].menuType, "submenu");
  const label = {};
  h.menu.menus[0].onShowing({}, { items: [item], menuElem: { setAttribute(k, v) { label[k] = v; } }, setEnabled() {} });
  assert.equal(label.label, "Semantic Scholar Citations");
  assert.deepEqual(submenuState(h, 0, [item, second]), { label: "Update citation count", enabled: true });
  assert.deepEqual(submenuState(h, 1, [item]), { label: "Link with record", enabled: true });
  for (const items of [[], [note], [item, second], [item, note], [item, item]]) {
    assert.equal(submenuState(h, 1, items).enabled, false);
    await h.plugin.linkItems(items);
  }
  assert.equal(h.calls.prompts.length, 0);
  assert.equal(h.calls.http.length, 0);
  h.plugin.busy = true;
  assert.equal(submenuState(h, 0, [item]).enabled, false);
  assert.equal(submenuState(h, 1, [item]).enabled, false);
  h.plugin.busy = false;
  await h.plugin.stop();
  assert.equal(submenuState(h, 1, [item]).enabled, false);
});

function shortcutHarness(platform) {
  const isMac = platform === "macOS", isWin = platform === "Windows";
  const h = makeHarness(), listeners = new Map();
  const win = {
    selected: [], Zotero_Tabs: { selectedType: "library" },
    ZoteroPane: { itemsView: { id: "item-tree-main-default" }, getSelectedItems: () => win.selected },
    document: { activeElement: { id: "item-tree-main-default" } },
    addEventListener(type, fn, capture = false) {
      if (type === "keydown") listeners.set(fn, capture);
    },
    removeEventListener(type, fn, capture = false) {
      if (type === "keydown" && capture === listeners.get(fn)) listeners.delete(fn);
    }
  };
  Object.assign(h.plugin.Zotero, { isMac, isWin, getMainWindows: () => [win] });
  function press(overrides = {}, stopsAtTarget = false) {
    let prevented = false, stopped = false;
    const event = {
      target: win.document.activeElement, currentTarget: win, key: "U",
      metaKey: isMac, ctrlKey: isWin, shiftKey: true, altKey: false, repeat: false,
      defaultPrevented: false,
      preventDefault() { prevented = this.defaultPrevented = true; },
      stopPropagation() { stopped = true; },
      ...overrides
    };
    for (const [fn, capture] of listeners) {
      if (capture || !stopsAtTarget) fn(event);
    }
    assert.equal(prevented, stopped, "only handled keys should stop propagation");
    return prevented;
  }
  return { h, win, listeners, press };
}

for (const [platform, label] of [["macOS", "⇧⌘U"], ["Windows", "Ctrl+Shift+U"]]) {
  test(`${platform} ${label} updates the current single or multiple selection once per press`, async () => {
    const { h, win, listeners, press } = shortcutHarness(platform);
    const first = makeItem(), second = makeItem("SECOND", { fields: { DOI: "10.1000/second" } });
    await h.plugin.start();
    assert.equal(listeners.size, 1);
    h.plugin.attachWindow(win);
    assert.equal(listeners.size, 1);
    win.selected = [first];
    assert.equal(submenuState(h, 0, win.selected).acceltext, label);
    h.respond = () => response(200, [resultFor(first, 11)]);
    assert.equal(press(), true);
    assert.equal(press(), false, "ignore the shortcut during an update");
    await tick();
    assert.equal(display(h, first), "11");
    win.document.activeElement.id = win.ZoteroPane.itemsView.id = "item-tree-main-recentlyRead";
    win.selected = [first, makeItem("NOTE", { regular: false }), second];
    h.respond = () => response(200, [resultFor(first, 12), resultFor(second, 23, paperID(2))]);
    assert.equal(press({ key: "u" }), true);
    await tick();
    assert.deepEqual(h.calls.http.map(call => call.body.ids), [
      ["DOI:10.1000/attention"], ["DOI:10.1000/attention", "DOI:10.1000/second"]
    ]);
    assert.deepEqual([display(h, first), display(h, second)], ["12", "23"]);
    h.plugin.detachWindow(win);
    assert.equal(listeners.size, 0);
    h.plugin.attachWindow(win);
    assert.equal(listeners.size, 1);
    await h.plugin.stop();
    assert.equal(listeners.size, 0);
  });

  test(`${platform} leaves other keys, tabs, editors and ineligible selections alone`, async () => {
    const { h, win, press } = shortcutHarness(platform);
    await h.plugin.start();
    assert.equal(press(), false);
    win.selected = [makeItem("NOTE", { regular: false })];
    assert.equal(press(), false);
    win.selected = [makeItem()];
    for (const keys of [{ key: "S" }, { shiftKey: false },
      { metaKey: false, ctrlKey: false }, { metaKey: true, ctrlKey: true },
      { metaKey: platform === "Windows", ctrlKey: platform === "macOS" },
      { altKey: true }, { repeat: true }, { isComposing: true }, { defaultPrevented: true }]) {
      assert.equal(press(keys), false, JSON.stringify(keys));
    }
    h.plugin.Zotero.locked = true;
    assert.equal(press(), false);
    h.plugin.Zotero.locked = false;
    h.plugin.Zotero.Keys = { getCommand: key => key === "U" ? "sync" : undefined };
    assert.equal(press(), false);
    assert.equal(submenuState(h, 0, win.selected).acceltext, undefined);
    h.plugin.Zotero.Keys = undefined;
    win.Zotero_Tabs.selectedType = "reader";
    assert.equal(press(), false);
    win.Zotero_Tabs.selectedType = "library";
    win.document.activeElement = { id: "quick-search", localName: "input" };
    assert.equal(press(), false);
    await tick();
    assert.equal(h.calls.http.length, 0);
    await h.plugin.stop();
  });
}

test("Windows receives Ctrl+Shift+U before a child can stop propagation", async () => {
  const { h, win, press, listeners } = shortcutHarness("Windows");
  const item = makeItem();
  win.selected = [item];
  h.respond = () => response(200, [resultFor(item, 16)]);
  await h.plugin.start();
  assert.equal(press({ code: "KeyU" }, true), true);
  await tick();
  assert.equal(display(h, item), "16");
  assert.equal(h.calls.http.length, 1);
  await h.plugin.stop();
  assert.equal(listeners.size, 0);
});

test("Windows recognizes the U key and focused rows even with a retargeted event", async () => {
  const { h, win, press } = shortcutHarness("Windows");
  const item = makeItem(), row = { id: "row-42" };
  const view = win.ZoteroPane.itemsView, table = win.document.activeElement;
  view.domEl = { contains: node => node === table || node === row };
  win.selected = [item];
  h.respond = () => response(200, [resultFor(item, 27)]);
  await h.plugin.start();
  assert.equal(press({ key: "Unidentified", code: "KeyU" }), true);
  await tick();
  win.document.activeElement = row;
  assert.equal(press({ originalTarget: row, target: view.domEl }), true);
  await tick();
  win.document.activeElement = win.document.documentElement = { id: "main-window" };
  assert.equal(press({ originalTarget: row }), true);
  await tick();
  assert.equal(display(h, item), "27");
  assert.equal(h.calls.http.length, 3);
  await h.plugin.stop();
});

test("Windows leaves editors, other panes and composing keystrokes alone", async () => {
  const { h, win, press } = shortcutHarness("Windows");
  const input = { closest: selector => selector.includes("input") ? input : null };
  const editor = { isContentEditable: true };
  const table = win.document.activeElement;
  win.ZoteroPane.itemsView.domEl = { contains: node => [input, editor, table].includes(node) };
  win.selected = [makeItem()];
  await h.plugin.start();
  assert.equal(press({ key: "Process", code: "KeyU", isComposing: true }), false);
  assert.equal(press({ originalTarget: input }), false);
  for (const focus of [input, editor, { id: "collection-tree" }, { id: "search-field" }]) {
    win.document.activeElement = focus;
    assert.equal(press({ originalTarget: table, target: table }), false);
  }
  assert.equal(h.calls.http.length, 0);
  await h.plugin.stop();
});

test("Linux leaves both shortcut combinations unbound", async () => {
  const { h, win, listeners, press } = shortcutHarness("Linux");
  win.selected = [makeItem()];
  await h.plugin.start();
  assert.equal(listeners.size, 0);
  assert.equal(submenuState(h, 0, win.selected).acceltext, undefined);
  assert.equal(press({ ctrlKey: true }), false);
  assert.equal(press({ metaKey: true }), false);
  await h.plugin.stop();
});

test("canceling either record-link dialog leaves saved data unchanged", async () => {
  for (const stage of ["input", "confirmation"]) {
    const item = makeItem();
    const h = makeHarness({ initialNote: seed(item, 17) });
    await h.plugin.start();
    const before = h.notes.get(noteStorePath);
    h.onPrompt = ({ input }) => {
      assert.ok(h.plugin.activeTask instanceof Promise, "shutdown must see an active task before a modal dialog opens");
      assert.equal(h.plugin.busy, true);
      input.value = paperID(2);
      return stage !== "input";
    };
    h.respond = () => response(200, resultFor(item, 21, paperID(2)));
    h.onConfirm = () => false;
    await h.plugin.linkItems([item]);
    assert.equal(h.calls.http.length, stage === "input" ? 0 : 1);
    assert.equal(h.calls.confirms.length, stage === "input" ? 0 : 1);
    assert.equal(h.calls.write.length, 0);
    assert.equal(h.calls.alerts.length, 0);
    assert.equal(h.notes.get(noteStorePath), before);
    assert.equal(display(h, item), "17");
    assert.equal(h.plugin.busy, false);
    assert.equal(h.plugin.pending.size, 0);
    await h.plugin.stop();
  }
});

test("record links accept only Semantic Scholar paper URLs or complete paper IDs", async () => {
  const id = paperID(0xabcdef);
  const accepted = [
    id, "  " + id.toUpperCase() + "  ",
    "https://www.semanticscholar.org/paper/" + id,
    "https://www.semanticscholar.org/paper/A-Different-Title-Author/" + id + "?sort=citation-count#citing-papers",
    "http://semanticscholar.org/paper/" + id
  ];
  const rejected = [
    "", "Attention Is All You Need", id.slice(1), id + "a", "DOI:10.1000/attention",
    "https://example.com/paper/" + id,
    "https://www.semanticscholar.org.evil.example/paper/" + id,
    "https://www.semanticscholar.org@evil.example/paper/" + id,
    "https://www.semanticscholar.org/author/" + id,
    "https://www.semanticscholar.org/paper/" + id + "/unexpected",
    "https://www.semanticscholar.org/paper/" + id + "\nExtra text"
  ];
  for (const text of [...accepted, ...rejected]) {
    const h = makeHarness(), item = makeItem();
    await h.plugin.start();
    h.onPrompt = ({ input }) => { input.value = text; return true; };
    h.onConfirm = () => false;
    h.respond = call => {
      assert.equal(call.method, "GET");
      assert.equal(call.parsed.pathname, "/graph/v1/paper/" + id);
      assert.equal(call.parsed.searchParams.get("fields"), "title,year,authors,citationCount");
      return response(200, resultFor(item, 0, id));
    };
    await h.plugin.linkItems([item]);
    const valid = accepted.includes(text);
    assert.equal(h.calls.http.length, valid ? 1 : 0, text);
    assert.equal(h.calls.confirms.length, valid ? 1 : 0, text);
    assert.equal(h.calls.alerts.length, valid ? 0 : 1, text);
    assert.equal(h.calls.write.length, 0);
    await h.plugin.stop();
  }
});

test("confirmed linking fetches a chosen version once while subsequent updates search the local title again", async () => {
  const item = makeItem("DRUGAGNT", { fields: { title: "DrugAgent: Reliable multi-agent aggregation under conflicting biomedical evidence", DOI: "", date: "2026" } });
  const initial = seed(item, 17);
  initial.items["1:DRUGAGNT"].status = "no-match";
  const id = paperID(0xabcdef);
  const remote = { ...resultFor(item, 0, id), title: "DrugAgent: Reliable Multi-Agent Integration of Conflicting Biomedical Evidence for Drug-Target Interaction Assessment",
    year: 1999, authors: [{ name: "Different Author" }] };
  const h = makeHarness({ initialNote: initial, prefs: new Map([[apiKeyPref, "fake-secret"]]) });
  await h.plugin.start();
  assert.equal(display(h, item), "-");
  h.onPrompt = ({ input }) => {
    assert.equal(input.value, "", "legacy IDs must not prefill a one-time lookup");
    input.value = "https://www.semanticscholar.org/paper/DrugAgent/" + id;
    return true;
  };
  h.onConfirm = ({ message }) => {
    for (const text of [item.fields.title, remote.title, "Different Author", "1999", "0"]) assert.ok(message.includes(text), text);
    return true;
  };
  h.respond = call => {
    assert.equal(call.method, "GET");
    assert.equal(call.parsed.pathname, "/graph/v1/paper/" + id);
    assert.equal(call.options.headers["x-api-key"], "fake-secret");
    return response(200, remote);
  };
  await h.plugin.linkItems([item]);
  assert.equal(display(h, item), "0");
  const record = h.plugin.cached(item);
  assert.equal(record.paperId, undefined);
  assert.equal(record.status, undefined);
  assert.equal(record.title, match.normalizeTitle(item.fields.title));
  assert.deepEqual(record.identifiers, []);
  assert.deepEqual(Object.keys(record).sort(), ["count", "identifiers", "title", "updatedAt"]);
  assert.equal(h.calls.alerts.length, 0);
  assert.equal(h.calls.write.length, 1);
  await h.plugin.stop();

  const restarted = makeHarness({ notes: h.notes, prefs: h.prefs });
  await restarted.plugin.start();
  assert.equal(display(restarted, item), "0");
  restarted.respond = call => {
    assert.equal(call.method, "GET");
    assert.equal(call.parsed.pathname, "/graph/v1/paper/search/match");
    assert.equal(call.parsed.searchParams.get("query"), item.fields.title);
    assert.equal(call.body, undefined);
    return response(200, { data: [{ ...remote, citationCount: 3 }] });
  };
  await restarted.plugin.updateItems([item]);
  assert.equal(display(restarted, item), "-", "the old manually chosen different title is not a persistent match");
  assert.equal(restarted.calls.http.length, 1);
  assert.equal(restarted.calls.prompts.length, 0);
  assert.equal(restarted.plugin.cached(item).paperId, undefined);
  assert.equal(restarted.calls.alerts.length, 1);
  restarted.respond = call => {
    assert.equal(call.method, "GET");
    assert.equal(call.parsed.pathname, "/graph/v1/paper/search/match");
    assert.equal(call.parsed.searchParams.get("query"), item.fields.title);
    return response(200, { data: [remote, resultFor(item, 8, paperID(42))] });
  };
  await restarted.plugin.updateItems([item]);
  assert.equal(display(restarted, item), "8", "a later exact local-title match replaces the one-time choice");
  assert.equal(restarted.plugin.cached(item).paperId, undefined);
  assert.equal(restarted.plugin.cached(item).status, undefined);
  assert.equal(restarted.calls.http.length, 2);
  assert.equal(restarted.calls.alerts.length, 1);
  await restarted.plugin.stop();
});

test("unknown or invalid linked records cannot overwrite a previous citation count", async () => {
  const item = makeItem(), id = paperID(2), valid = resultFor(item, 20, id);
  const responses = [response(404, { error: "Paper not found" }), response(400, { error: "Bad Request" }),
    response(200, { ...valid, paperId: paperID(3) }),
    response(200, { ...valid, citationCount: undefined }),
    response(200, { ...valid, citationCount: -1 }),
    response(200, { ...valid, title: "" }),
    response(200, { ...valid, title: "   " }),
    response(200, [valid])];
  for (const result of responses) {
    const h = makeHarness({ initialNote: seed(item, 17) });
    await h.plugin.start();
    const before = h.notes.get(noteStorePath);
    h.onPrompt = ({ input }) => { input.value = id; return true; };
    h.respond = () => result;
    await h.plugin.linkItems([item]);
    assert.equal(h.calls.http.length, 1);
    assert.equal(h.calls.confirms.length, 0);
    assert.equal(h.calls.write.length, 0);
    assert.equal(h.calls.alerts.length, 1);
    if (result.status === 400) {
      assert.match(h.calls.alerts[0].message, /400/);
      assert.doesNotMatch(h.calls.alerts[0].message, /title query|skipped/i);
    }
    assert.equal(display(h, item), "17");
    assert.equal(h.notes.get(noteStorePath), before);
    await h.plugin.stop();
  }
});

test("record linking rechecks item identity and deletion before committing", async () => {
  for (const stage of ["request", "confirmation"]) {
    for (const change of ["title", "DOI", "deleted"]) {
      const item = makeItem(), id = paperID(2), remote = resultFor(item, 20, id);
      const h = makeHarness({ initialNote: seed(item, 17) });
      await h.plugin.start();
      const before = h.notes.get(noteStorePath);
      const mutate = () => {
        if (change === "deleted") item.deleted = true;
        else item.fields[change] = change === "title" ? "A different paper" : "10.1000/different";
      };
      h.onPrompt = ({ input }) => { input.value = id; return true; };
      h.respond = () => { if (stage === "request") mutate(); return response(200, remote); };
      h.onConfirm = () => { if (stage === "confirmation") mutate(); return true; };
      await h.plugin.linkItems([item]);
      assert.equal(h.calls.write.length, 0, stage + ":" + change);
      assert.equal(h.calls.alerts.length, 1, stage + ":" + change);
      assert.equal(h.notes.get(noteStorePath), before);
      await h.plugin.stop();
    }
  }
});

test("record linking and batch updating share a busy guard and stop prevents late linking", async () => {
  const item = makeItem(), id = paperID(2), gate = deferred();
  const h = makeHarness({ initialNote: seed(item, 17) });
  await h.plugin.start();
  h.onPrompt = ({ input }) => { input.value = id; return true; };
  h.respond = () => gate.promise;
  const linking = h.plugin.linkItems([item]);
  await tick();
  assert.equal(h.plugin.busy, true);
  assert.equal(submenuState(h, 0, [item]).enabled, false);
  assert.equal(submenuState(h, 1, [item]).enabled, false);
  await h.plugin.updateItems([item]);
  await h.plugin.linkItems([item]);
  assert.equal(h.calls.http.length, 1);
  assert.equal(h.calls.prompts.length, 1);
  const stopping = h.plugin.stop();
  gate.resolve(response(200, resultFor(item, 20, id)));
  await Promise.all([linking, stopping]);
  assert.equal(h.calls.confirms.length, 0);
  assert.equal(h.calls.write.length, 0);
  assert.equal(h.calls.alerts.length, 0);
  assert.equal(h.calls.cancelled, 1);
  assert.equal(h.plugin.pending.size, 0);

  const h2 = makeHarness(), gate2 = deferred();
  await h2.plugin.start();
  h2.respond = () => gate2.promise;
  const updating = h2.plugin.updateItems([item]);
  await tick();
  await h2.plugin.linkItems([item]);
  assert.equal(h2.calls.prompts.length, 0);
  gate2.resolve(response(200, [resultFor(item, 5)]));
  await updating;
  await h2.plugin.stop();
});

test("record-link write failures preserve the old record and release the busy state", async () => {
  const item = makeItem(), id = paperID(2);
  const h = makeHarness({ initialNote: seed(item, 17), writeError: new Error("Could not save note") });
  await h.plugin.start();
  const before = h.notes.get(noteStorePath);
  h.onPrompt = ({ input }) => { input.value = id; return true; };
  h.onConfirm = () => true;
  h.respond = () => response(200, resultFor(item, 20, id));
  await h.plugin.linkItems([item]);
  assert.equal(h.calls.write.length, 1);
  assert.equal(h.calls.alerts.length, 1);
  assert.equal(display(h, item), "17");
  assert.equal(h.notes.get(noteStorePath), before);
  assert.equal(h.plugin.busy, false);
  assert.equal(h.plugin.pending.size, 0);
  await h.plugin.stop();
});

test("Citations Updated displays existing zero and no-match records in local time without querying or rewriting", async () => {
  await inToronto(async () => {
    const zero = makeItem("ZERO"), missing = makeItem("MISSING");
    const initial = seed(zero, 0);
    initial.items["1:ZERO"].updatedAt = "2026-11-14T01:08:44.033Z";
    initial.items["1:MISSING"] = {
      title: match.normalizeTitle(missing.fields.title), identifiers: match.identifiers(missing.fields),
      status: "no-match", updatedAt: "2026-07-01T00:05:00.000Z"
    };
    const h = makeHarness({ initialNote: initial });
    await h.plugin.start();
    assert.equal(h.column.label, "Cited By");
    assert.equal(h.updatedColumn.label, "Citations Updated");
    assert.equal(h.updatedColumn.hidden, false);
    assert.equal(h.updatedColumn.sortReverse, true);
    assert.equal(updatedDisplay(h, zero), new Date("2026-11-14T01:08:44.033Z").toLocaleString());
    assert.equal(updatedDisplay(h, missing), new Date("2026-07-01T00:05:00.000Z").toLocaleString());
    assert.equal(display(h, zero), "0");
    assert.equal(display(h, missing), "-");
    assert.equal(h.calls.http.length, 0);
    assert.equal(h.calls.write.length, 0);

    const synced = structuredClone(initial.items);
    synced["1:ZERO"].updatedAt = "2026-11-14T02:09:00.000Z";
    h.noteStore.receiveSyncedRecords(synced);
    assert.equal(updatedDisplay(h, zero), new Date("2026-11-14T02:09:00.000Z").toLocaleString());
    assert.equal(h.calls.http.length, 0);
    assert.equal(h.calls.write.length, 0);
    assert.ok(h.calls.refresh > 0);
    await h.plugin.stop();
    assert.deepEqual(new Set(h.calls.unregisterColumns), new Set(["test-column", "test-updated-column"]));
    assert.equal(h.calls.unregisterColumns.length, 2);
  });
});

test("Citations Updated leaves unknown, stale, non-paper and invalid timestamp cells empty", async () => {
  const h = makeHarness();
  await h.plugin.start();
  const unknown = makeItem("UNKNOWN"), changedTitle = makeItem("TITLE"), changedDOI = makeItem("DOI");
  const note = makeItem("NOTE", { regular: false }), invalid = makeItem("INVALID"), absent = makeItem("ABSENT");
  for (const item of [changedTitle, changedDOI, note, invalid, absent]) {
    h.plugin.records[h.plugin.key(item)] = seed(item).items[h.plugin.key(item)];
  }
  changedTitle.fields.title = "A changed paper title";
  changedDOI.fields.DOI = "10.1000/changed";
  h.plugin.records["1:INVALID"].updatedAt = "not a date";
  delete h.plugin.records["1:ABSENT"].updatedAt;
  h.plugin.pending.add(h.plugin.key(unknown));
  for (const item of [unknown, changedTitle, changedDOI, note, invalid, absent]) {
    assert.equal(updatedDisplay(h, item), "", item.key);
  }
  assert.equal(h.calls.http.length, 0);
  assert.equal(h.calls.write.length, 0);
  await h.plugin.stop();
});

test("Citations Updated sorts by the instant across a repeated local DST hour and puts unknowns last descending", async () => {
  await inToronto(async () => {
    const h = makeHarness();
    await h.plugin.start();
    const earlier = makeItem("EARLIER"), later = makeItem("LATER"), unknown = makeItem("UNKNOWN");
    const records = [
      [earlier, "2026-11-01T05:50:00.000Z"],
      [later, "2026-11-01T06:10:00.000Z"]
    ];
    for (const [item, updatedAt] of records) {
      h.plugin.records[h.plugin.key(item)] = { ...seed(item).items[h.plugin.key(item)], updatedAt };
    }
    assert.equal(updatedDisplay(h, earlier), new Date("2026-11-01T05:50:00.000Z").toLocaleString());
    assert.equal(updatedDisplay(h, later), new Date("2026-11-01T06:10:00.000Z").toLocaleString());
    for (const locale of ["en-US", "zh-CN"]) {
      const collation = new Intl.Collator(locale, { numeric: false });
      const sorted = [unknown, earlier, later].sort((a, b) => nativeColumnCompare(
        h.updatedColumn.dataProvider(a), h.updatedColumn.dataProvider(b), collation, -1));
      assert.deepEqual(sorted.map(item => item.key), ["LATER", "EARLIER", "UNKNOWN"]);
      assert.ok(nativeColumnCompare(h.updatedColumn.dataProvider(earlier), h.updatedColumn.dataProvider(later), collation, 1) < 0);
    }
    await h.plugin.stop();
  });
});

test("Citations Updated retains the previous time while pending or failed and advances on a saved successful lookup", async () => {
  await inToronto(async () => {
    const item = makeItem();
    const initial = seed(item, 17);
    initial.items["1:ITEM1"].updatedAt = "2026-11-14T01:00:00.000Z";
    const h = makeHarness({ initialNote: initial }), gate = deferred();
    h.clock = Date.parse("2026-11-14T02:00:00.000Z");
    h.respond = () => gate.promise;
    await h.plugin.start();
    const update = h.plugin.updateItems([item]);
    await tick();
    assert.equal(updatedDisplay(h, item), new Date("2026-11-14T01:00:00.000Z").toLocaleString());
    gate.resolve(response(200, [resultFor(item, 17)]));
    await update;
    assert.equal(updatedDisplay(h, item), new Date("2026-11-14T02:00:00.000Z").toLocaleString(), "unchanged citation counts still count as a successful refresh");
    const savedTime = h.plugin.cached(item).updatedAt;
    assert.equal(savedTime, "2026-11-14T02:00:00.000Z");

    h.clock = Date.parse("2026-11-14T03:00:00.000Z");
    h.respond = () => response(429, {});
    await h.plugin.updateItems([item]);
    assert.equal(h.calls.alerts.length, 1);
    assert.equal(h.plugin.cached(item).updatedAt, savedTime);
    assert.equal(updatedDisplay(h, item), new Date("2026-11-14T02:00:00.000Z").toLocaleString());
    assert.equal(h.calls.write.length, 1);
    await h.plugin.stop();
  });
});

test("Citations Updated advances on confirmed no-match and manual linking but not canceled linking", async () => {
  await inToronto(async () => {
    const item = makeItem("LINKTIME", { fields: { DOI: "" } });
    const h = makeHarness();
    h.clock = Date.parse("2026-11-14T01:15:00.000Z");
    h.respond = call => noTitleCandidate(call);
    await h.plugin.start();
    await h.plugin.updateItems([item]);
    assert.equal(display(h, item), "-");
    assert.equal(updatedDisplay(h, item), new Date("2026-11-14T01:15:01.100Z").toLocaleString());
    h.clock = Date.parse("2026-11-14T02:30:00.000Z");
    const id = paperID(2);
    h.onPrompt = ({ input }) => { input.value = id; return true; };
    h.onConfirm = () => true;
    h.respond = () => response(200, { ...resultFor(item, 0, id), title: "A manually chosen different title" });
    await h.plugin.linkItems([item]);
    assert.equal(display(h, item), "0");
    assert.equal(updatedDisplay(h, item), new Date("2026-11-14T02:30:00.000Z").toLocaleString());
    const before = h.notes.get(noteStorePath);
    h.clock = Date.parse("2026-11-14T03:30:00.000Z");
    h.onConfirm = () => false;
    await h.plugin.linkItems([item]);
    assert.equal(h.notes.get(noteStorePath), before);
    assert.equal(updatedDisplay(h, item), new Date("2026-11-14T02:30:00.000Z").toLocaleString());
    await h.plugin.stop();
  });
});

test("a newly imported paper is updated after the quiet period through the existing note and columns", async () => {
  const h = controlAutoTimers(makeHarness());
  const item = h.addItem(makeItem());
  h.respond = () => response(200, [resultFor(item, 0)]);
  await h.plugin.start();
  assert.equal(h.calls.registerObservers.length, 1);
  assert.deepEqual(h.calls.registerObservers[0].types, ["item"]);
  await h.notify("add", [item.id]);
  assert.equal(h.calls.http.length, 0);
  assert.equal(display(h, item), "");
  await h.fireAutoTimer();
  assert.equal(h.calls.http.length, 1);
  assert.deepEqual(h.calls.getItems, [[item.id]]);
  assert.deepEqual(h.calls.loadDataTypes, [{ ids: [item.id], types: ["itemData", "creators"] }]);
  assert.equal(h.calls.http[0].method, "POST");
  assert.equal(h.calls.write.length, 1);
  assert.equal(display(h, item), "0");
  assert.ok(updatedDisplay(h, item));
  assert.equal(h.plugin.autoImports.size, 0);
  assert.equal(h.timers.size, 0);
  assert.equal(h.calls.alerts.length, 0);
  await h.plugin.stop();
});

test("import notifications debounce, deduplicate and batch new papers", async () => {
  const h = controlAutoTimers(makeHarness());
  const items = Array.from({ length: 3 }, (_, i) => h.addItem(makeItem("AUTO" + i, {
    fields: { title: "New imported paper " + i, DOI: "10.1000/auto" + i }
  })));
  const papers = new Map(items.map((item, i) => ["DOI:" + item.fields.DOI, resultFor(item, i, paperID(i + 1))]));
  h.respond = call => response(200, call.body.ids.map(id => papers.get(id)));
  await h.plugin.start();
  await h.notify("add", [items[0].id, items[1].id, items[0].id]);
  const firstTimer = h.plugin.autoTimer;
  await h.notify("add", [items[1].id, items[2].id]);
  assert.notEqual(h.plugin.autoTimer, firstTimer, "a later import resets the quiet period");
  const secondTimer = h.plugin.autoTimer;
  await h.notify("modify", [items[0].id]);
  assert.notEqual(h.plugin.autoTimer, secondTimer, "metadata changes also reset the quiet period");
  await h.fireAutoTimer();
  assert.equal(h.calls.http.length, 1);
  assert.deepEqual(new Set(h.calls.http[0].body.ids), new Set(papers.keys()));
  assert.deepEqual(items.map(item => display(h, item)), ["0", "1", "2"]);
  assert.equal(h.plugin.autoImports.size, 0);
  await h.plugin.stop();
});

test("startup, sync, unrelated changes, notes, attachments, feeds and read-only libraries cause no auto requests", async () => {
  const h = controlAutoTimers(makeHarness());
  const existing = h.addItem(makeItem("EXISTING"));
  const synced = h.addItem(makeItem("SYNCED"));
  const conflict = h.addItem(makeItem("CONFLICT"));
  h.libraries.set(2, { libraryType: "group", editable: false });
  h.libraries.set(3, { libraryType: "feed", editable: true });
  const ignored = [
    makeItem("NOTE", { regular: false }), makeItem("ATTACHMENT", { regular: false }),
    makeItem("FEED", { feed: true }), makeItem("FEEDLIB", { libraryID: 3 }),
    makeItem("READONLY", { libraryID: 2 }), makeItem("DELETED", { deleted: true })
  ].map(h.addItem);
  await h.plugin.start();
  assert.equal(h.calls.getItems.length, 0, "startup must not scan old papers");
  assert.equal(h.timers.size, 0);
  await h.notify("modify", [existing.id]);
  await h.notify("add", [existing.id], {}, "collection-item");
  await h.notify("add", [synced.id], { skipAutoSync: true });
  await h.notify("add", [conflict.id], { [conflict.id]: { skipRenameFile: true } });
  await h.notify("modify", [synced.id, conflict.id]);
  assert.equal(h.timers.size, 0);
  await h.notify("add", ignored.map(item => item.id));
  if (h.timers.size) await h.fireAutoTimer();
  assert.equal(h.calls.http.length, 0);
  assert.equal(h.calls.write.length, 0);
  assert.equal(h.plugin.autoImports.size, 0);
  await h.plugin.stop();
});

test("an untitled new item stays dormant until imported metadata becomes ready", async () => {
  const h = controlAutoTimers(makeHarness());
  const item = h.addItem(makeItem("UNTITLED", { fields: { title: "", DOI: "" } }));
  await h.plugin.start();
  await h.notify("add", [item.id]);
  await h.fireAutoTimer();
  assert.equal(h.calls.http.length, 0);
  assert.equal(h.timers.size, 0, "empty metadata must not cause timer polling");
  assert.equal(h.plugin.autoImports.size, 1);
  item.fields.title = "Attention Is All You Need";
  item.fields.DOI = "10.1000/attention";
  h.respond = () => response(200, [resultFor(item, 12)]);
  await h.notify("modify", [item.id]);
  await h.fireAutoTimer();
  assert.equal(display(h, item), "12");
  assert.equal(h.plugin.autoImports.size, 0);
  await h.plugin.stop();
});

test("imports queued during manual updates or links wait and resume after the manual task", async () => {
  for (const action of ["updateItems", "linkItems"]) {
    const h = controlAutoTimers(makeHarness()), gate = deferred();
    const manual = h.addItem(makeItem("MANUAL"));
    const imported = h.addItem(makeItem("IMPORTED", { fields: { DOI: "10.1000/imported" } }));
    h.onPrompt = ({ input }) => { input.value = paperID(1); return true; };
    h.onConfirm = () => true;
    h.respond = (call, index) => index === 0 ? gate.promise : response(200, [resultFor(imported, 8)]);
    await h.plugin.start();
    const manualTask = h.plugin[action]([manual]);
    await tick();
    await h.notify("add", [imported.id]);
    assert.equal(h.calls.http.length, 1);
    assert.equal(h.timers.size, 0, "busy tasks must not cause queue polling");
    assert.equal(h.plugin.autoImports.size, 1);
    gate.resolve(response(200, action === "updateItems" ? [resultFor(manual, 4)] : resultFor(manual, 4)));
    await manualTask;
    await h.fireAutoTimer();
    assert.equal(h.calls.http.length, 2);
    assert.equal(display(h, imported), "8");
    assert.equal(h.plugin.autoImports.size, 0);
    await h.plugin.stop();
  }
});

test("a manual count or no-match saved before the import timer prevents a duplicate query", async () => {
  for (const noMatch of [false, true]) {
    const h = controlAutoTimers(makeHarness());
    const item = h.addItem(makeItem("ALREADYUPDATED", { fields: { DOI: noMatch ? "" : "10.1000/manual" } }));
    h.respond = call => noMatch ? noTitleCandidate(call) : response(200, [resultFor(item, 3)]);
    await h.plugin.start();
    await h.notify("add", [item.id]);
    await h.plugin.updateItems([item]);
    const requests = h.calls.http.length;
    if (h.timers.size) await h.fireAutoTimer();
    assert.equal(h.calls.http.length, requests);
    assert.equal(display(h, item), noMatch ? "-" : "3");
    assert.equal(h.plugin.autoImports.size, 0);
    await h.plugin.stop();
  }
});

test("an existing valid count or dash skips the automatic lookup after deferred loading", async () => {
  for (const noMatch of [false, true]) {
    const item = makeItem("EXISTINGRECORD");
    const initialNote = seed(item, 0);
    if (noMatch) {
      delete initialNote.items["1:EXISTINGRECORD"].count;
      initialNote.items["1:EXISTINGRECORD"].status = "no-match";
    }
    const h = controlAutoTimers(makeHarness({ initialNote }));
    h.addItem(item);
    await h.plugin.start();
    await h.notify("add", [item.id]);
    assert.equal(h.plugin.autoImports.size, 1);
    await h.fireAutoTimer();
    assert.equal(h.calls.getItems.length, 1);
    assert.equal(h.calls.http.length, 0);
    assert.equal(h.calls.write.length, 0);
    assert.equal(display(h, item), noMatch ? "-" : "0");
    assert.equal(h.plugin.autoImports.size, 0);
    await h.plugin.stop();
  }
});

test("another paper imported during an automatic request runs afterward with shared request spacing", async () => {
  const prefs = new Map([[apiKeyPref, "auto-test-api-key"]]);
  const h = controlAutoTimers(makeHarness({ prefs })), gate = deferred();
  const first = h.addItem(makeItem("FIRSTAUTO"));
  const second = h.addItem(makeItem("SECONDAUTO", { fields: { DOI: "10.1000/second" } }));
  h.respond = (call, index) => index === 0 ? gate.promise : response(200, [resultFor(second, 8)]);
  await h.plugin.start();
  await h.notify("add", [first.id]);
  const firstTask = h.fireAutoTimer();
  await tick();
  await h.notify("add", [second.id]);
  assert.equal(h.calls.http.length, 1);
  assert.equal(h.timers.size, 0);
  gate.resolve(response(200, [resultFor(first, 4)]));
  await firstTask;
  await h.fireAutoTimer();
  assert.equal(h.calls.http.length, 2);
  assert.equal(h.calls.http[0].options.headers["x-api-key"], "auto-test-api-key");
  assert.equal(h.calls.http[1].options.headers["x-api-key"], "auto-test-api-key");
  assert.ok(h.calls.http[1].time - h.calls.http[0].time >= 1100);
  assert.deepEqual(h.calls.http[1].body.ids, ["DOI:10.1000/second"]);
  assert.deepEqual([display(h, first), display(h, second)], ["4", "8"]);
  assert.equal(h.plugin.autoImports.size, 0);
  await h.plugin.stop();
});

test("an unloaded native item is resolved asynchronously without failing the add notification", async () => {
  const h = controlAutoTimers(makeHarness());
  const item = h.addItem(makeItem("UNLOADED"));
  h.unloadedItems = true;
  h.respond = () => response(200, [resultFor(item, 9)]);
  await h.plugin.start();
  await h.notify("add", [item.id]);
  assert.equal(h.calls.http.length, 0);
  assert.equal(h.calls.errors.length, 0);
  await h.fireAutoTimer();
  assert.equal(h.calls.http.length, 1);
  assert.equal(display(h, item), "9");
  assert.equal(h.calls.errors.length, 0);
  assert.equal(h.plugin.autoImports.size, 0);
  await h.plugin.stop();
});

test("a manual task starting during deferred item loading does not lose the auto queue", async () => {
  const h = controlAutoTimers(makeHarness()), loading = deferred(), request = deferred();
  const imported = h.addItem(makeItem("LOADING", { fields: { DOI: "10.1000/loading" } }));
  const manual = h.addItem(makeItem("MANUALRACE"));
  h.beforeGetItems = () => loading.promise;
  h.respond = (call, index) => index === 0 ? request.promise : response(200, [resultFor(imported, 8)]);
  await h.plugin.start();
  await h.notify("add", [imported.id]);
  const firstAutoTask = h.fireAutoTimer();
  await tick();
  const manualTask = h.plugin.updateItems([manual]);
  await tick();
  loading.resolve();
  await firstAutoTask;
  assert.equal(h.calls.http.length, 1, "only the manual request can run while busy");
  assert.equal(h.plugin.autoImports.size, 1);
  assert.equal(h.timers.size, 0);
  request.resolve(response(200, [resultFor(manual, 4)]));
  await manualTask;
  await h.fireAutoTimer();
  assert.equal(h.calls.http.length, 2);
  assert.equal(display(h, imported), "8");
  assert.equal(h.plugin.autoImports.size, 0);
  await h.plugin.stop();
});

test("writing the citation note does not create an automatic request loop", async () => {
  const h = controlAutoTimers(makeHarness());
  const item = h.addItem(makeItem("AUTONOTE"));
  const note = h.addItem(makeItem("CITATIONNOTE", { regular: false }));
  h.respond = () => response(200, [resultFor(item, 6)]);
  h.beforeWrite = async () => {
    await h.notify("add", [note.id]);
    await h.notify("modify", [note.id]);
  };
  await h.plugin.start();
  await h.notify("add", [item.id]);
  await h.fireAutoTimer();
  if (h.timers.size) await h.fireAutoTimer();
  assert.equal(h.calls.http.length, 1);
  assert.equal(h.calls.write.length, 1);
  assert.equal(h.timers.size, 0);
  assert.equal(h.plugin.autoImports.size, 0);
  await h.plugin.stop();
});

test("an unchanged failed auto lookup reports once without automatically retrying", async () => {
  const h = controlAutoTimers(makeHarness());
  const item = h.addItem(makeItem("AUTOERROR"));
  h.respond = () => response(401, {});
  await h.plugin.start();
  await h.notify("add", [item.id]);
  await h.fireAutoTimer();
  assert.equal(h.calls.http.length, 1);
  assert.equal(h.calls.alerts.length, 1);
  assert.equal(h.calls.write.length, 0);
  assert.equal(h.plugin.autoImports.size, 0);
  await h.notify("modify", [item.id]);
  assert.equal(h.timers.size, 0);
  await h.plugin.stop();
});

test("metadata changed during an auto query is looked up again after the current query ends", async () => {
  const h = controlAutoTimers(makeHarness()), gate = deferred();
  const item = h.addItem(makeItem("CHANGING"));
  const oldPaper = resultFor(item, 3);
  h.respond = (call, index) => index === 0 ? gate.promise : response(200, [resultFor(item, 15)]);
  await h.plugin.start();
  await h.notify("add", [item.id]);
  const firstTask = h.fireAutoTimer();
  await tick();
  item.fields.title = "New metadata describes a completely different research paper";
  item.fields.DOI = "10.1000/changed";
  await h.notify("modify", [item.id]);
  assert.equal(h.timers.size, 0);
  gate.resolve(response(200, [oldPaper]));
  await firstTask;
  assert.equal(display(h, item), "", "the old response cannot be saved under the changed identity");
  await h.fireAutoTimer();
  assert.equal(h.calls.http.length, 2);
  assert.deepEqual(h.calls.http[1].body.ids, ["DOI:10.1000/changed"]);
  assert.equal(display(h, item), "15");
  assert.equal(h.plugin.autoImports.size, 0);
  await h.plugin.stop();
});

test("trash and delete notifications remove imports before a request", async () => {
  const h = controlAutoTimers(makeHarness());
  const trashed = h.addItem(makeItem("TRASHED")), deleted = h.addItem(makeItem("REMOVED"));
  await h.plugin.start();
  await h.notify("add", [trashed.id, deleted.id]);
  await h.notify("trash", [trashed.id]);
  await h.notify("delete", [deleted.id]);
  if (h.timers.size) await h.fireAutoTimer();
  assert.equal(h.calls.http.length, 0);
  assert.equal(h.plugin.autoImports.size, 0);
  await h.plugin.stop();
});

test("trash or hard delete during an automatic batch skips that paper while saving the other paper", async () => {
  for (const event of ["trash", "delete"]) {
    const h = controlAutoTimers(makeHarness()), gate = deferred();
    const removed = h.addItem(makeItem("REMOVEDMIDBATCH"));
    const survivor = h.addItem(makeItem("SURVIVOR", { fields: { DOI: "10.1000/survivor" } }));
    h.respond = () => gate.promise;
    await h.plugin.start();
    await h.notify("add", [removed.id, survivor.id]);
    const autoTask = h.fireAutoTimer();
    await tick();
    assert.equal(h.calls.http.length, 1);
    if (event === "trash") removed.deleted = true;
    else h.nativeItems.delete(removed.id);
    await h.notify(event, [removed.id]);
    gate.resolve(response(200, [resultFor(removed, 99), resultFor(survivor, 7, paperID(2))]));
    await autoTask;
    assert.equal(h.calls.http.length, 1, "the removed paper must not fall back to title search");
    assert.equal(h.calls.write.length, 1);
    assert.deepEqual(Object.keys(h.calls.write[0].changes), ["1:SURVIVOR"]);
    assert.equal(h.plugin.records["1:REMOVEDMIDBATCH"], undefined);
    assert.equal(display(h, survivor), "7");
    assert.equal(h.calls.alerts.length, 0, "removing a pending import is not a failed lookup");
    assert.equal(h.plugin.autoImports.size, 0);
    assert.equal(h.timers.size, 0);
    await h.plugin.stop();
  }
});

test("trash or hard delete during an automatic title lookup saves neither its count nor a no-match marker", async () => {
  for (const event of ["trash", "delete"]) {
    for (const noMatch of [false, true]) {
      const h = controlAutoTimers(makeHarness()), gate = deferred();
      const removed = h.addItem(makeItem("REMOVEDMIDTITLE", { fields: { DOI: "" } }));
      const survivor = h.addItem(makeItem("TITLESURVIVOR", { fields: { DOI: "10.1000/survivor" } }));
      h.respond = call => {
        if (call.method === "POST") return response(200, [resultFor(survivor, 8)]);
        if (noMatch && call.parsed.pathname.endsWith("/search/match")) {
          return response(404, { error: "Title match not found" });
        }
        return gate.promise;
      };
      await h.plugin.start();
      await h.notify("add", [removed.id, survivor.id]);
      const autoTask = h.fireAutoTimer();
      await tick();
      assert.equal(h.calls.http.length, noMatch ? 3 : 2);
      assert.equal(display(h, survivor), "8");
      if (event === "trash") removed.deleted = true;
      else h.nativeItems.delete(removed.id);
      await h.notify(event, [removed.id]);
      gate.resolve(response(200, noMatch ? { total: 0, offset: 0 } : { data: [resultFor(removed, 99)] }));
      await autoTask;
      assert.equal(h.calls.write.length, 1, "only the surviving paper's earlier batch result is saved");
      assert.deepEqual(Object.keys(h.calls.write[0].changes), ["1:TITLESURVIVOR"]);
      assert.equal(h.plugin.records["1:REMOVEDMIDTITLE"], undefined);
      assert.equal(h.calls.alerts.length, 0, "a removed title job must not contribute a stale failure");
      assert.equal(h.plugin.autoImports.size, 0);
      assert.equal(h.timers.size, 0);
      await h.plugin.stop();
    }
  }
});

test("a library becoming read-only during an automatic request prevents that paper's note write", async () => {
  const h = controlAutoTimers(makeHarness()), gate = deferred();
  h.libraries.set(2, { libraryType: "group", editable: true });
  const restricted = h.addItem(makeItem("NOWREADONLY", { libraryID: 2 }));
  const survivor = h.addItem(makeItem("EDITABLE", { fields: { DOI: "10.1000/editable" } }));
  h.respond = () => gate.promise;
  await h.plugin.start();
  await h.notify("add", [restricted.id, survivor.id]);
  const autoTask = h.fireAutoTimer();
  await tick();
  h.libraries.get(2).editable = false;
  gate.resolve(response(200, [resultFor(restricted, 99), resultFor(survivor, 6, paperID(2))]));
  await autoTask;
  assert.equal(h.calls.http.length, 1);
  assert.equal(h.calls.write.length, 1);
  assert.deepEqual(Object.keys(h.calls.write[0].changes), ["1:EDITABLE"]);
  assert.equal(h.plugin.records["2:NOWREADONLY"], undefined);
  assert.equal(display(h, survivor), "6");
  assert.equal(h.calls.alerts.length, 0);
  assert.equal(h.plugin.autoImports.size, 0);
  assert.equal(h.timers.size, 0);
  await h.plugin.stop();
});

test("stop removes the import observer and pending timer without running a lookup", async () => {
  const h = controlAutoTimers(makeHarness());
  const item = h.addItem(makeItem("STOPQUEUED"));
  await h.plugin.start();
  await h.notify("add", [item.id]);
  assert.equal(h.timers.size, 1);
  await h.plugin.stop();
  assert.equal(h.timers.size, 0);
  assert.equal(h.observers.size, 0);
  assert.deepEqual(h.calls.unregisterObservers, [h.calls.registerObservers[0].id]);
  assert.equal(h.plugin.autoImports.size, 0);
  await h.notify("add", [item.id]);
  assert.equal(h.calls.http.length, 0);
});

test("stop cancels an active automatic request and waits for its task to finish", async () => {
  const h = controlAutoTimers(makeHarness()), gate = deferred();
  const item = h.addItem(makeItem("STOPACTIVE"));
  h.respond = () => gate.promise;
  h.onCancel = () => gate.reject(new Error("Request cancelled"));
  await h.plugin.start();
  await h.notify("add", [item.id]);
  const autoTask = h.fireAutoTimer();
  await tick();
  assert.equal(h.calls.http.length, 1);
  await h.plugin.stop();
  await autoTask;
  assert.equal(h.calls.cancelled, 1);
  assert.equal(h.calls.write.length, 0);
  assert.equal(h.calls.alerts.length, 0);
  assert.equal(h.plugin.autoTask, null);
  assert.equal(h.timers.size, 0);
  assert.equal(h.plugin.autoImports.size, 0);
});

test("stop waits for deferred item or metadata loading and prevents a late automatic request", async () => {
  for (const phase of ["beforeGetItems", "beforeLoadDataTypes"]) {
    const h = controlAutoTimers(makeHarness()), gate = deferred();
    const item = h.addItem(makeItem("STOPLOADING"));
    h[phase] = () => gate.promise;
    await h.plugin.start();
    await h.notify("add", [item.id]);
    h.fireAutoTimer();
    await tick();
    let stopped = false;
    const stopping = h.plugin.stop().then(() => { stopped = true; });
    await tick();
    assert.equal(stopped, false, "stop must await the scheduled item's loading task: " + phase);
    gate.resolve();
    await stopping;
    assert.equal(h.calls.http.length, 0);
    assert.equal(h.calls.write.length, 0);
    assert.equal(h.plugin.autoTask, null);
    assert.equal(h.timers.size, 0);
  }
});

(async () => {
  for (const { name, run } of tests) {
    try { await run(); }
    catch (error) { console.error("FAIL: " + name); throw error; }
  }
  console.log("Semantic Scholar main tests passed (" + tests.length + " scenarios).");
})().catch(error => { console.error(error); process.exitCode = 1; });
