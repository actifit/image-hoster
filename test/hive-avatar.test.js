//End-to-end tests for /hive-avatar/:account: the real index.js runs in a child
//process, pointed at a local stand-in for images.hive.blog.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');
const zlib = require('zlib');

const ROOT = path.join(__dirname, '..');
const IMG_DIR = '/test-avatars-' + process.pid + '/';
const imgDir = path.join(ROOT, IMG_DIR);
//below the Windows dynamic range, and apart from upload.test.js (20000-39999)
const PORT = 10000 + (process.pid % 10000);
const base = 'http://127.0.0.1:' + PORT;

const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
let upstream;
let upstreamPort;
let hits = [];
//the slow avatars are held until the test lets them go
let releaseSlow = () => {};
let slowGate = Promise.resolve();
let server;
let cwd;

//what the stand-in images.hive.blog answers, per account
function hive(req, res) {
	hits.push(req.url);
	const account = (req.url.match(/^\/u\/([^/]+)\/avatar$/) || [])[1];
	if (req.url === '/p/alice-image') {
		res.writeHead(200, { 'content-type': 'image/png' });
		return res.end(PNG);
	}
	switch (account) {
	case 'alice': //a redirect on the same host, like the real service
		res.writeHead(302, { location: '/p/alice-image' });
		return res.end();
	case 'jpegy':
		res.writeHead(200, { 'content-type': 'image/jpeg; charset=binary' });
		return res.end(PNG);
	case 'texty':
		res.writeHead(200, { 'content-type': 'text/html' });
		return res.end('<html></html>');
	case 'svgy':
		res.writeHead(200, { 'content-type': 'image/svg+xml' });
		return res.end('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
	case 'biggy':
		res.writeHead(200, { 'content-type': 'image/png' });
		return res.end(Buffer.alloc(3 * 1024 * 1024));
	case 'hopper': //a redirect that leaves the upstream host
		res.writeHead(302, { location: 'http://localhost:' + upstreamPort + '/p/alice-image' });
		return res.end();
	case 'slowpoke':
		return; //never answers
	case 'commy': //a list of types: browsers would read the last one
		res.writeHead(200, { 'content-type': 'image/png, text/html' });
		return res.end('<script>alert(1)</script>');
	case 'empty':
		res.writeHead(200, { 'content-type': 'image/png' });
		return res.end();
	case 'trickle': { //headers at once, then a body too slow to finish in time
		res.writeHead(200, { 'content-type': 'image/png' });
		const t = setInterval(() => res.write('x'), 50);
		res.on('close', () => clearInterval(t));
		return setTimeout(() => { clearInterval(t); res.end(); }, 3000);
	}
	case 'loopy':
		res.writeHead(302, { location: '/u/loopy/avatar' });
		return res.end();
	case 'bomby': //small on the wire, 20 MB once unzipped
		res.writeHead(200, { 'content-type': 'image/png', 'content-encoding': 'gzip' });
		return res.end(zlib.gzipSync(Buffer.alloc(20 * 1024 * 1024)));
	default:
		if (/^slow[a-z]$/.test(account || '') || account === 'dupe') { //an avatar once released
			return slowGate.then(() => {
				res.writeHead(200, { 'content-type': 'image/png' });
				res.end(PNG);
			});
		}
		res.writeHead(404);
		return res.end();
	}
}

test.before(async () => {
	upstream = http.createServer(hive);
	await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
	upstreamPort = upstream.address().port;
	fs.mkdirSync(imgDir, { recursive: true });
	cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'image-hoster-'));
	fs.writeFileSync(path.join(cwd, 'config.json'), JSON.stringify({
		IMG_DIR, SEC_UPL_KEE: 'k', HIVE_IMAGES_BASE: 'http://127.0.0.1:' + upstreamPort, HIVE_AVATAR_TIMEOUT_MS: 500, HIVE_AVATAR_MAX_FETCHES: 4
	}));
	server = spawn(process.execPath, [path.join(ROOT, 'index.js')], { cwd, env: { ...process.env, PORT: String(PORT) }, stdio: ['ignore', 'pipe', 'inherit'] });
	await new Promise((resolve, reject) => {
		let out = '';
		server.stdout.on('data', (d) => {
			out += d;
			if (out.includes('Server started')) resolve();
		});
		server.once('exit', (code) => reject(new Error('server exited with ' + code)));
	});
	server.stdout.resume();
});

test.after(async () => {
	const exited = new Promise((r) => server.once('exit', r));
	server.kill();
	await exited;
	upstream.closeAllConnections();
	await new Promise((r) => upstream.close(r));
	fs.rmSync(imgDir, { recursive: true, force: true });
	fs.rmSync(cwd, { recursive: true, force: true });
});

test('a valid account gets its avatar with CORS and a one-day cache', async () => {
	const res = await fetch(base + '/hive-avatar/alice', { headers: { origin: 'https://game.example' } });
	assert.strictEqual(res.status, 200);
	assert.strictEqual(res.headers.get('content-type'), 'image/png');
	assert.strictEqual(res.headers.get('access-control-allow-origin'), '*');
	//what is left of the cached day (a second may already have gone)
	assert.match(res.headers.get('cache-control'), /^public, max-age=(86400|86399)$/);
	assert.strictEqual(res.headers.get('x-content-type-options'), 'nosniff');
	assert.strictEqual(res.headers.get('content-security-policy'), "default-src 'none'; sandbox");
	assert.deepStrictEqual(Buffer.from(await res.arrayBuffer()), PNG);
	//a second request is served from the cache
	hits = [];
	const again = await fetch(base + '/hive-avatar/alice');
	assert.strictEqual(again.status, 200);
	assert.deepStrictEqual(Buffer.from(await again.arrayBuffer()), PNG);
	assert.deepStrictEqual(hits, []);
});

test('the upstream image type is passed through without its parameters', async () => {
	const res = await fetch(base + '/hive-avatar/jpegy');
	assert.strictEqual(res.status, 200);
	assert.strictEqual(res.headers.get('content-type'), 'image/jpeg');
});

test('invalid account names get 400 and nothing is fetched', async () => {
	hits = [];
	for (const name of ['Alice', 'ab', 'a'.repeat(17), '1alice', 'al_ice', 'al%2Fice', 'alice%20x', 'alice.'+'x'.repeat(15)]) {
		const res = await fetch(base + '/hive-avatar/' + name);
		assert.strictEqual(res.status, 400, name);
		assert.deepStrictEqual(await res.json(), { error: 'invalid account' });
		assert.strictEqual(res.headers.get('access-control-allow-origin'), '*');
	}
	assert.deepStrictEqual(hits, []);
});

test('a missing, non-image, SVG, mixed-type, empty, oversized, zip-bomb, slow, looping or off-host avatar is a 404', async () => {
	for (const name of ['ghost', 'texty', 'svgy', 'commy', 'empty', 'biggy', 'bomby', 'slowpoke', 'trickle', 'loopy']) {
		const started = Date.now();
		const res = await fetch(base + '/hive-avatar/' + name);
		assert.strictEqual(res.status, 404, name);
		assert.deepStrictEqual(await res.json(), { error: 'no avatar' });
		//misses are cached briefly, never for a day
		assert.strictEqual(res.headers.get('cache-control'), 'public, max-age=300', name);
		assert.ok(Date.now() - started < 2000, name + ' took too long');
	}
	//the off-host redirect (to localhost, the same stand-in) was refused, not followed
	hits = [];
	assert.strictEqual((await fetch(base + '/hive-avatar/hopper')).status, 404);
	assert.deepStrictEqual(hits, ['/u/hopper/avatar']);
	//and the miss is remembered: no second upstream request
	assert.strictEqual((await fetch(base + '/hive-avatar/hopper')).status, 404);
	assert.deepStrictEqual(hits, ['/u/hopper/avatar']);
});

test('identical requests at the same time share one upstream fetch', async () => {
	hits = [];
	slowGate = new Promise((r) => { releaseSlow = r; });
	const waiting = Array.from({ length: 5 }, () => fetch(base + '/hive-avatar/dupe'));
	await new Promise((r) => setTimeout(r, 300));
	releaseSlow();
	const all = await Promise.all(waiting);
	assert.deepStrictEqual(all.map((r) => r.status), [200, 200, 200, 200, 200]);
	assert.deepStrictEqual(hits, ['/u/dupe/avatar']);
});

test('upstream fetches are capped; the overflow gets an uncached 404', async () => {
	hits = [];
	slowGate = new Promise((r) => { releaseSlow = r; });
	const waiting = 'abcdef'.split('').map((c) => fetch(base + '/hive-avatar/slow' + c));
	//the 4 admitted fetches are held upstream, so the other 2 must come back first
	let settled = 0;
	await new Promise((resolve) => waiting.forEach((p) => p.then(() => { if (++settled === 2) resolve(); })));
	//the admitted fetches may still be on their way upstream
	for (let i = 0; i < 100 && hits.length < 4; i++) await new Promise((r) => setTimeout(r, 20));
	assert.strictEqual(settled, 2);
	assert.strictEqual(hits.length, 4);
	releaseSlow();
	const all = await Promise.all(waiting);
	const statuses = all.map((r) => r.status);
	assert.strictEqual(statuses.filter((s) => s === 200).length, 4);
	assert.strictEqual(hits.length, 4);
	for (const r of all.filter((x) => x.status === 404)) {
		assert.strictEqual(r.headers.get('cache-control'), null);
	}
});

test('the image catch-all and the retired routes are unchanged', async () => {
	assert.deepStrictEqual(await (await fetch(base + '/hive-avatar')).json(), { error: 'no match' });
	assert.strictEqual((await fetch(base + '/fetchMeta/x')).status, 410);
	assert.strictEqual((await fetch(base + '/deleteOrigin')).status, 410);
	assert.strictEqual(await (await fetch(base + '/')).text(), 'EHLO');
});
