'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'app.js'), 'utf8');
const dateHelpers = source.slice(source.indexOf('function dateKey'), source.indexOf('function recordDateGap'));
const shareHelper = source.slice(source.indexOf('function shareFileDetails'), source.indexOf('// Share functionality'));
const display = source.slice(source.indexOf('function showComic(direction'), source.indexOf('// Date comparison and button state management'));

const OTHER_COMIC_IMAGE = 'https://resources.arcamax.com/newspics/401/40191/4019198.gif';
const DEC_8 = 'https://resources.arcamax.com/newspics/402/40203/4020361.gif';
const DEC_9 = 'https://resources.arcamax.com/newspics/402/40203/4020362.gif';

function buildArcamaxPage({
	id = 's-4358678',
	mdy = '12/9/2026',
	url = DEC_9,
	prevId = 's-4358677',
	prevMdy = '12/8/2026',
	nextId = null,
	nextMdy = null,
	feature = 'Aunty Acid'
} = {}) {
	return `
		<div class="comic-calendar">
			${prevId ? `<a class="prev" href="/thefunnies/auntyacid/${prevId}" title="${feature} for ${prevMdy}"></a>` : '<a class="prev-off" href="#"></a>'}
			${nextId ? `<a class="next" href="/thefunnies/auntyacid/${nextId}" title="${feature} for ${nextMdy}"></a>` : '<a class="next-off" href="#"></a>'}
		</div>
		<figure class="comic">
			<img id="comic-zoom" data-zoom-image="${url}" src="${url}" alt="${feature} for ${mdy}" class="img-responsive the-comic" />
		</figure>
		<img id="comic-zoom" src="${OTHER_COMIC_IMAGE}" alt="" class="img-responsive the-comic" />
		<script>var disqus_url = 'https://www.arcamax.com/thefunnies/auntyacid/${id}';</script>
	`;
}

function extractor() {
	const context = vm.createContext({ URL, Date });
	vm.runInContext(`
		const ARCAMAX_ARCHIVE_DAYS = 30;
		const articleIdsByDate = new Map();
		let earliestArchiveKey = null;
		let latestArchiveEntry = null;
		${dateHelpers}
		${shareHelper}
	`, context);
	return context;
}

test('two dates with unrelated recommendation images select their own figure comic', () => {
	const ctx = extractor();
	const dec9 = ctx.extractArcamaxComic(buildArcamaxPage(), 'latest');
	const dec8 = ctx.extractArcamaxComic(buildArcamaxPage({
		id: 's-4358677',
		mdy: '12/8/2026',
		url: DEC_8,
		prevId: 's-4358676',
		prevMdy: '12/7/2026',
		nextId: 's-4358678',
		nextMdy: '12/9/2026'
	}), 's-4358677');
	assert.equal(dec9.url, DEC_9);
	assert.equal(dec9.date, '2026/12/09');
	assert.equal(dec9.prevArticleId, 's-4358677');
	assert.equal(dec9.prevDate, '2026/12/08');
	assert.equal(dec8.url, DEC_8);
	assert.equal(dec8.date, '2026/12/08');
	assert.equal(dec8.nextArticleId, 's-4358678');
});

test('extractor supports single quotes, attribute order variations and escaped ampersands', () => {
	const ctx = extractor();
	const html = `
		<a title='Aunty Acid for 12/8/2026' href='/thefunnies/auntyacid/s-10' class='btn prev'></a>
		<figure class='featured comic'>
			<IMG alt='Aunty Acid for 12/9/2026' src='${DEC_9}?w=600&amp;q=90'>
		</figure>
		<a href="https://www.facebook.com/sharer.php?u=https%3A%2F%2Fwww.arcamax.com%2Fthefunnies%2Fauntyacid%2Fs-11"></a>
	`;
	const parsed = ctx.extractArcamaxComic(html, 's-11');
	assert.equal(parsed.url, `${DEC_9}?w=600&q=90`);
	assert.equal(parsed.date, '2026/12/09');
	assert.equal(parsed.articleId, 's-11');
	assert.equal(parsed.prevArticleId, 's-10');
});

test('missing, non-Aunty-Acid, foreign or expired pages are rejected safely', () => {
	const ctx = extractor();
	for (const html of [
		undefined,
		'',
		`<img src="${OTHER_COMIC_IMAGE}">`,
		buildArcamaxPage({ feature: 'Jeff Danziger' }),
		buildArcamaxPage({ url: 'https://resources.arcamax.com.evil.example/newspics/1.gif' }),
		buildArcamaxPage({ url: 'http://resources.arcamax.com/newspics/1.gif' }),
		buildArcamaxPage({ mdy: '2/30/2026' })
	]) {
		assert.equal(ctx.extractArcamaxComic(html, 'latest'), null);
	}
	const expired = ctx.extractArcamaxComic(buildArcamaxPage({ id: 's-4358678' }), 's-3944308');
	assert.equal(expired.url, null);
	assert.equal(expired.expired, true);
});

test('share file helper preserves GIF and other image MIME types accurately', () => {
	const ctx = extractor();
	assert.deepEqual({ ...ctx.shareFileDetails('image/gif') }, { filename: 'auntyacid.gif', type: 'image/gif' });
	assert.deepEqual({ ...ctx.shareFileDetails('image/png; charset=binary') }, { filename: 'auntyacid.png', type: 'image/png' });
	assert.deepEqual({ ...ctx.shareFileDetails('image/jpeg') }, { filename: 'auntyacid.jpg', type: 'image/jpeg' });
	assert.deepEqual({ ...ctx.shareFileDetails('') }, { filename: 'auntyacid.gif', type: 'image/gif' });
});

function displayContext(getComicImpl) {
	const classListMock = () => ({ add() {}, remove() {} });
	const nodes = {
		comic: {
			src: DEC_9,
			complete: true,
			style: {},
			classList: classListMock(),
			cloneNode() {
				return {
					offsetHeight: 0,
					classList: classListMock(),
					removeAttribute() {},
					remove() {}
				};
			},
			removeAttribute(name) { if (name === 'src') this.src = ''; }
		},
		'comic-wrapper': { appendChild() {} },
		DatePicker: {},
		showfavs: { checked: false }
	};
	const notices = [];
	const comicCache = new Map();
	let clock = new Date(2026, 11, 9, 12).getTime();
	class ClockDate extends Date {
		constructor(...args) { super(...(args.length ? args : [clock])); }
		static now() { return clock; }
	}
	const context = vm.createContext({
		URL, Date: ClockDate,
		currentselectedDate: new Date(2026, 11, 8),
		comicLoadSequence: 0,
		pictureUrl: DEC_9,
		previousUrl: DEC_9,
		comicCache,
		cancelPreloads() {},
		randomBrowsing: false,
		getComic: getComicImpl,
		$: id => nodes[id],
		window: { location: { href: 'https://example.com/' } },
		localStorage: { setItem() {} },
		getFavs: () => [],
		updateFavIcon() {},
		CompareDates() {},
		preloadAdjacentComics() {},
		clampToolbarInView() {},
		showNotification: message => notices.push(message),
		requestAnimationFrame: fn => fn(),
		setTimeout() {},
		console: { warn() {} }
	});
	vm.runInContext(`
		const ARCAMAX_ARCHIVE_DAYS = 30;
		const articleIdsByDate = new Map();
		let earliestArchiveKey = null;
		let latestArchiveEntry = null;
		let year, month, day, formattedDate, formattedComicDate;
		function formatDate(date) {
			year = date.getFullYear();
			month = String(date.getMonth() + 1).padStart(2, '0');
			day = String(date.getDate()).padStart(2, '0');
		}
		${dateHelpers}
		${display}
	`, context);
	return { context, nodes, notices, comicCache };
}

const settle = () => new Promise(resolve => setImmediate(resolve));

test('display updates comic and does not skip a date with a repeated strip', async () => {
	const requests = [];
	const { context, nodes } = displayContext(async date => {
		requests.push(date);
		return { url: DEC_8, date };
	});
	context.showComic();
	await settle();
	assert.equal(nodes.comic.src, DEC_8);
	context.currentselectedDate = new Date(2026, 11, 7);
	context.showComic();
	await settle();
	assert.equal(nodes.DatePicker.value, '2026-12-07');
	assert.equal(nodes.comic.src, DEC_8);
	assert.deepEqual(requests, ['2026/12/08', '2026/12/07']);
});

test('out-of-order responses cannot overwrite the newly selected date', async () => {
	const pending = [];
	const { context, nodes } = displayContext(() => new Promise(resolve => pending.push(resolve)));
	context.showComic();
	context.currentselectedDate = new Date(2026, 11, 9);
	context.showComic();
	pending[1]({ url: DEC_9, date: '2026/12/09' });
	await settle();
	pending[0]({ url: DEC_8, date: '2026/12/08' });
	await settle();
	assert.equal(nodes.DatePicker.value, '2026-12-09');
	assert.equal(nodes.comic.src, DEC_9);
});

test('failed or out-of-archive loads clear the old comic rather than relabeling it', async () => {
	const { context, nodes, notices } = displayContext(async date => ({ url: null, date, unavailable: true }));
	nodes.showfavs.checked = true;
	context.showComic();
	await settle();
	assert.equal(nodes.comic.src, '');
	assert.equal(context.pictureUrl, '');
	assert.match(notices[0], /ArcaMax only keeps recent comics/);
});

test('foreground unpublished today displays and labels the actual latest comic date', async () => {
	const { context, nodes } = displayContext(async () => ({ url: DEC_8, date: '2026/12/08' }));
	context.currentselectedDate = new Date(2026, 11, 9);
	context.showComic();
	await settle();
	assert.equal(nodes.DatePicker.value, '2026-12-08');
	assert.equal(nodes.comic.src, DEC_8);
});

test('normal browsing clamps cleanly to discovered earliest archive comic when window is shorter', async () => {
	const { context, nodes } = displayContext(async key => key === '2026/11/11'
		? { url: DEC_8, date: '2026/11/11' }
		: { url: null, date: '2026/11/10', unavailable: true, earliestDate: '2026/11/11' });
	context.currentselectedDate = new Date(2026, 10, 10);
	context.showComic();
	await settle();
	await settle();
	assert.equal(nodes.DatePicker.value, '2026-11-11');
	assert.equal(nodes.comic.src, DEC_8);
});

test('Previous and Next step smoothly across multi-day publication gaps on ArcaMax', async () => {
	const { context, nodes } = displayContext(async key => {
		if (key === '2026/11/30') return { url: DEC_8, date: '2026/11/30' };
		if (key === '2026/12/04') return { url: DEC_9, date: '2026/12/04' };
		return {
			url: null,
			date: key,
			unavailable: true,
			prevAvailableDate: '2026/11/30',
			nextAvailableDate: '2026/12/04'
		};
	});
	context.currentselectedDate = new Date(2026, 11, 3);
	context.showComic('previous');
	await settle();
	await settle();
	assert.equal(nodes.DatePicker.value, '2026-11-30');
	assert.equal(nodes.comic.src, DEC_8);

	context.currentselectedDate = new Date(2026, 11, 1);
	context.showComic('next');
	await settle();
	await settle();
	assert.equal(nodes.DatePicker.value, '2026-12-04');
	assert.equal(nodes.comic.src, DEC_9);
});
