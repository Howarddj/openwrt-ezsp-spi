'use strict';
'require view';
'require form';
'require fs';
'require rpc';
'require uci';

const callLeds = rpc.declare({
	object: 'luci',
	method: 'getLEDs',
	expect: { '': {} }
});

// Light the LED with a colour for a few seconds through the running daemon.
// Debounced, since the colour picker fires on every pixel of a drag.
let previewTimer = null;

function preview(hex, extra) {
	if (!/^#?[0-9a-fA-F]{6}$/.test(hex || ''))
		return;
	window.clearTimeout(previewTimer);
	previewTimer = window.setTimeout(function() {
		fs.exec('/usr/sbin/rgbled', ['-p', hex.replace('#', ''), '-T', '5000'].concat(extra || []))
			.catch(function() {});
	}, 120);
}

// A form.Value rendered as the browser's colour picker. Stored as #rrggbb.
// Dragging it shows the colour on the router's light.
const ColourValue = form.Value.extend({
	renderWidget(section_id, option_index, cfgvalue) {
		const picker = function(node) {
			const input = node.querySelector ? (node.querySelector('input') || node) : node;

			input.type = 'color';
			input.style.width = '4em';
			input.style.height = '2em';
			input.style.padding = '0';
			input.addEventListener('input', function() { preview(input.value); });
			return node;
		};
		const res = this.super('renderWidget', [section_id, option_index, cfgvalue]);

		return (res && typeof res.then === 'function') ? res.then(picker) : picker(res);
	},

	textvalue(section_id) {
		const v = this.cfgvalue(section_id) || this.default;

		if (!/^#[0-9a-fA-F]{6}$/.test(v))
			return v || '-';
		return E('span', {}, [
			E('span', { 'style': 'display:inline-block;width:2.5em;height:1em;' +
				'vertical-align:middle;border:1px solid #888;background:%s'.format(v) }),
			' ', v
		]);
	}
});

return view.extend({
	load() {
		return Promise.all([
			L.resolveDefault(callLeds(), {}),
			uci.load('rgbled')
		]);
	},

	render([leds]) {
		const prefix = uci.get('rgbled', 'main', 'prefix') || 'velop';
		let m, s, o;

		m = new form.Map('rgbled', _('LED Colours'),
			_('Each colour here becomes an LED named <code>%s:&lt;name&gt;</code>. ' +
			  'Choose it in <a href="%s">LED Configuration</a> and give it any trigger. ' +
			  'Colour LEDs that are lit at the same time add together.')
				.format(prefix, L.url('admin/system/leds')) + '<br />' +
			_('Dragging a colour picker, or pressing <em>Show</em>, lights the router for a few seconds, so you can match colours by eye.'));

		s = m.section(form.GridSection, 'colour', _('Colours'),
			_('Renaming a colour breaks LED settings that use the old name.'));
		s.anonymous = true;
		s.addremove = true;
		s.nodescriptions = true;

		o = s.option(form.Value, 'name', _('Name'));
		o.rmempty = false;
		o.validate = function(section_id, value) {
			if (!/^[a-z0-9_-]+$/.test(value))
				return _('Use a-z, 0-9, - and _ only');
			if ((prefix + ':' + value).length > 63)
				return _('Name too long');
			for (let other of uci.sections('rgbled', 'colour'))
				if (other['.name'] !== section_id && other.name === value)
					return _('Name already used');
			return true;
		};

		o = s.option(ColourValue, 'rgb', _('Colour'));
		o.default = '#ffffff';
		o.rmempty = false;
		o.validate = function(section_id, value) {
			return /^#[0-9a-fA-F]{6}$/.test(value) ? true : _('Expecting #rrggbb');
		};

		o = s.option(form.Button, '_show', _('Preview'));
		o.editable = true;
		o.inputtitle = _('Show');
		o.inputstyle = 'apply';
		o.onclick = function(ev, section_id) {
			preview(this.section.formvalue(section_id, 'rgb') || uci.get('rgbled', section_id, 'rgb'));
		};

		o = s.option(form.DummyValue, '_led', _('LED'));
		o.cfgvalue = function(section_id) {
			const name = uci.get('rgbled', section_id, 'name');
			const led = name ? leds['%s:%s'.format(prefix, name)] : null;

			if (!name)
				return '-';
			if (!led)
				return _('%s:%s (not created yet, Save & Apply)').format(prefix, name);
			return '%s:%s (%s)'.format(prefix, name,
				led.active_trigger && led.active_trigger !== 'none'
					? _('trigger: %s').format(led.active_trigger)
					: _('unused'));
		};

		s = m.section(form.NamedSection, 'main', 'rgbled', _('Settings'));
		s.tab('general', _('General'));
		s.tab('accuracy', _('Colour accuracy'));
		s.tab('advanced', _('Advanced'));

		o = s.taboption('general', form.Flag, 'enabled', _('Enabled'),
			_('Disabled, the colour LEDs disappear and the channels are left alone.'));
		o.default = '1';
		o.rmempty = false;

		// Preview white with the values in the form, saved or not.
		const showWhite = function(sec, section_id) {
			const val = function(k, d) { return sec.formvalue(section_id, k) || d; };

			preview('#ffffff', [
				'-g', String(val('gamma', '2.2')),
				'-b', [val('balance_red', '100'), val('balance_green', '100'), val('balance_blue', '100')].join(',')
			]);
		};

		o = s.taboption('accuracy', form.Value, 'gamma', _('Gamma'),
			_('Turns screen colours into LED brightness so mixes match the picker. ' +
			  '2.2 suits most LEDs; raise it if pale colours look washed out, lower it if they look too dark.'));
		o.placeholder = '2.2';
		o.datatype = 'and(ufloat,range(1,3))';
		o.onchange = function(ev, section_id) { showWhite(this.section, section_id); };

		for (let [key, label] of [['balance_red', _('Red balance')], ['balance_green', _('Green balance')], ['balance_blue', _('Blue balance')]]) {
			o = s.taboption('accuracy', form.Value, key, label,
				key === 'balance_red'
					? _('Brightness of each channel, 1-100 %. If white looks tinted, lower the channel it leans towards. Changing a value lights the router white.')
					: null);
			o.placeholder = '100';
			o.datatype = 'range(1,100)';
			o.onchange = function(ev, section_id) { showWhite(this.section, section_id); };
		}

		o = s.taboption('accuracy', form.Button, '_white', _('Check white'));
		o.inputtitle = _('Show white');
		o.inputstyle = 'apply';
		o.onclick = function(ev, section_id) { showWhite(this.section, section_id); };

		const real = Object.keys(leds).filter(n => n.indexOf(prefix + ':') !== 0).sort();

		for (let [key, label] of [['red', _('Red channel')], ['green', _('Green channel')], ['blue', _('Blue channel')]]) {
			o = s.taboption('advanced', form.ListValue, key, label);
			o.value('', _('Autodetect'));
			for (let n of real)
				o.value(n);
			o.default = '%s:indicator'.format(key);
		}

		o = s.taboption('advanced', form.Value, 'prefix', _('Name prefix'),
			_('Changing it renames every colour LED and breaks LED settings that use them.'));
		o.placeholder = 'velop';
		o.datatype = 'and(minlength(1),maxlength(16))';
		o.validate = function(section_id, value) {
			return (!value || /^[a-z0-9_-]+$/.test(value)) ? true : _('Use a-z, 0-9, - and _ only');
		};

		return m.render();
	}
});
