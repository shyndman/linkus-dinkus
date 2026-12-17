# Linkus Dinkus

Monitors employer careers pages for job changes, notifies the user over Telegram, and tracks bookmarked job listings in a spreadsheet.

## Language

**Admin chat**:
The Telegram chat for operational health alerts, failure reports, and recovery notices.
_Avoid_: Ops chat, alert chat

**Bookmark**:
A job listing the user has chosen to save for ongoing tracking until it disappears from the employer's page.
_Avoid_: Saved job

**Change judge**:
The step that evaluates whether a change between two canonical snapshots of a **Watched page** satisfies the notification trigger or indicates an extraction failure.
_Avoid_: Diff agent, LLM judge

**Cheerio**:
An offline Node.js HTML parsing library (jQuery-style CSS selectors) used by job listings extractors to read saved HTML snapshots without launching a browser.

**Debug chat**:
An optional Telegram chat that mirrors every **Run** notification sent to the **Job feed**.
_Avoid_: Mirror chat, debug feed

**Job description**:
The full role document for a job listing (responsibilities, qualifications, compensation, application details).
_Avoid_: JD, posting content, saved posting

**Job description extractor**:
The browser-equipped agent that navigates to a newly discovered job listing and extracts its job description.
_Avoid_: Extraction agent, detail agent

**Job feed**:
The Telegram chat for new job listings and bookmark removals.
_Avoid_: Page-change chat, notification chat

**Job listing**:
A role advertised on a watched employer's careers page, identified by its organization, title, and link.
_Avoid_: Job posting, posting

**Job listings extractor**:
The per-page extractor (and the agent that authors and audits it) that parses a **Watched page** into its current **Job listing** entries.
_Avoid_: Extractor agent, scraper

**Page check**:
Checking one **Watched page** during a **Run**, including any retries.

**Page incident**:
A failure streak on a single **Watched page** that has crossed the alert threshold and notified **Admin chat**, lasting until the next successful **Page check**.

**Quip**:
A short (1–2 sentence) in-character remark generated ad hoc in the Linkus Dinkus persona via `bin/quip`.

**Run**:
A scheduled or manual execution that checks **Watched page** entries for changes, notifies the **Job feed**, and tracks **Bookmark** status.
_Avoid_: Poll, scrape, crawl, check cycle

**Run context**:
The bundle of stores, extractors, judges, notifiers, and clocks supplied to a **Run** so live runs, dry runs, and tests can swap implementations together.
_Avoid_: Poll context, PageWatchDependencies, ports

**Watched page**:
An employer careers page monitored by Linkus Dinkus during a **Run**.
_Avoid_: Site

**Zero-job inspector**:
The agent invoked during a **Run** when a **Watched page** count drops from nonzero to zero, to verify whether the page is legitimately empty rather than a blocked or incomplete capture.
