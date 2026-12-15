# Semantic Scholar Citations

A minimalist plugin for Zotero citation counts, powered exclusively by **Semantic Scholar**. Almost zero configuration: install and use; an API key is optional.

## Features

- **Cited By** — citation counts in the item list, with numeric sorting.
- **Citations Updated** — the last saved update time, using the same local date and time format as Zotero's Date Added and Date Modified columns.
- **Automatic updates on import** — newly added papers are queued after a two-second quiet period; consecutive imports are combined. Synced items do not trigger new requests.
- **Update citation count** — refresh one or more selected papers from the right-click **Semantic Scholar Citations** menu. With the item list focused, press **Ctrl+Shift+U** on Windows or **⌘⇧U** on macOS.
- **Link with record** — paste a Semantic Scholar paper link or ID and confirm the record to fetch its count once. Future updates search again; the link is not retained.
- **Cross-device sync** — results are stored in a standalone **Semantic Scholar Citation Data** note and travel with normal Zotero data sync. Keep this note intact. Extra and bibliographic fields remain untouched.

## Installation

Requires **Zotero 10**.

1. Download the `.xpi` from the [latest release](https://github.com/linfeng-du/semantic-scholar-citations/releases/latest).
2. In Zotero, choose **Tools → Plugins → gear menu → Install Plugin From File…**.
3. Import papers, or select existing papers and choose **Semantic Scholar Citations → Update citation count**. Enable the columns from the column header menu if needed.

**Upgrading from 1.0.0 or 1.0.1?** Install the latest `.xpi` once using the steps above. Starting with 1.0.2, Zotero can update the plugin from GitHub Releases automatically or via **Tools → Plugins → gear menu → Check for Updates**.

The only optional setting is **Preferences → Semantic Scholar → S2 API Key:**. Without a key, requests use anonymous access. Both modes are subject to Semantic Scholar's rate limits. Keys stay in each device's local settings.

## How lookup works

Each update resolves the record afresh; Semantic Scholar paper IDs are never saved.

1. **Identifiers:** try DOI, then an arXiv ID only if the Zotero item itself contains one—in its arXiv URL, archive fields, or `10.48550/arXiv.…` DOI. This depends on the fields, not the item type. The plugin never searches for a separate arXiv version or reads Extra. Missing or unresolved identifiers fall back to title lookup.
2. **Full title:** query `/paper/search/match`. Only if it returns no candidates, query `/paper/search` with the full title.
3. **Subtitle:** only if the full-title relevance search is also empty and the title contains a colon, query `/paper/search` with the text after the first colon.

Each relevance search checks up to 100 results. The first nonempty candidate list ends retrieval, even if its candidates are rejected or ambiguous. Candidates are always compared with the **original full Zotero title**.

Title comparison normalizes formatting, case, punctuation, letter/digit spacing, and word-internal apostrophes. After normalization:

| Title length | Allowed word edits |
| --- | ---: |
| Zotero title has at least 13 words | Up to 4 |
| Otherwise, both titles have at least 6 words | Up to 1 |
| All other cases | Exact match |

An edit is one word insertion, deletion, or substitution. Exact matches take priority. Multiple different matching records remain ambiguous; authors and years are not used as filters.

Identifier queries combine up to 500 IDs per request; title queries run individually. Requests run sequentially, at least 1.1 seconds apart. New imports wait for any active lookup. There is no periodic refresh or startup scan of existing papers.

If Semantic Scholar rate-limits a request (HTTP 429), the plugin retries after 4, 8, 16 and 24 seconds, waiting longer if the server asks. All papers in one update share a **60-second retry budget**, including time spent on the affected requests. Ordinary batch processing can take longer. If the next retry cannot fit, the update stops and the cooldown still applies to the next click.

## Results

`0` means zero citations; `-` means a completed lookup found no acceptable title match, with the reason reported. Unqueried papers remain blank. Ambiguity, invalid responses, and request failures preserve saved data. Per-paper failures are skipped; persistent service errors stop the run. Failed automatic lookups can be retried manually.

Primarily tested on **LLM-related literature**. Issues and feedback are welcome, especially for matching problems in other fields.

## Development

`src/` contains the plugin, `tests/` the dependency-free tests, and `scripts/` the build script. With Node.js and Python 3 installed:

```sh
node tests/test-matching.cjs
node tests/test-main.cjs
node tests/test-note-store.cjs
python3 scripts/build.py
```

Tests simulate Zotero and require no library or API key. The build creates an `.xpi` and a matching `updates.json` in `dist/`.

To publish, bump the version in `src/manifest.json` and push an annotated `vX.Y.Z` tag on that commit. GitHub Actions checks the version, runs the tests and publishes both files in a GitHub Release using the tag message as release notes.
