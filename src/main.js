(function (root) {
  "use strict";

  const BASE = "https://api.semanticscholar.org/graph/v1";
  const BATCH_FIELDS = "title,externalIds,citationCount";
  const SEARCH_FIELDS = "title,year,authors,citationCount";
  const API_KEY_PREF = "ssCitationColumn.apiKey";
  const RETRY_BUDGET_MS = 60000;
  const RATE_LIMIT_DELAYS = [4000, 8000, 16000, 24000];
  const RATE_LIMIT_MESSAGE = "Semantic Scholar's rate limit was reached (429). Please try again later.";
  const validID = id => typeof id === "string" && /^[a-f0-9]{40}$/i.test(id);

  class SSCitationColumn {
    constructor(deps) {
      Object.assign(this, deps);
      this.records = Object.create(null);
      this.pending = new Set();
      this.waiters = new Set();
      this.busy = false;
      this.stopped = false;
      this.activeTask = null;
      this.autoImports = new Map();
      this.autoTimer = null;
      this.autoTask = null;
      this.autoObserverID = null;
      this.shortcutWindows = new Map();
      this.saveTask = Promise.resolve();
      this.now = deps.now || (() => Date.now());
      this.nextRequestAt = 0;
      this.rateLimitUntil = 0;
      this.retryBudgetMs = RETRY_BUDGET_MS;
      this.noteStore = deps.noteStore || new root.SSCitationNoteStore({
        Zotero: this.Zotero, match: this.match,
        setTimeout: this.setTimeout, clearTimeout: this.clearTimeout
      });
      this.noteStore.onChange = records => {
        if (this.stopped) return;
        this.records = records;
        this.storageError = null;
        this.refresh();
      };
      this.noteStore.onError = error => {
        if (this.stopped) return;
        this.storageError = error;
        this.Zotero.logError(error);
      };
    }

    async start() {
      try {
        this.records = await this.noteStore.start();
      }
      catch (error) {
        this.storageError = error;
        this.Zotero.logError(error);
      }
      this.columnKey = this.Zotero.ItemTreeManager.registerColumn({
        pluginID: this.pluginID, dataKey: "ssCitations", label: "Cited By",
        enabledTreeIDs: ["main"], hidden: false, width: "100", flex: 0, sortReverse: true,
        zoteroPersist: ["width", "hidden", "sortDirection"],
        dataProvider: item => this.columnData(item),
        renderCell: (index, data, column, isFirstColumn, doc) => {
          const span = doc.createElement("span");
          span.className = "cell " + column.className;
          const count = /^1:(\d{16})(:pending)?$/.exec(data);
          span.textContent = data === "0:pending" || count?.[2] ? "…"
            : data === "0:no-match" ? "-" : count ? String(Number(count[1])) : "";
          return span;
        }
      });
      this.updatedColumnKey = this.Zotero.ItemTreeManager.registerColumn({
        pluginID: this.pluginID, dataKey: "ssCitationsUpdated", label: "Citations Updated",
        enabledTreeIDs: ["main"], hidden: false, width: "160", flex: 0, sortReverse: true,
        zoteroPersist: ["width", "hidden", "sortDirection"],
        dataProvider: item => this.updatedColumnData(item),
        renderCell: (index, data, column, isFirstColumn, doc) => {
          const span = doc.createElement("span");
          span.className = "cell " + column.className;
          const date = data.startsWith("1:") ? new Date(data.slice(2)) : null;
          // Match Zotero's Date Added and Date Modified columns.
          span.textContent = date && Number.isFinite(date.getTime())
            ? date.toLocaleString()
            : "";
          return span;
        }
      });
      this.menuKey = this.Zotero.MenuManager.registerMenu({
        pluginID: this.pluginID, menuID: "fetch-ss-citations", target: "main/library/item",
        menus: [{
          menuType: "submenu",
          onShowing: (event, context) => {
            context.menuElem.setAttribute("label", "Semantic Scholar Citations");
            context.setEnabled(!this.busy && !this.stopped && this.eligible(context.items).length > 0);
          },
          menus: [{
            menuType: "menuitem",
            onShowing: (event, context) => {
              context.menuElem.setAttribute("label", "Update citation count");
              if (this.shortcutAvailable()) context.menuElem.setAttribute("acceltext", this.shortcutLabel);
              else context.menuElem.removeAttribute?.("acceltext");
              context.setEnabled(!this.busy && !this.stopped && this.eligible(context.items).length > 0);
            },
            onCommand: (event, context) => {
              void this.updateItems(context.items).catch(error => this.Zotero.logError(error));
            }
          }, {
            menuType: "menuitem",
            onShowing: (event, context) => {
              context.menuElem.setAttribute("label", "Link with record");
              context.setEnabled(!this.busy && !this.stopped && context.items?.length === 1
                && this.eligible(context.items).length === 1);
            },
            onCommand: (event, context) => {
              void this.linkItems(context.items).catch(error => this.Zotero.logError(error));
            }
          }]
        }]
      });
      if (!this.columnKey || !this.updatedColumnKey || !this.menuKey) {
        throw new Error("Could not register the citation columns or menu.");
      }
      if (this.Zotero.Prefs.get(API_KEY_PREF) === undefined) this.Zotero.Prefs.set(API_KEY_PREF, "");
      this.paneID = await this.Zotero.PreferencePanes.register({
        pluginID: this.pluginID, id: "ss-citation-column-preferences",
        label: "Semantic Scholar", src: "preferences.xhtml"
      });
      this.autoObserverID = this.Zotero.Notifier.registerObserver({
        notify: (event, type, ids, extraData) => this.observeImports(event, type, ids, extraData)
      }, ["item"], "semantic-scholar-imports");
      if (this.shortcutLabel) {
        for (const win of this.Zotero.getMainWindows()) this.attachWindow(win);
      }
    }

    get shortcutLabel() {
      if (this.Zotero.isMac) return "⇧⌘U";
      if (this.Zotero.isWin) return "Ctrl+Shift+U";
      return "";
    }

    shortcutAvailable() {
      return !!this.shortcutLabel && !this.Zotero.Keys?.getCommand?.("U");
    }

    itemListFocused(win, event, view) {
      if (!view || win.Zotero_Tabs?.selectedType !== "library") return false;
      const doc = win.document, focus = doc.activeElement;
      if (!this.Zotero.isWin) {
        return !!view.id && focus?.id === view.id && event.target?.id === view.id;
      }
      // Zotero can focus a row or retarget the event to a surrounding XUL element.
      // Keep inline editors and popup controls out of the list shortcut.
      const controls = 'input, textarea, select, textbox, [role="textbox"], menupopup, panel, dialog, iframe, browser';
      if ([focus, event.originalTarget, event.target].some(node =>
        node?.isContentEditable || node?.closest?.(controls))) return false;
      const tree = view.domEl || doc.getElementById?.(view.id);
      const inList = node => !!node && ((view.id && node.id === view.id) || tree?.contains(node));
      if (inList(focus)) return true;
      if (focus && focus !== doc.body && focus !== doc.documentElement) return false;
      return inList(event.originalTarget || event.target);
    }

    attachWindow(win) {
      if (!this.shortcutLabel || this.stopped || win.closed || this.shortcutWindows.has(win)) return;
      const listener = event => {
        if (event.key !== "U" && event.key !== "u"
          && !(this.Zotero.isWin && event.code === "KeyU")) return;
        const accelerator = this.Zotero.isMac
          ? event.metaKey && !event.ctrlKey
          : event.ctrlKey && !event.metaKey;
        if (!accelerator || !event.shiftKey || event.altKey
          || event.repeat || event.defaultPrevented || event.isComposing) return;
        if (this.busy || this.stopped || this.Zotero.locked || !this.shortcutAvailable()) return;
        const pane = win.ZoteroPane;
        if (!this.itemListFocused(win, event, pane?.itemsView)) return;
        const items = pane.getSelectedItems();
        if (!this.eligible(items).length) return;
        event.preventDefault();
        event.stopPropagation();
        void this.updateItems(items).catch(error => this.Zotero.logError(error));
      };
      // On Windows, handle the shortcut before the item tree consumes keydown.
      win.addEventListener("keydown", listener, !!this.Zotero.isWin);
      this.shortcutWindows.set(win, listener);
    }

    detachWindow(win) {
      const listener = this.shortcutWindows.get(win);
      if (!listener) return;
      win.removeEventListener("keydown", listener, !!this.Zotero.isWin);
      this.shortcutWindows.delete(win);
    }

    importable(item) {
      if (!item || item.deleted || item.isFeedItem || !item.isRegularItem()) return false;
      const library = this.Zotero.Libraries.get(item.libraryID);
      return !!library?.editable && ["user", "group"].includes(library.libraryType);
    }

    observeImports(event, type, ids, extraData = {}) {
      if (this.stopped || type !== "item") return;
      if (event === "delete" || event === "trash") {
        for (const id of ids) this.autoImports.delete(id);
        this.scheduleImports();
        return;
      }
      if (!["add", "modify"].includes(event) || extraData.skipAutoSync) return;
      let changed = false;
      for (const id of ids) {
        // Sync conflict restores do not always carry skipAutoSync, but all
        // synced item saves carry this native per-item marker.
        if (extraData[id]?.skipRenameFile) continue;
        let entry = this.autoImports.get(id);
        if (event === "add") {
          let item;
          try { item = this.Zotero.Items.get(id); }
          catch (_) { /* Unloaded items are resolved outside the notifier. */ }
          if (item && !this.importable(item)) continue;
          if (!entry) this.autoImports.set(id, entry = { ready: true });
        }
        if (entry) {
          entry.ready = true;
          changed = true;
        }
      }
      // Native notification callbacks are awaited. Never perform a lookup or
      // save the citation note inside the notifier's transaction/queue.
      if (changed) this.scheduleImports(true);
    }

    scheduleImports(reset = false) {
      const ready = [...this.autoImports.values()].some(entry => entry.ready);
      if (this.autoTimer !== null && (reset || !ready || this.stopped)) {
        this.clearTimeout(this.autoTimer);
        this.autoTimer = null;
      }
      if (this.stopped || this.busy || this.autoTask || !ready || this.autoTimer !== null) return;
      this.autoTimer = this.setTimeout(() => {
        this.autoTimer = null;
        this.autoTask = Promise.resolve().then(() => this.flushImports())
          .catch(error => { if (!this.stopped) this.Zotero.logError(error); })
          .finally(() => {
            this.autoTask = null;
            this.scheduleImports();
          });
      }, 2000);
    }

    async flushImports() {
      if (this.stopped || this.busy) return;
      const batch = [...this.autoImports].filter(([, entry]) => entry.ready);
      if (!batch.length) return;
      for (const [, entry] of batch) entry.ready = false;
      let items;
      try {
        items = await this.Zotero.Items.getAsync(batch.map(([id]) => id));
        if (this.stopped) return;
        await this.Zotero.Items.loadDataTypes(items.filter(item => this.importable(item)), ["itemData", "creators"]);
      }
      catch (error) {
        for (const [id, entry] of batch) {
          if (this.autoImports.get(id) === entry && !entry.ready) this.autoImports.delete(id);
        }
        throw error;
      }
      if (this.stopped) return;
      // A manual command can start while metadata is loading. Leave these
      // imports queued; its finally block will resume them without polling.
      if (this.busy) {
        for (const [id, entry] of batch) {
          if (this.autoImports.get(id) === entry) entry.ready = true;
        }
        return;
      }
      const byID = new Map(items.map(item => [item.id, item]));
      const selected = [];
      for (const [id, entry] of batch) {
        if (this.autoImports.get(id) !== entry) continue;
        const item = byID.get(id);
        if (!this.importable(item)) {
          this.autoImports.delete(id);
          continue;
        }
        entry.ready = false;
        const paper = this.paper(item);
        // Some importers create an empty parent before filling its metadata.
        // Wait for its next modify event rather than repeatedly scheduling it.
        if (!paper.title) continue;
        if (this.cached(item, paper)) {
          this.autoImports.delete(id);
          continue;
        }
        selected.push({ item, entry, signature: this.signature(paper) });
      }
      if (!selected.length) return;
      await this.updateItems(selected.map(job => job.item), true);
      if (this.stopped) return;
      for (const { item, entry, signature } of selected) {
        if (this.autoImports.get(item.id) !== entry) continue;
        if (this.importable(item) && this.signature(this.paper(item)) !== signature) {
          entry.ready = true;
        }
        else {
          // Successes and unchanged failures both leave the queue. A failed
          // lookup can be retried explicitly through the existing menu.
          this.autoImports.delete(item.id);
        }
      }
    }

    field(item, name) {
      try { return String(item.getField(name) || ""); }
      catch (_) { return ""; }
    }

    paper(item) {
      const fields = {};
      for (const name of ["DOI", "url", "archiveLocation", "archiveID"]) fields[name] = this.field(item, name);
      const primary = this.Zotero.CreatorTypes?.getPrimaryIDForType(item.itemTypeID) || 1;
      return {
        title: this.match.plainTitle(this.field(item, "title")),
        year: (this.field(item, "date").match(/\b[12]\d{3}\b/) || [])[0] || null,
        authors: item.getCreators().filter(creator => creator.creatorTypeID === primary || creator.creatorTypeID === 1)
          .map(creator => creator.lastName).filter(Boolean),
        identifiers: this.match.identifiers(fields)
      };
    }

    eligible(items) {
      return (items || []).filter(item => item.isRegularItem() && this.match.plainTitle(this.field(item, "title")));
    }

    key(item) { return item.libraryID + ":" + item.key; }

    signature(paper) {
      return JSON.stringify([this.match.normalizeTitle(paper.title), paper.identifiers]);
    }

    cached(item, paper = this.paper(item)) {
      const record = this.records[this.key(item)];
      return record && record.title === this.match.normalizeTitle(paper.title)
        && JSON.stringify(record.identifiers) === JSON.stringify(paper.identifiers) ? record : null;
    }

    columnData(item) {
      if (!item.isRegularItem()) return "0";
      const record = this.cached(item);
      const pending = this.pending.has(this.key(item));
      if (record?.status === "no-match") return pending ? "0:pending" : "0:no-match";
      // Zotero reverses its special empty-string ordering in descending mode.
      // A nonempty category key keeps every known count (including zero) above
      // unknown values. Rendering hides the category and pending-state suffix.
      const value = record ? "1:" + String(record.count).padStart(16, "0") : "0";
      return value + (pending ? ":pending" : "");
    }

    updatedColumnData(item) {
      if (!item.isRegularItem()) return "0";
      const updatedAt = this.cached(item)?.updatedAt;
      const time = typeof updatedAt === "string" ? Date.parse(updatedAt) : NaN;
      // Sort by the actual UTC instant, independently of local display and
      // repeated wall-clock times at the end of daylight saving time.
      return Number.isFinite(time) ? "1:" + new Date(time).toISOString() : "0";
    }

    refresh() {
      if (!this.stopped && this.columnKey) this.Zotero.ItemTreeManager.refreshColumns();
    }

    async updateItems(items, automatic = false) {
      if (this.busy || this.stopped) return;
      const selected = [...new Map(this.eligible(items).map(item => [this.key(item), item])).values()];
      if (!selected.length) return;
      if (!automatic) for (const item of selected) this.autoImports.delete(item.id);
      this.busy = true;
      this.retryBudgetMs = RETRY_BUDGET_MS;
      this.activeTask = this.updateSelected(selected, automatic);
      try { await this.activeTask; }
      catch (error) {
        this.Zotero.logError(error);
        if (!this.stopped) this.Zotero.alert(this.Zotero.getMainWindow(), "Semantic Scholar", error.message);
      }
      finally {
        this.pending.clear();
        this.busy = false;
        this.activeTask = null;
        this.refresh();
        this.scheduleImports();
      }
    }

    recordID(value) {
      const text = String(value || "").trim();
      if (validID(text)) return text.toLowerCase();
      // Only extract an ID; never request a URL supplied through the dialog.
      const link = text.match(/^https?:\/\/(?:www\.)?semanticscholar\.org\/paper\/(?:[^\s/?#]+\/)?([a-f0-9]{40})\/?(?:[?#][^\s]*)?$/i);
      return link ? link[1].toLowerCase() : null;
    }

    async linkItems(items) {
      if (this.busy || this.stopped || items?.length !== 1) return;
      const selected = this.eligible(items);
      if (selected.length !== 1) return;
      this.busy = true;
      this.retryBudgetMs = RETRY_BUDGET_MS;
      // Native dialogs run a nested event loop. Publish the task first so
      // shutdown can wait for it even while the input dialog is still open.
      this.activeTask = Promise.resolve().then(() => this.linkSelected(selected[0]));
      try { await this.activeTask; }
      catch (error) {
        this.Zotero.logError(error);
        if (!this.stopped) this.Zotero.alert(this.Zotero.getMainWindow(), "Semantic Scholar Citations", error.message);
      }
      finally {
        this.pending.clear();
        this.busy = false;
        this.activeTask = null;
        this.refresh();
        this.scheduleImports();
      }
    }

    async linkSelected(item) {
      this.checkRunning();
      if (this.storageError) throw new Error("Could not read the Semantic Scholar citation data note.\n"
        + this.storageError.message);
      const job = { item, paper: this.paper(item), key: this.key(item), done: false };
      const checkItem = () => {
        this.checkRunning();
        if (item.deleted || !item.isRegularItem() || this.key(item) !== job.key
            || this.signature(this.paper(item)) !== this.signature(job.paper)) {
          throw new Error("The item changed during the lookup. Please try again.");
        }
      };
      const window = this.Zotero.getMainWindow();
      const input = { value: "" };
      if (!this.promptService.prompt(window, "Semantic Scholar Citations",
        "Paste a Semantic Scholar paper link or paper ID.", input, null, { value: false })) return;
      checkItem();
      const id = this.recordID(input.value);
      if (!id) throw new Error("Enter a Semantic Scholar paper link or a 40-character paper ID.");
      this.pending.add(job.key);
      this.refresh();
      const result = await this.request("GET", "/paper/" + id + "?fields=" + SEARCH_FIELDS);
      checkItem();
      if (result === null) throw new Error("No Semantic Scholar record was found for this paper ID.");
      if (!this.validResult(result) || !this.match.normalizeTitle(result.title) || !this.identifies(id, result)) {
        throw new Error("Semantic Scholar returned an invalid record or citation count.");
      }
      const authors = (Array.isArray(result.authors) ? result.authors : [])
        .map(author => typeof author?.name === "string" ? author.name : "").filter(Boolean).join(", ");
      const year = Number.isInteger(result.year) ? String(result.year) : "Not available";
      const message = "Use this Semantic Scholar record's citation count for this update?\n"
        + "Future updates will search again using the Zotero item's identifiers and title.\n\n"
        + "Zotero item:\n" + job.paper.title + "\n\n"
        + "Semantic Scholar record:\n" + this.match.plainTitle(result.title) + "\n\n"
        + "Authors: " + (authors || "Not available") + "\nYear: " + year
        + "\nCited By: " + result.citationCount;
      if (!this.promptService.confirm(window, "Semantic Scholar Citations", message)) return;
      checkItem();
      // The explicit choice applies to this lookup only. Do not retain the
      // Semantic Scholar ID or pin subsequent updates to this record.
      const saved = await this.commit([{ job, result }]);
      if (!saved.length) throw new Error("The item changed during the lookup. Please try again.");
    }

    validResult(result) {
      return result && validID(result.paperId) && typeof result.title === "string"
        && Number.isSafeInteger(result.citationCount) && result.citationCount >= 0;
    }

    identifies(id, result) {
      if (!result || !validID(result.paperId)) return false;
      if (validID(id)) return id.toLowerCase() === result.paperId.toLowerCase();
      const external = result.externalIds || {};
      const ids = this.match.identifiers({ DOI: external.DOI, archiveID: external.ArXiv });
      return ids.some(other => other.toLowerCase() === id.toLowerCase());
    }

    importJobActive(job) {
      return !job.autoEntry || (this.autoImports.get(job.item.id) === job.autoEntry && this.importable(job.item));
    }

    async commit(matches) {
      this.checkRunning();
      const accepted = matches.filter(({ job }) => this.importJobActive(job)
        && this.signature(this.paper(job.item)) === this.signature(job.paper));
      if (!accepted.length) return [];
      const updated = {};
      for (const { job, result } of accepted) {
        updated[job.key] = {
          title: this.match.normalizeTitle(job.paper.title), identifiers: job.paper.identifiers,
          count: result.citationCount, updatedAt: new Date(this.now()).toISOString()
        };
      }
      await this.writeRecords(updated);
      for (const { job } of accepted) {
        job.done = true;
        this.pending.delete(job.key);
      }
      this.refresh();
      return accepted;
    }

    async commitNoMatch(job) {
      this.checkRunning();
      if (!this.importJobActive(job) || this.signature(this.paper(job.item)) !== this.signature(job.paper)) return false;
      // Keep any previous count, but distinguish a
      // confirmed missing title match from an unqueried item or request error.
      const previous = this.cached(job.item, job.paper);
      const record = {
        title: this.match.normalizeTitle(job.paper.title), identifiers: job.paper.identifiers,
        ...(Number.isSafeInteger(previous?.count) && previous.count >= 0 ? { count: previous.count } : {}),
        status: "no-match", updatedAt: new Date(this.now()).toISOString()
      };
      await this.writeRecords({ [job.key]: record });
      return true;
    }

    async writeRecords(updated) {
      this.checkRunning();
      // Persist only this update's changes, allowing the note store to merge
      // data that arrived through sync while the API request was running.
      this.saveTask = this.noteStore.write(updated);
      this.records = await this.saveTask;
    }

    async searchTitleCandidates(query) {
      const readCandidates = (response, allowMissing, limit = Infinity) => {
        if (response === null && allowMissing) return [];
        // Relevance search omits data entirely for some successful zero-hit
        // responses. Accept an explicit zero total, not an arbitrary empty body.
        if (response?.total === 0 && response.data === undefined) return [];
        if (!response || !Array.isArray(response.data) || response.data.length > limit) {
          throw new Error("Semantic Scholar returned an invalid title search response.");
        }
        return response.data;
      };
      const primary = readCandidates(await this.request("GET",
        "/paper/search/match?query=" + encodeURIComponent(query) + "&fields=" + SEARCH_FIELDS), true);
      if (primary.length) return primary;
      // The closest-title endpoint can return no result even when relevance
      // search finds the paper. Check the first 100 relevance-ranked candidates
      // using the same title rules, without persisting or guessing a paper ID.
      // The relevance endpoint does not handle hyphenated query terms reliably.
      const fallbackQuery = query.replace(/[-\u2010-\u2015\u2212]/g, " ").replace(/\s+/g, " ").trim();
      const queries = [fallbackQuery];
      const colon = fallbackQuery.search(/[:\uff1a]/);
      const subtitle = colon >= 0 ? fallbackQuery.slice(colon + 1).trim() : "";
      // A renamed or joined method name can prevent retrieval. Only after an
      // empty full-title search, try its subtitle; verify against the original
      // complete title in updateSelected, never against this shortened query.
      if (subtitle && subtitle !== fallbackQuery) queries.push(subtitle);
      for (const searchQuery of queries) {
        const candidates = readCandidates(await this.request("GET", "/paper/search?query="
          + encodeURIComponent(searchQuery) + "&limit=100&fields=" + SEARCH_FIELDS), false, 100);
        if (candidates.length) return candidates;
      }
      return [];
    }

    async updateSelected(items, automatic = false) {
      if (this.storageError) throw new Error("Could not read the Semantic Scholar citation data note.\n"
        + this.storageError.message);
      const jobs = items.map(item => {
        const paper = this.paper(item);
        return { item, paper, key: this.key(item), ids: [...new Set(paper.identifiers)], done: false,
          autoEntry: automatic ? this.autoImports.get(item.id) : null };
      });
      for (const job of jobs) this.pending.add(job.key);
      this.refresh();
      const failures = [];
      try {
        // Resolve the item's current DOI/arXiv identifiers afresh on every
        // update. Never reuse a previous automatic match's Semantic Scholar ID.
        // Null results fall through to the
        // next identifier, then to title search, without discarding old values.
        while (jobs.some(job => !job.done && this.importJobActive(job) && job.ids.length)) {
          this.checkRunning();
          const groups = new Map();
          for (const job of jobs.filter(job => !job.done && this.importJobActive(job) && job.ids.length)) {
            const id = job.ids.shift();
            if (!groups.has(id)) groups.set(id, []);
            groups.get(id).push(job);
          }
          const entries = [...groups];
          for (let offset = 0; offset < entries.length; offset += 500) {
            const chunk = entries.slice(offset, offset + 500);
            const response = await this.request("POST", "/paper/batch?fields=" + BATCH_FIELDS, { ids: chunk.map(([id]) => id) });
            if (!Array.isArray(response) || response.length !== chunk.length) {
              throw new Error("Semantic Scholar returned an incomplete batch response.");
            }
            const matches = [];
            for (let i = 0; i < chunk.length; i++) {
              const [id, group] = chunk[i];
              const result = response[i];
              // Verify identifiers as well as position so a shifted response
              // cannot silently attach another paper's count to this item.
              if (!this.validResult(result) || !this.identifies(id, result)) continue;
              for (const job of group) matches.push({ job, result });
            }
            if (matches.length) await this.commit(matches);
          }
        }

        const searches = new Map();
        for (const job of jobs.filter(job => !job.done)) {
          this.checkRunning();
          if (!this.importJobActive(job)) {
            this.pending.delete(job.key);
            continue;
          }
          if (this.signature(this.paper(job.item)) !== this.signature(job.paper)) {
            failures.push({ title: job.paper.title, message: "The title or identifiers changed during the lookup. Please try again." });
          }
          else {
            const query = this.match.plainTitle(job.paper.title);
            if (!searches.has(query)) {
              try {
                searches.set(query, await this.searchTitleCandidates(query));
              }
              catch (error) {
                if (error.name !== "PaperQueryError") throw error;
                if (this.importJobActive(job)) failures.push({ title: job.paper.title, message: error.message });
                this.pending.delete(job.key);
                this.refresh();
                continue;
              }
            }
            if (!this.importJobActive(job)) {
              this.pending.delete(job.key);
              continue;
            }
            const candidates = searches.get(query);
            const result = this.match.chooseTitleMatch(job.paper, candidates);
            if (this.validResult(result)) {
              const saved = await this.commit([{ job, result }]);
              if (!saved.length) failures.push({ title: job.paper.title, message: "The item changed during the lookup. Please try again." });
            }
            else {
              const validCandidates = candidates.every(candidate => candidate && validID(candidate.paperId)
                && typeof candidate.title === "string" && this.match.normalizeTitle(candidate.title));
              const matchingTitle = candidates.some(candidate => candidate
                && this.match.matchesTitle(job.paper, candidate));
              let message;
              if (!validCandidates) {
                message = "Semantic Scholar returned invalid paper data.";
              }
              else if (!matchingTitle) {
                const saved = await this.commitNoMatch(job);
                if (!saved) message = "The item changed during the lookup. Please try again.";
                else if (!candidates.length) {
                  message = "Semantic Scholar returned no matching paper for this title.";
                }
                else {
                  const titles = [...new Set(candidates.map(candidate => this.match.plainTitle(candidate.title)))];
                  message = "No title match was found on Semantic Scholar. Returned "
                    + (titles.length === 1 ? "title: " : "titles: ")
                    + titles.slice(0, 3).map(title => '"' + title + '"').join("; ")
                    + (titles.length > 3 ? "; ... (" + (titles.length - 3) + " more titles)." : ".");
                }
              }
              else if (result) {
                message = "The matching paper has no valid citation count.";
              }
              else {
                message = "Could not uniquely verify the matching Semantic Scholar record.";
              }
              if (message) failures.push({ title: job.paper.title, message });
            }
          }
          this.pending.delete(job.key);
          this.refresh();
        }
      }
      catch (error) {
        if (this.stopped || error.name === "AbortError") throw error;
        throw new Error(error.message + "\n\nUpdated: " + jobs.filter(job => job.done).length
          + "." + (failures.length ? "\n\n" + failures.map(f => f.title + ":\n" + f.message).join("\n\n") : ""));
      }
      if (failures.length) {
        throw new Error("Lookup complete. Updated: " + jobs.filter(job => job.done).length + ". Failed: " + failures.length + ".\n\n"
          + failures.map(f => f.title + ":\n" + f.message).join("\n\n"));
      }
    }

    async request(method, path, body) {
      // One retry budget per command, across all chunks and title lookups.
      // Normal first-attempt successes never consume it.
      const start = this.now();
      const deadline = start + this.retryBudgetMs;
      let retryAt = this.rateLimitUntil;
      let failure = retryAt > start ? new Error(RATE_LIMIT_MESSAGE) : null;
      for (let attempt = 0; ; attempt++) {
        this.checkRunning();
        const sendAt = Math.max(this.nextRequestAt, retryAt);
        if (failure && sendAt >= deadline) throw failure;
        let now = this.now();
        while (now < sendAt) {
          await this.delay(sendAt - now);
          now = this.now();
        }
        this.checkRunning();
        if (failure && now >= deadline) throw failure;
        this.nextRequestAt = now + 1100;
        const configuredKey = this.Zotero.Prefs.get(API_KEY_PREF);
        const apiKey = typeof configuredKey === "string" ? configuredKey.trim() : "";
        if (/[\r\n]/.test(apiKey)) {
          throw new Error("Invalid S2 API Key. Please check it in Preferences > Semantic Scholar.");
        }
        let xhr;
        let networkError;
        try {
          xhr = await this.Zotero.HTTP.request(method, BASE + path, {
            ...(body ? { body: JSON.stringify(body) } : {}),
            headers: {
              Accept: "application/json", ...(body ? { "Content-Type": "application/json" } : {}),
              ...(apiKey ? { "x-api-key": apiKey } : {})
            },
            responseType: "json", successCodes: false,
            timeout: failure ? Math.min(30000, deadline - now) : 30000,
            errorDelayMax: 0, noRetryOnThrottle: true, anon: true, debug: false, followRedirects: false,
            cancellerReceiver: cancel => { this.cancelRequest = cancel; }
          });
        }
        catch (error) { networkError = error; }
        finally { this.cancelRequest = null; }
        this.checkRunning();
        const received = this.now();
        if (failure) {
          this.retryBudgetMs = Math.max(0, deadline - received);
          if (received > deadline && xhr?.status !== 429) throw failure;
        }
        if (xhr?.status === 200) return xhr.response;
        if (xhr?.status === 404 && method === "GET" && path.split("?")[0] !== "/paper/search") return null;
        const status = xhr?.status || 0;
        // The batch API can reject an entire set of unrecognized IDs with
        // this specific 400 instead of returning null entries. Keep each
        // paper unresolved so it can try another ID, then its exact title.
        if (status === 400 && method === "POST" && path.split("?")[0] === "/paper/batch"
            && xhr.response?.error === "No valid paper ids given"
            && Array.isArray(body?.ids) && body.ids.length > 0 && body.ids.length <= 500) {
          return body.ids.map(() => null);
        }
        if (method === "GET" && ["/paper/search/match", "/paper/search"].includes(path.split("?")[0])
            && [400, 414, 422].includes(status)) {
          const error = new Error("Semantic Scholar rejected this title query (" + status + "). The item was skipped. Please check its title.");
          error.name = "PaperQueryError";
          throw error;
        }
        if (status === 401 || status === 403) {
          throw new Error("Semantic Scholar denied access (" + status + "). "
            + (apiKey ? "Please check your S2 API Key in Preferences > Semantic Scholar."
              : "Please try again later or enter an S2 API Key in Preferences > Semantic Scholar."));
        }
        let retryAfter = 0;
        const header = xhr?.getResponseHeader?.("Retry-After");
        if (header) {
          retryAfter = /^\d+(?:\.\d+)?$/.test(header.trim())
            ? Math.ceil(Number(header) * 1000) : Date.parse(header) - received;
          if (!Number.isFinite(retryAfter)) retryAfter = 0;
        }
        if (status === 429) {
          // Keep the cooldown across clicks even if this run cannot wait for it.
          const pause = RATE_LIMIT_DELAYS[Math.min(attempt, RATE_LIMIT_DELAYS.length - 1)];
          this.rateLimitUntil = received + Math.max(pause, retryAfter);
          failure = new Error(RATE_LIMIT_MESSAGE);
          if (attempt >= RATE_LIMIT_DELAYS.length) throw failure;
          retryAt = this.rateLimitUntil;
        }
        else {
          const retryable = !!networkError || status === 0 || status >= 500;
          failure = new Error("The Semantic Scholar request failed"
            + (status ? " (" + status + ")" : " (network unavailable or request timed out)") + ".");
          if (!retryable || attempt >= 2) throw failure;
          retryAt = received + Math.max(5000 * (2 ** attempt), retryAfter);
        }
      }
    }

    checkRunning() {
      if (this.stopped) {
        const error = new Error("Lookup canceled.");
        error.name = "AbortError";
        throw error;
      }
    }

    delay(ms) {
      this.checkRunning();
      return new Promise((resolve, reject) => {
        const waiter = { reject, timer: null };
        waiter.timer = this.setTimeout(() => { this.waiters.delete(waiter); resolve(); }, ms);
        this.waiters.add(waiter);
      });
    }

    async stop() {
      this.stopped = true;
      for (const win of this.shortcutWindows.keys()) this.detachWindow(win);
      if (this.autoObserverID) this.Zotero.Notifier.unregisterObserver(this.autoObserverID);
      this.autoObserverID = null;
      if (this.autoTimer !== null) this.clearTimeout(this.autoTimer);
      this.autoTimer = null;
      this.autoImports.clear();
      if (this.cancelRequest) {
        try { this.cancelRequest(); }
        catch (_) { /* The request may have finished just before shutdown. */ }
      }
      for (const waiter of this.waiters) {
        this.clearTimeout(waiter.timer);
        const error = new Error("Lookup canceled.");
        error.name = "AbortError";
        waiter.reject(error);
      }
      this.waiters.clear();
      if (this.paneID) this.Zotero.PreferencePanes.unregister(this.paneID);
      this.paneID = null;
      if (this.menuKey) this.Zotero.MenuManager.unregisterMenu(this.menuKey);
      if (this.columnKey) this.Zotero.ItemTreeManager.unregisterColumn(this.columnKey);
      if (this.updatedColumnKey) this.Zotero.ItemTreeManager.unregisterColumn(this.updatedColumnKey);
      this.menuKey = null;
      this.columnKey = null;
      this.updatedColumnKey = null;
      if (this.activeTask) await this.activeTask.catch(() => {});
      if (this.autoTask) await this.autoTask.catch(() => {});
      await this.saveTask.catch(() => {});
      await this.noteStore.stop();
    }
  }

  root.SSCitationColumn = SSCitationColumn;
  if (typeof module !== "undefined" && module.exports) module.exports = SSCitationColumn;
})(globalThis);
