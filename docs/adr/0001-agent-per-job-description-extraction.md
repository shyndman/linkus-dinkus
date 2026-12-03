# Use a live-browser agent per newly discovered job description

We extract job listings from watched careers pages with deterministic, offline per-site Cheerio scripts (`snapshots/<site>/extract.ts`), but extract individual job descriptions with a live-browser LLM agent (**Job description extractor**) run once per newly discovered job listing.

Polls check every watched careers page frequently, so careers-page extraction must stay fast and cheap with no LLM in the normal loop. New job listings appear far less frequently, making a per-listing agent affordable — and necessary because job descriptions live across incompatible shapes that per-site offline scripts cannot cover cleanly: interactive `link: null` SPAs (e.g., ADP), inline accordions (e.g., `shift.ca`), direct PDFs (e.g., `hctf.ca`, `rdn.bc.ca`), third-party employer domains linked from aggregator boards (e.g., `goodwork.ca`, `ecoworks.eco.ca`, `workbc.ca`), and careers pages with zero open roles at initial setup.
