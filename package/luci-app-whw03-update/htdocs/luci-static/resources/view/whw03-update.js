'use strict';
'require view';
'require dom';
'require fs';
'require rpc';
'require ui';

// Checks the GitHub releases this firmware was built from and downloads the
// newest image for this board. The download is verified against the
// release's sha256sums by whw03-update and put at /tmp/firmware.bin; from
// there it is the same flash as System > Backup / Flash Firmware: the same
// image validation, sysupgrade --test, options and sysupgrade call
// (mirrored from luci-mod-system's flash.js, Apache-2.0).

const UPDATER = '/usr/sbin/whw03-update';
const FIRMWARE = '/tmp/firmware.bin';
const STATUS = '/tmp/whw03-update/status.json';
const PART = '/tmp/whw03-update/download.part';

const callSystemValidateFirmwareImage = rpc.declare({
	object: 'system',
	method: 'validate_firmware_image',
	params: [ 'path' ],
	expect: { '': { valid: false, forceable: true } }
});

function mib(n) {
	return '%.1f MiB'.format((n || 0) / 1048576);
}

function runCheck(channelFlag) {
	return fs.exec(UPDATER, [ '-j' ].concat(channelFlag ? [ channelFlag ] : [])).then(function(res) {
		try {
			return JSON.parse(res.stdout);
		} catch (e) {
			return { error: (res.stderr || res.stdout || _('whw03-update gave no answer')).trim() };
		}
	}).catch(function(e) {
		return { error: e.message };
	});
}

return view.extend({
	load() {
		return Promise.all([
			runCheck(null),
			L.resolveDefault(fs.read('/proc/mounts'), ''),
			L.resolveDefault(fs.read('/proc/mtd'), '')
		]);
	},

	channelFlag() {
		const sel = document.querySelector('#whw03-channel');
		if (!sel || sel.value === this.info.channel_running)
			return null;
		return sel.value === 'snapshot' ? '-s' : '-S';
	},

	renderInfo(info) {
		const rows = [];
		const row = function(label, value) {
			rows.push(E('tr', { 'class': 'tr' }, [
				E('td', { 'class': 'td left', 'width': '33%' }, label),
				E('td', { 'class': 'td left' }, value)
			]));
		};

		if (info.error) {
			return E('div', { 'class': 'alert-message warning' }, [
				E('p', _('Could not check for updates: %s').format(info.error))
			]);
		}

		row(_('Device'), _('Linksys WHW03 %s').format(info.revision));
		row(_('Running'), info.running || _('unknown (installed before update checks)'));
		row(_('Newest %s release').format(info.channel), [
			E('a', { 'href': info.url, 'target': '_blank', 'rel': 'noreferrer' }, info.newest),
			' (%s, %s)'.format((info.published || '').substring(0, 10), mib(info.size))
		]);
		row(_('Status'), info.update
			? E('strong', {}, _('Update available'))
			: _('Up to date'));

		return E('div', {}, [ E('table', { 'class': 'table' }, rows) ].concat(
			(info.notes || []).map(function(n) {
				return E('p', { 'class': 'alert-message warning' }, [ n ]);
			})));
	},

	handleCheck(ev) {
		const box = document.querySelector('#whw03-info');
		const flag = this.channelFlag();

		dom.content(box, E('p', { 'class': 'spinning' }, _('Checking GitHub…')));
		return runCheck(flag).then(L.bind(function(info) {
			// channel_running: the channel of the installed image, for channelFlag()
			this.info = Object.assign(info, { channel_running: this.info.channel_running });
			dom.content(box, this.renderInfo(this.info));
			this.updateButtons();
		}, this));
	},

	updateButtons() {
		const dl = document.querySelector('#whw03-download');
		if (!dl)
			return;
		dl.disabled = !!this.info.error;
		dl.firstChild.data = this.info.update ? _('Download update') : _('Download again');
		dl.className = 'btn cbi-button ' + (this.info.update ? 'cbi-button-apply important' : 'cbi-button-neutral');
	},

	handleDownload(ev) {
		const args = [ '--bg', '-d', FIRMWARE ];
		const flag = this.channelFlag();

		if (flag)
			args.push(flag);
		if (!this.info.update)
			args.push('-f');

		const bar = E('div', { 'style': 'width:0%' });
		const text = E('p', {}, _('Starting…'));

		ui.showModal(_('Downloading firmware'), [
			text,
			E('div', { 'class': 'cbi-progressbar', 'title': '0%' }, bar)
		]);

		return fs.remove(FIRMWARE).catch(function() {})
			.then(function() {
				// --bg returns at once; if the call still times out, the
				// download may well be running -- let the status file say.
				return fs.exec(UPDATER, args).catch(function(e) {
					if (!/timed out/i.test(e.message))
						throw e;
				});
			})
			.then(L.bind(this.pollDownload, this, bar, text, Date.now()))
			.catch(function(e) {
				ui.showModal(_('Download failed'), [
					E('p', { 'class': 'alert-message danger' }, e.message),
					E('div', { 'class': 'right' }, E('button', { 'class': 'btn', 'click': ui.hideModal }, _('Close')))
				]);
			});
	},

	pollDownload(bar, text, started) {
		return Promise.all([
			L.resolveDefault(fs.read(STATUS), null),
			L.resolveDefault(fs.stat(PART), null)
		]).then(L.bind(function([raw, part]) {
			let st = null;

			try { st = raw ? JSON.parse(raw) : null; } catch (e) {}

			if (st && st.state === 'done')
				return this.handleFlash(st);

			if (st && (st.state === 'error' || st.state === 'uptodate')) {
				ui.showModal(st.state === 'error' ? _('Download failed') : _('Nothing to download'), [
					E('p', { 'class': st.state === 'error' ? 'alert-message danger' : '' }, st.message),
					E('p', _('Nothing was flashed.')),
					E('div', { 'class': 'right' }, E('button', { 'class': 'btn', 'click': ui.hideModal }, _('Close')))
				]);
				return;
			}

			if (!st && Date.now() - started > 15000) {
				ui.showModal(_('Download failed'), [
					E('p', { 'class': 'alert-message danger' }, _('The updater did not start. Run whw03-update -c over SSH to see why.')),
					E('div', { 'class': 'right' }, E('button', { 'class': 'btn', 'click': ui.hideModal }, _('Close')))
				]);
				return;
			}

			if (st && st.state === 'downloading' && st.total) {
				const done = part ? part.size : 0;
				const pct = Math.min(100, Math.floor(done * 100 / st.total));

				bar.style.width = pct + '%';
				bar.parentNode.title = pct + '%';
				text.firstChild.data = _('Downloading %s: %s of %s').format(st.tag, mib(done), mib(st.total));
			} else if (st && st.state === 'verifying') {
				bar.style.width = '100%';
				text.firstChild.data = _('Checking the download against the release checksums…');
			} else if (st && st.message) {
				text.firstChild.data = st.message;
			}

			return new Promise(function(resolve) { window.setTimeout(resolve, 1000); })
				.then(L.bind(this.pollDownload, this, bar, text, started));
		}, this));
	},

	// From here on it is the Backup / Flash Firmware dialog for /tmp/firmware.bin.
	handleFlash(st) {
		ui.showModal(_('Checking image…'), [
			E('span', { 'class': 'spinning' }, _('Verifying the downloaded image file.'))
		]);

		return Promise.all([
			callSystemValidateFirmwareImage(FIRMWARE),
			fs.exec('/sbin/sysupgrade', [ '--test', FIRMWARE ])
		]).then(L.bind(function([valid, test]) {
			const opts = {
				keep : [ E('input', { type: 'checkbox' }), false, '-n' ],
				force : [ E('input', { type: 'checkbox' }), true, '--force' ],
				skip_orig : [ E('input', { type: 'checkbox' }), true, '-u' ],
				backup_pkgs : [ E('input', { type: 'checkbox' }), true, '-k' ]
			};
			const body = [];

			body.push(E('p', _('Downloaded <strong>%s</strong> from GitHub and checked it against the release checksums. Click \'Continue\' to flash it.').format(st.tag)));
			body.push(E('ul', {}, [
				E('li', {}, '%s: %1024.2mB'.format(_('Size'), st.size)),
				E('li', {}, '%s: %s'.format(_('SHA256'), st.sha256))
			]));
			(st.notes || []).forEach(function(n) {
				body.push(E('p', { 'class': 'alert-message warning' }, n));
			});

			body.push(E('p', {}, E('label', { 'class': 'btn' }, [
				opts.keep[0], ' ', _('Keep settings and retain the current configuration')
			])));

			if (!valid.allow_backup) {
				body.push(E('p', { 'class': 'alert-message' }, _('This firmware does not allow keeping current configuration.')));
				opts.keep[0].disabled = true;
			} else {
				opts.keep[0].checked = true;
				if (this.hasRootfsData)
					body.push(E('p', {}, E('label', { 'class': 'btn' }, [
						opts.skip_orig[0], ' ', _('Skip from backup files that are equal to those in /rom')
					])));
				body.push(E('p', {}, E('label', { 'class': 'btn' }, [
					opts.backup_pkgs[0], ' ', _('Include in backup a list of current installed packages at /etc/backup/installed_packages.txt')
				])));
			}

			const cntbtn = E('button', {
				'class': 'btn cbi-button-action important',
				'click': ui.createHandlerFn(this, 'handleFlashConfirm', opts)
			}, [ _('Continue') ]);

			if (!valid.valid)
				body.push(E('p', { 'class': 'alert-message' }, [
					_('The downloaded image file does not contain a supported format.')
				]));

			if (test.code != 0)
				body.push(E('p', { 'class': 'alert-message danger' }, [
					_('Image check failed:'), E('br'), E('br'), test.stderr
				]));

			if ((!valid.valid || test.code != 0) && valid.forceable) {
				body.push(E('p', {}, E('label', { 'class': 'btn alert-message danger' }, [
					opts.force[0], ' ', _('Force upgrade'), E('br'), E('br'),
					_('Select \'Force upgrade\' to flash the image even if the image format check fails. Use only if you are sure that the firmware is correct and meant for your device!')
				])));
				cntbtn.disabled = true;
			} else if (!valid.valid || test.code != 0) {
				cntbtn.disabled = true;
			}

			body.push(E('div', { 'class': 'right' }, [
				E('button', {
					'class': 'btn',
					'click': ui.createHandlerFn(this, function() {
						return fs.remove(FIRMWARE).finally(ui.hideModal);
					})
				}, [ _('Cancel') ]), ' ', cntbtn
			]));

			opts.force[0].addEventListener('change', function(ev) {
				cntbtn.disabled = !ev.target.checked;
			});
			opts.keep[0].addEventListener('change', function(ev) {
				opts.skip_orig[0].disabled = !ev.target.checked;
				opts.backup_pkgs[0].disabled = !ev.target.checked;
			});

			ui.showModal(_('Flash image?'), body);
		}, this)).catch(function(e) {
			ui.showModal(_('Image check failed'), [
				E('p', { 'class': 'alert-message danger' }, e.message),
				E('div', { 'class': 'right' }, E('button', { 'class': 'btn', 'click': ui.hideModal }, _('Close')))
			]);
		});
	},

	handleFlashConfirm(opts, ev) {
		ui.showModal(_('Flashing…'), [
			E('p', { 'class': 'spinning' }, _('The system is flashing now.<br /> DO NOT POWER OFF THE DEVICE!<br /> Wait a few minutes before you try to reconnect. It might be necessary to renew the address of your computer to reach the device again, depending on your settings.'))
		]);

		const args = [];

		/* same order as Backup / Flash Firmware, so the same ACL entries apply */
		for (let key in opts)
			if (opts[key][0].checked == opts[key][1])
				args.push(opts[key][2]);

		args.push(FIRMWARE);

		/* the sysupgrade call does not return */
		fs.exec('/sbin/sysupgrade', args);

		if (opts.keep[0].checked)
			ui.awaitReconnect(window.location.host);
		else
			ui.awaitReconnect(window.location.host, '192.168.1.1', 'openwrt.lan');
	},

	render([info, mounts, mtd]) {
		this.info = Object.assign({ channel_running: info.channel }, info);
		this.hasRootfsData = (mtd.match(/"rootfs_data"/) != null) || (mounts.match('overlayfs:/overlay / ') != null);

		const channel = E('select', { 'id': 'whw03-channel', 'class': 'cbi-input-select',
			'change': ui.createHandlerFn(this, 'handleCheck') }, [
			E('option', { 'value': 'stable', 'selected': info.channel !== 'snapshot' ? '' : null }, _('Stable (OpenWrt release)')),
			E('option', { 'value': 'snapshot', 'selected': info.channel === 'snapshot' ? '' : null }, _('Snapshot (OpenWrt main)'))
		]);

		const view = E('div', { 'class': 'cbi-map' }, [
			E('h2', {}, _('Firmware Updates')),
			E('div', { 'class': 'cbi-map-descr' },
				_('Checks %s on GitHub for a newer build of this firmware. The download is checked against the release\'s checksums, then flashed with the same dialog and options as <a href="%s">Backup / Flash Firmware</a>.')
					.format(info.repo ? E('a', { 'href': 'https://github.com/' + info.repo + '/releases', 'target': '_blank', 'rel': 'noreferrer' }, [ info.repo ]).outerHTML : _('the release repository'),
						L.url('admin/system/flash'))),
			E('div', { 'class': 'cbi-section' }, [
				E('div', { 'class': 'cbi-value' }, [
					E('label', { 'class': 'cbi-value-title', 'for': 'whw03-channel' }, _('Channel')),
					E('div', { 'class': 'cbi-value-field' }, [
						channel,
						E('div', { 'class': 'cbi-value-description' },
							_('Snapshots follow OpenWrt development and are less tested. Going from a snapshot back to stable, consider not keeping settings.'))
					])
				]),
				E('div', { 'id': 'whw03-info' }, this.renderInfo(info)),
				E('div', { 'class': 'right' }, [
					E('button', {
						'class': 'btn cbi-button-neutral',
						'click': ui.createHandlerFn(this, 'handleCheck')
					}, [ _('Check again') ]), ' ',
					E('button', {
						'id': 'whw03-download',
						'class': 'btn cbi-button',
						'click': ui.createHandlerFn(this, 'handleDownload')
					}, [ _('Download update') ])
				])
			])
		]);

		window.requestAnimationFrame(L.bind(this.updateButtons, this));
		return view;
	},

	handleSave: null,
	handleSaveApply: null,
	handleReset: null
});
