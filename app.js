// Aunty Acid Comics App - auntyacidapp.pages.dev

// Service Worker Registration
if ('serviceWorker' in navigator) {
	let _refreshingFromUpdate = false;

	// When the new SW takes control, reload once so the fresh assets load.
	navigator.serviceWorker.addEventListener('controllerchange', () => {
		if (_refreshingFromUpdate) return;
		_refreshingFromUpdate = true;
		window.location.reload();
	});

	window.addEventListener('load', () => {
		navigator.serviceWorker.register('./sw.js', { scope: './' })
			.then(registration => {
				registration.addEventListener('updatefound', () => {
					const newWorker = registration.installing;
					newWorker?.addEventListener('statechange', () => {
						// A new version is installed and an old one is still controlling
						// the page — prompt the user to update.
						if (newWorker.state === 'installed' && navigator.serviceWorker.controller) {
							showUpdateNotification(newWorker);
						}
					});
				});
			})
			.catch(() => console.log('SW registration failed'));
	});
}

// Global variables
let currentselectedDate, formattedComicDate, formattedDate;
let year, month, day;
let pictureUrl = '';
let previousUrl = '';
let comicLoadSequence = 0;
let deferredPrompt = null;

const ARCAMAX_BASE_URL = 'https://www.arcamax.com/thefunnies/auntyacid';
const ARCAMAX_ARCHIVE_DAYS = 30;
const MAX_ARCHIVE_STEPS = 40;
// Dedicated Aunty Acid proxy (source in ./worker, deploy with `npx wrangler deploy`)
const CORS_PROXY = 'https://auntyacid-corsproxy.garfieldapp.workers.dev/?';

// Network timeouts so a slow/stalled upstream can't hang the request forever
const PAGE_FETCH_TIMEOUT = 15000;
const IMAGE_FETCH_TIMEOUT = 20000;
const PREFETCH_ADJACENT_DAYS = 2;
const PREFETCH_STAGGER_MS = 150;
const PREFETCH_RANDOM_QUEUE_SIZE = 3;
const COMIC_CACHE_LIMIT = 500;
const FRESH_COMIC_TTL = 60000;
const comicCache = new Map();
const articleIdsByDate = new Map();
const missingArchiveDates = new Map();
const inflightComics = new Map();
const inflightArticles = new Map();
let latestArchiveEntry = null;
let earliestArchiveKey = null;
let archiveWalkPromise = Promise.resolve();
let preloadGeneration = 0;
let preloadTimers = [];
let randomQueue = [];
let randomBrowsing = false;
let unpublishedNext = null;
let nextAvailabilityTimer = null;

function getStoredJson(key, fallbackValue) {
	try {
		const storedValue = localStorage.getItem(key);
		return storedValue ? JSON.parse(storedValue) : fallbackValue;
	} catch (error) {
		localStorage.removeItem(key);
		return fallbackValue;
	}
}

function buildComicPageUrl(target = 'latest') {
	if (!target || target === 'latest') return `${ARCAMAX_BASE_URL}/`;
	const normalized = String(target).trim().toLowerCase();
	if (normalized === 'latest') return `${ARCAMAX_BASE_URL}/`;
	if (!/^s-\d+$/.test(normalized)) throw new Error(`Invalid ArcaMax article target: ${target}`);
	return `${ARCAMAX_BASE_URL}/${normalized}`;
}

function buildProxyUrl(url) {
	return `${CORS_PROXY}${encodeURIComponent(url)}`;
}

async function fetchComicPageHtml(target = 'latest') {
	const comicPageUrl = buildComicPageUrl(target);
	// ArcaMax does not allow cross-origin page fetches; always use the dedicated proxy.
	const response = await fetch(buildProxyUrl(comicPageUrl), { signal: AbortSignal.timeout(PAGE_FETCH_TIMEOUT) });
	if (!response.ok) {
		throw Object.assign(new Error(`Proxy fetch failed (${response.status})`), { status: response.status });
	}
	return { text: await response.text(), usedProxy: true };
}

async function fetchShareImageBlob(imageUrl) {
	const response = await fetch(`${CORS_PROXY}${encodeURIComponent(imageUrl)}`, { signal: AbortSignal.timeout(IMAGE_FETCH_TIMEOUT) });
	if (!response.ok) {
		throw new Error(`Proxy image fetch failed (${response.status})`);
	}
	return response.blob();
}

/**
 * Check if the connection is fast enough to justify prefetching adjacent comics.
 * Uses the Network Information API where available; defaults to true otherwise.
 * @returns {boolean}
 */
function shouldPrefetch() {
	if (navigator.onLine === false) return false;
	const connection = navigator.connection || navigator.mozConnection || navigator.webkitConnection;
	if (!connection) return true;
	if (connection.saveData) return false;
	if (connection.effectiveType && /(^|-)2g$|slow-2g/.test(connection.effectiveType)) return false;
	if (typeof connection.downlink === 'number' && connection.downlink < 0.5) return false;
	return true;
}

function dateKey(date) {
	return `${date.getFullYear()}/${String(date.getMonth() + 1).padStart(2, '0')}/${String(date.getDate()).padStart(2, '0')}`;
}

function dateFromKey(key) {
	if (typeof key !== 'string' || !/^\d{4}[-/]\d{2}[-/]\d{2}$/.test(key)) return null;
	const [year, month, day] = key.split(/[-/]/).map(Number);
	const date = new Date(year, month - 1, day);
	return date.getFullYear() === year && date.getMonth() === month - 1 && date.getDate() === day ? date : null;
}

function dateKeyFromMdy(value) {
	if (typeof value !== 'string') return null;
	const match = value.trim().match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
	if (!match) return null;
	const [, month, day, year] = match.map(Number);
	const date = new Date(year, month - 1, day);
	return date.getFullYear() === year && date.getMonth() === month - 1 && date.getDate() === day ? dateKey(date) : null;
}

function daysBetween(olderKey, newerKey) {
	const older = dateFromKey(olderKey);
	const newer = dateFromKey(newerKey);
	if (!older || !newer) return Infinity;
	const olderUtc = Date.UTC(older.getFullYear(), older.getMonth(), older.getDate());
	const newerUtc = Date.UTC(newer.getFullYear(), newer.getMonth(), newer.getDate());
	return Math.round((newerUtc - olderUtc) / 86400000);
}

function getArchiveStartDate(now = new Date()) {
	if (earliestArchiveKey) {
		const exact = dateFromKey(earliestArchiveKey);
		if (exact) return exact;
	}
	const latestDate = (latestArchiveEntry && dateFromKey(latestArchiveEntry.comic.date)) || now;
	let start = new Date(latestDate.getFullYear(), latestDate.getMonth(), latestDate.getDate() - (ARCAMAX_ARCHIVE_DAYS - 1));
	for (const key of articleIdsByDate.keys()) {
		const known = dateFromKey(key);
		if (known && known < start) start = known;
	}
	return start;
}

function readTagAttribute(tag, attributeName) {
	const pattern = new RegExp(`\\b${attributeName}\\s*=\\s*(["'])(.*?)\\1`, 'i');
	return tag.match(pattern)?.[2] ?? null;
}

/**
 * Extract Aunty Acid strip image, date, article ID and navigation links from ArcaMax HTML.
 * Rejects unrelated "Other Comics You May Like" assets, non-Aunty-Acid features,
 * and expired article IDs that silently serve the latest strip.
 */
function extractArcamaxComic(text, requestedTarget = 'latest') {
	if (typeof text !== 'string') return null;
	if (text.includes('404: Page Not Found') || />Page Not Found</i.test(text)) return null;

	const figureMatch = text.match(/<figure\b[^>]*\bclass\s*=\s*(["'])[^"']*\bcomic\b[^"']*\1[^>]*>([\s\S]*?)<\/figure>/i);
	if (!figureMatch) return null;

	let imageUrl = null;
	let stripDate = null;
	for (const imgTag of figureMatch[2].match(/<img\b[^>]*>/gi) || []) {
		const alt = readTagAttribute(imgTag, 'alt')?.trim() || '';
		const altMdy = alt.match(/^Aunty\s+Acid\s+for\s+(\d{1,2}\/\d{1,2}\/\d{4})$/i)?.[1];
		const parsedDate = dateKeyFromMdy(altMdy);
		if (!parsedDate) continue;

		for (const attr of ['data-zoom-image', 'src']) {
			const rawUrl = readTagAttribute(imgTag, attr);
			if (!rawUrl) continue;
			const candidate = rawUrl.trim().replace(/&amp;/gi, '&');
			try {
				const parsed = new URL(candidate);
				if (parsed.protocol === 'https:' &&
					parsed.hostname === 'resources.arcamax.com' &&
					parsed.pathname.startsWith('/newspics/')) {
					imageUrl = candidate;
					stripDate = parsedDate;
					break;
				}
			} catch {
				// Ignore malformed URLs and inspect remaining attributes.
			}
		}
		if (imageUrl) break;
	}

	if (!imageUrl || !stripDate) return null;

	const articleId = (
		text.match(/\bdisqus_url\s*=\s*(["'])https?:\/\/[^"']*\/thefunnies\/auntyacid\/(s-\d+)\1/i)?.[2] ||
		text.match(/thefunnies%2Fauntyacid%2F(s-\d+)/i)?.[1] ||
		text.match(/<(?:meta|link)\b[^>]*(?:content|href)\s*=\s*(["'])https?:\/\/[^"']*\/thefunnies\/auntyacid\/(s-\d+)(?:[/?#"'])/i)?.[2] ||
		null
	)?.toLowerCase() || null;

	if (!articleId) return null;

	const normalizedTarget = String(requestedTarget || 'latest').trim().toLowerCase();
	if (normalizedTarget !== 'latest' && articleId !== normalizedTarget) {
		return { url: null, date: null, expired: true };
	}

	let prevArticleId = null;
	let prevDate = null;
	let nextArticleId = null;
	let nextDate = null;

	for (const tag of text.match(/<a\b[^>]*>/gi) || []) {
		const classList = (readTagAttribute(tag, 'class') || '').trim().split(/\s+/);
		if (!classList.includes('prev') && !classList.includes('next')) continue;
		const href = readTagAttribute(tag, 'href') || '';
		const navId = href.match(/\/thefunnies\/auntyacid\/(s-\d+)(?:[/?#]|$)/i)?.[1]?.toLowerCase();
		if (!navId) continue;
		const title = readTagAttribute(tag, 'title')?.trim() || '';
		const navDate = dateKeyFromMdy(title.match(/^Aunty\s+Acid\s+for\s+(\d{1,2}\/\d{1,2}\/\d{4})$/i)?.[1]);
		if (classList.includes('prev') && !prevArticleId) {
			prevArticleId = navId;
			prevDate = navDate;
		}
		if (classList.includes('next') && !nextArticleId) {
			nextArticleId = navId;
			nextDate = navDate;
		}
	}

	return {
		url: imageUrl,
		date: stripDate,
		articleId,
		prevArticleId,
		prevDate,
		nextArticleId,
		nextDate
	};
}

function recordDateGap(olderKey, newerKey) {
	const span = daysBetween(olderKey, newerKey);
	if (!Number.isFinite(span) || span <= 1 || span > MAX_ARCHIVE_STEPS) return;
	const older = dateFromKey(olderKey);
	for (let offset = 1; offset < span; offset++) {
		const gapDate = new Date(older.getFullYear(), older.getMonth(), older.getDate() + offset);
		const gapKey = dateKey(gapDate);
		if (!comicCache.has(gapKey)) {
			missingArchiveDates.set(gapKey, { prevDate: olderKey, nextDate: newerKey });
		}
	}
}

function storeComicRecord(comic, isLatest = false) {
	const todayKey = dateKey(new Date());
	const expires = (isLatest || comic.date >= todayKey || !comic.nextArticleId)
		? Date.now() + FRESH_COMIC_TTL
		: Infinity;
	missingArchiveDates.delete(comic.date);
	comicCache.delete(comic.date);
	comicCache.set(comic.date, { comic, expires });
	while (comicCache.size > COMIC_CACHE_LIMIT) {
		comicCache.delete(comicCache.keys().next().value);
	}
	articleIdsByDate.set(comic.date, comic.articleId);
	if (comic.prevArticleId && comic.prevDate) {
		articleIdsByDate.set(comic.prevDate, comic.prevArticleId);
		recordDateGap(comic.prevDate, comic.date);
	}
	if (comic.nextArticleId && comic.nextDate) {
		articleIdsByDate.set(comic.nextDate, comic.nextArticleId);
		recordDateGap(comic.date, comic.nextDate);
	}
	if (isLatest) {
		latestArchiveEntry = { comic, expires: Date.now() + FRESH_COMIC_TTL };
	}
	if (!comic.prevArticleId) {
		earliestArchiveKey = comic.date;
	} else if (earliestArchiveKey && comic.prevDate && comic.prevDate < earliestArchiveKey) {
		earliestArchiveKey = null;
	}
}

function fetchArcamaxArticle(target = 'latest') {
	const normalizedTarget = !target || target === 'latest' ? 'latest' : String(target).trim().toLowerCase();
	if (inflightArticles.has(normalizedTarget)) return inflightArticles.get(normalizedTarget);
	const request = fetchComicPageHtml(normalizedTarget).then(({ text }) => {
		const parsed = extractArcamaxComic(text, normalizedTarget);
		if (!parsed) return { url: null, date: null };
		if (parsed.expired) return parsed;
		storeComicRecord(parsed, normalizedTarget === 'latest');
		return parsed;
	}).finally(() => inflightArticles.delete(normalizedTarget));
	inflightArticles.set(normalizedTarget, request);
	return request;
}

function ensureLatestComic() {
	if (latestArchiveEntry && Date.now() < latestArchiveEntry.expires) {
		return Promise.resolve(latestArchiveEntry.comic);
	}
	latestArchiveEntry = null;
	return fetchArcamaxArticle('latest');
}

async function resolveComicByDate(key) {
	if (missingArchiveDates.has(key)) {
		const gap = missingArchiveDates.get(key);
		return {
			url: null,
			date: key,
			unavailable: true,
			prevAvailableDate: gap.prevDate,
			nextAvailableDate: gap.nextDate
		};
	}

	const todayKey = dateKey(new Date());
	if (key < todayKey && articleIdsByDate.has(key)) {
		const knownId = articleIdsByDate.get(key);
		const direct = await fetchArcamaxArticle(knownId);
		if (direct.url) return direct;
		if (direct.expired) articleIdsByDate.delete(key);
	}

	const latest = await ensureLatestComic();
	if (!latest.url || !latest.date) return { url: null, date: key };
	if (key >= latest.date) return latest;

	if ((earliestArchiveKey && key < earliestArchiveKey) || daysBetween(key, latest.date) >= MAX_ARCHIVE_STEPS) {
		return { url: null, date: key, unavailable: true, earliestDate: earliestArchiveKey };
	}

	if (missingArchiveDates.has(key)) {
		const gap = missingArchiveDates.get(key);
		return {
			url: null,
			date: key,
			unavailable: true,
			prevAvailableDate: gap.prevDate,
			nextAvailableDate: gap.nextDate
		};
	}

	if (articleIdsByDate.has(key)) {
		const direct = await fetchArcamaxArticle(articleIdsByDate.get(key));
		if (direct.url) return direct;
		if (direct.expired) articleIdsByDate.delete(key);
	}

	const walk = archiveWalkPromise.then(async () => {
		const cachedNow = comicCache.get(key);
		if (cachedNow && Date.now() < cachedNow.expires) return cachedNow.comic;
		if (missingArchiveDates.has(key)) {
			const gap = missingArchiveDates.get(key);
			return {
				url: null,
				date: key,
				unavailable: true,
				prevAvailableDate: gap.prevDate,
				nextAvailableDate: gap.nextDate
			};
		}
		if (earliestArchiveKey && key < earliestArchiveKey) {
			return { url: null, date: key, unavailable: true, earliestDate: earliestArchiveKey };
		}
		if (articleIdsByDate.has(key)) {
			const direct = await fetchArcamaxArticle(articleIdsByDate.get(key));
			if (direct.url) return direct;
			if (direct.expired) articleIdsByDate.delete(key);
		}

		let cursor = latest;
		for (const { comic: entry } of comicCache.values()) {
			if (entry.date > key && entry.date < cursor.date && entry.prevArticleId) {
				cursor = entry;
			}
		}

		const visited = new Set([cursor.articleId]);
		for (let step = 0; step < MAX_ARCHIVE_STEPS && cursor.prevArticleId; step++) {
			const nextId = cursor.prevArticleId;
			if (visited.has(nextId)) break;
			visited.add(nextId);
			const prevComic = await fetchArcamaxArticle(nextId);
			if (!prevComic.url || !prevComic.date) {
				if (prevComic.expired) {
					earliestArchiveKey = cursor.date;
					return { url: null, date: key, unavailable: true, earliestDate: cursor.date };
				}
				return { url: null, date: key };
			}
			recordDateGap(prevComic.date, cursor.date);
			if (prevComic.date === key) return prevComic;
			if (prevComic.date < key) {
				return {
					url: null,
					date: key,
					unavailable: true,
					prevAvailableDate: prevComic.date,
					nextAvailableDate: cursor.date
				};
			}
			cursor = prevComic;
		}

		return { url: null, date: key, unavailable: true, earliestDate: earliestArchiveKey || cursor.date };
	});
	archiveWalkPromise = walk.catch(() => {});
	return walk;
}

function getComic(key) {
	const cached = comicCache.get(key);
	if (cached && Date.now() < cached.expires) return Promise.resolve(cached.comic);
	comicCache.delete(key);
	if (inflightComics.has(key)) return inflightComics.get(key);
	const lookup = resolveComicByDate(key).finally(() => inflightComics.delete(key));
	inflightComics.set(key, lookup);
	return lookup;
}

function cancelPreloads() {
	preloadGeneration++;
	preloadTimers.forEach(clearTimeout);
	preloadTimers = [];
	clearTimeout(nextAvailabilityTimer);
	unpublishedNext = null;
}

function prefetchContext() {
	return $('showfavs').checked ? [...getFavs()].sort().join(',') : 'all';
}

function markNextUnavailable(from, generation) {
	if (generation !== preloadGeneration || dateKey(currentselectedDate) !== from || $('showfavs').checked) return;
	unpublishedNext = from;
	CompareDates();
	clearTimeout(nextAvailabilityTimer);
	nextAvailabilityTimer = setTimeout(() => {
		unpublishedNext = null;
		CompareDates();
	}, FRESH_COMIC_TTL);
}

function warmComicImage(url) {
	const image = new Image();
	image.decoding = 'async';
	image.loading = 'eager';
	image.src = url;
}

function pickRandomDate(excluded = new Set()) {
	const today = dateKey(new Date());
	const archiveStart = getArchiveStartDate();
	if ($('showfavs').checked) {
		const pool = getFavs().filter(key => dateFromKey(key) && key <= today && !excluded.has(key));
		return pool.length ? dateFromKey(pool[Math.floor(Math.random() * pool.length)]) : null;
	}
	const end = (latestArchiveEntry && dateFromKey(latestArchiveEntry.comic.date)) || new Date();
	const endMidnight = new Date(end.getFullYear(), end.getMonth(), end.getDate());
	const totalDays = Math.max(1, Math.round((endMidnight.getTime() - archiveStart.getTime()) / 86400000) + 1);
	const candidates = [];
	for (let offset = 0; offset < totalDays; offset++) {
		const candidate = new Date(archiveStart.getFullYear(), archiveStart.getMonth(), archiveStart.getDate() + offset);
		const key = dateKey(candidate);
		if (!excluded.has(key) && !missingArchiveDates.has(key)) candidates.push(candidate);
	}
	return candidates.length ? candidates[Math.floor(Math.random() * candidates.length)] : null;
}

function preloadAdjacentComics(currentDate) {
	if (!shouldPrefetch()) return;
	const generation = preloadGeneration;
	const context = prefetchContext();
	const currentKey = dateKey(currentDate);
	const archiveStartKey = dateKey(getArchiveStartDate());
	const todayKey = dateKey(new Date());
	const stillCurrent = () => generation === preloadGeneration && context === prefetchContext() && shouldPrefetch();
	const tasks = [];

	if (randomBrowsing) {
		randomQueue = randomQueue.filter(item => item.context === context && item.date !== currentKey && !missingArchiveDates.has(item.date));
		const excluded = new Set([currentKey, ...randomQueue.map(item => item.date)]);
		for (let index = randomQueue.length; index < PREFETCH_RANDOM_QUEUE_SIZE; index++) {
			const candidate = pickRandomDate(excluded);
			if (!candidate) break;
			const key = dateKey(candidate);
			excluded.add(key);
			tasks.push({ key, random: true });
		}
	} else if ($('showfavs').checked) {
		const favorites = [...getFavs()].filter(key => dateFromKey(key)).sort();
		const previous = favorites.filter(key => key < currentKey).reverse();
		const next = favorites.filter(key => key > currentKey);
		for (let offset = 1; offset <= PREFETCH_ADJACENT_DAYS; offset++) {
			if (previous[offset - 1] && previous[offset - 1] <= todayKey) {
				tasks.push({ key: previous[offset - 1], next: false });
			}
			if (next[offset - 1] && next[offset - 1] <= todayKey) {
				tasks.push({ key: next[offset - 1], next: false });
			}
		}
	} else {
		const backwardKeys = [];
		for (let step = 1; step <= MAX_ARCHIVE_STEPS && backwardKeys.length < PREFETCH_ADJACENT_DAYS; step++) {
			const key = dateKey(new Date(currentDate.getFullYear(), currentDate.getMonth(), currentDate.getDate() - step));
			if (key < archiveStartKey) break;
			if (!missingArchiveDates.has(key)) backwardKeys.push(key);
		}
		const forwardKeys = [];
		for (let step = 1; step <= MAX_ARCHIVE_STEPS && forwardKeys.length < PREFETCH_ADJACENT_DAYS; step++) {
			const key = dateKey(new Date(currentDate.getFullYear(), currentDate.getMonth(), currentDate.getDate() + step));
			if (key > todayKey) break;
			if (!missingArchiveDates.has(key)) forwardKeys.push({ key, isImmediateNext: step === 1 });
		}
		for (let index = 0; index < PREFETCH_ADJACENT_DAYS; index++) {
			if (backwardKeys[index]) tasks.push({ key: backwardKeys[index], next: false });
			if (forwardKeys[index]) tasks.push({ key: forwardKeys[index].key, next: forwardKeys[index].isImmediateNext });
		}
	}

	tasks.forEach((task, index) => {
		preloadTimers.push(setTimeout(() => {
			if (!stillCurrent()) return;
			getComic(task.key).then(comic => {
				if (!stillCurrent()) return;
				if (!comic.url) {
					console.warn('Comic preload returned no image', task.key);
					return;
				}
				if (task.next && comic.date <= currentKey) markNextUnavailable(currentKey, generation);
				if (comic.date !== task.key) return;
				warmComicImage(comic.url);
				if (task.random) randomQueue.push({ date: task.key, context });
			}).catch(error => {
				if (!stillCurrent()) return;
				if (task.next && error.status === 404) markNextUnavailable(currentKey, generation);
				console.warn('Comic preload failed', task.key, error);
			});
		}, index * PREFETCH_STAGGER_MS));
	});
}

// Helper functions
const $ = (id) => document.getElementById(id);
const getFavs = () => {
	const favorites = getStoredJson('favs', []);
	return Array.isArray(favorites) ? favorites : [];
};
const setFavs = (favs) => localStorage.setItem('favs', JSON.stringify(favs));

function updateFavIcon(isFavorite) {
	const favicon = document.querySelector('.favicon');
	if (favicon) {
		favicon.setAttribute('fill', isFavorite ? 'currentColor' : 'none');
	}
}

function formatDate(datetoFormat) {
	day = String(datetoFormat.getDate()).padStart(2, '0');
	month = String(datetoFormat.getMonth() + 1).padStart(2, '0');
	year = datetoFormat.getFullYear();
}

// Notification Toast System
function showNotification(message, duration = 3000) {
	const toast = $('notificationToast');
	const content = toast.querySelector('.notification-content');
	if (content) content.textContent = message;
	toast.classList.add('show');
	
	if (duration > 0) {
		setTimeout(() => hideNotification(), duration);
	}
}

function hideNotification() {
	const toast = $('notificationToast');
	toast.classList.remove('show');
}

/**
 * Prompt the user to activate a freshly installed service worker version.
 * Tapping the toast tells the waiting worker to skipWaiting; the
 * controllerchange listener then reloads the page with the new assets.
 * @param {ServiceWorker} worker - The installed (waiting) service worker
 */
function showUpdateNotification(worker) {
	const toast = $('notificationToast');
	if (!toast || !worker) return;

	const content = toast.querySelector('.notification-content');
	if (content) content.textContent = 'New version available — tap to update';
	toast.classList.add('show');
	toast.classList.add('notification-actionable');

	const applyUpdate = () => {
		toast.removeEventListener('click', onClick);
		worker.postMessage({ type: 'SKIP_WAITING' });
	};
	const onClick = (event) => {
		// Ignore clicks on the dedicated close button
		if (event.target.closest('.notification-close')) return;
		applyUpdate();
	};
	toast.addEventListener('click', onClick);
}

// Settings Panel
function toggleSettings() {
	const panel = document.querySelector('.settings-panel');
	panel.classList.toggle('visible');
	updateExportButtonState();
}

function hideSettings() {
	const panel = document.querySelector('.settings-panel');
	panel.classList.remove('visible');
}

// ========================================
// DRAGGABLE TOOLBAR (GarfieldApp pattern)
// ========================================

/**
 * Calculate optimal centered toolbar position between logo and comic
 * @param {HTMLElement} toolbar - Toolbar element
 * @returns {{top: number, left: number}|null} Optimal position or null if not calculable
 */
function calculateOptimalToolbarPosition(toolbar) {
	const header = document.querySelector('.app-header');
	const comic = $('comic');
	if (!header || !comic) return null;
	
	const headerRect = header.getBoundingClientRect();
	const comicRect = comic.getBoundingClientRect();
	const toolbarHeight = toolbar.offsetHeight || toolbar.getBoundingClientRect().height;
	const toolbarWidth = toolbar.offsetWidth || toolbar.getBoundingClientRect().width;
	
	if (!toolbarHeight || !toolbarWidth) return null;
	
	const headerBottom = headerRect.bottom;
	const comicTop = comicRect.top;
	const availableSpace = comicTop - headerBottom;
	
	// Safety check: if available space is too small or negative, place below header
	if (availableSpace < toolbarHeight + 20) {
		const safeTop = headerBottom + 10;
		const left = (window.innerWidth - toolbarWidth) / 2;
		return { top: safeTop, left };
	}
	
	// Calculate centered position between header and comic
	const top = headerBottom + Math.max(10, (availableSpace - toolbarHeight) / 2);
	const left = (window.innerWidth - toolbarWidth) / 2;
	
	// Final safety: ensure we're not overlapping comic
	if (top + toolbarHeight > comicTop - 5) {
		return { top: Math.max(headerBottom + 10, comicTop - toolbarHeight - 10), left };
	}
	
	return { top, left };
}

/**
 * Check if toolbar is within snap zone of optimal position
 */
function isInSnapZone(top, toolbar) {
	const optimal = calculateOptimalToolbarPosition(toolbar);
	if (!optimal) return false;
	const SNAP_THRESHOLD = 25;
	return Math.abs(top - optimal.top) <= SNAP_THRESHOLD;
}

/**
 * Store toolbar position with relative metadata
 */
function storeToolbarPosition(top, left, toolbar) {
	const positionData = { top, left };
	
	// Track position relative to comic
	const comic = $('comic');
	const toolbarRect = toolbar.getBoundingClientRect();
	
	if (comic && toolbarRect.height > 0) {
		const comicRect = comic.getBoundingClientRect();
		const belowComic = toolbarRect.top >= comicRect.bottom;
		positionData.belowComic = belowComic;
		if (belowComic) {
			positionData.offsetFromComic = Math.max(15, toolbarRect.top - comicRect.bottom);
		}
	}
	
	localStorage.setItem('toolbarPos', JSON.stringify(positionData));
}

/**
 * Keep toolbar within viewport bounds and not overlapping logo/comic
 */
function clampToolbarInView() {
	const toolbar = $('mainToolbar');
	if (!toolbar) return;
	
	const isOptimalMode = localStorage.getItem('toolbarOptimal') === 'true';
	
	if (isOptimalMode) {
		// Toolbar is in optimal mode - recalculate centered position
		requestAnimationFrame(() => {
			requestAnimationFrame(() => {
				const optimalPos = calculateOptimalToolbarPosition(toolbar);
				if (optimalPos) {
					const header = document.querySelector('.app-header');
					const comic = $('comic');
					
					if (header && comic) {
						const headerRect = header.getBoundingClientRect();
						const comicRect = comic.getBoundingClientRect();
						const toolbarHeight = toolbar.offsetHeight;
						
						let safeTop = optimalPos.top;
						
						// Ensure not overlapping header/logo
						if (safeTop < headerRect.bottom + 10) {
							safeTop = headerRect.bottom + 10;
						}
						
						// Ensure not overlapping comic
						if (safeTop + toolbarHeight > comicRect.top - 5) {
							safeTop = Math.max(headerRect.bottom + 10, comicRect.top - toolbarHeight - 10);
						}
						
						toolbar.style.top = safeTop + 'px';
						toolbar.style.left = optimalPos.left + 'px';
						toolbar.style.transform = 'none';
						storeToolbarPosition(safeTop, optimalPos.left, toolbar);
					} else {
						toolbar.style.top = optimalPos.top + 'px';
						toolbar.style.left = optimalPos.left + 'px';
						toolbar.style.transform = 'none';
					}
				}
			});
		});
		return;
	}
	
	// Custom position mode - maintain relative positioning
	const savedPos = getStoredJson('toolbarPos', null);
	
	if (!savedPos) {
		// No saved position - center between logo and comic
		positionToolbarCentered(toolbar);
		return;
	}
	
	requestAnimationFrame(() => {
		requestAnimationFrame(() => {
			const rect = toolbar.getBoundingClientRect();
			const toolbarHeight = rect.height;
			const toolbarWidth = toolbar.offsetWidth;
			const viewportWidth = window.innerWidth;
			const viewportHeight = window.innerHeight;
			
			const comic = $('comic');
			const header = document.querySelector('.app-header');
			
			let newTop = savedPos.top;
			let newLeft = (viewportWidth - toolbarWidth) / 2; // Always center horizontally
			
			// If below comic, maintain that relationship
			if (savedPos.belowComic && comic) {
				const comicRect = comic.getBoundingClientRect();
				const storedGap = savedPos.offsetFromComic || 15;
				newTop = comicRect.bottom + storedGap;
			}
			
			// Viewport boundary clamping
			const maxTop = viewportHeight - toolbarHeight - 10;
			if (newTop < 0) newTop = 0;
			if (newTop > maxTop) newTop = maxTop;
			
			// Ensure we don't overlap header/logo
			if (header) {
				const headerRect = header.getBoundingClientRect();
				if (newTop < headerRect.bottom + 10) {
					newTop = headerRect.bottom + 10;
				}
			}
			
			// Ensure we don't overlap comic (unless intentionally below it)
			if (comic && !savedPos.belowComic) {
				const comicRect = comic.getBoundingClientRect();
				if (newTop + toolbarHeight > comicRect.top - 5 && newTop < comicRect.bottom) {
					// Toolbar would overlap comic - push it above
					newTop = Math.max(header ? header.getBoundingClientRect().bottom + 10 : 0, comicRect.top - toolbarHeight - 10);
				}
			}
			
			// Apply position if changed
			const currentTop = parseFloat(toolbar.style.top) || 0;
			const currentLeft = parseFloat(toolbar.style.left) || 0;
			
			if (Math.abs(currentTop - newTop) > 1 || Math.abs(currentLeft - newLeft) > 1) {
				toolbar.style.top = newTop + 'px';
				toolbar.style.left = newLeft + 'px';
				toolbar.style.transform = 'none';
				
				// Preserve metadata
				const overrides = savedPos.belowComic ? { belowComic: true, offsetFromComic: savedPos.offsetFromComic || 15 } : {};
				storeToolbarPosition(newTop, newLeft, toolbar);
			}
		});
	});
}

/**
 * Position toolbar centered between header and comic
 */
function positionToolbarCentered(toolbar, savePosition = false) {
	if (!toolbar || toolbar.offsetHeight === 0) return;
	
	const optimal = calculateOptimalToolbarPosition(toolbar);
	if (!optimal) {
		// Fallback: place below header if we can't compute optimal
		const header = document.querySelector('.app-header');
		if (!header) return;
		const headerRect = header.getBoundingClientRect();
		const toolbarWidth = toolbar.offsetWidth || toolbar.getBoundingClientRect().width;
		const left = (window.innerWidth - toolbarWidth) / 2;
		const top = headerRect.bottom + 10;
		toolbar.style.left = left + 'px';
		toolbar.style.top = top + 'px';
		toolbar.style.transform = 'none';
		if (savePosition) {
			storeToolbarPosition(top, left, toolbar);
		}
		return;
	}
	
	toolbar.style.left = optimal.left + 'px';
	toolbar.style.top = optimal.top + 'px';
	toolbar.style.transform = 'none';
	
	if (savePosition) {
		storeToolbarPosition(optimal.top, optimal.left, toolbar);
		localStorage.setItem('toolbarOptimal', 'true');
	}
}

function fitComicToViewport() {
	const comic = $('comic');
	const wrapper = $('comic-wrapper');
	const toolbar = $('mainToolbar');
	if (!comic || !wrapper || !toolbar) return;

	document.documentElement.style.setProperty('--toolbar-space', `${toolbar.offsetHeight + 20}px`);
	if (!comic.naturalWidth || !comic.naturalHeight) return;

	const footer = document.querySelector('.copyright-footer');
	const main = document.querySelector('main');
	const container = $('comic-container');
	const controls = $('controls-container');
	const viewport = window.visualViewport;
	const viewportHeight = viewport?.scale === 1 ? viewport.height : window.innerHeight;
	const bottomPadding = parseFloat(getComputedStyle(document.body).paddingBottom) || 0;
	const bottomReserve = Math.max(bottomPadding, (footer?.offsetHeight || 0) + 8);
	const contentPadding = (parseFloat(getComputedStyle(main).paddingBottom) || 0) +
		(parseFloat(getComputedStyle(container).paddingBottom) || 0);
	const top = wrapper.getBoundingClientRect().top + window.scrollY;
	// Keep a visible strip in exceptionally short windows; scrolling remains available.
	const availableHeight = Math.max(80, Math.floor(viewportHeight - top - contentPadding -
		(controls?.getBoundingClientRect().height || 0) - bottomReserve));
	wrapper.style.maxWidth = `${Math.min(900, availableHeight * comic.naturalWidth / comic.naturalHeight)}px`;
	clampToolbarInView();
}

function initializeComicSizing() {
	let frame;
	const scheduleFit = () => {
		cancelAnimationFrame(frame);
		frame = requestAnimationFrame(fitComicToViewport);
	};
	$('comic')?.addEventListener('load', scheduleFit);
	window.addEventListener('resize', scheduleFit);
	window.visualViewport?.addEventListener('resize', scheduleFit);
	if (typeof ResizeObserver !== 'undefined') {
		const observer = new ResizeObserver(scheduleFit);
		for (const element of [document.querySelector('.app-header'), $('mainToolbar'), $('controls-container'), document.querySelector('.copyright-footer')]) {
			if (element) observer.observe(element);
		}
	}
	scheduleFit();
}

function initializeToolbar() {
	const toolbar = $('mainToolbar');
	if (!toolbar) return;
	
	// Check for saved position
	const savedPos = getStoredJson('toolbarPos', null);
	const isOptimalMode = localStorage.getItem('toolbarOptimal') === 'true';
	
	if (savedPos && typeof savedPos.top === 'number') {
		if (isOptimalMode) {
			// Toolbar was in optimal mode - recalculate optimal position on load
			const tryOptimalPosition = () => {
				const optimalPos = calculateOptimalToolbarPosition(toolbar);
				if (optimalPos) {
					toolbar.style.top = optimalPos.top + 'px';
					toolbar.style.left = optimalPos.left + 'px';
					toolbar.style.transform = 'none';
				}
			};
			
			// Try immediately and after load
			setTimeout(tryOptimalPosition, 0);
			setTimeout(tryOptimalPosition, 50);
			window.addEventListener('load', () => {
				setTimeout(tryOptimalPosition, 100);
				setTimeout(() => {
					tryOptimalPosition();
					const pos = calculateOptimalToolbarPosition(toolbar);
					if (pos) storeToolbarPosition(pos.top, pos.left, toolbar);
				}, 300);
			});
		} else {
			// Apply saved custom position immediately
			toolbar.style.top = savedPos.top + 'px';
			toolbar.style.left = (window.innerWidth - toolbar.offsetWidth) / 2 + 'px';
			toolbar.style.transform = 'none';
		}
	} else {
		// No saved position - calculate centered position
		const header = document.querySelector('.app-header');
		if (header) {
			const headerRect = header.getBoundingClientRect();
			toolbar.style.top = (headerRect.bottom + 10) + 'px';
			toolbar.style.left = '50%';
			toolbar.style.transform = 'translateX(-50%)';
		}
		
		// Position correctly after elements load
		const tryPosition = () => {
			toolbar.style.transform = 'none';
			positionToolbarCentered(toolbar, false);
		};
		
		const finalPosition = () => {
			toolbar.style.transform = 'none';
			positionToolbarCentered(toolbar, true);
			localStorage.setItem('toolbarOptimal', 'true');
		};
		
		setTimeout(tryPosition, 0);
		setTimeout(tryPosition, 50);
		setTimeout(tryPosition, 100);
		window.addEventListener('load', () => {
			tryPosition();
			setTimeout(finalPosition, 300);
		});
	}
	
	// Make toolbar draggable (vertical only)
	makeDraggable(toolbar);
	
	// Clamp on resize
	let resizeTimeout;
	window.addEventListener('resize', () => {
		clearTimeout(resizeTimeout);
		resizeTimeout = setTimeout(() => {
			clampToolbarInView();
		}, 100);
	});
}

function makeDraggable(element) {
	let isDragging = false;
	let startY = 0;
	let startTop = 0;
	
	const onStart = (e) => {
		// Don't drag if clicking a button
		if (e.target.closest('.toolbar-button')) return;
		
		isDragging = true;
		const clientY = e.touches ? e.touches[0].clientY : e.clientY;
		startY = clientY;
		startTop = element.offsetTop;
		element.style.cursor = 'grabbing';
		element.style.transition = 'none';
		
		e.preventDefault();
	};
	
	const onMove = (e) => {
		if (!isDragging) return;
		
		const clientY = e.touches ? e.touches[0].clientY : e.clientY;
		const deltaY = clientY - startY;
		let newTop = startTop + deltaY;
		
		// Clamp to viewport
		const minTop = 10;
		const maxTop = window.innerHeight - element.offsetHeight - 10;
		newTop = Math.max(minTop, Math.min(maxTop, newTop));
		
		element.style.top = newTop + 'px';
		
		e.preventDefault();
	};
	
	const onEnd = () => {
		if (!isDragging) return;
		isDragging = false;
		element.style.cursor = 'grab';
		element.style.transition = '';
		
		// Save position with snap-to-optimal behavior
		const numericTop = parseFloat(element.style.top) || 100;
		const numericLeft = parseFloat(element.style.left) || 0;
		
		// Check if in snap zone - if so, snap to optimal
		const optimal = calculateOptimalToolbarPosition(element);
		if (optimal && isInSnapZone(numericTop, element)) {
			element.style.left = optimal.left + 'px';
			element.style.top = optimal.top + 'px';
			element.style.transform = 'none';
			storeToolbarPosition(optimal.top, optimal.left, element);
			localStorage.setItem('toolbarOptimal', 'true');
		} else {
			storeToolbarPosition(numericTop, numericLeft, element);
			localStorage.removeItem('toolbarOptimal');
		}
	};
	
	// Mouse events
	element.addEventListener('mousedown', onStart);
	document.addEventListener('mousemove', onMove);
	document.addEventListener('mouseup', onEnd);
	
	// Touch events
	element.addEventListener('touchstart', onStart, { passive: false });
	document.addEventListener('touchmove', onMove, { passive: false });
	document.addEventListener('touchend', onEnd);
}

function updateExportButtonState() {
	const exportBtn = $('exportFavs');
	const favs = getFavs();
	if (exportBtn) {
		exportBtn.disabled = favs.length === 0;
	}
}

// Export/Import Favorites
function exportFavorites() {
	const favs = getFavs();
	if (favs.length === 0) {
		showNotification('No favorites to export!');
		return;
	}
	
	const data = {
		app: 'AuntyAcid',
		version: '1.0',
		exportDate: new Date().toISOString(),
		favorites: favs
	};
	
	const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
	const url = URL.createObjectURL(blob);
	const a = document.createElement('a');
	a.href = url;
	a.download = `auntyacid-favorites-${new Date().toISOString().split('T')[0]}.json`;
	document.body.appendChild(a);
	a.click();
	document.body.removeChild(a);
	URL.revokeObjectURL(url);
	
	showNotification(`Exported ${favs.length} favorite(s)!`);
}

function importFavorites() {
	const input = $('importFile');
	if (input) input.click();
}

function handleImportFile(event) {
	const file = event.target.files[0];
	if (!file) return;
	
	const reader = new FileReader();
	reader.onload = (e) => {
		try {
			const data = JSON.parse(e.target.result);
			
			if (!data.favorites || !Array.isArray(data.favorites)) {
				showNotification('Invalid favorites file format!');
				return;
			}
			
			const currentFavs = getFavs();
			const newFavs = [...new Set([...currentFavs, ...data.favorites])].sort();
			setFavs(newFavs);
			
			const importedCount = newFavs.length - currentFavs.length;
			showNotification(`Imported ${importedCount} new favorite(s)! Total: ${newFavs.length}`);
			
			// Update UI
			$('showfavs').disabled = newFavs.length === 0;
			updateExportButtonState();
			CompareDates();
			showComic();
		} catch (err) {
			showNotification('Error reading favorites file!');
		}
	};
	reader.readAsText(file);
	event.target.value = '';
}

// PWA Install Prompt

// Check if app is already installed (standalone mode, including Microsoft Store PWA)
function isAppInstalled() {
	// Check display-mode (works for browser-installed PWAs and Microsoft Store PWAs)
	if (window.matchMedia('(display-mode: standalone)').matches) return true;
	if (window.matchMedia('(display-mode: window-controls-overlay)').matches) return true;
	// iOS Safari standalone mode
	if (navigator.standalone === true) return true;
	// Document referrer check for installed PWAs
	if (document.referrer.includes('android-app://')) return true;
	return false;
}

window.addEventListener('beforeinstallprompt', (e) => {
	// Don't show install prompt if already installed
	if (isAppInstalled()) {
		e.preventDefault();
		return;
	}
	e.preventDefault();
	deferredPrompt = e;
	showInstallButton();
});

// Hide install button when app gets installed
window.addEventListener('appinstalled', () => {
	deferredPrompt = null;
	hideInstallButton();
	showNotification('App installed successfully!');
});

function showInstallButton() {
	// Never show install button if already installed
	if (isAppInstalled()) return;
	const installBtn = $('installBtn');
	if (installBtn && deferredPrompt) {
		installBtn.style.display = 'block';
	}
}

function hideInstallButton() {
	const installBtn = $('installBtn');
	if (installBtn) installBtn.style.display = 'none';
}

async function handleInstall() {
	if (!deferredPrompt) return;
	
	deferredPrompt.prompt();
	const { outcome } = await deferredPrompt.userChoice;
	
	if (outcome === 'accepted') {
		showNotification('App installed successfully!');
	}
	
	deferredPrompt = null;
	hideInstallButton();
}

function shareFileDetails(mimeType) {
	const normalized = (mimeType || '').toLowerCase().split(';')[0].trim();
	const extensions = {
		'image/gif': 'gif',
		'image/png': 'png',
		'image/webp': 'webp',
		'image/avif': 'avif',
		'image/jpeg': 'jpg'
	};
	const ext = extensions[normalized] || 'gif';
	const type = extensions[normalized] ? normalized : 'image/gif';
	return { filename: `auntyacid.${ext}`, type };
}

// Share functionality
async function Share() {
	if (!navigator.share) {
		showNotification('Sharing not supported on this device');
		return;
	}
	
	if (!pictureUrl) {
		showNotification('No comic to share. Please load a comic first.');
		return;
	}
	
	try {
		const blob = await fetchShareImageBlob(pictureUrl);
		const { filename, type } = shareFileDetails(blob.type);
		const file = new File([blob], filename, { type, lastModified: Date.now() });

		if (navigator.canShare?.({ files: [file] })) {
			await navigator.share({
				url: 'https://auntyacidapp.pages.dev',
				text: `Shared from AuntyAcid App - Comic for ${formattedComicDate || 'today'}`,
				files: [file]
			});
			return;
		}

		await navigator.share({
			url: 'https://auntyacidapp.pages.dev',
			text: `Shared from AuntyAcid App - Comic for ${formattedComicDate || 'today'}`
		});
	} catch (err) {
		if (err.name !== 'AbortError') {
			try {
				await navigator.share({
					url: 'https://auntyacidapp.pages.dev',
					text: `Shared from AuntyAcid App - Comic for ${formattedComicDate || 'today'}`
				});
				return;
			} catch (fallbackErr) {
				if (fallbackErr.name === 'AbortError') {
					return;
				}
			}
		}
		
		if (err.name !== 'AbortError') {
			showNotification('Failed to share. Please try again.');
		}
	}
}

// Favorites management
function Addfav() {
	formattedComicDate = `${year}/${month}/${day}`;
	let favs = getFavs();
	const index = favs.indexOf(formattedComicDate);
	const showFavoritesOnly = $('showfavs').checked;
	
	if (index === -1) {
		favs.push(formattedComicDate);
		updateFavIcon(true);
		$('showfavs').disabled = false;
	} else {
		favs.splice(index, 1);
		updateFavIcon(false);
		if (favs.length === 0) {
			$('showfavs').checked = false;
			$('showfavs').disabled = true;
			localStorage.setItem('showfavs', 'false');
		}
	}
	
	favs.sort();
	setFavs(favs);
	updateExportButtonState();

	if (index !== -1 && showFavoritesOnly) {
		if (favs.length > 0) {
			const fallbackDate = favs[Math.min(index, favs.length - 1)];
			currentselectedDate = new Date(fallbackDate);
		} else {
			currentselectedDate = new Date();
		}
	}

	CompareDates();

	if (index !== -1 && showFavoritesOnly) {
		showComic('morph');
	}
}

// Navigation functions
function PreviousClick() {
	const favs = getFavs();
	if ($('showfavs').checked) {
		const index = favs.indexOf(formattedComicDate);
		if (index > 0) {
			currentselectedDate = new Date(favs[index - 1]);
		}
	} else {
		currentselectedDate.setDate(currentselectedDate.getDate() - 1);
	}
	CompareDates();
	showComic('previous'); // Filmstrip slide animation
}

function NextClick() {
	if (!$('showfavs').checked && unpublishedNext === dateKey(currentselectedDate)) return;
	const favs = getFavs();
	if ($('showfavs').checked) {
		const index = favs.indexOf(formattedComicDate);
		if (index < favs.length - 1) {
			currentselectedDate = new Date(favs[index + 1]);
		}
	} else {
		currentselectedDate.setDate(currentselectedDate.getDate() + 1);
	}
	CompareDates();
	showComic('next'); // Filmstrip slide animation
}

function FirstClick() {
	const favs = getFavs();
	currentselectedDate = $('showfavs').checked && favs.length
		? new Date(favs[0])
		: getArchiveStartDate();
	CompareDates();
	showComic('morph'); // Blur morph animation
}

function LastClick() {
	const favs = getFavs();
	currentselectedDate = $('showfavs').checked 
		? new Date(favs[favs.length - 1]) 
		: new Date();
	CompareDates();
	showComic('morph'); // Blur morph animation
}

function RandomClick() {
	const context = prefetchContext();
	const currentKey = currentselectedDate ? dateKey(currentselectedDate) : '';
	randomQueue = randomQueue.filter(item => item.context === context && item.date !== currentKey);
	const candidate = randomQueue.shift();
	const date = candidate ? dateFromKey(candidate.date) : pickRandomDate(new Set([currentKey]));
	if (!date) {
		showNotification('No other comics available in this selection.');
		return false;
	}
	currentselectedDate = date;
	CompareDates();
	showComic('morph', true); // Blur morph animation
	return true;
}

function DateChange() {
	const date = dateFromKey($('DatePicker').value);
	if (!date) {
		showNotification('Please select a valid comic date.');
		return;
	}
	const archiveStart = getArchiveStartDate();
	archiveStart.setHours(0, 0, 0, 0);
	if (!$('showfavs').checked && date < archiveStart) {
		showNotification(`ArcaMax only keeps recent comics (from ${dateKey(archiveStart).replaceAll('/', '-')}).`);
	}
	currentselectedDate = date;
	CompareDates();
	showComic('morph'); // Blur morph animation
}

// Display comic with animation
// direction: 'next', 'previous' for filmstrip slide; 'morph' for blur effect; null for no animation
function showComic(direction = null, randomMode = false) {
	cancelPreloads();
	randomBrowsing = randomMode;
	const sequence = ++comicLoadSequence;
	formatDate(currentselectedDate);
	formattedDate = `${year}-${month}-${day}`;
	formattedComicDate = `${year}/${month}/${day}`;
	const requestedYmd = formattedComicDate;
	$('DatePicker').value = formattedDate;
	
	localStorage.setItem('lastcomic', currentselectedDate);
	
	getComic(requestedYmd)
		.then(async comic => {
			if (sequence !== comicLoadSequence) return null;
			let resolved = comic;

			if (!resolved.url && !$('showfavs').checked && resolved.unavailable) {
				let fallbackKey = null;
				if (resolved.earliestDate && requestedYmd < resolved.earliestDate) {
					fallbackKey = resolved.earliestDate;
				} else if (direction === 'previous' && resolved.prevAvailableDate) {
					fallbackKey = resolved.prevAvailableDate;
				} else if (direction === 'next' && resolved.nextAvailableDate) {
					fallbackKey = resolved.nextAvailableDate;
				} else if (randomMode && (resolved.prevAvailableDate || resolved.nextAvailableDate)) {
					fallbackKey = resolved.prevAvailableDate || resolved.nextAvailableDate;
				}
				if (fallbackKey) {
					const fallbackComic = await getComic(fallbackKey);
					if (sequence !== comicLoadSequence) return null;
					if (fallbackComic?.url) resolved = fallbackComic;
				}
			}

			if (!resolved.url) {
				showComicLoadFailure(requestedYmd, resolved.unavailable);
				return null;
			}

			if (resolved.date !== requestedYmd) {
				const actualDate = dateFromKey(resolved.date);
				if (!actualDate || resolved.date > dateKey(new Date()) || $('showfavs').checked) {
					showComicLoadFailure(requestedYmd, true);
					return null;
				}
				currentselectedDate = actualDate;
				formatDate(actualDate);
				formattedComicDate = resolved.date;
				formattedDate = resolved.date.replaceAll('/', '-');
				$('DatePicker').value = formattedDate;
				localStorage.setItem('lastcomic', actualDate);
			}
			return resolved.url;
		})
		.then(imageUrl => {
			if (sequence !== comicLoadSequence) return;
			if (!imageUrl) return;
			
			pictureUrl = imageUrl;
			
			if (pictureUrl !== previousUrl) {
				const comicImg = $('comic');
				const wrapper = $('comic-wrapper');
				
				// Animate transition based on direction
				// Check if there's an existing image to animate from (not empty, not the page URL)
				const hasExistingImage = comicImg.src && 
					comicImg.src !== '' && 
					comicImg.src !== window.location.href &&
					!comicImg.src.endsWith('/');
				
				if (direction && hasExistingImage) {
					if (direction === 'next' || direction === 'previous') {
						// THROW-OUT animation - fling old comic away while new fades in
						const throwOutClass = direction === 'previous' ? 'throw-out-right' : 'throw-out-left';
						
						// Create a clone of current comic to throw out
						const outgoingClone = comicImg.cloneNode(true);
						outgoingClone.removeAttribute('id');
						outgoingClone.classList.add('comic-outgoing');
						outgoingClone.classList.remove('throw-out-left', 'throw-out-right', 'no-transition', 'fade-in-new', 'visible');
						wrapper.appendChild(outgoingClone);
						
						// Set new image source - start hidden, fade in
						comicImg.classList.add('fade-in-new');
						comicImg.src = pictureUrl;
						
						// Force reflow
						outgoingClone.offsetHeight;
						
						requestAnimationFrame(() => {
							requestAnimationFrame(() => {
								// Throw out the old comic
								outgoingClone.classList.add(throwOutClass);
								// Fade in new comic
								comicImg.classList.add('visible');
								
								// Cleanup after animation
								setTimeout(() => {
									outgoingClone.remove();
									comicImg.classList.remove('fade-in-new', 'visible');
								}, 400);
							});
						});
					} else if (direction === 'morph') {
						// BLUR MORPH animation - blur out old, fade in new
						const outgoingClone = comicImg.cloneNode(true);
						outgoingClone.removeAttribute('id');
						// Remove any leftover animation classes from the clone
						outgoingClone.classList.remove('throw-out-left', 'throw-out-right', 'fade-in-new', 'visible', 'no-transition');
						outgoingClone.classList.add('comic-pixelate-outgoing');
						wrapper.appendChild(outgoingClone);
						
						// Reset the main comic and disable transition to prevent any sliding
						comicImg.classList.add('no-transition');
						comicImg.classList.remove('throw-out-left', 'throw-out-right', 'fade-in-new', 'visible');
						comicImg.style.transform = 'translateX(0)';
						
						// Force reflow to apply changes immediately
						comicImg.offsetHeight;
						
						// Load new image underneath
						comicImg.src = pictureUrl;
						
						// Wait for new image to load, THEN blur out clone
						const startMorph = () => {
							// Use requestAnimationFrame to ensure the DOM is ready
							requestAnimationFrame(() => {
								outgoingClone.classList.add('morph-out');
							});
							
							// Remove clone and cleanup after animation completes
							setTimeout(() => {
								outgoingClone.remove();
								comicImg.classList.remove('no-transition');
								comicImg.style.transform = '';
							}, 600);
						};
						
						// Use requestAnimationFrame to ensure browser has processed the src change
						requestAnimationFrame(() => {
							if (comicImg.complete) {
								startMorph();
							} else {
								comicImg.addEventListener('load', startMorph, { once: true });
							}
						});
					}
				} else {
					// First load or no animation - just set source
					comicImg.src = pictureUrl;
				}
			}
			previousUrl = pictureUrl;
			
			// Update favorite icon based on current comic
			const favs = getFavs();
			updateFavIcon(favs.includes(formattedComicDate));
			
			// Update navigation button states
			CompareDates();
			
			// Preload adjacent comics for faster navigation
			preloadAdjacentComics(currentselectedDate);
			
			// Ensure toolbar doesn't overlap the newly loaded comic
			const comicElement = $('comic');
			if (comicElement.complete) {
				setTimeout(clampToolbarInView, 50);
			} else {
				comicElement.addEventListener('load', () => {
					setTimeout(clampToolbarInView, 50);
				}, { once: true });
			}
		})
		.catch(error => {
			if (sequence !== comicLoadSequence) return;
			console.warn('Comic fetch failed', requestedYmd, error);
			showComicLoadFailure(requestedYmd);
		});
}

function showComicLoadFailure(requestedYmd, unavailable = false) {
	pictureUrl = previousUrl = '';
	$('comic').removeAttribute('src');
	updateFavIcon(getFavs().includes(requestedYmd));
	CompareDates();
	showNotification(unavailable
		? `Comic for ${requestedYmd} is unavailable. ArcaMax only keeps recent comics.`
		: `Could not load the comic for ${requestedYmd}. Please try again.`);
}

// Date comparison and button state management
function CompareDates() {
	const favs = getFavs();
	const showFavsChecked = $('showfavs').checked;
	const archiveStart = getArchiveStartDate();
	archiveStart.setHours(0, 0, 0, 0);
	let startDate, endDate;
	
	$('DatePicker').disabled = showFavsChecked;
	startDate = showFavsChecked && favs.length ? new Date(favs[0]) : archiveStart;
	
	startDate.setHours(0, 0, 0, 0);
	currentselectedDate.setHours(0, 0, 0, 0);
	currentselectedDate = new Date(currentselectedDate);
	
	const isAtStart = currentselectedDate.getTime() <= startDate.getTime();
	$('Previous').disabled = isAtStart;
	$('First').disabled = isAtStart;
	
	if (isAtStart) {
		formatDate(startDate);
		currentselectedDate = new Date(Date.UTC(year, month - 1, day, 12));
	}
	
	endDate = showFavsChecked && favs.length ? new Date(favs[favs.length - 1]) : new Date();
	endDate.setHours(0, 0, 0, 0);

	if (!showFavsChecked) {
		$('DatePicker')?.setAttribute?.('min', dateKey(archiveStart).replaceAll('/', '-'));
		$('DatePicker')?.setAttribute?.('max', dateKey(endDate).replaceAll('/', '-'));
	}
	
	const isAtEnd = currentselectedDate.getTime() >= endDate.getTime();
	$('Next').disabled = isAtEnd;
	if (!showFavsChecked && unpublishedNext === dateKey(currentselectedDate)) $('Next').disabled = true;
	$('Last').disabled = isAtEnd;
	
	if (isAtEnd) {
		formatDate(endDate);
		currentselectedDate = new Date(Date.UTC(year, month - 1, day, 12));
	}
	
	if (showFavsChecked && favs.length === 1) {
		$('Random').disabled = true;
		$('Previous').disabled = true;
		$('First').disabled = true;
	} else {
		$('Random').disabled = false;
	}
}

// URL Parameter handling
function handleUrlParams() {
	const params = new URLSearchParams(window.location.search);
	
	if (params.get('view') === 'favorites') {
		const favs = getFavs();
		if (favs.length > 0) {
			$('showfavs').checked = true;
			localStorage.setItem('showfavs', 'true');
		}
	}
	return params.get('action') === 'random';
}

// Initialize App
function initApp() {
	previousUrl = '';
	
	const favs = getFavs();
	const showFavsChecked = $('showfavs').checked;
	
	if (favs.length === 0) {
		$('showfavs').checked = false;
		$('showfavs').disabled = true;
		currentselectedDate = $('DatePicker').valueAsDate = new Date();
	} else if (showFavsChecked) {
		currentselectedDate = new Date(favs[0]);
	} else {
		currentselectedDate = $('DatePicker').valueAsDate = new Date();
		$('Next').disabled = true;
	}
	
	formatDate(new Date());
	$('DatePicker').setAttribute('max', `${year}-${month}-${day}`);
	
	if ($('lastdate').checked && localStorage.getItem('lastcomic')) {
		const savedDate = new Date(localStorage.getItem('lastcomic'));
		const archiveStart = getArchiveStartDate();
		archiveStart.setHours(0, 0, 0, 0);
		if (!isNaN(savedDate) && (showFavsChecked || savedDate >= archiveStart)) {
			currentselectedDate = savedDate;
		}
	}
	
	// Handle URL parameters
	const randomAction = handleUrlParams();
	
	CompareDates();
	if (!randomAction || !RandomClick()) showComic();
	updateExportButtonState();
}

// Native Swipe Detection
const swipeDetection = {
	startX: 0,
	startY: 0,
	threshold: 50, // Minimum distance for swipe
	restraint: 100, // Maximum perpendicular distance
	allowedTime: 500, // Maximum time for swipe
	startTime: 0,
	
	init() {
		const target = document.body;
		
		target.addEventListener('touchstart', (e) => {
			const touch = e.changedTouches[0];
			this.startX = touch.pageX;
			this.startY = touch.pageY;
			this.startTime = Date.now();
		}, { passive: true });
		
		target.addEventListener('touchend', (e) => {
			if (!$('swipe')?.checked) return;
			
			const touch = e.changedTouches[0];
			const distX = touch.pageX - this.startX;
			const distY = touch.pageY - this.startY;
			const elapsedTime = Date.now() - this.startTime;
			
			if (elapsedTime > this.allowedTime) return;
			
			// Horizontal swipe
			if (Math.abs(distX) >= this.threshold && Math.abs(distY) <= this.restraint) {
				if (distX > 0) {
					PreviousClick(); // Swipe right
				} else {
					NextClick(); // Swipe left
				}
			}
			// Vertical swipe
			else if (Math.abs(distY) >= this.threshold && Math.abs(distX) <= this.restraint) {
				if (distY > 0) {
					RandomClick(); // Swipe down
				} else {
					LastClick(); // Swipe up
				}
			}
		}, { passive: true });
	}
};

// Initialize swipe detection
swipeDetection.init();

// Event Listeners - DOM Content Loaded
document.addEventListener('DOMContentLoaded', () => {
	// Initialize checkbox states from localStorage FIRST
	const swipeCheckbox = $('swipe');
	const lastdateCheckbox = $('lastdate');
	const showfavsCheckbox = $('showfavs');
	
	if (swipeCheckbox) swipeCheckbox.checked = localStorage.getItem('stat') !== 'false';
	if (lastdateCheckbox) lastdateCheckbox.checked = localStorage.getItem('lastdate') !== 'false';
	
	const showFavsStatus = localStorage.getItem('showfavs') === 'true';
	if (showfavsCheckbox) showfavsCheckbox.checked = showFavsStatus;
	
	// Navigation buttons
	$('First')?.addEventListener('click', FirstClick);
	$('Previous')?.addEventListener('click', PreviousClick);
	$('Random')?.addEventListener('click', RandomClick);
	$('DatePicker')?.addEventListener('change', DateChange);
	$('Next')?.addEventListener('click', NextClick);
	$('Last')?.addEventListener('click', LastClick);
	
	// Date picker button - opens the hidden date picker
	$('DatePickerBtn')?.addEventListener('click', () => {
		const datePicker = $('DatePicker');
		if (datePicker) {
			datePicker.showPicker?.() || datePicker.click();
		}
	});
	
	// Initialize toolbar
	initializeToolbar();
	initializeComicSizing();
	
	// Icon buttons
	$('settingsBtn')?.addEventListener('click', toggleSettings);
	$('favheart')?.addEventListener('click', Addfav);
	$('shareBtn')?.addEventListener('click', Share);
	
	// Settings panel
	$('settingsCloseBtn')?.addEventListener('click', hideSettings);
	$('exportFavs')?.addEventListener('click', exportFavorites);
	$('importFavs')?.addEventListener('click', importFavorites);
	$('importFile')?.addEventListener('change', handleImportFile);
	
	// Notification close
	document.querySelector('.notification-close')?.addEventListener('click', hideNotification);
	
	// Install button
	$('installBtn')?.addEventListener('click', handleInstall);
	// Hide install button if app is already installed (including Microsoft Store PWA)
	if (isAppInstalled()) {
		hideInstallButton();
	}

	// Show the service worker / cache version in settings (aids debugging stale caches)
	const swDisplay = $('swVersionDisplay');
	if (swDisplay) {
		fetch('./sw.js', { cache: 'no-store' })
			.then(res => res.text())
			.then(text => {
				const match = text.match(/const\s+CACHE_NAME\s*=\s*['"]([^'"]+)['"]/);
				swDisplay.textContent = match ? `Version: ${match[1]}` : 'Version: Unknown';
			})
			.catch(() => {
				swDisplay.textContent = 'Version: Check failed';
			});
	}
	
	// Checkbox handlers
	$('swipe')?.addEventListener('change', function() {
		localStorage.setItem('stat', this.checked ? 'true' : 'false');
	});
	
	$('lastdate')?.addEventListener('change', function() {
		localStorage.setItem('lastdate', this.checked ? 'true' : 'false');
	});
	
	$('showfavs')?.addEventListener('change', function() {
		localStorage.setItem('showfavs', this.checked ? 'true' : 'false');
		CompareDates();
		showComic();
	});
	
	// Close settings panel when clicking outside
	document.addEventListener('click', (e) => {
		const panel = document.querySelector('.settings-panel');
		const settingsBtn = $('settingsBtn');
		if (panel?.classList.contains('visible') && 
			!panel.contains(e.target) && 
			!settingsBtn?.contains(e.target)) {
			hideSettings();
		}
	});
	
	// Initialize app
	initApp();
});