# Linkus Dinkus

Monitors employer careers pages for job changes, notifies the user over Telegram, and tracks bookmarked postings in a spreadsheet.

## Language

**Admin chat**:
The Telegram chat for operational health alerts, failure reports, and recovery notices.
_Avoid_: Ops chat, alert chat

**Bookmark**:
A job posting the user has chosen to save for ongoing tracking until it disappears from the employer's page.
_Avoid_: Saved job

**Change judge**:
The step that evaluates whether a change between two canonical snapshots of a watched page satisfies the notification trigger or indicates an extraction failure.
_Avoid_: Diff agent, LLM judge

**Job feed**:
The Telegram chat for new job postings, bookmark removals, and poll wrap-ups.
_Avoid_: Page-change chat, notification chat
