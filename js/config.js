/* Shared defaults, labels and storage helpers for FreeGBA. */
(function (global) {
  'use strict';

  var STORAGE_KEY = 'freegba.settings.v1';
  var GBA_BUTTONS = ['A', 'B', 'L', 'R', 'START', 'SELECT', 'UP', 'DOWN', 'LEFT', 'RIGHT'];
  var CONTROL_IDS = ['dpad', 'l', 'r', 'b', 'a', 'select', 'start', 'speed'];
  // FreeGBA: titles live in lang/*.js (speed.quarter ... speed.4x).
  var SPEED_OPTIONS = [
    { value: 0.25, label: '¼', titleKey: 'speed.quarter' },
    { value: 0.5, label: '½', titleKey: 'speed.half' },
    { value: 1, label: '1', titleKey: 'speed.normal' },
    { value: 2, label: '2', titleKey: 'speed.2x' },
    { value: 4, label: '4', titleKey: 'speed.4x' }
  ];
  // FreeGBA: default UI language; must match a file registered in lang/.
  var DEFAULT_LANGUAGE = 'zh-cn';
  // FreeGBA: selectable screen-redraw caps ("最大帧率"), in frames per second.
  var FPS_OPTIONS = [60, 90, 120];

  // Neutral fallbacks only; visible labels are translated through
  // lang/*.js (control.* and keys.*).
  var BUTTON_LABELS = {
    A: 'A', B: 'B', L: 'L', R: 'R', START: 'START', SELECT: 'SELECT',
    UP: 'Up', DOWN: 'Down', LEFT: 'Left', RIGHT: 'Right'
  };

  var CONTROL_LABELS = {
    dpad: 'D-pad', a: 'A', b: 'B', l: 'L', r: 'R',
    select: 'SELECT', start: 'START', speed: 'Speed'
  };

  // Key names that need no translation. Arrow keys, Space, Backspace, the
  // left/right modifiers and Numpad Enter are translated via keys.<code>.
  var KEY_HINTS = {
    Enter: 'Enter', Tab: 'Tab',
    Escape: 'Esc', Delete: 'Delete', Insert: 'Insert',
    Home: 'Home', End: 'End', PageUp: 'PageUp', PageDown: 'PageDown',
    CapsLock: 'CapsLock', Minus: '-', Equal: '=', BracketLeft: '[', BracketRight: ']',
    Backslash: '\\', Semicolon: ';', Quote: "'", Comma: ',', Period: '.',
    Slash: '/', Backquote: '`'
  };

  var DEFAULT_KEYMAP = {
    A: 'KeyZ', B: 'KeyX', L: 'KeyA', R: 'KeyS',
    START: 'Enter', SELECT: 'Backspace',
    UP: 'ArrowUp', DOWN: 'ArrowDown', LEFT: 'ArrowLeft', RIGHT: 'ArrowRight'
  };

  var DEFAULT_LAYOUTS = {
    landscape: {
      dpad: { x: 11.3, y: 52.8, scale: 1 },
      l: { x: 84, y: 30, scale: 1 },
      r: { x: 94.5, y: 30, scale: 1 },
      speed: { x: 11, y: 20, scale: 0.95 },
      b: { x: 84, y: 66, scale: 1 },
      a: { x: 94.5, y: 66, scale: 1 },
      select: { x: 84, y: 48.5, scale: 1 },
      start: { x: 94.5, y: 48.5, scale: 1 }
    },
    portrait: {
      dpad: { x: 22, y: 65.5, scale: 1 },
      l: { x: 18, y: 44, scale: 1 },
      r: { x: 82, y: 44, scale: 1 },
      speed: { x: 50, y: 44, scale: 0.95 },
      b: { x: 63, y: 66.5, scale: 1 },
      a: { x: 87, y: 66.5, scale: 1 },
      select: { x: 33, y: 86, scale: 1 },
      start: { x: 67, y: 86, scale: 1 }
    }
  };

  var DEFAULT_SKIN = {
    background: '#1468cf',
    button: '#e9f0f9',
    buttonText: '#5e6d84'
  };

  // FreeGBA: preset names live in lang/*.js (skinPreset.<id>).
  var SKIN_PRESETS = [
    { id: 'blue', nameKey: 'skinPreset.blue', background: '#1468cf', button: '#e9f0f9', buttonText: '#5e6d84' },
    { id: 'midnight', nameKey: 'skinPreset.midnight', background: '#232a3a', button: '#303b52', buttonText: '#e8eefc' },
    { id: 'sakura', nameKey: 'skinPreset.sakura', background: '#d95f93', button: '#fdeef5', buttonText: '#8a4665' },
    { id: 'mint', nameKey: 'skinPreset.mint', background: '#1f9b7d', button: '#e6f7f0', buttonText: '#2f6c5c' },
    { id: 'sunset', nameKey: 'skinPreset.sunset', background: '#d9732a', button: '#fff1e2', buttonText: '#8a5527' },
    { id: 'violet', nameKey: 'skinPreset.violet', background: '#6b4bc9', button: '#f0eaff', buttonText: '#59438f' }
  ];

  function isHexColor(value) {
    return typeof value === 'string' && /^#[0-9a-fA-F]{6}$/.test(value);
  }

  function parseHex(value) {
    var hex = String(value || '#000000').replace('#', '');
    if (hex.length === 3) hex = hex.charAt(0) + hex.charAt(0) + hex.charAt(1) + hex.charAt(1) + hex.charAt(2) + hex.charAt(2);
    return [parseInt(hex.slice(0, 2), 16) || 0, parseInt(hex.slice(2, 4), 16) || 0, parseInt(hex.slice(4, 6), 16) || 0];
  }

  function toHex(rgb) {
    return '#' + rgb.map(function (v) {
      var n = Math.max(0, Math.min(255, Math.round(v)));
      return (n < 16 ? '0' : '') + n.toString(16);
    }).join('');
  }

  // amount > 0 mixes toward white, amount < 0 mixes toward black.
  function shadeHex(hex, amount) {
    var rgb = parseHex(hex);
    var target = amount >= 0 ? 255 : 0;
    var t = Math.min(1, Math.abs(amount));
    return toHex(rgb.map(function (v) { return v + (target - v) * t; }));
  }

  function rgbaHex(hex, alpha) {
    var rgb = parseHex(hex);
    return 'rgba(' + rgb[0] + ', ' + rgb[1] + ', ' + rgb[2] + ', ' + alpha + ')';
  }

  var DEFAULT_SETTINGS = {
    version: 2,
    keymap: DEFAULT_KEYMAP,
    keyboardEnabled: true,
    layouts: DEFAULT_LAYOUTS,
    orientation: 'auto',
    controlsVisible: true,
    // FreeGBA: vibration feedback on ROM launch and virtual buttons.
    vibration: true,
    speed: 1,
    volume: 0.8,
    muted: false,
    smoothing: true,
    showFps: true,
    maxFps: 60,
    autoLoad: true,
    lastRom: null,
    skin: DEFAULT_SKIN,
    // FreeGBA: virtual button transparency. buttonOpacity is the global
    // value (0..1); controlOpacity holds per-button overrides keyed by
    // CONTROL_IDS. A missing key means "follow the global value".
    buttonOpacity: 1,
    controlOpacity: {},
    // FreeGBA: number base used by the memory search tools (16, 10 or 2).
    memRadix: 16,
    // FreeGBA: UI language code (a file in lang/, e.g. zh-cn or en).
    language: DEFAULT_LANGUAGE
  };

  function clone(value) {
    return JSON.parse(JSON.stringify(value));
  }

  function clamp(value, min, max) {
    return Math.min(max, Math.max(min, value));
  }

  function isFiniteNumber(value) {
    return typeof value === 'number' && isFinite(value);
  }

  function sanitizeSettings(raw) {
    var out = clone(DEFAULT_SETTINGS);
    if (!raw || typeof raw !== 'object') {
      return out;
    }

    if (raw.keymap && typeof raw.keymap === 'object') {
      GBA_BUTTONS.forEach(function (button) {
        var value = raw.keymap[button];
        if (value === '' || typeof value === 'string') {
          out.keymap[button] = value;
        }
      });
    }

    if (raw.layouts && typeof raw.layouts === 'object') {
      ['landscape', 'portrait'].forEach(function (orientation) {
        CONTROL_IDS.forEach(function (id) {
          var source = raw.layouts[orientation] && raw.layouts[orientation][id];
          if (!source || typeof source !== 'object') {
            return;
          }
          var target = out.layouts[orientation][id];
          if (isFiniteNumber(source.x)) target.x = clamp(source.x, 0, 100);
          if (isFiniteNumber(source.y)) target.y = clamp(source.y, 0, 100);
          if (isFiniteNumber(source.scale)) target.scale = clamp(source.scale, 0.6, 1.8);
        });
      });
    }

    out.keyboardEnabled = raw.keyboardEnabled !== false;
    out.controlsVisible = raw.controlsVisible !== false;
    out.vibration = raw.vibration !== false;
    out.muted = raw.muted === true;
    // FreeGBA: smoothing is now on by default. Settings saved by the older
    // version (version 1) kept the old default (false) even if the user never
    // touched the toggle, so migrate those to on; version 2+ honors the choice.
    out.smoothing = raw.version >= 2 ? raw.smoothing !== false : true;
    // FreeGBA: the FPS badge is shown by default; older saved settings without
    // these keys fall through to the defaults (shown, 60 FPS cap).
    out.showFps = raw.showFps !== false;
    if (FPS_OPTIONS.indexOf(raw.maxFps) !== -1) {
      out.maxFps = raw.maxFps;
    }
    out.autoLoad = raw.autoLoad !== false;

    if (['auto', 'landscape', 'portrait'].indexOf(raw.orientation) !== -1) {
      out.orientation = raw.orientation;
    }
    if (SPEED_OPTIONS.some(function (option) { return option.value === raw.speed; })) {
      out.speed = raw.speed;
    }
    if (isFiniteNumber(raw.volume)) {
      out.volume = clamp(raw.volume, 0, 1);
    }
    if (typeof raw.lastRom === 'string' && raw.lastRom.length <= 512) {
      out.lastRom = raw.lastRom;
    }
    if (raw.skin && typeof raw.skin === 'object') {
      ['background', 'button', 'buttonText'].forEach(function (key) {
        if (isHexColor(raw.skin[key])) out.skin[key] = raw.skin[key].toLowerCase();
      });
    }
    if (raw.memRadix === 16 || raw.memRadix === 10 || raw.memRadix === 2) {
      out.memRadix = raw.memRadix;
    }
    // FreeGBA: language code saved by the language selector. Unknown codes
    // fall back to the default language inside js/i18n.js.
    if (typeof raw.language === 'string' && /^[a-z0-9]{2,8}(-[a-z0-9]{2,8})?$/i.test(raw.language)) {
      out.language = raw.language.toLowerCase();
    }
    if (isFiniteNumber(raw.buttonOpacity)) {
      out.buttonOpacity = Math.round(clamp(raw.buttonOpacity, 0, 1) * 100) / 100;
    }
    if (raw.controlOpacity && typeof raw.controlOpacity === 'object') {
      CONTROL_IDS.forEach(function (id) {
        if (isFiniteNumber(raw.controlOpacity[id])) {
          out.controlOpacity[id] = Math.round(clamp(raw.controlOpacity[id], 0, 1) * 100) / 100;
        }
      });
    }
    return out;
  }

  function loadSettings() {
    try {
      var raw = JSON.parse(global.localStorage.getItem(STORAGE_KEY) || 'null');
      return sanitizeSettings(raw);
    } catch (error) {
      return clone(DEFAULT_SETTINGS);
    }
  }

  function saveSettings(settings) {
    try {
      global.localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
      return true;
    } catch (error) {
      return false;
    }
  }

  function keyLabel(code) {
    var I = global.FreeGBAI18n;
    function t(key, params) { return I ? I.t(key, params) : key; }
    if (!code) return t('keys.unbound');
    if (I && I.hasKey('keys.' + code)) return t('keys.' + code);
    if (KEY_HINTS[code]) return KEY_HINTS[code];
    if (/^Key[A-Z]$/.test(code)) return code.slice(3);
    if (/^Digit[0-9]$/.test(code)) return code.slice(5);
    if (/^Numpad[0-9]$/.test(code)) return t('keys.numpad', { key: code.slice(6) });
    if (/^F([1-9]|1[0-2])$/.test(code)) return code;
    return code.replace(/([a-z])([A-Z])/g, '$1 $2');
  }

  global.GBAConfig = {
    STORAGE_KEY: STORAGE_KEY,
    DEFAULT_LANGUAGE: DEFAULT_LANGUAGE,
    GBA_BUTTONS: GBA_BUTTONS,
    CONTROL_IDS: CONTROL_IDS,
    SPEED_OPTIONS: SPEED_OPTIONS,
    FPS_OPTIONS: FPS_OPTIONS,
    BUTTON_LABELS: BUTTON_LABELS,
    CONTROL_LABELS: CONTROL_LABELS,
    DEFAULT_KEYMAP: DEFAULT_KEYMAP,
    DEFAULT_LAYOUTS: DEFAULT_LAYOUTS,
    DEFAULT_SETTINGS: DEFAULT_SETTINGS,
    DEFAULT_SKIN: DEFAULT_SKIN,
    SKIN_PRESETS: SKIN_PRESETS,
    isHexColor: isHexColor,
    shadeHex: shadeHex,
    rgbaHex: rgbaHex,
    clone: clone,
    clamp: clamp,
    sanitizeSettings: sanitizeSettings,
    loadSettings: loadSettings,
    saveSettings: saveSettings,
    keyLabel: keyLabel
  };
})(window);
