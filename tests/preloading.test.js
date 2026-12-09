'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '..', 'app.js'), 'utf8');
const constants = source.slice(source.indexOf('const ARCAMAX_BASE_URL'), source.indexOf('function getStoredJson'));
const helpers = source.slice(source.indexOf('function shouldPrefetch'), source.indexOf('// Helper functions'));
const randomClick = source.slice(source.indexOf('function RandomClick'), source.indexOf('function DateChange'));

const settle = () => new Promise(resolve => setImmediate(resolve));

function createArchiveDataset(latestDate = new Date(2026, 8, 28), totalDays = 30) {
	const byTarget = new Map();
	const dates = [];
	for (let index = 0; index < totalDays; index++) {
		const d = new Date(latestDate.getFullYear(), latestDate.getMonth(), latestDate.getDate() - index);
		dates.push({
			date: d,
			key: `${d.getFullYear()}/${String(d.getMonth() + 1).padStart(2, '0')}/${String(d.getDate()).padStart(2, '0')}`,
			mdy: `${d.getMonth() + 1}/${d.getDate()}/${d.getFullYear()}`,
			id: `s-${1000 - index}`,
			image: `https://resources.arcamax.com/newspics/strip-${1000 - index}.gif`
		});
	}
	dates.forEach((item, index) => {
		const prev = dates[index + 1] || null;
		const next = dates[index - 1] || null;
		const html = `
			${prev ? `<a class="prev" href="/thefunnies/auntyacid/${prev.id}" title="Aunty Acid for ${prev.mdy}"></a>` : '<a class="prev-off" href="#"></a>'}
			${next ? `<a class="next" href="/thefunnies/auntyacid/${next.id}" title="Aunty Acid for ${next.mdy}"></a>` : '<a class="next-off" href="#"></a>'}
			<figure class="comic">
				<img src="${item.image}" alt="Aunty Acid for ${item.mdy}">
			</figure>
			<script>var disqus_url = 'https://www.arcamax.com/thefunnies/auntyacid/${item.id}';</script>
		`;
		byTarget.set(item.id, html);
		if (index === 0) byTarget.set('latest', html);
	});
	return { byTarget, dates };
}

function harness(customFetchPage = null, archive = createArchiveDataset()) {
	const timers = [];
	const requests = [];
	const images = [];
	const warnings = [];
	const favorites = [];
	const nodes = { showfavs: { checked: false }, Next: { disabled: false } };
	let clock = new Date(2026, 8, 28, 12).getTime();
	class ClockDate extends Date {
		constructor(...args) { super(...(args.length ? args : [clock])); }
		static now() { return clock; }
	}
	const defaultFetch = async target => ({ text: archive.byTarget.get(target) || '404: Page Not Found' });
	const fetchPage = customFetchPage || defaultFetch;
	const context = vm.createContext({
		URL, Date: ClockDate,
		navigator: { onLine: true },
		currentselectedDate: new Date(2026, 8, 25),
		$: id => nodes[id],
		getFavs: () => favorites,
		fetchComicPageHtml: target => { requests.push(target); return fetchPage(target, archive); },
		Image: class { set src(value) { images.push(value); } },
		setTimeout: (callback, delay) => { const timer = { callback, delay, cancelled: false }; timers.push(timer); return timer; },
		clearTimeout: timer => { if (timer) timer.cancelled = true; },
		console: { warn: (...args) => warnings.push(args) },
		CompareDates: () => { nodes.Next.disabled = vm.runInContext('unpublishedNext === dateKey(currentselectedDate)', context); },
		showNotification() {},
		showComic: (direction, randomMode) => { context.lastShow = { direction, randomMode }; }
	});
	vm.runInContext(`${constants}\n${helpers}\n${randomClick}`, context);
	return {
		context, nodes, timers, requests, images, warnings, favorites, archive,
		read: code => vm.runInContext(code, context),
		advance: ms => { clock += ms; },
		flushAsync: async (turns = 15) => {
			for (let i = 0; i < turns; i++) await settle();
		},
		runScheduled: async () => {
			const work = timers.splice(0);
			for (const timer of work) {
				if (!timer.cancelled) timer.callback();
				for (let i = 0; i < 15; i++) await settle();
			}
		}
	};
}

test('two comics in each direction start 150ms apart and navigation reuses cached archive steps', async () => {
	const h = harness();
	await h.context.getComic('2026/09/25');
	const initialCount = h.requests.length;
	h.context.preloadAdjacentComics(h.context.currentselectedDate);
	assert.deepEqual(h.timers.map(timer => timer.delay), [0, 150, 300, 450]);
	await h.runScheduled();
	assert.equal(h.images.length, 4);
	// 2026/09/26 and 2026/09/27 were already cached while walking from latest (09/28) to 09/25!
	// Only 2026/09/24 and 2026/09/23 needed new article fetches.
	assert.equal(h.requests.length, initialCount + 2);
	const afterPreloadCount = h.requests.length;
	await h.context.getComic('2026/09/24');
	await h.context.getComic('2026/09/26');
	assert.equal(h.requests.length, afterPreloadCount, 'navigating to preloaded dates must not fetch again');
});

test('in-progress foreground and preload requests share one lookup', async () => {
	let finish;
	const archive = createArchiveDataset();
	const h = harness(() => new Promise(resolve => { finish = resolve; }), archive);
	const first = h.context.getComic('2026/09/28');
	const second = h.context.getComic('2026/09/28');
	assert.equal(first, second);
	assert.equal(h.requests.length, 1);
	finish({ text: archive.byTarget.get('latest') });
	await first;
	assert.equal(h.read('inflightComics.size'), 0);
	assert.equal(h.read('inflightArticles.size'), 0);
});

test('failed lookups are not cached and can be retried', async () => {
	let fail = true;
	const archive = createArchiveDataset();
	const h = harness(async target => {
		if (fail) throw Object.assign(new Error('Forbidden'), { status: 403 });
		return { text: archive.byTarget.get(target) };
	}, archive);
	await assert.rejects(h.context.getComic('2026/09/28'), /Forbidden/);
	fail = false;
	const comic = await h.context.getComic('2026/09/28');
	assert.equal(comic.date, '2026/09/28');
	assert.equal(h.requests.length, 2);
});

test('dates outside the rolling archive fail fast without walking every page', async () => {
	const h = harness();
	const old = await h.context.getComic('2024/01/05');
	assert.equal(old.url, null);
	assert.equal(old.unavailable, true);
	assert.deepEqual(h.requests, ['latest']);
});

test('cache is bounded and latest entry expires after one minute', async () => {
	const h = harness();
	for (let index = 0; index < 501; index++) {
		const d = new Date(2020, 0, 1 + index);
		const key = h.context.dateKey(d);
		h.context.storeComicRecord({
			url: `https://resources.arcamax.com/newspics/${index}.gif`,
			date: key,
			articleId: `s-${index}`,
			prevArticleId: `s-${index + 1}`,
			prevDate: null,
			nextArticleId: `s-${index - 1}`,
			nextDate: null
		}, false);
	}
	assert.equal(h.read('comicCache.size'), 500);
	assert.equal(h.read("comicCache.has('2020/01/01')"), false);

	await h.context.getComic('2026/09/28');
	const count = h.requests.length;
	await h.context.getComic('2026/09/28');
	assert.equal(h.requests.length, count);
	h.advance(60000);
	await h.context.getComic('2026/09/28');
	assert.equal(h.requests.length, count + 1);
});

test('connection guards cover Data Saver, 2G, downlink threshold and offline', () => {
	const h = harness();
	for (const connection of [{ saveData: true }, { effectiveType: 'slow-2g' }, { effectiveType: '2g' }, { downlink: 0.49 }]) {
		h.context.navigator.connection = connection;
		h.context.preloadAdjacentComics(h.context.currentselectedDate);
		assert.equal(h.timers.length, 0);
	}
	h.context.navigator.connection = { downlink: 0.5, effectiveType: '4g' };
	assert.equal(h.context.shouldPrefetch(), true);
	delete h.context.navigator.connection;
	assert.equal(h.context.shouldPrefetch(), true);
	h.context.navigator.onLine = false;
	assert.equal(h.context.shouldPrefetch(), false);
});

test('preloads respect rolling archive start and latest date boundaries', async () => {
	const h = harness();
	// On 2026-09-28, rolling 30-day archive start is 2026-08-30
	h.context.currentselectedDate = new Date(2026, 7, 30);
	h.context.preloadAdjacentComics(h.context.currentselectedDate);
	assert.equal(h.timers.length, 2, 'only forward dates scheduled at archive start');
	h.context.cancelPreloads();
	h.timers.length = 0;
	h.context.currentselectedDate = new Date(2026, 8, 28);
	h.context.preloadAdjacentComics(h.context.currentselectedDate);
	assert.equal(h.timers.length, 2, 'only backward dates scheduled on today');
});

test('favorites preloads follow the selected list rather than calendar neighbors', async () => {
	const h = harness();
	h.nodes.showfavs.checked = true;
	h.favorites.push('2026/09/20', '2026/09/22', '2026/09/25', '2026/09/27', '2026/09/28');
	h.context.preloadAdjacentComics(h.context.currentselectedDate);
	await h.runScheduled();
	assert.equal(h.images.length, 4);
	assert.equal(h.read("comicCache.has('2026/09/22')"), true);
	assert.equal(h.read("comicCache.has('2026/09/20')"), true);
	assert.equal(h.read("comicCache.has('2026/09/27')"), true);
	assert.equal(h.read("comicCache.has('2026/09/28')"), true);
});

test('cancelled and obsolete scheduled work cannot start more lookups', async () => {
	const h = harness();
	h.context.preloadAdjacentComics(h.context.currentselectedDate);
	h.context.cancelPreloads();
	await h.runScheduled();
	assert.equal(h.requests.length, 0);
	h.context.preloadAdjacentComics(h.context.currentselectedDate);
	h.context.navigator.connection = { saveData: true };
	await h.runScheduled();
	assert.equal(h.requests.length, 0);
});

test('an unpublished today disables Next temporarily without poisoning its cache', async () => {
	// Latest published strip is yesterday (2026-09-27), while local clock is 2026-09-28
	const archive = createArchiveDataset(new Date(2026, 8, 27), 30);
	const h = harness(null, archive);
	h.context.currentselectedDate = new Date(2026, 8, 27);
	h.context.preloadAdjacentComics(h.context.currentselectedDate);
	await h.runScheduled();
	assert.equal(h.nodes.Next.disabled, true);
	assert.equal(h.read("comicCache.has('2026/09/28')"), false);
	assert.equal(h.read("comicCache.has('2026/09/27')"), true);
	assert.equal(h.timers[0].delay, 60000);
	await h.runScheduled();
	assert.equal(h.nodes.Next.disabled, false);
});

test('only a definitive 404 disables Next; 403, timeout and missing markup do not', async () => {
	for (const status of [403, 404, 500, 'TimeoutError', 'no-image']) {
		const archive = createArchiveDataset();
		const h = harness(async target => {
			if (target !== 's-999' && target !== 'latest') return { text: archive.byTarget.get(target) };
			if (target === 'latest') {
				if (status === 'no-image') return { text: '<html>No figure</html>' };
				throw Object.assign(new Error('Lookup failed'), { status });
			}
			return { text: archive.byTarget.get(target) };
		}, archive);
		h.context.currentselectedDate = new Date(2026, 8, 27);
		h.context.preloadAdjacentComics(h.context.currentselectedDate);
		await h.runScheduled();
		assert.equal(h.nodes.Next.disabled, status === 404, String(status));
		assert.ok(h.warnings.length);
	}
});

test('Random warms three distinct candidates within the rolling archive and consumes cached dates', async () => {
	const h = harness();
	h.read('randomBrowsing = true');
	h.context.preloadAdjacentComics(h.context.currentselectedDate);
	assert.deepEqual(h.timers.map(timer => timer.delay), [0, 150, 300]);
	await h.runScheduled();
	assert.equal(h.read('randomQueue.length'), 3);
	const queued = h.read('randomQueue[0].date');
	assert.ok(queued >= '2026/08/30' && queued <= '2026/09/28');
	assert.notEqual(queued, '2026/09/25');
	const requestsBeforeClick = h.requests.length;
	h.context.RandomClick();
	assert.equal(h.context.dateKey(h.context.currentselectedDate), queued);
	assert.equal(h.context.lastShow.randomMode, true);
	await h.context.getComic(queued);
	assert.equal(h.requests.length, requestsBeforeClick);
});

test('random queues respect favorites and discard work when that selection changes', async () => {
	const h = harness();
	h.nodes.showfavs.checked = true;
	h.favorites.push('2026/09/25', '2026/09/20', '2026/09/22', '2026/09/28');
	h.read('randomBrowsing = true');
	h.context.preloadAdjacentComics(h.context.currentselectedDate);
	await h.runScheduled();
	assert.equal(h.read('randomQueue.length'), 3);
	h.favorites.splice(0, h.favorites.length, '2026/09/18');
	h.context.RandomClick();
	assert.equal(h.context.dateKey(h.context.currentselectedDate), '2026/09/18');
	assert.equal(h.read('randomQueue.length'), 0);
});

test('date parsing validates calendar dates strictly in both YYYY-MM-DD and M/D/YYYY formats', () => {
	const h = harness();
	assert.equal(h.context.dateFromKey('2026-03-10').getHours(), 0);
	assert.equal(h.context.dateFromKey('2026-02-30'), null);
	assert.equal(h.context.dateKeyFromMdy('12/9/2026'), '2026/12/09');
	assert.equal(h.context.dateKeyFromMdy('2/29/2026'), null);
});

test('Random shortcut starts one random load and stale pre-archive lastcomic is ignored on startup', () => {
	const h = harness();
	h.context.URLSearchParams = URLSearchParams;
	h.context.window = { location: { search: '?action=random' } };
	h.context.localStorage = { getItem: key => key === 'lastcomic' ? '2020-05-01' : null };
	h.context.formatDate = () => { h.context.year = 2026; h.context.month = '09'; h.context.day = '28'; };
	h.context.updateExportButtonState = () => {};
	h.nodes.DatePicker = { setAttribute() {} };
	h.nodes.lastdate = { checked: true };
	const loads = [];
	h.context.showComic = (direction, randomMode) => loads.push({ direction, randomMode });
	const startup = source.slice(source.indexOf('function handleUrlParams'), source.indexOf('// Native Swipe Detection'));
	vm.runInContext(startup, h.context);
	h.context.initApp();
	assert.equal(loads.length, 1);
	assert.equal(loads[0].randomMode, true);
});
