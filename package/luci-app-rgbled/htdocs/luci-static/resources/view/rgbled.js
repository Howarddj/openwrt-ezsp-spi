'use strict';
'require view';
'require form';
'require rpc';
'require uci';

const callLeds = rpc.declare({
	object: 'luci',
	method: 'getLEDs',
	expect: { '': {} }
});

// A form.Value rendered as the browser's colour picker. Stored as #rrggbb.
const ColourValue = form.Value.extend({
	renderWidget(section_id, option_index, cfgvalue) {
		const picker = function(node) {
			const input = node.querySelector ? (node.querySelector('input') || node) : node;

			input.type = 'color';
			input.style.width = '4em';
			input.style.height = '2em';
			input.style.padding = '0';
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
				.format(prefix, L.url('admin/system/leds')));

		s = m.section(form.GridSection, 'colour', _('Colours'),
			_('The stock colours are approximate, so tune them by eye. Renaming a ' +
			  'colour breaks LED settings that use the old name.'));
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
		s.tab('advanced', _('Advanced'));

		o = s.taboption('general', form.Flag, 'enabled', _('Enabled'),
			_('Disabled, the colour LEDs disappear and the channels are left alone.'));
		o.default = '1';
		o.rmempty = false;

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
