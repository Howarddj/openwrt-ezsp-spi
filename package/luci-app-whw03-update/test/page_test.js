// Drives the Firmware Updates page in jsdom with small LuCI stand-ins.
// Each page action runs the real whw03-update (wrapper + ucode script) against
// mockgh.py, with real status files in /tmp/whw03-update and a real
// /tmp/firmware.bin. Every command the page runs is checked against its ACL
// the way rpcd does: the whole command line must be listed.
//
// Usage: NODE_PATH=<dir with jsdom> node page_test.js <ucode-binary>
//
// With RPCD_SOCK=<ubus socket> (a host-built ubusd + rpcd running) and
// BUSYBOX=<busybox binary>, every command goes through rpcd's file.exec
// like on the router, with the wrapper run by busybox sh; a call rpcd
// doesn't answer within LuCI's 20 s fails like the browser's XHR does.
// OWRUN=<wrapper> runs the host ubus CLI with its libraries.
'use strict';

const { JSDOM } = require('jsdom');
const cp = require('child_process');
const nodefs = require('fs');
const path = require('path');
const crypto = require('crypto');

const UCODE = process.argv[2];
const HERE = __dirname;
const PKG = path.join(HERE, '..');
const UPD = path.join(HERE, '..', '..', 'whw03-update', 'files');
const W = '/tmp/whw03-page-test';
cp.execSync(`rm -rf ${W} /tmp/whw03-update /tmp/firmware.bin && mkdir -p ${W}/bin`);

const ACL = JSON.parse(nodefs.readFileSync(path.join(PKG, 'root/usr/share/rpcd/acl.d/luci-app-whw03-update.json')))['luci-app-whw03-update'];
const aclFile = Object.assign({}, ACL.read.file, ACL.write.file);
const aclViolations = [];
function aclNeed(pathOrCmd, perm) {
	if (!(aclFile[pathOrCmd] || []).includes(perm))
		aclViolations.push(`${perm} ${pathOrCmd}`);
}

// Real wrapper, pointed at the host ucode and the repo's script.
const BUSYBOX = process.env.BUSYBOX;
if (BUSYBOX)
	for (const a of [ 'sh', 'setsid', 'mkdir', 'rm' ])
		try { nodefs.symlinkSync(BUSYBOX, `${W}/bin/${a}`); } catch (e) {}
nodefs.writeFileSync(`${W}/bin/whw03-update`, nodefs.readFileSync(path.join(UPD, 'whw03-update'), 'utf8')
	.replace(/^#!.*\n/, BUSYBOX ? `#!${W}/bin/sh\n` : '#!/bin/sh\n')
	.replace('/usr/share/whw03-update/whw03-update.uc', path.join(UPD, 'whw03-update.uc'))
	.replace(/\/usr\/bin\/ucode/g, UCODE), { mode: 0o755 });
nodefs.writeFileSync(`${W}/bin/fetch`, `#!/bin/sh
while [ $# -gt 1 ]; do case "$1" in -O) out=$2; shift 2;; -T) shift 2;; *) shift;; esac; done
exec curl -sf -o "$out" "$1"
`, { mode: 0o755 });
nodefs.writeFileSync(`${W}/board`, 'linksys,whw03v2\n');
nodefs.writeFileSync(`${W}/meminfo`, 'MemAvailable: 400000 kB\n');

let server = null, PORT = null;
function startServer(tamper) {
	if (server) server.kill();
	server = cp.spawn('python3', [path.join(HERE, 'mockgh.py')].concat(tamper ? ['--tamper'] : []));
	return new Promise(res => server.stdout.once('data', d => { PORT = +String(d).trim(); res(); }));
}
function stamp(tag, channel) {
	nodefs.writeFileSync(`${W}/stamp`, `REPO='Howarddj/openwrt-ezsp-spi'\nCHANNEL='${channel || 'stable'}'\nTAG='${tag}'\n`);
}
let apiOverride = null;
function env() {
	return Object.assign({}, process.env, {
		PATH: `${W}/bin:` + process.env.PATH,
		WHW03_API: apiOverride || `http://127.0.0.1:${PORT}`, WHW03_FETCH: `${W}/bin/fetch -q -T 60`,
		WHW03_RELEASE: `${W}/stamp`, WHW03_BOARD: `${W}/board`, WHW03_TMP: '/tmp/whw03-update',
		WHW03_MEMINFO: `${W}/meminfo`
	});
}

/* --- LuCI stand-ins --------------------------------------------------- */

const dom = new JSDOM('<!DOCTYPE html><body><div id="view"></div><div id="modal"></div></body>', { url: 'http://192.168.1.2/cgi-bin/luci/admin/system/whw03-update' });
const { window } = dom;
const document = window.document;
global.window = window; global.document = document;
window.requestAnimationFrame = fn => setTimeout(fn, 0);

// Same rules as LuCI's dom.append: in an array, anything that is not an
// element (strings, nested arrays) becomes text; a lone string is HTML.
function isElem(x) { return x != null && typeof x === 'object' && x.nodeType != null; }
function append(node, c) {
	if (Array.isArray(c)) {
		for (const x of c)
			if (isElem(x)) node.appendChild(x);
			else if (x != null) node.appendChild(document.createTextNode(`${x}`));
	}
	else if (typeof c === 'function') append(node, c(node));
	else if (isElem(c)) node.appendChild(c);
	else if (c != null) node.innerHTML = `${c}`;
}
function E(tag, attrs, children) {
	const n = document.createElement(tag);
	if (attrs != null && (typeof attrs !== 'object' || Array.isArray(attrs) || attrs.nodeType)) { children = attrs; attrs = {}; }
	for (const k in attrs || {}) {
		const v = attrs[k];
		if (v == null) continue;
		if (typeof v === 'function') n.addEventListener(k, v);
		else n.setAttribute(k, v);
	}
	append(n, children);
	return n;
}
const _ = s => s;
String.prototype.format = function() {
	const args = Array.from(arguments); let i = 0;
	return this.replace(/%(1024)?(\.(\d+))?([sdfm])(B)?/g, (m, base, _p, prec, t) => {
		const v = args[i++];
		if (t === 's') return String(v);
		if (t === 'd') return String(Math.trunc(v));
		if (t === 'f') return Number(v).toFixed(prec ? +prec : 6);
		if (t === 'm') { const u = ['', 'Ki', 'Mi', 'Gi']; let x = +v, j = 0; while (x >= 1024 && j < 3) { x /= 1024; j++; } return x.toFixed(prec ? +prec : 2) + ' ' + u[j]; }
		return m;
	});
};
const L = {
	bind: (fn, self, ...a) => fn.bind(self, ...a),
	url: p => '/cgi-bin/luci/' + p,
	resolveDefault: (p, d) => Promise.resolve(p).catch(() => d)
};
const ldom = { content(node, c) { node.innerHTML = ''; append(node, c); } };

const modal = document.getElementById('modal');
const ui = {
	reconnect: null,
	showModal(title, body) { modal.innerHTML = ''; modal.appendChild(E('h4', {}, title)); append(modal, body); modal.dataset.title = title; },
	hideModal() { modal.innerHTML = ''; modal.dataset.title = ''; },
	createHandlerFn(ctx, fn, ...a) { return ev => (typeof fn === 'string' ? ctx[fn] : fn).call(ctx, ...a, ev); },
	awaitReconnect(...hosts) { ui.reconnect = hosts; }
};

const execLog = [];
let validateReply = { valid: true, forceable: true, allow_backup: true };
const lfs = {
	exec(cmd, args) {
		const line = [cmd].concat(args || []).join(' ');
		aclNeed(line, 'exec');
		execLog.push(line);
		if (cmd === '/usr/sbin/whw03-update' && process.env.RPCD_SOCK) {
			const e = env(), keep = {};
			for (const k of Object.keys(e)) if (/^(WHW03_|PATH$)/.test(k)) keep[k] = e[k];
			const req = JSON.stringify({ command: `${W}/bin/whw03-update`, params: args, env: keep });
			return new Promise((resolve, reject) => {
				cp.execFile(process.env.OWRUN, [ '/opt/ow/bin/ubus', '-s', process.env.RPCD_SOCK, '-t', '20', 'call', 'file', 'exec', req ],
					{ encoding: 'utf8', timeout: 25000 }, (err, stdout, stderr) => {
						if (err) return reject(new Error(/timed out/i.test(stderr + err.message) ? 'XHR request timed out' : stderr || err.message));
						resolve(JSON.parse(stdout));
					});
			});
		}
		if (cmd === '/usr/sbin/whw03-update') {
			const r = cp.spawnSync(`${W}/bin/whw03-update`, args, { env: env(), encoding: 'utf8', timeout: 30000 });
			return Promise.resolve({ code: r.status, stdout: r.stdout, stderr: r.stderr });
		}
		if (cmd === '/sbin/sysupgrade' && args[0] === '--test')
			return Promise.resolve({ code: 0, stdout: '', stderr: '' });
		if (cmd === '/sbin/sysupgrade')
			return new Promise(() => {});		// never returns, as on the router
		return Promise.reject(new Error('unexpected exec ' + line));
	},
	read(p) {
		aclNeed(p, 'read');
		return new Promise((res, rej) => nodefs.readFile(p, 'utf8', (e, d) => e ? rej(e) : res(d)));
	},
	stat(p) {
		aclNeed(p, 'read');
		return new Promise((res, rej) => nodefs.stat(p, (e, s) => e ? rej(e) : res({ size: s.size, type: 'file' })));
	},
	remove(p) {
		aclNeed(p, 'write');
		return new Promise(res => nodefs.unlink(p, () => res()));
	}
};
const rpc = { declare: spec => () => {
	if (!(ACL.write.ubus[spec.object] || []).includes(spec.method)) aclViolations.push(`ubus ${spec.object}.${spec.method}`);
	return Promise.resolve(validateReply);
} };
const view = { extend: o => o };

const src = nodefs.readFileSync(path.join(PKG, 'htdocs/luci-static/resources/view/whw03-update.js'), 'utf8');
function loadView() {
	return new Function('L', 'E', '_', 'view', 'dom', 'fs', 'rpc', 'ui', 'window', 'document', src)(L, E, _, view, ldom, lfs, rpc, ui, window, document);
}

/* --- test helpers ----------------------------------------------------- */

let fails = 0;
function check(name, cond, detail) {
	if (!cond) fails++;
	console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${cond ? '' : '\n      ' + (detail || '')}`);
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitModal(titles, ms) {
	const t0 = Date.now(), seen = new Set();
	while (Date.now() - t0 < (ms || 30000)) {
		seen.add(modal.textContent.slice(0, 200));
		if (titles.includes(modal.dataset.title)) return seen;
		await sleep(100);
	}
	return seen;
}
function button(label, root) {
	return Array.from((root || document).querySelectorAll('button')).find(b => b.textContent.trim() === label);
}
async function openPage() {
	const v = loadView();
	const data = await v.load();
	const node = v.render(data);
	const root = document.getElementById('view');
	root.innerHTML = '';
	root.appendChild(node);
	await sleep(20);
	ui.hideModal();
	ui.reconnect = null;
	return v;
}
const sha = b => crypto.createHash('sha256').update(b).digest('hex');
const V2 = Buffer.from('V2-IMAGE'.repeat(200000));

(async function() {
	await startServer(false);

	// A: stable update, keep settings
	stamp('openwrt-25.12.6-ezsp-20261201');
	let v = await openPage();
	const info = document.getElementById('whw03-info').textContent;
	check('A: shows running and newest', info.includes('openwrt-25.12.6-ezsp-20261201') && info.includes('openwrt-25.12.7-ezsp-20261214') && info.includes('Update available'), info);
	const descr = document.querySelector('.cbi-map-descr');
	check('A: description links render as links, not text', descr.querySelector('a[href="/cgi-bin/luci/admin/system/flash"]') != null
		&& !descr.textContent.includes('<a'), descr.innerHTML);
	check('A: primary button says Download update', document.getElementById('whw03-download').textContent === 'Download update' && !document.getElementById('whw03-download').disabled);
	button('Download update').click();
	let seen = await waitModal(['Flash image?', 'Download failed']);
	check('A: progress shown while downloading', Array.from(seen).some(s => /Downloading openwrt-25\.12\.7.* of 1\.5 MiB/.test(s)), Array.from(seen).join(' | '));
	check('A: reaches the flash dialog', modal.dataset.title === 'Flash image?', modal.textContent);
	check('A: dialog shows the verified SHA256', modal.textContent.includes(sha(V2)), modal.textContent);
	check('A: image is at /tmp/firmware.bin', nodefs.existsSync('/tmp/firmware.bin') && sha(nodefs.readFileSync('/tmp/firmware.bin')) === sha(V2));
	check('A: keep settings ticked by default', modal.querySelector('input[type=checkbox]').checked);
	button('Continue', modal).click(); await sleep(50);
	check('A: flashes with sysupgrade /tmp/firmware.bin', execLog[execLog.length - 1] === '/sbin/sysupgrade /tmp/firmware.bin', execLog.slice(-3).join(' | '));
	check('A: waits for reconnect at the same address', JSON.stringify(ui.reconnect) === JSON.stringify(['192.168.1.2']), JSON.stringify(ui.reconnect));

	// B: untick keep settings
	v = await openPage();
	button('Download update').click();
	await waitModal(['Flash image?']);
	modal.querySelector('input[type=checkbox]').click();
	button('Continue', modal).click(); await sleep(50);
	check('B: no keep -> sysupgrade -n', execLog[execLog.length - 1] === '/sbin/sysupgrade -n /tmp/firmware.bin', execLog[execLog.length - 1]);
	check('B: reconnect also tries 192.168.1.1', (ui.reconnect || []).includes('192.168.1.1'));

	// F: cancel removes the image
	v = await openPage();
	button('Download update').click();
	await waitModal(['Flash image?']);
	button('Cancel', modal).click(); await sleep(100);
	check('F: cancel removes /tmp/firmware.bin, nothing flashed', !nodefs.existsSync('/tmp/firmware.bin') && !execLog[execLog.length - 1].startsWith('/sbin/sysupgrade /tmp'), execLog[execLog.length - 1]);

	// D: up to date -> Download again (-f)
	stamp('openwrt-25.12.7-ezsp-20261214');
	v = await openPage();
	check('D: up to date shown', document.getElementById('whw03-info').textContent.includes('Up to date'));
	check('D: button says Download again', document.getElementById('whw03-download').textContent === 'Download again');
	button('Download again').click();
	await waitModal(['Flash image?', 'Download failed', 'Nothing to download']);
	check('D: reinstall passes -f and reaches the dialog', execLog.includes('/usr/sbin/whw03-update --bg -d /tmp/firmware.bin -f') && modal.dataset.title === 'Flash image?', modal.dataset.title);
	button('Cancel', modal).click(); await sleep(50);

	// E: switch to snapshot
	stamp('openwrt-25.12.6-ezsp-20261201');
	v = await openPage();
	const sel = document.getElementById('whw03-channel');
	sel.value = 'snapshot'; sel.dispatchEvent(new window.Event('change')); await sleep(300);
	check('E: snapshot check uses -j -s', execLog.includes('/usr/sbin/whw03-update -j -s'));
	const notesP = document.querySelectorAll('#whw03-info p.alert-message');
	check('E: notes render as messages', notesP.length === 1 && notesP[0].textContent.startsWith('Switching from stable to snapshot')
		&& !document.getElementById('whw03-info').textContent.includes('[object'), document.getElementById('whw03-info').innerHTML);
	check('E: shows the snapshot release', document.getElementById('whw03-info').textContent.includes('snapshot-20261214-abcdef1'), document.getElementById('whw03-info').textContent);
	button('Download update').click();
	await waitModal(['Flash image?', 'Download failed']);
	check('E: snapshot download passes -s', execLog.includes('/usr/sbin/whw03-update --bg -d /tmp/firmware.bin -s'));
	check('E: snapshot notes shown in dialog', modal.textContent.includes('Switching from stable to snapshot'), modal.textContent);
	button('Cancel', modal).click(); await sleep(50);

	// H: on a snapshot, choosing stable passes -S
	stamp('snapshot-20261201-4327686', 'snapshot');
	v = await openPage();
	check('H: channel select starts on snapshot', document.getElementById('whw03-channel').value === 'snapshot');
	const sel2 = document.getElementById('whw03-channel');
	sel2.value = 'stable'; sel2.dispatchEvent(new window.Event('change')); await sleep(300);
	check('H: stable check uses -j -S', execLog.includes('/usr/sbin/whw03-update -j -S'));

	// C: tampered download
	await startServer(true);
	stamp('openwrt-25.12.6-ezsp-20261201');
	v = await openPage();
	button('Download update').click();
	await waitModal(['Flash image?', 'Download failed']);
	check('C: tampered image -> Download failed, checksum mismatch', modal.dataset.title === 'Download failed' && modal.textContent.includes('checksum mismatch'), modal.textContent);
	check('C: nothing at /tmp/firmware.bin, never flashed', !nodefs.existsSync('/tmp/firmware.bin') && !execLog.some(l => /^\/sbin\/sysupgrade (-n )?\/tmp/.test(l) && l === execLog[execLog.length - 1]));

	// G: GitHub unreachable
	apiOverride = 'http://127.0.0.1:9';
	v = await openPage();
	check('G: unreachable -> error shown, download disabled', document.getElementById('whw03-info').textContent.includes('Could not check') && document.getElementById('whw03-download').disabled, document.getElementById('whw03-info').textContent);
	apiOverride = null;

	check('every command and file the page used is in its ACL', aclViolations.length === 0, [...new Set(aclViolations)].join('\n      '));

	server.kill();
	console.log(`\n${fails} failure(s)`);
	process.exit(fails ? 1 : 0);
})().catch(e => { console.error(e); if (server) server.kill(); process.exit(1); });
