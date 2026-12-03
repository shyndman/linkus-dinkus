# Linkus Dinkus

Monitors employer careers pages for job changes, notifies the user over Telegram, and tracks bookmarked postings in a spreadsheet.

## Language

**Admin chat**:
The Telegram chat for operational health alerts, failure reports, and recovery notices.
_Avoid_: Ops chat, alert chat

**Bookmark**:
A job posting the user has chosen to save for ongoing tracking until it disappears from the employer's page.
_Avoid_: Saved job

**Job feed**:
The Telegram chat for new job postings, matched page updates, bookmark removals, and poll wrap-ups.
_Avoid_: Page-change chat, notification chat

**Page check**:
Checking one employer's career page during a **Run**, including any retries.

**Page incident**:
A failure streak on a single page that has crossed the alert threshold and notified **Admin chat**, lasting until the next successful **Page check**.

**Run**:
One execution of page-watching across all configured career pages.
_Avoid_: Poll
