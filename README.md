# CSC Discogs sales checker

Part of Carnaval Social Club's Grail Finder app. Discogs turns away requests from Grail Finder's cloud
(Cloudflare), so this runs on GitHub every 5 minutes: it reads the shop's newest Discogs orders and hands them
to Grail Finder, which ends the matching eBay listing, marks the record sold and sends a push.

- The Discogs token lives only in this repo's **Settings → Secrets and variables → Actions** as `DISCOGS_TOKEN`.
  It is never in these files.
- Order details sent to Grail Finder are trimmed to order id, status, date, listing ids and prices (no buyer info).
- Run it by hand: **Actions → Discogs sales check → Run workflow**.
