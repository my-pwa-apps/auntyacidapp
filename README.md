# auntyacidapp

Published at https://my-pwa-apps.github.io/auntyacidapp/ by GitHub Pages
from this repository's `main` branch (root directory).

Comic pages and share images are fetched from ArcaMax through the dedicated
CORS proxy (`worker/`), which is deployed separately without modifying its
shared host allowlist.

## Source & Rolling Archive

Comics are loaded from ArcaMax (`https://www.arcamax.com/thefunnies/auntyacid/`),
which exposes a rolling archive of roughly the last 30 daily strips linked via
article IDs (`s-XXXXXXX`). Navigation (`First`, `Previous`, `Random`, and the
date picker) bounds itself to the available recent archive window and refines
the start boundary automatically when the archive's `prev-off` edge is reached.

Comic images are selected strictly from the main `<figure class="comic">` Aunty
Acid strip on `resources.arcamax.com/newspics/`, never unrelated site-wide
recommendations, non-Aunty-Acid features, or expired article IDs that silently
serve the latest strip. Failed loads clear the old image rather than relabeling
it under a new date, and stale requests cannot overwrite newer navigation.

## Preloading

After a successful load, the app warms two comics in each direction within the
available archive window, starting requests 150 ms apart. Favorites-only
browsing warms the nearest favorites. Using Random switches preloading to three
random candidates from the active selection; subsequent Random clicks consume
that queue. Ordinary navigation switches back to adjacent preloading.

Preloads are skipped offline, in Data Saver mode, on slow-2g/2g connections,
or below 0.5 Mbps when the browser supplies connection information. Pending
scheduled work is cancelled on navigation, and stale results cannot change
the random queue or navigation controls.

Display and preloads share a bounded, 500-entry in-memory date-to-image cache,
a date-to-article-ID map learned from visited pages and navigation links, and
deduplicated in-flight lookups. No HTML is retained. Today's/latest entries
expire after one minute. Unpublished future/today dates resolve to the latest
published strip date and temporarily disable Next for one minute.

## Responsive comic sizing

Comics shrink proportionally to fit the available viewport height as well as
width, reserving space for the logo, navigation, action buttons and footer.
Short screens also use a smaller logo. Sizing updates when the image loads or
the window/layout changes. Transitions
use the same sized wrapper, and pinch zoom remains available. Exceptionally
short windows retain an 80-pixel comic-height allowance and can still scroll.

Run the regression tests with `node --test tests/*.test.js`.
Bump `CACHE_NAME` in `sw.js` when changing cached app files before deploying.