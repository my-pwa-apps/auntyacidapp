# Aunty Acid PWA - AI Coding Instructions

## Project Overview
A Progressive Web App for browsing Aunty Acid comic strips from ArcaMax. Part of a family of comic apps (shares patterns with GarfieldApp, DirkJanApp).

## Architecture

### Core Files (in repository root)
- `index.html` - Single-page app with toolbar, settings panel, notification toast
- `app.js` - All application logic: ArcaMax archive lookup & caching, navigation, favorites, sharing, swipe, draggable toolbar, responsive sizing
- `main.css` - Pink/purple themed styles with CSS custom properties (~780 lines)
- `sw.js` - Service worker with precaching + runtime caching strategies
- `manifest.webmanifest` - PWA manifest (uses relative paths `./` for cross-platform compatibility)
- `worker/` - Dedicated Cloudflare Worker CORS proxy (`auntyacid-corsproxy`); origin + host allowlists live in `worker/index.js`

### Comic Data Flow
1. User navigates (buttons/swipe/date picker) within ArcaMax's ~30-day rolling archive
2. `showComic(direction)` resolves the date via `getComic()`, fetching ArcaMax pages via CORS proxy and walking `prev` article links as needed
3. `extractArcamaxComic()` extracts the verified `<figure class="comic">` Aunty Acid strip image (`resources.arcamax.com/newspics/...`), date, article ID, and `prev`/`next` article IDs
4. Comic displayed with animations: `'next'`/`'previous'` (throw-out), `'morph'` (blur), or `null` (instant)
5. Adjacent or random comics preloaded via `preloadAdjacentComics()`

### Key Constants
```javascript
const ARCAMAX_BASE_URL = 'https://www.arcamax.com/thefunnies/auntyacid';
const ARCAMAX_ARCHIVE_DAYS = 30;  // Rolling ArcaMax archive window
const CORS_PROXY = 'https://auntyacid-corsproxy.garfieldapp.workers.dev/?';  // Dedicated worker, source in worker/
```

## Code Patterns

### DOM Helper
Use `$()` for getElementById: `$('comic')`, `$('DatePicker')`, `$('mainToolbar')`, etc.

### LocalStorage Keys
- `favs` - JSON array of favorite dates (format: "YYYY/MM/DD")
- `lastcomic` - Last viewed comic date
- `stat` - Swipe enabled ("true"/"false")
- `showfavs` - Show only favorites mode ("true"/"false")
- `lastdate` - Remember last comic setting
- `toolbarPos` - JSON object `{top, left, belowComic?, offsetFromComic?}`
- `toolbarOptimal` - Toolbar in auto-centered mode ("true")

### Favorites Pattern
```javascript
const getFavs = () => JSON.parse(localStorage.getItem('favs')) || [];
const setFavs = (favs) => localStorage.setItem('favs', JSON.stringify(favs));
```

### Notification Toast
```javascript
showNotification('Message here', 3000);  // duration in ms, 0 = persistent
hideNotification();
```

### Event Listeners
Use optional chaining with addEventListener in DOMContentLoaded:
```javascript
$('buttonId')?.addEventListener('click', handlerFunction);
```

### Draggable Toolbar System
Toolbar uses snap-to-optimal positioning between header and comic:
- `initializeToolbar()` - Sets up position from localStorage or calculates optimal
- `makeDraggable()` - Vertical-only drag with snap zones
- `clampToolbarInView()` - Keeps toolbar visible after resize/comic load

## CSS Conventions

### Theme Colors (Pink/Purple)
```css
--primary-color: #9b59b6;      /* Purple */
--primary-light: #ffc0cb;       /* Pink */
--primary-gradient: linear-gradient(135deg, #ffc0cb 0%, #ff69b4 100%);
```

### Component Classes
- `.toolbar` / `.toolbar-button` - Floating draggable navigation bar with SVG icons
- `.settings-panel` / `.settings-panel.visible` - Modal settings panel
- `.notification-toast` / `.notification-toast.show` - Toast messages
- `.icon-button` - Circular action buttons (settings, favorite, share)
- `.comic-outgoing`, `.throw-out-left/right`, `.fade-in-new` - Comic transition animations

## Service Worker
**IMPORTANT:** Always bump `CACHE_NAME` version in `sw.js` after making any code changes:
```javascript
const CACHE_NAME = 'auntyacid-v34';  // Increment version number after each change
```

## PWA Manifest
Use relative paths (`./`) for all URLs to ensure cross-platform compatibility (Android & Windows):
```json
"start_url": ".",
"scope": ".",
"icons": [{ "src": "./manifest-icon-192.maskable.png", ... }]
```

## Deployment
- Push to main branch triggers auto-deploy
- No build step required (static files)
- Proxy worker is deployed separately: `cd worker; npx wrangler deploy`

## Related Projects
Reference `https://github.com/my-pwa-apps/GarfieldApp` for shared patterns
