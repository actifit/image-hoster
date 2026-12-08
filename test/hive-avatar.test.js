//End-to-end tests for /hive-avatar/:account: the real index.js runs in a child
//process, pointed at a local stand-in for images.hive.blog.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '..');
const IMG_DIR = '/test-avatars-' + process.pid + '/';
const imgDir = path.join(ROOT, IMG_DIR);
const PORT = 40000 + (process.pid % 20000);
const base = 'http://127.0.0.1:' + PORT;

const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
let upstream;
let upstreamPort;
let hits = [];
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
	default:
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
		IMG_DIR, SEC_UPL_KEE: 'k', HIVE_IMAGES_BASE: 'http://127.0.0.1:' + upstreamPort, HIVE_AVATAR_TIMEOUT_MS: 500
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
	assert.strictEqual(res.headers.get('cache-control'), 'public, max-age=86400');
	assert.strictEqual(res.headers.get('x-content-type-options'), 'nosniff');
	assert.deepStrictEqual(Buffer.from(await res.arrayBuffer()), PNG);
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

test('a missing, non-image, SVG, oversized, slow or off-host avatar is a 404', async () => {
	for (const name of ['ghost', 'texty', 'svgy', 'biggy', 'slowpoke', 'hopper']) {
		const res = await fetch(base + '/hive-avatar/' + name);
		assert.strictEqual(res.status, 404, name);
		assert.deepStrictEqual(await res.json(), { error: 'no avatar' });
		assert.strictEqual(res.headers.get('cache-control'), null, name);
	}
	//the off-host redirect (to localhost, the same stand-in) was refused, not followed
	hits = [];
	assert.strictEqual((await fetch(base + '/hive-avatar/hopper')).status, 404);
	assert.deepStrictEqual(hits, ['/u/hopper/avatar']);
});

test('the image catch-all and the retired routes are unchanged', async () => {
	assert.deepStrictEqual(await (await fetch(base + '/hive-avatar')).json(), { error: 'no match' });
	assert.strictEqual((await fetch(base + '/fetchMeta/x')).status, 410);
	assert.strictEqual((await fetch(base + '/deleteOrigin')).status, 410);
	assert.strictEqual(await (await fetch(base + '/')).text(), 'EHLO');
});
