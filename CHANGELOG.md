# Changelog

## 0.4.2

Cut Vercel compute for Hobby-plan hosting (measured against a real account):

- Mark repeatable answers CDN-cacheable (`Vercel-CDN-Cache-Control`): searches for 10 minutes (20 s when partial, 60 s when empty), playback redirects for 10 minutes, manifests, configure page and icons for a day. Every addon URL carries the user's private token, so an entry is only served back to that link. Errors are never cached.
- Answer stream requests for types this addon never serves (tv, channel, iptv...) without building an engine.
- Query Knaben only when the Torz listing fails or returns fewer than 40 releases. It was the costliest source per search and added under 1% of cached releases.
- Refresh each account's TorBox library every 5 minutes instead of every minute.
- Lower the function's maximum duration to 30 seconds.
- Add optional `TORBOX_DIRECT_ACCESS_CODE` so only people with the code can create links.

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
