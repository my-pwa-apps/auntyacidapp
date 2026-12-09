'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'app.js'), 'utf8');
const constants = source.slice(source.indexOf('const ARCAMAX_BASE_URL'), source.indexOf('function getStoredJson'));
const helpers = source.slice(source.indexOf('function buildComicPageUrl'), source.indexOf('async function fetchShareImageBlob'));
const proxyUrl = 'https://auntyacid-corsproxy.garfieldapp.workers.dev/?';

function createLookup(fetch) {
	const context = vm.createContext({ fetch, AbortSignal });
	vm.runInContext(`${constants}\n${helpers}`, context);
	return context.fetchComicPageHtml;
}

test('page lookup makes only one encoded proxy request for latest and specific articles', async () => {
	const requests = [];
	const lookup = createLookup(async (url, options) => {
		requests.push({ url, options });
		return { ok: true, text: async () => '<html>comic page</html>' };
	});
	const latestResult = await lookup('latest');
	const articleResult = await lookup('s-4358677');
	assert.equal(requests.length, 2);
	assert.equal(requests[0].url, proxyUrl + encodeURIComponent('https://www.arcamax.com/thefunnies/auntyacid/'));
	assert.equal(requests[1].url, proxyUrl + encodeURIComponent('https://www.arcamax.com/thefunnies/auntyacid/s-4358677'));
	assert.ok(requests[0].options.signal instanceof AbortSignal);
	assert.equal(latestResult.text, '<html>comic page</html>');
	assert.equal(articleResult.usedProxy, true);
});

test('invalid article targets are rejected before making network requests', async () => {
	let requests = 0;
	const lookup = createLookup(async () => {
		requests++;
		return { ok: true, text: async () => '' };
	});
	await assert.rejects(lookup('2026/09/20'), /Invalid ArcaMax article target/);
	assert.equal(requests, 0);
});

test('proxy HTTP errors surface without trying ArcaMax directly', async () => {
	const requests = [];
	const lookup = createLookup(async url => {
		requests.push(url);
		return { ok: false, status: 503 };
	});
	await assert.rejects(lookup('s-4358677'), /Proxy fetch failed \(503\)/);
	assert.equal(requests.length, 1);
	assert.ok(requests[0].startsWith(proxyUrl));
});

test('network and timeout failures propagate without a direct-fetch fallback', async () => {
	for (const error of [new TypeError('Network failure'), new DOMException('Timed out', 'TimeoutError')]) {
		let requests = 0;
		const lookup = createLookup(async url => {
			requests++;
			assert.ok(url.startsWith(proxyUrl));
			throw error;
		});
		await assert.rejects(lookup('latest'), failure => failure === error);
		assert.equal(requests, 1);
	}
});
