/* FreeGBA language runtime: a small key-based translator for the files in
   lang/. Each language file registers itself on window.FreeGBALangs:

     window.FreeGBALangs['xx'] = {
       name: 'Native name',
       htmlLang: 'xx',
       strings: { 'key': 'text with {placeholders}' }
     };

   Markup opts in with data-i18n (textContent), data-i18n-html (innerHTML) and
   data-i18n-attr="title:key;aria-label:key". Missing keys fall back to the
   default language (zh-cn) and then to the key itself. The language is picked,
   in order, from ?lang= in the URL, the saved freegba.settings language, or
   GBAConfig.DEFAULT_LANGUAGE. */
(function (global) {
  'use strict';
  var C = global.GBAConfig || {};
  var DEFAULT_CODE = normalize(C.DEFAULT_LANGUAGE || 'zh-cn');
  var PLACEHOLDER = /\{(\w+)\}/g;
  var current = DEFAULT_CODE;

  function registry() { return global.FreeGBALangs || {}; }

  function normalize(code) {
    return String(code == null ? '' : code).trim().toLowerCase().replace(/_/g, '-');
  }

  function has(code) {
    var reg = registry();
    return !!reg[normalize(code)];
  }

  function meta(code) {
    var reg = registry();
    return reg[normalize(code)] || reg[DEFAULT_CODE] || null;
  }

  function lookup(code, key) {
    var entry = meta(code);
    var strings = (entry && entry.strings) || {};
    return Object.prototype.hasOwnProperty.call(strings, key) ? strings[key] : undefined;
  }

  function format(text, params) {
    if (text == null) return '';
    if (!params) return String(text);
    return String(text).replace(PLACEHOLDER, function (match, name) {
      return Object.prototype.hasOwnProperty.call(params, name) && params[name] != null ? String(params[name]) : match;
    });
  }

  // Translate a key in the active language, falling back to the default
  // language (and finally the key itself) when a translation is missing.
  function t(key, params) {
    var value = lookup(current, key);
    if (value === undefined) value = lookup(DEFAULT_CODE, key);
    if (value === undefined) return key;
    return format(value, params);
  }

  function translateAttrs(el) {
    var spec = el.getAttribute('data-i18n-attr');
    if (!spec) return;
    spec.split(';').forEach(function (pair) {
      var idx = pair.indexOf(':');
      if (idx < 1) return;
      var attr = pair.slice(0, idx).trim();
      var key = pair.slice(idx + 1).trim();
      if (attr && key) el.setAttribute(attr, t(key));
    });
  }

  function apply(root) {
    var scope = root || global.document;
    if (!scope || !scope.querySelectorAll) return;
    Array.prototype.forEach.call(scope.querySelectorAll('[data-i18n]'), function (el) {
      el.textContent = t(el.getAttribute('data-i18n'));
    });
    Array.prototype.forEach.call(scope.querySelectorAll('[data-i18n-html]'), function (el) {
      el.innerHTML = t(el.getAttribute('data-i18n-html'));
    });
    Array.prototype.forEach.call(scope.querySelectorAll('[data-i18n-attr]'), function (el) {
      translateAttrs(el);
    });
  }

  function applyMeta() {
    var doc = global.document;
    if (!doc) return;
    var entry = meta(current) || {};
    if (doc.documentElement) doc.documentElement.lang = entry.htmlLang || current;
    doc.title = t('app.title');
  }

  function setLanguage(code) {
    var next = normalize(code);
    if (!has(next)) next = DEFAULT_CODE;
    var changed = next !== current;
    current = next;
    applyMeta();
    apply(global.document);
    if (changed) {
      try {
        global.dispatchEvent(new CustomEvent('freegba:languagechange', { detail: { language: current } }));
      } catch (error) { /* ignore */ }
    }
    return current;
  }

  function languageFromUrl() {
    try {
      var value = new URLSearchParams(global.location.search).get('lang');
      return value ? normalize(value) : '';
    } catch (error) { return ''; }
  }

  function resolveCode(saved) {
    var fromUrl = languageFromUrl();
    if (fromUrl && has(fromUrl)) return fromUrl;
    var fromSaved = normalize(saved);
    if (fromSaved && has(fromSaved)) return fromSaved;
    return DEFAULT_CODE;
  }

  function init(savedLanguage) {
    current = resolveCode(savedLanguage);
    applyMeta();
    apply(global.document);
    return current;
  }

  function languages() {
    var reg = registry();
    var out = [];
    Object.keys(reg).forEach(function (code) {
      var entry = reg[code];
      if (entry && entry.strings) out.push({ code: code, name: entry.name || code });
    });
    return out;
  }

  global.FreeGBAI18n = {
    t: t,
    format: format,
    apply: apply,
    applyMeta: applyMeta,
    init: init,
    setLanguage: setLanguage,
    getLanguage: function () { return current; },
    defaultLanguage: DEFAULT_CODE,
    normalize: normalize,
    has: has,
    hasKey: function (key, code) { return lookup(code || current, key) !== undefined; },
    languages: languages
  };

  // Translate the static markup right away. The DOM above this script is
  // already parsed, and app.js (loaded afterwards) translates its own strings.
  init(C.loadSettings ? C.loadSettings().language : '');
})(window);
