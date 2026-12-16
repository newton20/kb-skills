---
name: kb-ingest
description: Ingest URLs into the knowledge base raw/ folder. Use when asked to "add source", "ingest", "fetch tweet", "add URL", "import article", or "kb ingest".
argument-hint: "[URL or path to URL list file]"
---

# Ingest Sources

<input> #$ARGUMENTS </input>

**If the input above is empty, ask the user:** "What URL(s) would you like to ingest? Provide a single URL or path to a file containing URLs."

## Prerequisites

Check that these exist:
- `.env` with the keys for the sources you ingest (check key *names* only, never print values):
  - `X_BEARER_TOKEN` — X API v2, the first choice for every X post. Set it in `.env`, or set `KB_ENV_FILE=<path>` in `.env` to a file that holds it. Prefer a dedicated X credentials file over a file that mixes many services' secrets.
  - `SCRAPECREATORS_API_KEY` — fallback for X posts when the X API fails.
  - `GITHUB_TOKEN` (optional) — GitHub issues and pull requests. Without it the GitHub API allows 60 requests an hour per IP, which shared networks often use up. If the `gh` CLI is logged in, pass a token for the run instead of saving one: `GITHUB_TOKEN=$(gh auth token) node scripts/ingest.js <input>` (never print the token).
  - `XAI_API_KEY` — last resort (Grok). **This is not an X API key:** `XAI_API_KEY` authenticates to `api.x.ai` (the Grok model) and cannot read posts from `api.x.com`. If X posts are going to Grok, the missing key is `X_BEARER_TOKEN`.
- `scripts/ingest.js` — must include PDF handling (`arxivPdfToHtmlUrl`, `fetchViaPdftotext`, `fetch_method: arxiv_html_alt`), KB_ENV_FILE whitespace tolerance, X-API-first ingestion (`fetchViaXApi`, `saveXApiPost`, `downloadPostImages`), reply fetching (`fetchXReplies`), the `--refetch` flag, `--from-json` (`ingestFromJson`), Hacker News items (`fetchHnItem`), GitHub issues and pull requests (`fetchGitHubIssue`) and collision-safe file names (`webRawFilename`, `claimRawFilename`). If the local `scripts/ingest.js` predates these features, re-run `/kb-init` to refresh or copy the updated file from this repo.
- `raw/` directory
- For PDF sources: `pdftotext` on PATH (poppler-utils / xpdf). Git-for-Windows bundles it at `C:\Program Files\Git\mingw64\bin\pdftotext.exe`. macOS: `brew install poppler`. Ubuntu: `apt install poppler-utils`.

If any are missing, tell the user: "Knowledge base not initialized. Run /kb-init first." and create `raw/`, `wiki/`, `outputs/` if they don't exist.

## Execution

Run the ingest script:

```bash
node scripts/ingest.js <input>
```

Where `<input>` is the user's URL or file path from the arguments. Pass X URLs as `https://x.com/<handle>/status/<id>?s=20`: the manifest is keyed by URL, and share tokens (`a=`, `t=`) identify the sharer and should not be stored or sent to third parties. An X post already fetched under another URL (for example with or without `?s=20`) is matched by its post ID and skipped; with `--refetch` its existing entry is updated.

Options:
- `--refetch` — fetch again and overwrite a source that is already in the manifest (pass the URL exactly as the manifest has it). The new file starts at `status: raw`, so `/kb-compile` reads it again. For X posts a re-fetch uses the X API only; for web pages it skips the Grok fallback. If the fetch fails, the existing file and its manifest entry are kept.
- `--no-replies` — X posts: do not fetch the replies.
- `--from-json <file-or-folder>` — build X post files from X API responses that someone else fetched and saved, so this KB's X token is not needed. Use it when a contributor with their own X access sends saved responses. The file format is documented above `ingestFromJson` in `scripts/ingest.js`. Each file holds the URL, who saved it (`saved_by`), when (`saved_at`), the unmodified `GET /2/tweets/<id>` body and, optionally, the unmodified search pages for the replies. The same parsing code runs as for a live fetch. The output records `saved_by`, `saved_at` and `saved_response`, and a copy of the responses goes to `raw/json/`, so the file can be rebuilt and compared. Files that are not plain X API responses are rejected: wrong post ID, missing fields, created times that disagree with the post ID, media off `pbs.twimg.com`. Run with `--dry-run` first to check files without writing anything. Validation cannot prove a response is genuine, so test a new contributor on posts already fetched through the X API and compare the text.

## X Posts

Sources are tried in this order, and the saved file records which one was used in `source_method`:

1. **X API v2** (`x_api_v2_article_plain_text`, `x_api_v2_note_tweet_text`, `x_api_v2_text`) — source of record for Articles, long posts and regular posts. Full text, true post date, links, and images at original size in `raw/images/` (videos save a thumbnail only; images inside an Article body are not downloaded).
2. **ScrapeCreators** (no `source_method`) — used only if the X API fails.
3. **xAI Grok** (`xai_grok_fallback`, `verified: false`) — a language model's reconstruction, not a fetch. No images, and the text, numbers, replies and `type` may be wrong.

**Replies.** When the X API path succeeds, the script also saves the replies below the post in a `## Replies` section, oldest first, with the author's own replies listed apart from everyone else's. Frontmatter `replies_fetched` gives the count. The replies come from X API search on `conversation_id`:
- Posts under about a week old use recent search. Older posts use full-archive search, which the X app's access level must include.
- At most 100 replies per group (the author's, everyone else's). Search returns the newest replies first, so when the cap cuts a group off, the oldest replies are the ones missing; the section says when that happened. Search can also miss replies, for example from protected accounts.
- X bills every post the search returns, so replies are most of an ingest's cost: up to 200 extra reads per post. Use `--no-replies` for bulk ingests that do not need them.
- If the search fails, the post is still saved and the section says why the replies are missing.
- Replies from other accounts are claims by those accounts. They are not checked.

## Hacker News

`news.ycombinator.com/item?id=<n>` URLs go to the Hacker News Algolia API (`hn.algolia.com/api/v1/items/<n>`), not the HTML page. The file `raw/news-ycombinator-com-item-<n>.md` holds the post (title, linked URL, points, any text) and the whole comment tree, with nesting shown as quote depth and a permalink on every comment. Frontmatter: `type: forum-thread`, `source_method: hn_algolia_api`, `comments_fetched`. A comment URL saves that comment and its replies, with a link to the thread. Comments are their authors' claims; attribute them by handle.

## GitHub Issues and Pull Requests

`github.com/<owner>/<repo>/issues/<n>` and `/pull/<n>` URLs go to the GitHub API, not the repo README. The file `raw/github-com-<owner>-<repo>-issue-<n>.md` (or `-pr-<n>.md`) holds the title, state (`open`, `closed` or `merged`), labels, the body and every conversation comment with its permalink (up to 1,000). Inline code-review comments on a pull request are not included. Frontmatter: `type: github-issue` or `github-pr`, `source_method: github_api`, `issue_state`, `comments_fetched`. Other GitHub URLs (a repo, `/tree/...`, `/blob/...`) still save the repo's README.

## File Names

Web pages and PDFs are saved as `<host>-<path>.md`, plus the query string when the URL has one, leaving out tracking parameters such as `utm_*`, `ref`, `s` and `t` (`example.com/blog?p=12` → `example-com-blog-12.md`). URLs without a query string keep the names they always had. If the file already holds a different source, the new file gets a short hash of its URL instead of overwriting it (the run prints `Note: raw/... holds another source`). A `--refetch` of the same URL overwrites its own file.

## Error Handling

If the script reports errors:
- **Missing API key**: Tell user which key is missing and where to get it
- **`X_BEARER_TOKEN not set`**: The X API was skipped. Tell the user; `XAI_API_KEY` does not substitute for it.
- **X API `HTTP 401` / `403` / `429`**: Bearer token invalid, app lacks access, or rate limit reached. Check the app at developer.x.com.
- **`Replies not fetched: ...`**: The post was saved without replies. `HTTP 403` on an older post usually means the X app has no full-archive search; `HTTP 429` is the search rate limit. Re-fetch later with `--refetch` if the replies matter.
- **API credit exhaustion** (ScrapeCreators `HTTP 402`): Tell user to check ScrapeCreators dashboard
- **`Saved UNVERIFIED Grok reconstruction`**: Not a success yet. Fix the X API access and re-fetch with `--refetch`. If that is not possible, check the saved text against an independent copy before reporting it as ingested: `https://cdn.syndication.twimg.com/tweet-result?id=<id>&token=a` confirms author, date, media and the first ~170 characters.
- **GitHub `HTTP 403` / `429` with "API rate limit exceeded"**: the unauthenticated limit (60 requests an hour per IP) is used up. Re-run with `GITHUB_TOKEN` set; see Prerequisites.
- **Network timeout**: Suggest retry with the same URL
- **`pdftotext not installed on PATH`**: poppler-utils / xpdf is missing. Git-for-Windows ships it at `C:\Program Files\Git\mingw64\bin\pdftotext.exe`; otherwise `brew install poppler` (macOS) or `apt install poppler-utils` (Linux).

## PDF Sources

The ingest script detects PDF URLs (any `*.pdf` or `arxiv.org/pdf/<id>` path) and processes them through a two-stage chain:

1. **arxiv HTML alternative** — For `arxiv.org/pdf/<id>` URLs, the script first tries `arxiv.org/html/<id>`. When available, this is preferred (cleaner structure, smaller, no layout artifacts). Recorded as `fetch_method: arxiv_html_alt`.
2. **`pdftotext` extraction** — If the HTML version returns 404 (common for brand-new papers) or the URL isn't an arxiv paper, the script downloads the PDF and runs `pdftotext <file> -` (reading-order mode — **not** `-layout`, which interleaves columns on 2-column academic papers). Recorded as `fetch_method: pdftotext`.

**Known pdftotext quirks:**
- Some xpdf builds (including the one bundled with Git-for-Windows) return exit code 99 for `pdftotext -v`. Don't use `-v` to probe for availability; run the extraction and surface an install hint only on `ENOENT` / exit 127 / "not recognized."
- The `-layout` flag preserves visual column positions but jumbles reading order on 2-column PDFs. Default mode (no flag) flows columns top-to-bottom, which reads correctly for arxiv-style papers.

**Manual override**: if a paper extracts poorly, fetch via `arxiv.org/abs/<id>` (abstract page) or ask the user for an alternate URL.

## After Ingestion

1. Show the ingest summary (fetched/skipped/failed counts). If any file has `source_method: xai_grok_fallback`, say so and follow **Error Handling** before calling it ingested.
2. Look at each image saved to `raw/images/` for this run, including video thumbnails. Screenshots often carry the actual data behind a post; say so if an image contradicts or adds to the text, so `/kb-compile` reads it too.
3. Skim the `## Replies` section. Mention replies that add data, dispute the post or carry the author's own corrections. Attribute every reply claim to its handle, and check it against the post and its images before treating it as fact: replies often misread screenshots.
4. If any embedded links were found (especially X Articles), ask: "Found N linked articles. Want to ingest those too?"
5. Suggest: "Run /kb-compile to compile new sources into the wiki."

## Supervised vs. Batch Mode

For the first 10 sources in a new KB, recommend **supervised ingestion**: process one source at a time, read the summary, guide the AI on what to emphasize. This produces dramatically better wiki articles than batch-processing everything at once. After the wiki has 10+ articles and established patterns, batch mode is fine.
