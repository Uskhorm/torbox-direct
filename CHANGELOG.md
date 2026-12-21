# Changelog

## 0.4.1

- Check TorBox as each discovery source answers instead of after the slowest one, sending only new hashes, ID-verified and 4K releases first.
- Split cache checks into 250-hash chunks, six in flight, and use each chunk's answer as it lands instead of one multi-thousand-hash request.
- Answer at a soft deadline (2.5 s) once cached streams are found, waiting up to 9 s only when nothing is found yet. Unfinished checks complete in the background and a partial answer is cached for 20 s, so reopening the list is complete. Tune with `TORBOX_DIRECT_SOFT_DEADLINE_MS` / `TORBOX_DIRECT_HARD_DEADLINE_MS`.
- Keep search-time availability for 15 minutes (cached) and 10 minutes (not cached), so the next episode reuses the season-pack checks. Playback still rechecks fresh.
- `/health` reports the running version (and commit, where the host exposes it).
- Add `scripts/profile-live.mjs`: live discovery with a simulated TorBox, to see where a search spends its time.

## 0.4.0

- Search title-only metadata alongside IMDb associations, including resolution queries and optional translated titles.
- Remove fixed candidate/result caps and fetch complete Torznab ID results, including full-show packs.
- Normalize punctuation, ampersands and `and` consistently, retain verified ID matches, and correct language inference from title/group text.
- Use AIOStreams' native file parser and sorter while preserving the card formatter.
- Add bounded availability and parser caches, coalesce overlapping requests, share public discovery work, and index anime ID lookup. Playback continues to require a fresh cache check.
- Add a read-only reference comparison tool, deterministic performance benchmark, regression tests, contribution instructions and GitHub Actions checks.
- Document measured improvements and remaining independent-index gaps without claiming complete-catalog parity.
