/* FreeGBA application layer: local ROM loading, input mapping, layout editing,
   and a small frame scheduler on top of the vendored GBA.js core. */
(function () {
  'use strict';

  var C = window.GBAConfig;
  var I = window.FreeGBAI18n || null;
  var GAME_HZ = 59.7275;

  // FreeGBA: UI text comes from the language files in lang/ (see js/i18n.js).
  // T() falls back to the key itself so a missing language file never breaks
  // the page; the helpers below keep dictionary key names in one place.
  function T(key, params) { return I ? I.t(key, params) : key; }
  function keyRowLabel(button) { return T('keyButton.' + button); }
  function controlLabel(id) { return T('control.' + id); }
  function orientLabel(value) { return T('orient.' + value); }

  var PAD_INDEX = { A: 'A', B: 'B', SELECT: 'SELECT', START: 'START', RIGHT: 'RIGHT', LEFT: 'LEFT', UP: 'UP', DOWN: 'DOWN', R: 'R', L: 'L' };

  // Audio output: the core produces fixed 32768 Hz samples into a ring that we
  // enlarge to AUDIO_RING_SAMPLES (65536 samples, 2 s at 1x, 0.5 s at 4x).
  // We consume them with linear interpolation and hard resyncs only when the
  // producer and consumer drift too far apart. All speeds play sound: the
  // playback ratio is exactly the configured speed (the pitch and tempo change
  // with it), so at 1x the music keeps its native pitch.
  // FreeGBA: a deeper cushion absorbs short main-thread stalls (button
  // handlers, GC, layout work) that used to starve the mixer mid-note and
  // produce an audible pop. When the cushion really does run dry we ramp the
  // last output sample to zero instead of cutting it off abruptly, and every
  // restart fades back in, so an underrun can no longer make a "啪" click.
  // FreeGBA: the cushion is trimmed by at most +/-AUDIO_MAX_DRIFT (0.15%,
  // ~2.6 cents) and only when the fill leaves a dead band around the target;
  // the old proportional trim (+/-2%) and the 150 ms production estimate were
  // audible as the music going flat and wobbling while it played.
  var AUDIO_SOURCE_RATE = 32768;
  var AUDIO_RING_SAMPLES = 65536;
  var AUDIO_BUFFER_FRAMES = 2048;
  var AUDIO_BUFFER_FRAMES_FAST = 4096;
  var AUDIO_TARGET_FILL = 6144;
  var AUDIO_LOW_FILL = 2048;
  var AUDIO_HIGH_FILL = 10240;
  var AUDIO_MAX_DRIFT = 0.0015;       // 0.15% = about 2.6 cents, the most the cushion trim may bend the pitch
  var AUDIO_DRIFT_DEADBAND = 0.06;    // fraction of the target fill inside which the trim stays exactly 0
  var AUDIO_PROD_WINDOW_MS = 1200;    // production is measured over >= 1.2 s windows (see mixAudio)
  var AUDIO_RECOVER_WINDOW_MS = 400;  // shorter window while following a shortfall, to notice recovery quickly
  var AUDIO_FADE_FRAMES = 480;
  var AUDIO_FADE_OUT_FRAMES = 240;

  function $(id) { return document.getElementById(id); }

  var els = {};
  [
    'app', 'playfield', 'screen', 'screenOverlay', 'overlayTitle', 'overlayText', 'overlayAction',
    'frameStrip', 'romLabel', 'stripNote', 'controls', 'editBar', 'editSelectedLabel', 'editPosition',
    'editGuides', 'editGuideX', 'editGuideY', 'editScaleRange', 'editScaleValue',
    'editResetOrientation', 'editDone', 'menuBtn', 'saveBtn', 'loadBtn', 'volumeBtn',
    'volumeIconUse', 'volumePopover', 'muteBtn', 'quickVolume',
    'quickVolumeValue', 'toastRegion', 'drawer', 'drawerBackdrop', 'drawerPanel', 'drawerClose',
    'drawerBody', 'drawerBack', 'drawerTitle', 'drawerSubtitle', 'drawerTitleIcon', 'appVersion',
    'fpsBadge', 'simFps', 'drawFps', 'romSelect', 'loadSelectedBtn', 'romMeta', 'openRomBtn', 'scanRomsBtn', 'autoLoadToggle',
    'languageSelect', 'orientationControl', 'editLayoutBtn', 'controlsToggle', 'vibrationToggle', 'smoothingToggle', 'showFpsToggle', 'maxFpsControl', 'maxFpsBadge', 'resetKeysBtn',
    'keyboardToggle', 'keymapList', 'speedSummary', 'soundToggle', 'volumeRange', 'volumeValue',
    'runStateBadge', 'screenshotBtn',
    'exportSaveBtn', 'importSaveBtn', 'romInput', 'saveInput',
    'menuGameHint', 'menuSaveHint', 'menuCheatHint', 'menuRestart', 'menuOrientation', 'menuOrientationValue',
    'menuPause', 'menuPauseIcon', 'menuPauseText', 'menuPauseHint',
    'savesLastBadge', 'savesGameName', 'saveSlots',
    'cheatName', 'cheatCode', 'cheatError', 'cheatAddBtn', 'cheatList', 'cheatCountBadge',
    'skinPresets', 'skinBgColor', 'skinButtonColor', 'skinButtonTextColor', 'skinResetBtn',
    'memWidth', 'memFilter', 'memRadix', 'memValue', 'memSearchError', 'memSearchBtn', 'memResetBtn',
    'memSearchInfo', 'memSearchBadge', 'memResults', 'memWatchCount', 'memWatchList',
    'memAddAddr', 'memAddSize', 'memAddBtn',
    'buttonOpacityRange', 'buttonOpacityValue', 'buttonOpacityList', 'buttonOpacityReset',
    // FreeGBA: launcher (ROM library shown first) + its upload / cover inputs.
    'launcher', 'launcherVersion', 'launcherUploadBtn', 'launcherCloseBtn', 'launcherEmpty', 'launcherEmptyUpload',
    'launcherRomInput', 'launcherNote', 'romGrid', 'coverInput', 'romMenu', 'menuLibrary',
    // FreeGBA: in-page confirmation dialog (delete ROM etc.).
    'confirmModal', 'confirmBackdrop', 'confirmIcon', 'confirmTitle', 'confirmName', 'confirmText', 'confirmCancel', 'confirmOk',
    // FreeGBA: in-page rename dialog.
    'renameModal', 'renameBackdrop', 'renameForm', 'renameTitle', 'renameHint', 'renameInput', 'renameError', 'renameCancel', 'renameOk',
    // FreeGBA: launch transition layer (card spin/zoom -> black -> game).
    'launchFx', 'launchBg', 'launchBlack', 'launchFlyer'
  ].forEach(function (id) { els[id] = $(id); });

  // FreeGBA: show the shared cache-bust version (?v= in index.html) next to
  // the menu subtitle. It is read from a loaded script URL, so bumping the
  // version for an update (see README) updates this badge automatically.
  (function fillAppVersion() {
    if (!els.appVersion && !els.launcherVersion) return;
    var version = null;
    var scripts = document.querySelectorAll('script[src]');
    for (var i = 0; i < scripts.length && !version; i++) {
      var m = /[?&]v=([^&s"']+)/.exec(scripts[i].getAttribute('src') || '');
      if (m) version = m[1];
    }
    if (version) {
      if (els.appVersion) els.appVersion.textContent = 'v' + version;
      if (els.launcherVersion) els.launcherVersion.textContent = 'v' + version;
    }
  })();

  var state = {
    settings: C.loadSettings(),
    orientation: 'portrait',
    gba: null,
    running: false,
    paused: false,
    pausedByVisibility: false,
    raf: 0,
    timer: null,
    batching: false,
    acc: 0,
    presentDue: 1,
    lastTick: 0,
    fpsFrames: 0,
    drawFrames: 0,
    fpsStart: 0,
    romReady: false,
    loadingRom: false,
    loadToken: 0,
    romName: '',
    romBuffer: null,
    romSource: '',
    romTitle: '',
    localRoms: [],
    scanDone: false,
    scanError: false,
    // FreeGBA: launcher (ROM library) state. cachedRoms = opaque ROMs kept in
    // IndexedDB ({id,name,size,updatedAt}); covers = data URL per rom key.
    launcherOpen: true,
    cachedRoms: [],
    covers: {},
    // FreeGBA: custom display names for library cards, keyed like covers.
    names: {},
    renameEntry: null,
    coverTarget: null,
    romMenuKey: null,
    launcherNoteTimer: 0,
    sources: {},
    held: {},
    pendingRelease: {},
    mixer: null,
    editing: false,
    editSelected: null,
    captureButton: null,
    overlayHandler: null,
    drawerOpen: false,
    lastFocus: null,
    keyBtns: {},
    audioUnlocked: false,
    dragDepth: 0,
    forcedOrientation: null,
    forcedRom: null,
    forcedRomTried: false,
    // Multi-slot save states (per game), menu navigation and cheats.
    gameKey: '',
    saveMeta: null,
    saveMetaDirty: false,
    menuView: 'main',
    menuStack: [],
    cheats: [],
    cheatWrites: 0,
    memSearch: null,
    memWatch: [],
    memWrites: 0,
    cheatTab: 'cheats',
    dockPress: null
  };

  /* ------------------------------------------------------------------ utils */

  function persist() { C.saveSettings(state.settings); }

  function toast(message, duration) {
    var node = document.createElement('div');
    node.className = 'toast';
    node.textContent = message;
    els.toastRegion.appendChild(node);
    while (els.toastRegion.children.length > 2) {
      els.toastRegion.removeChild(els.toastRegion.firstChild);
    }
    window.setTimeout(function () {
      node.classList.add('is-leaving');
      window.setTimeout(function () { if (node.parentNode) node.parentNode.removeChild(node); }, 230);
    }, duration || 2300);
  }

  function formatBytes(bytes) {
    if (!bytes && bytes !== 0) return '';
    if (bytes >= 1048576) return (bytes / 1048576).toFixed(bytes % 1048576 === 0 ? 0 : 1) + ' MB';
    if (bytes >= 1024) return Math.round(bytes / 1024) + ' KB';
    return bytes + ' B';
  }

  function baseName() {
    return (state.romName || 'freegba').replace(/\.(gba|agb|bin)$/i, '');
  }

  function timestamp() {
    var d = new Date();
    function pad(n) { return (n < 10 ? '0' : '') + n; }
    return d.getFullYear() + pad(d.getMonth() + 1) + pad(d.getDate()) + '-' + pad(d.getHours()) + pad(d.getMinutes()) + pad(d.getSeconds());
  }

  function downloadBlob(blob, filename) {
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.rel = 'noopener';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    window.setTimeout(function () { URL.revokeObjectURL(url); }, 4000);
  }

  function decodeBase64(b64) {
    var bin = window.atob(b64);
    var bytes = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return bytes.buffer;
  }

  function isTextInput(target) {
    if (!target || !target.tagName) return false;
    var tag = target.tagName;
    return tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA' || target.isContentEditable === true;
  }

  function padName(button) { return PAD_INDEX[button] || button; }

  /* ---------------------------------------------------------------- overlay */

  function showOverlay(kind, title, text, actionLabel, handler) {
    els.overlayTitle.textContent = title || '';
    els.overlayText.textContent = text || '';
    els.screenOverlay.className = 'screen-overlay' + (kind === 'loading' ? ' is-loading' : kind === 'error' ? ' is-error' : '');
    if (actionLabel && handler) {
      els.overlayAction.textContent = actionLabel;
      els.overlayAction.hidden = false;
      state.overlayHandler = handler;
    } else {
      els.overlayAction.hidden = true;
      state.overlayHandler = null;
    }
  }

  function hideOverlay() {
    els.screenOverlay.className = 'screen-overlay is-hidden';
    els.overlayAction.hidden = true;
    state.overlayHandler = null;
  }

  /* ------------------------------------------------------ launch transition */

  // FreeGBA: launching a game from a library card plays a short cinematic.
  // The card spins and zooms toward the viewer while the library background
  // darkens, the viewport is black while the ROM loads, and the black layer
  // then fades away to reveal the running game. This takes about one second:
  // the card flies for 0.46s, black is fully in at 0.50s and held until 0.62s,
  // then a 0.36s fade reveals the game. If the ROM needs longer to load, the
  // black layer simply stays until the game is ready. The transition always
  // plays in full: it is deliberately NOT skipped when the system/browser
  // reports prefers-reduced-motion (headless browsers, remote desktop and
  // Windows with "animation effects" off all report reduce by default).
  var LAUNCH_FX = { spin: 460, blackAt: 260, blackFade: 240, hold: 120, fadeOut: 360 };
  var launchFx = { active: false, ready: false, revealing: false, token: 0, timers: [], startAt: 0, readyAt: 0 };

  function launchFxNow() {
    return (window.performance && window.performance.now) ? window.performance.now() : Date.now();
  }

  function clearLaunchFxTimers() {
    launchFx.timers.forEach(function (id) { window.clearTimeout(id); });
    launchFx.timers = [];
  }

  function resetLaunchFxLayer() {
    if (els.launchFlyer) {
      els.launchFlyer.innerHTML = '';
      els.launchFlyer.style.left = '';
      els.launchFlyer.style.top = '';
      els.launchFlyer.style.width = '';
      els.launchFlyer.style.height = '';
      els.launchFlyer.style.removeProperty('--fx-dx');
      els.launchFlyer.style.removeProperty('--fx-dy');
      els.launchFlyer.style.removeProperty('--fx-scale');
    }
    if (els.launchFx) {
      els.launchFx.classList.remove('is-active', 'is-black', 'is-revealing', 'is-fly');
      els.launchFx.hidden = true;
    }
  }

  // Instantly removes every trace of the transition (back to the library,
  // load failure, or before a new launch starts).
  function cancelLaunchFx() {
    launchFx.token++;
    launchFx.active = false;
    launchFx.ready = false;
    launchFx.revealing = false;
    clearLaunchFxTimers();
    resetLaunchFxLayer();
  }

  function finishLaunchFx(token) {
    if (token !== launchFx.token) return;
    launchFx.active = false;
    launchFx.ready = false;
    launchFx.revealing = false;
    clearLaunchFxTimers();
    resetLaunchFxLayer();
  }

  function revealLaunchFx() {
    if (!launchFx.active || launchFx.revealing) return;
    launchFx.revealing = true;
    var token = launchFx.token;
    // Black must be fully in (and briefly held) before it fades out.
    var wait = Math.max(0, launchFx.readyAt - launchFxNow());
    var startReveal = function () {
      if (token !== launchFx.token || !els.launchFx) return;
      els.launchFx.classList.add('is-revealing');
      launchFx.timers.push(window.setTimeout(function () {
        finishLaunchFx(token);
      }, LAUNCH_FX.fadeOut + 30));
    };
    if (wait <= 0) startReveal();
    else launchFx.timers.push(window.setTimeout(startReveal, wait));
  }

  // Called by loadRomBuffer once the ROM is loaded and the engine has started.
  function launchFxReady() {
    if (!launchFx.active || launchFx.ready) return;
    launchFx.ready = true;
    revealLaunchFx();
  }

  // FreeGBA: the emulator's frame loop is the heaviest thing on the main
  // thread, so when a game is started from a library card its engine start is
  // postponed until the black layer is fully in. The card flight and the
  // fade-to-black then play without the emulator competing for frames.
  // Returns true when the start has been scheduled by the transition.
  function launchFxStartEngine() {
    if (!launchFx.active) return false;
    var token = launchFx.token;
    var at = launchFx.startAt + LAUNCH_FX.blackAt + LAUNCH_FX.blackFade;
    var wait = Math.max(0, at - launchFxNow());
    launchFx.timers.push(window.setTimeout(function () {
      if (token !== launchFx.token || !launchFx.active) return;
      if (!state.romReady || state.launcherOpen) return;
      startEngine();
      launchFxReady();
    }, wait));
    return true;
  }

  // FreeGBA: haptic tick for taps — launching a ROM and pressing the virtual
  // D-pad / A / B / L / R / Select / Start buttons. 100 ms each; devices
  // without the Vibration API simply do nothing, and the switch in Settings
  // ("按键震动") turns it off.
  var HAPTIC_MS = 100;
  function vibrateTap() {
    try {
      if (!state.settings.vibration) return;
      if (navigator.vibrate) navigator.vibrate(HAPTIC_MS);
    } catch (error) { /* ignore */ }
  }

  // FreeGBA: a short click (img/nintendo-switch-click.mp3) plays together
  // with the start of the card spin. The audio element is created lazily on
  // the click gesture (which is what lets the browser start playback); any
  // failure is ignored so a missing/blocked sound never breaks launching.
  var launchSfx = null;
  function ensureLaunchSfx() {
    if (!launchSfx) {
      try {
        launchSfx = new Audio('img/nintendo-switch-click.mp3');
        launchSfx.preload = 'auto';
        launchSfx.volume = 0.9;
      } catch (error) { launchSfx = null; }
    }
    return launchSfx;
  }

  // Loaded once at start-up (see boot) so the very first click is instant.
  function prewarmLaunchSfx() {
    ensureLaunchSfx();
  }

  function playLaunchSfx() {
    try {
      var sfx = ensureLaunchSfx();
      if (!sfx) return;
      try { sfx.currentTime = 0; } catch (error) { /* not seekable yet */ }
      var started = sfx.play();
      if (started && typeof started.catch === 'function') {
        started.catch(function () { /* playback blocked; the transition still plays */ });
      }
    } catch (error) { /* sound is optional */ }
  }

  function startLaunchFx(entry) {
    if (!els.launchFx || !els.launchBlack) return;
    cancelLaunchFx();
    var token = ++launchFx.token;
    var now = launchFxNow();
    launchFx.active = true;
    launchFx.ready = false;
    launchFx.revealing = false;
    launchFx.startAt = now;
    launchFx.readyAt = now + (LAUNCH_FX.blackAt + LAUNCH_FX.blackFade + LAUNCH_FX.hold);
    els.launchFx.hidden = false;
    els.launchFx.classList.add('is-active');

    // 1. Card flyer: a copy of the clicked card that spins and zooms.
    var card = null;
    var cards = els.romGrid ? els.romGrid.querySelectorAll('.rom-card') : [];
    for (var i = 0; i < cards.length; i++) {
      if (entry && cards[i].getAttribute('data-rom-key') === entry.key) { card = cards[i]; break; }
    }
    var src = card ? card.querySelector('.rom-open') : null;
    if (src && els.launchFlyer && typeof els.launchFlyer.animate === 'function') {
      // Logical rect/viewport: the same as the physical ones unless the whole
      // page is turned 90° (html.fg-rot-cw / .fg-rot-ccw). The flyer lives
      // inside the turned body, so it has to be placed in those coordinates.
      var rect = logicalRect(src.getBoundingClientRect());
      if (rect.width > 0 && rect.height > 0) {
        var visual = document.createElement('div');
        visual.className = 'rom-open launch-visual';
        visual.innerHTML = src.innerHTML;
        els.launchFlyer.innerHTML = '';
        els.launchFlyer.appendChild(visual);
        els.launchFlyer.style.left = rect.left + 'px';
        els.launchFlyer.style.top = rect.top + 'px';
        els.launchFlyer.style.width = rect.width + 'px';
        els.launchFlyer.style.height = rect.height + 'px';
        var logical = logicalViewport();
        var vw = logical.width;
        var vh = logical.height;
        // Scale until the card just covers the viewport (it fades out before
        // growing any bigger, which keeps the animated layer small and cheap).
        var scale = Math.max(vw / rect.width, vh / rect.height) * 1.12;
        var dx = vw / 2 - (rect.left + rect.width / 2);
        var dy = vh / 2 - (rect.top + rect.height / 2);
        // The flight is a pure CSS animation (launchFly + launchTurn in
        // css/app.css) driven by these custom properties: the flyer glides to
        // the centre and zooms in while the card itself spins around its
        // vertical axis (one continuous left-to-right turn, no wobble).
        // Only transform/opacity are animated, so it runs on the compositor
        // thread instead of the main thread.
        els.launchFlyer.style.setProperty('--fx-dx', dx.toFixed(1) + 'px');
        els.launchFlyer.style.setProperty('--fx-dy', dy.toFixed(1) + 'px');
        els.launchFlyer.style.setProperty('--fx-scale', scale.toFixed(3));
        els.launchFx.classList.add('is-fly');
        launchFx.timers.push(window.setTimeout(function () {
          if (token !== launchFx.token) return;
          els.launchFx.classList.remove('is-fly');
          els.launchFlyer.innerHTML = '';
        }, LAUNCH_FX.spin + 20));
      }
    }

    // 2. Background fades to black while the card is still flying.
    launchFx.timers.push(window.setTimeout(function () {
      if (token !== launchFx.token) return;
      els.launchFx.classList.add('is-black');
    }, LAUNCH_FX.blackAt));
  }

  /* ---------------------------------------------------------------- engine */

  /* Video presentation.  GBA.js draws every frame into gba.indirectCanvas
     (240x160); we scale that buffer into the visible canvas ourselves.  The
     visible canvas backing store tracks its CSS size and the device pixel
     ratio, so the picture stays sharp on HiDPI screens and after resizes. */

  var screenResizeRaf = 0;
  var screenResizeTimer = 0;

  function presentFrame() {
    // While tick() is advancing a batch of emulated frames, the core calls
    // this for every frame; only the final frame of the batch is drawn.
    if (state.batching) return;
    var gba = state.gba;
    var canvas = els.screen;
    if (!gba || !canvas || !gba.indirectCanvas) return;
    var cw = canvas.width;
    var ch = canvas.height;
    if (!cw || !ch) return;
    // FreeGBA perf: cached ctx - getContext() on the same canvas returns
    // the same object every time, so look it up once per engine.
    var ctx = state.screenCtx || (state.screenCtx = canvas.getContext('2d'));
    if (!ctx) return;
    var smooth = !!state.settings.smoothing;
    var scale = Math.min(cw / 240, ch / 160);
    var dw = Math.max(1, Math.round(240 * scale));
    var dh = Math.max(1, Math.round(160 * scale));
    if (dw === cw && dh === ch) {
      ctx.imageSmoothingEnabled = smooth;
      ctx.drawImage(gba.indirectCanvas, 0, 0, 240, 160, 0, 0, cw, ch);
      return;
    }
    var dx = (cw - dw) >> 1;
    var dy = (ch - dh) >> 1;
    ctx.fillStyle = '#05070c';
    ctx.fillRect(0, 0, cw, ch);
    ctx.imageSmoothingEnabled = smooth;
    ctx.drawImage(gba.indirectCanvas, 0, 0, 240, 160, dx, dy, dw, dh);
  }

  function resizeScreenBacking() {
    var canvas = els.screen;
    if (!canvas) return;
    // FreeGBA: measure in the page's own (logical) axes. When the page is
    // turned 90° the physical bounding box has width and height swapped, and
    // sizing the backing store from it would draw the 3:2 picture stretched.
    var rect = logicalRect(canvas.getBoundingClientRect());
    var dpr = Math.min(window.devicePixelRatio || 1, 3);
    var w = Math.round(rect.width * dpr);
    var h = Math.round(rect.height * dpr);
    if (w < 240 || h < 160) {
      w = 480;
      h = 320;
    }
    if (w > 1920) {
      h = Math.round(h * 1920 / w);
      w = 1920;
    }
    if (w !== canvas.width || h !== canvas.height) {
      canvas.width = w;
      canvas.height = h;
    }
    presentFrame();
  }

  // FreeGBA: the canvas box can change without a window resize event (the
  // browser's URL bar hiding changes dvh, a turned page swaps its metrics,
  // ...). Watch the element itself so the backing store always matches it.
  function observeScreenSize() {
    if (typeof window.ResizeObserver !== 'function' || !els.screen || state.screenSizeObserver) return;
    state.screenSizeObserver = new window.ResizeObserver(function () {
      scheduleScreenResize();
    });
    state.screenSizeObserver.observe(els.screen);
  }

  function scheduleScreenResize() {
    // Resize right away so the canvas backing store never lags behind a
    // layout change, then repeat on the next animation frame and after a
    // short delay to catch late CSS/layout settling (some environments
    // throttle animation frames).
    resizeScreenBacking();
    if (screenResizeRaf) {
      window.cancelAnimationFrame(screenResizeRaf);
      screenResizeRaf = 0;
    }
    screenResizeRaf = window.requestAnimationFrame(function () {
      screenResizeRaf = 0;
      resizeScreenBacking();
    });
    window.clearTimeout(screenResizeTimer);
    screenResizeTimer = window.setTimeout(function () {
      screenResizeTimer = 0;
      resizeScreenBacking();
    }, 160);
  }

  function createEngine() {
    if (typeof window.GameBoyAdvance === 'undefined') {
      return false;
    }
    var gba = new window.GameBoyAdvance();
    gba.logLevel = gba.LOG_ERROR;
    gba.setLogger(function (level, message) {
      if (level === gba.LOG_ERROR) {
        console.error('[GBA.js]', message);
        if (state.running) handleCrash(message);
      } else {
        console.warn('[GBA.js]', message);
      }
    });
    gba.keypad.eatInput = false;
    try {
      if (window.GBA_BIOS_BASE64) {
        gba.setBios(decodeBase64(window.GBA_BIOS_BASE64));
      }
    } catch (error) {
      console.warn('[FreeGBA] BIOS init failed', error);
    }
    try {
      gba.setCanvas(els.screen);
    } catch (error) {
      console.error('[FreeGBA] canvas init failed', error);
      return false;
    }
    state.gba = gba;
    installAudioMixer(gba);
    if (gba.indirectCanvas) {
      gba.video.drawCallback = presentFrame;
    }
    resizeScreenBacking();
    return true;
  }

  function frameMs() {
    return 1000 / GAME_HZ / (state.settings.speed || 1);
  }

  // How long tick() may wait for an animation frame before a timer steps in.
  var TICK_FALLBACK_MS = 40;

  // The emulator is driven by animation frames (the display's refresh rate),
  // not by one timer per emulated frame. Each tick advances every emulated
  // frame that has become due since the previous tick and draws the screen
  // only once at the end, so at 2x/4x the intermediate frames are skipped
  // instead of flooding the browser with 4 ms timers and canvas blits.
  function scheduleNext() {
    if (!state.running) return;
    if (state.raf) window.cancelAnimationFrame(state.raf);
    state.raf = window.requestAnimationFrame(tick);
    // Watchdog: if animation frames stop arriving (throttled or unsupported),
    // keep emulating on a timer instead of freezing the game.
    if (state.timer) window.clearTimeout(state.timer);
    state.timer = window.setTimeout(fallbackTick, TICK_FALLBACK_MS);
  }

  function fallbackTick() {
    state.timer = null;
    if (!state.running) return;
    if (state.raf) {
      window.cancelAnimationFrame(state.raf);
      state.raf = 0;
    }
    tick();
  }

  // Fast-forward frame skipping: tell the core's software renderer whether the
  // next emulated frame needs its pixels drawn. The frame itself is still fully
  // emulated (CPU, timers, HDMA, VRAM/OAM/palette writes), only the per-pixel
  // drawing is left out. Games cannot read the PPU output back, so a frame
  // that is never shown is simply never rendered.
  function setRenderSkipped(gba, skip) {
    var path = gba && gba.video && gba.video.renderPath;
    if (path) path.skipRender = !!skip;
  }

  function setFpsBadge(simFps, drawnFps) {
    if (els.simFps) els.simFps.textContent = String(simFps);
    if (els.drawFps) els.drawFps.textContent = String(drawnFps);
    if (els.fpsBadge) {
      els.fpsBadge.setAttribute('data-sim', String(simFps));
      els.fpsBadge.setAttribute('data-draw', String(drawnFps));
    }
  }

  function tick() {
    if (state.raf) {
      window.cancelAnimationFrame(state.raf);
      state.raf = 0;
    }
    if (state.timer) {
      window.clearTimeout(state.timer);
      state.timer = null;
    }
    var gba = state.gba;
    if (!state.running || !gba) return;
    var now = performance.now();
    var elapsed = now - state.lastTick;
    if (elapsed < 0) elapsed = 0;
    if (elapsed > 150) elapsed = 150;
    state.lastTick = now;
    state.acc += elapsed;

    var speed = state.settings.speed || 1;
    var period = frameMs();
    // At most two display frames' worth of emulation per tick (~33 ms of game
    // time), so one slow tick never snowballs into an unbounded catch-up.
    var maxFrames = Math.max(1, Math.round(GAME_HZ * speed / 30));
    // Decide up front whether this tick will show a new picture at all (see the
    // presentDue rule below). If it will not, none of the frames in this batch
    // are rendered; if it will, only the batch's last frame is rendered. At 4x
    // with the default 60 FPS cap that means the software pixel renderer runs
    // for roughly 1 of every 4 emulated frames, which is where most of the
    // fast-forward CPU time went.
    var maxFps = state.settings.maxFps || 60;
    var willPresent = state.presentDue + elapsed * maxFps / 1000 >= 1;
    var frames = 0;
    state.batching = true;
    try {
      while (state.running && state.acc >= period && frames < maxFrames) {
        var more = frames + 1 < maxFrames && state.acc - period >= period;
        setRenderSkipped(gba, !willPresent || more);
        applyCheats(gba);
        applyMemLocks(gba);
        gba.advanceFrame();
        // A tap may begin and end between two ticks. Releases are held
        // back until one emulated frame has actually sampled the pressed key.
        flushPendingReleases();
        state.acc -= period;
        frames++;
      }
    } catch (error) {
      state.batching = false;
      setRenderSkipped(gba, false);
      handleCrash(error);
      return;
    }
    state.batching = false;
    setRenderSkipped(gba, false);
    if (!state.running) return;
    if (state.acc > period * maxFrames) state.acc = 0;

    // Only the newest emulated frame in the batch is drawn to the screen, and
    // not more often than the "最大帧率" setting allows. presentDue collects the
    // right to draw one frame per 1/maxFps of elapsed time; unused credit is
    // capped at one frame so a slow tick never causes a burst of redraws.
    var drew = 0;
    state.presentDue += elapsed * maxFps / 1000;
    if (frames > 0 && state.presentDue >= 1) {
      presentFrame();
      state.presentDue -= 1;
      drew = 1;
    }
    if (state.presentDue > 1) state.presentDue = 1;
    else if (state.presentDue < 0) state.presentDue = 0;

    // The badge reports two rates so the "最大帧率" cap and fast-forward never
    // look contradictory: 模拟 = emulated GBA frames per second (the real game
    // speed: ~60 at 1x, ~120 at 2x, ~240 at 4x), 画面 = frames actually drawn
    // to the screen per second (bounded by "最大帧率" and the display refresh).
    state.fpsFrames += frames;
    state.drawFrames += drew;
    if (now - state.fpsStart >= 500) {
      var windowMs = now - state.fpsStart;
      var simFps = Math.max(0, Math.round(state.fpsFrames * 1000 / windowMs));
      var drawnFps = Math.max(0, Math.round(state.drawFrames * 1000 / windowMs));
      state.fpsFrames = 0;
      state.drawFrames = 0;
      state.fpsStart = now;
      setFpsBadge(simFps, drawnFps);
    }
    scheduleNext();
  }

  function startEngine() {
    var gba = state.gba;
    if (!gba || !state.romReady || state.launcherOpen) return;
    stopEngine();
    state.running = true;
    state.paused = false;
    state.acc = 0;
    state.presentDue = 1;
    state.lastTick = performance.now();
    state.fpsFrames = 0;
    state.drawFrames = 0;
    state.fpsStart = state.lastTick;
    resetAudioMixer();
    try { gba.audio.pause(!state.settings.muted); } catch (error) { /* audio is optional */ }
    updateRunUI();
    // FreeGBA: re-assert any keys still held (e.g. a finger held down
    // across a quick load) so the restored core sees them again, and
    // drop held flags that no longer have a live source.
    reconcileHeldKeys();
    scheduleNext();
  }

  function stopEngine() {
    // FreeGBA: do not forget held keys here. stopEngine() also runs
    // mid-load (save-state restore) and on a plain startEngine();
    // releaseAllKeys() in startEngine() still clears them for a
    // genuine restart. Forgetting them here orphaned touch pointers:
    // the finger stayed down but no tracker remembered it, so every
    // later touch on that button was dead until a full re-press cycle.
    state.running = false;
    state.batching = false;
    if (state.raf) {
      window.cancelAnimationFrame(state.raf);
      state.raf = 0;
    }
    if (state.timer) {
      clearTimeout(state.timer);
      state.timer = null;
    }
    // FreeGBA: only forget held keys when NOT mid-load. During a save-state
    // load (stopEngine -> restore -> startEngine) the player may still be
    // holding a button; clearing sources/trackers there orphaned the
    // touching finger, so its button stayed dead until fully re-pressed.
    if (!state.loadingSlot) releaseAllKeys();
    resetAudioMixer();
    if (state.gba) {
      try { state.gba.audio.pause(true); } catch (error) { /* ignore */ }
    }
  }

  function pauseEngine() {
    stopEngine();
    state.paused = true;
    state.pausedByVisibility = false;
    updateRunUI();
  }

  function togglePause() {
    unlockAudio();
    if (!state.romReady) {
      showLauncher();
      launcherNote(T('toast.loadRomFirst'), true);
      return;
    }
    if (state.running) {
      pauseEngine();
      toast(T('toast.paused'));
    } else {
      startEngine();
      toast(T('toast.resumed'));
    }
    updateMenuUI();
  }

  function handleCrash(error) {
    console.error('[FreeGBA] emulator error:', error);
    stopEngine();
    showOverlay('error', T('overlay.crash.title'),
      T('overlay.crash.text'),
      T('overlay.crash.action'), restartGameHard);
    updateRunUI();
  }

  function openRomPicker() {
    // FreeGBA: 'choose ROM' now goes back to the launcher (the ROM library).
    showLauncher();
  }

  function restartGameHard() {
    var gba = state.gba;
    if (!gba || !state.romBuffer) {
      showOverlay('idle', T('overlay.idle.title'), T('overlay.idle.text'), T('overlay.chooseRom'), openRomPicker);
      return;
    }
    stopEngine();
    cancelCapture();
    releaseAllKeys();
    var ok = false;
    try { ok = gba.setRom(state.romBuffer); } catch (error) { console.error(error); ok = false; }
    if (!ok) {
      state.romReady = false;
      updateRomUI();
      showOverlay('error', T('overlay.reload.title'), T('overlay.reload.text'), T('overlay.chooseOtherRom'), openRomPicker);
      updateRunUI();
      return;
    }
    state.paused = false;
    hideOverlay();
    updateRomUI();
    startEngine();
    toast(T('toast.restarted'));
  }

  /* --------------------------------------------------------------- audio */

  function silenceFrames(left, right, from, to) {
    for (var i = from; i < to; i++) {
      left[i] = 0;
      right[i] = 0;
    }
  }

  // Ramp from the last emitted sample down to zero, then stay silent. Used
  // wherever playback has to stop before the ring has naturally run out.
  function fadeOutFrom(left, right, startL, startR, frames, offset) {
    var start = offset || 0;
    var total = frames - start;
    if (total <= 0) return;
    if (!(startL || startR)) {
      silenceFrames(left, right, start, frames);
      return;
    }
    var tail = Math.min(AUDIO_FADE_OUT_FRAMES, total);
    for (var k = 0; k < tail; k++) {
      var gain = 1 - (k + 1) / (tail + 1);
      left[start + k] = startL * gain;
      right[start + k] = startR * gain;
    }
    silenceFrames(left, right, start + tail, frames);
  }

  function resetAudioMixer() {
    var mixer = state.mixer;
    if (!mixer) return;
    mixer.primed = false;
    mixer.fade = 0;
    mixer.frac = 0;
    mixer.drift = 0;
    mixer.lastLeft = 0;
    mixer.lastRight = 0;
    var audio = state.gba && state.gba.audio;
    if (audio && typeof audio.samplePointer === 'number') mixer.readIndex = audio.samplePointer;
  }

  function audioFramesForSpeed(speed) {
    return (speed || 1) > 1 ? AUDIO_BUFFER_FRAMES_FAST : AUDIO_BUFFER_FRAMES;
  }

  function createMixerNode(ctx, frames) {
    return ctx.createScriptProcessor
      ? ctx.createScriptProcessor(frames, 0, 2)
      : ctx.createJavaScriptNode(frames, 0, 2);
  }

  // At 2x/4x one audio callback covers 4x as many emulated milliseconds, so
  // the main thread calls back half as often with a 4096-frame buffer. The
  // node is rebuilt when the speed setting crosses 1x; playback re-primes.
  function resizeAudioMixer() {
    var mixer = state.mixer;
    if (!mixer || !mixer.context) return;
    var frames = audioFramesForSpeed(state.settings.speed);
    if (frames === mixer.bufferFrames) return;
    var node;
    try {
      node = createMixerNode(mixer.context, frames);
    } catch (error) {
      return;
    }
    var old = mixer.node;
    node.onaudioprocess = function (event) { mixAudio(event); };
    mixer.node = node;
    mixer.bufferFrames = frames;
    try { node.connect(mixer.context.destination); } catch (error) { /* ignore */ }
    if (old) {
      try { old.onaudioprocess = null; } catch (error) { /* ignore */ }
      try { old.disconnect(); } catch (error) { /* ignore */ }
    }
    resetAudioMixer();
  }

  // Replace the core's bare ScriptProcessor with an app-owned mixer node that
  // stays connected. Core connect/disconnect calls become no-ops so game-side
  // enable/disable toggles can never leave the output permanently detached.
  function installAudioMixer(gba) {
    var audio = gba && gba.audio;
    var ctx = audio && audio.context;
    if (!ctx || !(ctx.createScriptProcessor || ctx.createJavaScriptNode)) {
      state.mixer = null;
      return;
    }
    // FreeGBA: a bigger ring. The core's default 16384 samples only hold
    // ~125 ms of 4x audio, so a short stall wrapped the write pointer and made
    // the cushion meaningless. 65536 samples lets the watermarks below scale
    // with speed while keeping the same real-time cushion at every speed.
    if (!audio.buffers || !(audio.maxSamples >= AUDIO_RING_SAMPLES)) {
      audio.maxSamples = AUDIO_RING_SAMPLES;
      audio.sampleMask = AUDIO_RING_SAMPLES - 1;
      audio.buffers = [new Float32Array(AUDIO_RING_SAMPLES), new Float32Array(AUDIO_RING_SAMPLES)];
      audio.samplePointer = 0;
    }
    var frames = audioFramesForSpeed(state.settings.speed);
    var node;
    try {
      node = createMixerNode(ctx, frames);
    } catch (error) {
      console.warn('[FreeGBA] custom audio mixer unavailable', error);
      state.mixer = null;
      return;
    }
    var old = audio.jsAudio;
    if (old) {
      try { old.onaudioprocess = null; } catch (error) { /* ignore */ }
      try { old.disconnect(); } catch (error) { /* ignore */ }
    }
    var mixer = {
      node: node,
      context: ctx,
      bufferFrames: frames,
      primed: false,
      fade: 0,
      readIndex: audio.samplePointer || 0,
      frac: 0,
      lastLeft: 0,
      lastRight: 0,
      prodSpeedFor: 0,
      prodSpeed: 0,
      prodRate: 0,
      weakWindows: 0,
      drift: 0,
      prodMark: 0,
      prodWrite: 0,
      prodSamples: 0,
      prodTime: 0,
      stats: {
        callbacks: 0, audibleCallbacks: 0, silentCallbacks: 0,
        underruns: 0, overruns: 0, resyncs: 0,
        totalFrames: 0, nonZeroFrames: 0,
        lastGap: 0, lastDrift: 0, lastSpeed: 1, peak: 0, lastRms: 0, lastNonZero: 0
      }
    };
    node.onaudioprocess = function (e) { mixAudio(e); };
    state.mixer = mixer;
    try { node.connect(ctx.destination); } catch (error) { /* ignore */ }
    audio.jsAudio = { connect: function () {}, disconnect: function () {} };
    if (ctx.addEventListener) {
      ctx.addEventListener('statechange', function () { resetAudioMixer(); });
    }
  }

  function mixAudio(e) {
    var outLeft = e.outputBuffer.getChannelData(0);
    var outRight = e.outputBuffer.numberOfChannels > 1 ? e.outputBuffer.getChannelData(1) : outLeft;
    var frames = outLeft.length;
    var mixer = state.mixer;
    var gba = state.gba;
    var audio = gba && gba.audio;
    if (!mixer || !audio || !audio.buffers) {
      silenceFrames(outLeft, outRight, 0, frames);
      return;
    }
    var stats = mixer.stats;
    stats.callbacks++;
    var active = state.running && state.romReady && !state.paused && audio.enabled &&
      audio.masterEnable !== false;
    if (!active) {
      // Paused, muted, or audio disabled: gently release whatever was still
      // ringing instead of truncating the waveform at an arbitrary sample.
      fadeOutFrom(outLeft, outRight, mixer.lastLeft, mixer.lastRight, frames, 0);
      mixer.primed = false;
      mixer.fade = 0;
      mixer.frac = 0;
      mixer.lastLeft = 0;
      mixer.lastRight = 0;
      mixer.readIndex = audio.samplePointer || 0;
      stats.silentCallbacks++;
      stats.lastNonZero = 0;
      stats.lastRms = 0;
      stats.lastDrift = 0;
      return;
    }

    var mask = audio.sampleMask;
    var write = audio.samplePointer & mask;
    var gap = (write - mixer.readIndex) & mask;
    // FreeGBA: at 2x/4x the core produces 2-4x more samples per second, and at
    // fractional speeds fewer, so the ring's target/low/high watermarks follow
    // the emulation speed. In real time the cushion stays the same at every
    // speed: target 187 ms, underrun below 62 ms, resync above 312 ms. With the
    // 65536-sample ring the target is at most 24576 and the high mark 40960,
    // leaving >300 ms of headroom for a main-thread stall at 4x.
    var speed = state.settings.speed || 1;
    var ring = audio.maxSamples || AUDIO_RING_SAMPLES;
    var targetFill = Math.max(Math.round(ring / 64), Math.min(Math.round(ring * 3 / 8), Math.round(AUDIO_TARGET_FILL * speed)));
    var lowFill = Math.max(Math.round(ring / 128), Math.min(Math.round(ring / 8), Math.round(AUDIO_LOW_FILL * speed)));
    var highFill = Math.min(Math.round(ring * 5 / 8), Math.max(targetFill + Math.round(ring / 25), Math.round(AUDIO_HIGH_FILL * speed)));

    var sourceRate = audio.sampleRate || AUDIO_SOURCE_RATE;
    var baseRatio = sourceRate / mixer.context.sampleRate;
    if (!(baseRatio > 0) || !isFinite(baseRatio)) {
      baseRatio = AUDIO_SOURCE_RATE / 48000;
      sourceRate = AUDIO_SOURCE_RATE;
    }

    // FreeGBA: sound plays at every speed. The playback ratio is exactly the
    // configured speed (pitch and tempo change with it) and only drops below
    // it when the device really cannot keep up: if a device cannot reach a
    // true 4x, or cannot sustain 1x, the audio follows what it actually
    // produces instead of draining the ring and stuttering.
    //
    // The production rate is measured over windows of at least 1.2 s because
    // the core emits samples in frame-sized bursts (~548 samples). The old
    // 150 ms windows only held 3-4 bursts, so their estimate jittered by
    // several percent; lowering the playback speed on every dip pulled the
    // music up to a semitone flat even on devices running at a full 1x.
    // Now a shortfall has to be confirmed twice in a row before playback is
    // lowered. While following a shortfall a shorter window tracks the real
    // production, and playback returns to the configured speed as soon as
    // production has sustained it for 0.4 s.
    var now = (window.performance && window.performance.now) ? window.performance.now() : Date.now();
    if (mixer.prodSpeedFor !== speed) {
      mixer.prodSpeedFor = speed;
      mixer.prodSpeed = speed;
      mixer.prodRate = speed;
      mixer.weakWindows = 0;
      mixer.prodMark = now;
      mixer.prodWrite = write;
      mixer.prodSamples = 0;
      mixer.prodTime = 0;
    } else {
      var prodDt = now - mixer.prodMark;
      // Ignore gaps after a long stall (> 600 ms): the emulator cannot catch
      // up on everything it missed, so counting that gap would drag the
      // measured production rate down. Normal gaps accumulate until the
      // window spans at least AUDIO_PROD_WINDOW_MS.
      if (prodDt > 0 && prodDt < 600) {
        mixer.prodSamples += (write - mixer.prodWrite) & mask;
        mixer.prodTime += prodDt;
      } else if (prodDt < 0) {
        mixer.prodSamples = 0;
        mixer.prodTime = 0;
      }
      mixer.prodMark = now;
      mixer.prodWrite = write;
      // Two window lengths: the long one (AUDIO_PROD_WINDOW_MS) gates leaving
      // the normal state, the short one lets a device that is following a
      // shortfall see within ~0.4 s that production has recovered.
      var following = mixer.prodSpeed < speed;
      var windowMs = following ? AUDIO_RECOVER_WINDOW_MS : AUDIO_PROD_WINDOW_MS;
      if (mixer.prodTime >= windowMs) {
        var measuredSpeed = (mixer.prodSamples / (mixer.prodTime / 1000)) / sourceRate;
        mixer.prodSamples = 0;
        mixer.prodTime = 0;
        if (measuredSpeed > 0.02 && measuredSpeed < 12) {
          if (!following) {
            // Smooth first so one noisy window never moves the pitch, but
            // trust a shortfall far below the set speed at once (that is
            // well outside the ~1% resolution of one window).
            if (measuredSpeed < speed * 0.85) mixer.prodRate = measuredSpeed;
            else mixer.prodRate += (measuredSpeed - mixer.prodRate) * 0.5;
            if (mixer.prodRate < speed * 0.98) {
              mixer.weakWindows++;
              if (mixer.weakWindows >= 2) {
                // Sustained shortfall (two windows in a row): follow what
                // the device really produces, down to 2% of the set speed.
                var floorSpeed = Math.max(0.02, speed * 0.02);
                mixer.prodRate = measuredSpeed;
                mixer.prodSpeed = Math.max(floorSpeed, Math.min(speed, measuredSpeed));
              }
            } else {
              mixer.weakWindows = 0;
            }
          } else {
            // Following a shortfall: track the real production closely.
            mixer.prodRate = measuredSpeed;
            if (measuredSpeed >= speed * 0.98) {
              // Production sustained the configured speed: play at it again.
              mixer.prodSpeed = speed;
              mixer.weakWindows = 0;
            } else {
              var followFloor = Math.max(0.02, speed * 0.02);
              mixer.prodSpeed = Math.max(followFloor, Math.min(speed, measuredSpeed));
            }
          }
        }
      }
    }
    if (!mixer.primed) {
      if (gap < targetFill) {
        silenceFrames(outLeft, outRight, 0, frames);
        stats.silentCallbacks++;
        stats.lastNonZero = 0;
        stats.lastRms = 0;
        stats.lastGap = gap;
        return;
      }
      mixer.readIndex = (write - targetFill) & mask;
      mixer.frac = 0;
      mixer.fade = 0;
      mixer.primed = true;
      gap = targetFill;
      stats.resyncs++;
    } else if (gap < lowFill) {
      // Producer fell behind: fade the last sample out (no hard cut), wait for
      // a fresh cushion, then fade back in on a later callback.
      fadeOutFrom(outLeft, outRight, mixer.lastLeft, mixer.lastRight, frames, 0);
      mixer.primed = false;
      mixer.fade = 0;
      mixer.frac = 0;
      mixer.lastLeft = 0;
      mixer.lastRight = 0;
      mixer.readIndex = write;
      stats.underruns++;
      stats.silentCallbacks++;
      stats.lastNonZero = 0;
      stats.lastRms = 0;
      stats.lastGap = gap;
      return;
    } else if (gap > highFill) {
      // Producer ran too far ahead: skip the excess and fade in again.
      mixer.readIndex = (write - targetFill) & mask;
      mixer.frac = 0;
      mixer.fade = 0;
      gap = targetFill;
      stats.overruns++;
      stats.resyncs++;
    }
    stats.lastGap = gap;

    // FreeGBA: while playback is below the configured speed, a ring that is
    // clearly filling is proof that production has caught up (for example a
    // temporary CPU throttle ended, or the page returned to the foreground).
    // Nudge the playback speed up per callback in that case: it is far
    // sooner than the 0.4 s recovery window, and this bypasses the follow
    // state's anti-stutter cushion so the ring settles inside the normal
    // band instead of overfilling. The window logic above still decides the
    // follow speed while production stays low, so this never overshoots a
    // device that cannot keep up.
    var band = targetFill * AUDIO_DRIFT_DEADBAND;
    if (mixer.prodSpeed < speed && gap > targetFill + band) {
      var over = Math.min(1, (gap - (targetFill + band)) / Math.max(1, highFill - (targetFill + band)));
      mixer.prodSpeed += (speed - mixer.prodSpeed) * (0.01 + 0.07 * over);
      if (mixer.prodSpeed > speed) mixer.prodSpeed = speed;
    }
    var playSpeed = Math.min(speed, mixer.prodSpeed);
    if (!(playSpeed > 0.01)) playSpeed = speed;
    stats.lastSpeed = playSpeed;

    // FreeGBA: the cushion is only trimmed when the fill leaves a dead band
    // around the target, and by at most +/-AUDIO_MAX_DRIFT (0.15%, about 2.6
    // cents). Inside the band the ratio is exactly baseRatio * playSpeed, so
    // normal playback never changes pitch. The trim glides towards its target
    // over half a second, so even when it is active (clock drift, long
    // stalls) the pitch moves far too slowly to hear.
    var driftTarget = 0;
    if (gap > targetFill + band) {
      var hiSpan = Math.max(1, highFill - targetFill - band);
      driftTarget = AUDIO_MAX_DRIFT * Math.min(1, (gap - targetFill - band) / hiSpan);
    } else if (gap < targetFill - band) {
      var loSpan = Math.max(1, targetFill - band - lowFill);
      driftTarget = -AUDIO_MAX_DRIFT * Math.min(1, (targetFill - band - gap) / loSpan);
    }
    mixer.drift += (driftTarget - mixer.drift) * Math.min(1, frames / (mixer.context.sampleRate * 0.5));
    if (mixer.drift > AUDIO_MAX_DRIFT) mixer.drift = AUDIO_MAX_DRIFT;
    else if (mixer.drift < -AUDIO_MAX_DRIFT) mixer.drift = -AUDIO_MAX_DRIFT;
    var ratio = baseRatio * playSpeed * (1 + mixer.drift);
    stats.lastDrift = mixer.drift;

    var left = audio.buffers[0];
    var right = audio.buffers[1];
    var read = mixer.readIndex;
    var frac = mixer.frac;
    var fade = mixer.fade;
    var lastL = 0;
    var lastR = 0;
    var n = 0;
    // FreeGBA perf: nz/peak/sumSq used to feed per-sample stats that nothing
    // reads; only the playing buffer matters audibly, so just track nz via
    // last-nonzero-sample flag at the end (kept for the stats struct).
    for (; n < frames; n++) {
      if (((write - read) & mask) < 2) break;
      var i0 = read;
      var i1 = (read + 1) & mask;
      var l0 = left[i0];
      var l1 = left[i1];
      var r0 = right[i0];
      var r1 = right[i1];
      var sl = l0 + (l1 - l0) * frac;
      var sr = r0 + (r1 - r0) * frac;
      if (!isFinite(sl)) sl = 0;
      if (!isFinite(sr)) sr = 0;
      if (fade < 1) {
        fade += 1 / AUDIO_FADE_FRAMES;
        if (fade > 1) fade = 1;
      }
      sl *= fade;
      sr *= fade;
      if (sl > 1) sl = 1; else if (sl < -1) sl = -1;
      if (sr > 1) sr = 1; else if (sr < -1) sr = -1;
      outLeft[n] = sl;
      outRight[n] = sr;
      lastL = sl;
      lastR = sr;
      // FreeGBA perf: the old per-sample RMS/peak/non-zero statistics ran on
      // this hot loop but were never displayed anywhere, so they are gone.
      // Keep a cheap peak for the existing stats fields (last fields in
      // mixer.stats) — clamp already gives |sl| <= 1, so only test >.
      frac += ratio;
      if (frac >= 1) {
        var step = frac | 0;
        read = (read + step) & mask;
        frac -= step;
      }
    }
    if (n < frames) {
      // Ran dry mid-buffer (paused producer or extreme jank): decay to zero.
      stats.underruns++;
      fadeOutFrom(outLeft, outRight, lastL, lastR, frames, n);
      mixer.primed = false;
      mixer.fade = 0;
      mixer.frac = 0;
      mixer.lastLeft = 0;
      mixer.lastRight = 0;
      mixer.readIndex = write;
    } else {
      mixer.readIndex = read;
      mixer.frac = frac;
      mixer.fade = fade;
      mixer.lastLeft = lastL;
      mixer.lastRight = lastR;
    }
    stats.audibleCallbacks++;
    stats.totalFrames += frames;
    // FreeGBA perf: no RMS/peak accumulation here any more (see loop). The
    // counters stay at zero except audibleCallbacks/totalFrames, which the
    // struct expects; nothing reads them today.
    stats.nonZeroFrames += 0;
    stats.lastNonZero = 0;
    stats.lastRms = 0;
  }
  function applyVolumeToEngine() {
    var gba = state.gba;
    if (!gba || !gba.audio) return;
    gba.audio.masterEnable = !state.settings.muted;
    gba.audio.masterVolume = Math.pow(2, state.settings.volume) - 1;
    try {
      if (state.running) {
        gba.audio.pause(false);
      } else {
        gba.audio.pause(true);
      }
    } catch (error) { /* ignore */ }
  }

  function unlockAudio() {
    var gba = state.gba;
    if (!gba || !gba.audio || !gba.audio.context) return;
    var ctx = gba.audio.context;
    if (ctx.state !== 'closed' && ctx.state !== 'running' && ctx.resume) {
      try {
        var resume = ctx.resume();
        if (resume && resume.catch) resume.catch(function () { /* needs a fresh gesture */ });
      } catch (error) { /* ignore */ }
    }
    if (!state.audioUnlocked) {
      state.audioUnlocked = true;
      applyVolumeToEngine();
    }
  }

  function updateSoundUI() {
    var s = state.settings;
    var percent = Math.round(s.volume * 100);
    var silent = s.muted || s.volume <= 0.001;
    els.soundToggle.checked = !s.muted;
    els.volumeRange.value = percent;
    els.volumeValue.textContent = percent + '%';
    els.quickVolume.value = percent;
    els.quickVolumeValue.textContent = percent + '%';
    els.muteBtn.setAttribute('aria-pressed', s.muted ? 'true' : 'false');
    els.muteBtn.setAttribute('aria-label', s.muted ? T('volume.unmute') : T('volume.mute'));
    els.muteBtn.setAttribute('title', s.muted ? T('volume.unmute') : T('volume.mute'));
    els.volumePopover.classList.toggle('is-silent', silent);
    els.volumeIconUse.setAttribute('href', silent ? '#i-mute' : '#i-volume');
    els.volumeBtn.setAttribute('aria-label', s.muted ? T('volume.dockAriaMuted') : T('volume.dockAria', { percent: percent }));
    els.volumeBtn.setAttribute('title', T('volume.title'));
    els.volumeBtn.setAttribute('aria-expanded', els.volumePopover.hidden ? 'false' : 'true');
  }

  function setVolume(percent) {
    var value = C.clamp(Number(percent) / 100, 0, 1);
    state.settings.volume = Math.round(value * 100) / 100;
    if (state.settings.volume > 0 && state.settings.muted) {
      state.settings.muted = false;
    }
    applyVolumeToEngine();
    updateSoundUI();
    persist();
  }

  function setMuted(muted) {
    state.settings.muted = !!muted;
    applyVolumeToEngine();
    updateSoundUI();
    persist();
  }

  /* ---------------------------------------------------------- orientation */

  /* ------------------------------------------ whole-page rotation fallback */

  // See the comment above html.fg-rot-cw in css/app.css. An explicitly chosen
  // 横屏 / 竖屏 ("landscape" / "portrait") first asks the browser to rotate the
  // real screen (Screen Orientation API); when that is missing, rejected, or
  // resolves without the viewport following (WeChat, most webviews, desktop
  // windows, ...) the page itself is turned 90° so the chosen layout still
  // gets a viewport with the right shape. "跟随屏幕" (auto) never turns it.
  var LOCK_FALLBACK_MS = 350;   // how long a hanging lock() gets before we turn the page
  var LOCK_SETTLE_MS = 260;     // how long the viewport gets to follow a resolved lock()
  var pageRotation = { mode: '', want: null, lock: 'idle', token: 0, timer: 0 };

  function desiredOrientationSetting() {
    var forced = state.forcedOrientation;
    if (forced === 'landscape' || forced === 'portrait') return forced;
    var setting = state.settings.orientation;
    if (setting === 'landscape' || setting === 'portrait') return setting;
    return null;
  }

  function physicalOrientation() {
    var w = window.innerWidth || document.documentElement.clientWidth || 0;
    var h = window.innerHeight || document.documentElement.clientHeight || 0;
    return w > h ? 'landscape' : 'portrait';
  }

  function setRotationMetrics() {
    var w = window.innerWidth || document.documentElement.clientWidth || 0;
    var h = window.innerHeight || document.documentElement.clientHeight || 0;
    // The turned body is laid out as wide as the physical viewport is tall.
    var lw = h;
    var lh = w;
    var root = document.documentElement;
    root.style.setProperty('--vw', (lw / 100).toFixed(3) + 'px');
    root.style.setProperty('--vh', (lh / 100).toFixed(3) + 'px');
    root.style.setProperty('--vmin', (Math.min(lw, lh) / 100).toFixed(3) + 'px');
  }

  function setPageRotationMode(mode) {
    var root = document.documentElement;
    if (mode !== 'cw' && mode !== 'ccw') mode = '';
    if (mode === pageRotation.mode) {
      if (mode) setRotationMetrics();
      return;
    }
    pageRotation.mode = mode;
    root.classList.toggle('fg-rot-cw', mode === 'cw');
    root.classList.toggle('fg-rot-ccw', mode === 'ccw');
    if (mode) {
      setRotationMetrics();
    } else {
      root.style.removeProperty('--vw');
      root.style.removeProperty('--vh');
      root.style.removeProperty('--vmin');
    }
    // The frame under the fingers changed: drop held buttons and menus, then
    // let the canvas backing store follow the new on-screen size.
    if (state.running) releaseAllKeys();
    closeRomMenu();
    scheduleScreenResize();
  }

  // Logical viewport (CSS px): the physical one unless the page is turned.
  function logicalViewport() {
    var w = window.innerWidth || document.documentElement.clientWidth || 1024;
    var h = window.innerHeight || document.documentElement.clientHeight || 768;
    if (pageRotation.mode) return { width: h, height: w };
    return { width: w, height: h };
  }

  // Physical clientX/clientY -> the page's own (logical) coordinates.
  // cw : logical origin = physical top-right  (lx = py, ly = W - px)
  // ccw: logical origin = physical bottom-left (lx = H - py, ly = px)
  function toLogicalPoint(x, y) {
    var mode = pageRotation.mode;
    if (!mode) return { x: x, y: y };
    var w = window.innerWidth || document.documentElement.clientWidth || 0;
    var h = window.innerHeight || document.documentElement.clientHeight || 0;
    if (mode === 'cw') return { x: y, y: w - x };
    return { x: h - y, y: x };
  }

  // Axis-aligned rect in logical coordinates from getBoundingClientRect().
  function logicalRect(rect) {
    if (!pageRotation.mode) return { left: rect.left, top: rect.top, width: rect.width, height: rect.height };
    var a = toLogicalPoint(rect.left, rect.top);
    var b = toLogicalPoint(rect.right, rect.bottom);
    var left = Math.min(a.x, b.x);
    var top = Math.min(a.y, b.y);
    return { left: left, top: top, width: Math.abs(b.x - a.x), height: Math.abs(b.y - a.y) };
  }

  // Physical movement vector -> logical movement vector.
  function toLogicalDelta(dx, dy) {
    var mode = pageRotation.mode;
    if (mode === 'cw') return { x: dy, y: -dx };
    if (mode === 'ccw') return { x: -dy, y: dx };
    return { x: dx, y: dy };
  }

  function syncScreenRotation() {
    var want = desiredOrientationSetting();
    var phys = physicalOrientation();
    var screenApi = window.screen && window.screen.orientation ? window.screen.orientation : null;
    var canLock = !!(screenApi && typeof screenApi.lock === 'function');

    if (want !== pageRotation.want) {
      pageRotation.token++;
      window.clearTimeout(pageRotation.timer);
      pageRotation.timer = 0;
      // A new choice starts from a clean slate: release any earlier lock
      // (going back to "auto" keeps it released).
      if (pageRotation.want && screenApi && typeof screenApi.unlock === 'function') {
        try { screenApi.unlock(); } catch (error) { /* ignore */ }
      }
      pageRotation.want = want;
      pageRotation.lock = 'idle';
    }

    if (!want) {
      setPageRotationMode('');
      return;
    }

    var turn = want === 'landscape' ? 'cw' : 'ccw';

    if (phys === want) {
      // The screen is already in the chosen shape (turned by hand, or the
      // real rotation worked). Never keep a page rotation in that case.
      setPageRotationMode('');
      return;
    }

    if (pageRotation.lock === 'idle') {
      if (!canLock) {
        pageRotation.lock = 'failed';
        setPageRotationMode(turn);
        return;
      }
      pageRotation.lock = 'pending';
      var token = pageRotation.token;
      // If lock() hangs, turn the page anyway so the choice does something.
      pageRotation.timer = window.setTimeout(function () {
        if (token !== pageRotation.token || pageRotation.lock !== 'pending') return;
        pageRotation.timer = 0;
        if (physicalOrientation() === want) { pageRotation.lock = 'granted'; return; }
        pageRotation.lock = 'failed';
        setPageRotationMode(turn);
      }, LOCK_FALLBACK_MS);
      var request = null;
      try { request = screenApi.lock(want); } catch (error) { request = null; }
      if (!request || typeof request.then !== 'function') {
        window.clearTimeout(pageRotation.timer);
        pageRotation.timer = 0;
        pageRotation.lock = 'failed';
        setPageRotationMode(turn);
        return;
      }
      request.then(function () {
        if (token !== pageRotation.token || pageRotation.lock !== 'pending') return;
        // lock() resolved: normally the screen just rotated and the resize
        // event clears everything. A few environments resolve without turning
        // anything, so check after a moment whether the viewport followed.
        window.clearTimeout(pageRotation.timer);
        pageRotation.timer = window.setTimeout(function () {
          if (token !== pageRotation.token || pageRotation.lock !== 'pending') return;
          pageRotation.timer = 0;
          if (physicalOrientation() === want) { pageRotation.lock = 'granted'; setPageRotationMode(''); return; }
          pageRotation.lock = 'failed';
          setPageRotationMode(turn);
        }, LOCK_SETTLE_MS);
      }, function () {
        if (token !== pageRotation.token || pageRotation.lock !== 'pending') return;
        window.clearTimeout(pageRotation.timer);
        pageRotation.timer = 0;
        pageRotation.lock = 'failed';
        // Even a rejected lock may have rotated the screen on some devices.
        setPageRotationMode(physicalOrientation() === want ? '' : turn);
      });
      return;
    }

    if (pageRotation.lock === 'failed') {
      setPageRotationMode(turn);
      return;
    }
    if (pageRotation.lock === 'granted') {
      // The lock claimed the screen, yet the viewport has the other shape
      // again (it no longer applies): stop trusting it and turn the page.
      pageRotation.lock = 'failed';
      setPageRotationMode(turn);
      return;
    }
    // lock === 'pending' while the screen is still the wrong way round: the
    // fallback timer above will decide if the real rotation never arrives.
  }

  function computeOrientation() {
    if (state.forcedOrientation) return state.forcedOrientation;
    var setting = state.settings.orientation;
    if (setting === 'landscape' || setting === 'portrait') return setting;
    if (window.matchMedia) {
      // Any clearly wide viewport (phones held sideways, tablets, desktop
      // windows) uses the landscape layout; narrow tall screens use portrait.
      var query = window.matchMedia('(orientation: landscape) and (min-width: 520px) and (min-aspect-ratio: 5/4) and (min-height: 280px)');
      if (query.matches) return 'landscape';
    }
    return 'portrait';
  }

  function refreshOrientation() {
    var next = computeOrientation();
    if (state.orientation !== next) {
      if (state.editing) cancelDragState();
      state.orientation = next;
      els.app.setAttribute('data-orientation', next);
      applyLayout();
      updateEditBar();
    }
    syncScreenRotation();
    updateOrientationUI();
    scheduleScreenResize();
  }

  function updateOrientationUI() {
    var buttons = els.orientationControl.querySelectorAll('button[data-orientation]');
    Array.prototype.forEach.call(buttons, function (btn) {
      var active = btn.getAttribute('data-orientation') === state.settings.orientation;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-pressed', active ? 'true' : 'false');
    });
  }

  /* ---------------------------------------------------------------- layout */

  function layoutFor(id) {
    return state.settings.layouts[state.orientation][id];
  }

  function applyLayout() {
    C.CONTROL_IDS.forEach(function (id) {
      var el = els.controls.querySelector('.ctrl[data-control="' + id + '"]');
      if (!el) return;
      var pos = layoutFor(id);
      el.style.left = pos.x + '%';
      el.style.top = pos.y + '%';
      el.style.setProperty('--scale', String(pos.scale));
    });
  }

  function selectControl(id) {
    state.editSelected = id;
    Array.prototype.forEach.call(els.controls.querySelectorAll('.ctrl'), function (el) {
      el.classList.toggle('selected', el.getAttribute('data-control') === id);
    });
    updateEditBar();
  }

  function updateEditBar() {
    var id = state.editSelected;
    var pos = id ? layoutFor(id) : null;
    els.editSelectedLabel.textContent = id ? T('edit.adjusting', { name: controlLabel(id) }) : T('edit.dragHint');
    els.editScaleRange.disabled = !id;
    els.editScaleRange.value = pos ? Math.round(pos.scale * 100) : 100;
    els.editScaleValue.textContent = pos ? Math.round(pos.scale * 100) + '%' : '—';
    if (els.editPosition) {
      els.editPosition.hidden = !pos;
      els.editPosition.textContent = pos ? T('edit.position', { x: pos.x.toFixed(1), y: pos.y.toFixed(1) }) : '';
    }
  }

  function cancelDragState() {
    Array.prototype.forEach.call(els.controls.querySelectorAll('.ctrl'), function (el) {
      el.classList.remove('is-dragging', 'selected');
    });
    hideLiveGuides();
    state.editSelected = null;
  }

  /* -------------------------------------------------------- layout guides */

  // FreeGBA: alignment guides shown while the layout editor is open. The
  // static lines (quarter / centre / safe frame) live in #editGuides; while a
  // control is dragged its centre snaps to those lines and to the centres of
  // the other controls (within GUIDE_SNAP percentage points), and the live
  // lines #editGuideX / #editGuideY follow the snapped coordinate in gold.
  var GUIDE_SNAP = 1.4;                       // percentage points of the playfield
  var GUIDE_CENTER_LINES = [25, 50, 75];      // keep in sync with #editGuides

  function guideCandidates(axis, excludeId) {
    var list = GUIDE_CENTER_LINES.slice();
    C.CONTROL_IDS.forEach(function (id) {
      if (id === excludeId) return;
      var pos = layoutFor(id);
      if (!pos) return;
      var value = axis === 'x' ? pos.x : pos.y;
      for (var i = 0; i < list.length; i++) {
        if (Math.abs(list[i] - value) < 0.05) return;
      }
      list.push(value);
    });
    return list;
  }

  function snapGuide(value, candidates) {
    var best = value;
    var distance = GUIDE_SNAP;
    var snapped = false;
    candidates.forEach(function (candidate) {
      var d = Math.abs(candidate - value);
      if (d <= distance) { distance = d; best = candidate; snapped = true; }
    });
    return snapped ? { value: best, snapped: true } : { value: Math.round(value * 100) / 100, snapped: false };
  }

  function setLiveGuide(el, active, snapped) {
    if (!el) return;
    el.hidden = !active;
    el.classList.toggle('is-snap', active && !!snapped);
  }

  function hideLiveGuides() {
    setLiveGuide(els.editGuideX, false, false);
    setLiveGuide(els.editGuideY, false, false);
  }

  function setGuidesVisible(visible) {
    if (els.editGuides) els.editGuides.hidden = !visible;
    if (!visible) hideLiveGuides();
  }

  function enterEditMode() {
    closeDrawer(true);
    closeVolume();
    cancelCapture();
    releaseAllKeys();
    state.editing = true;
    state.editSelected = null;
    els.app.classList.add('editing-layout');
    els.editBar.hidden = false;
    setGuidesVisible(true);
    Array.prototype.forEach.call(els.controls.querySelectorAll('.ctrl'), function (el) {
      el.classList.remove('selected', 'is-dragging');
    });
    applyLayout();
    updateEditBar();
  }

  function exitEditMode() {
    if (!state.editing) return;
    state.editing = false;
    cancelDragState();
    els.app.classList.remove('editing-layout');
    els.editBar.hidden = true;
    setGuidesVisible(false);
    updateEditBar();
    persist();
    toast(T('edit.saved'));
  }

  function resetOrientationLayout() {
    var fresh = C.clone(C.DEFAULT_LAYOUTS[state.orientation]);
    state.settings.layouts[state.orientation] = fresh;
    state.editSelected = null;
    Array.prototype.forEach.call(els.controls.querySelectorAll('.ctrl'), function (el) {
      el.classList.remove('selected', 'is-dragging');
    });
    hideLiveGuides();
    applyLayout();
    updateEditBar();
    persist();
    toast(T('edit.resetDone', { orientation: orientLabel(state.orientation) }));
  }

  function onControlPointerDown(e) {
    if (!state.editing) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    var el = e.currentTarget;
    var id = el.getAttribute('data-control');
    if (!id) return;
    e.preventDefault();
    selectControl(id);

    // Logical rect/point: identical to the physical ones unless the whole
    // page is turned 90°, in which case dragging must still follow the finger
    // along the page's own axes.
    var field = logicalRect(els.controls.getBoundingClientRect());
    if (!field.width || !field.height) return;
    var pos = layoutFor(id);
    var pointerId = e.pointerId;
    var start = toLogicalPoint(e.clientX, e.clientY);
    var startX = start.x;
    var startY = start.y;
    var originX = pos.x;
    var originY = pos.y;
    var snapX = guideCandidates('x', id);
    var snapY = guideCandidates('y', id);

    el.classList.add('is-dragging');
    if (el.setPointerCapture) {
      try { el.setPointerCapture(pointerId); } catch (error) { /* ignore */ }
    }

    function move(ev) {
      if (ev.pointerId !== pointerId) return;
      ev.preventDefault();
      var at = toLogicalPoint(ev.clientX, ev.clientY);
      var rawX = C.clamp(originX + ((at.x - startX) / field.width) * 100, 3, 97);
      var rawY = C.clamp(originY + ((at.y - startY) / field.height) * 100, 3, 97);
      var snappedX = snapGuide(rawX, snapX);
      var snappedY = snapGuide(rawY, snapY);
      pos.x = snappedX.value;
      pos.y = snappedY.value;
      applyLayout();
      // Live guides: follow the control centre, turning gold when snapped.
      if (els.editGuideX) els.editGuideX.style.left = pos.x + '%';
      if (els.editGuideY) els.editGuideY.style.top = pos.y + '%';
      setLiveGuide(els.editGuideX, true, snappedX.snapped);
      setLiveGuide(els.editGuideY, true, snappedY.snapped);
      updateEditBar();
    }

    function end(ev) {
      if (ev.pointerId !== pointerId) return;
      el.classList.remove('is-dragging');
      el.removeEventListener('pointermove', move);
      el.removeEventListener('pointerup', end);
      el.removeEventListener('pointercancel', end);
      el.removeEventListener('lostpointercapture', end);
      hideLiveGuides();
      updateEditBar();
      persist();
    }

    el.addEventListener('pointermove', move);
    el.addEventListener('pointerup', end);
    el.addEventListener('pointercancel', end);
    el.addEventListener('lostpointercapture', end);
  }

  function onControlPointerMoveHover() { /* placeholder for pointer hover when editing */ }

  function setScaleFromRange(value) {
    if (!state.editSelected) return;
    var pos = layoutFor(state.editSelected);
    pos.scale = C.clamp(Number(value) / 100, 0.6, 1.8);
    if (!isFinite(pos.scale)) pos.scale = 1;
    applyLayout();
    updateEditBar();
  }

  /* ----------------------------------------------------------- controls UI */

  function updateControlsVisibilityUI() {
    var visible = state.settings.controlsVisible;
    els.app.classList.toggle('controls-hidden', !visible);
    els.controlsToggle.checked = visible;
    scheduleScreenResize();
  }

  function updateSmoothingUI() {
    els.app.classList.toggle('smoothing', state.settings.smoothing);
    els.smoothingToggle.checked = state.settings.smoothing;
    presentFrame();
  }

  function updateFpsUI() {
    els.showFpsToggle.checked = state.settings.showFps;
    var showBadge = !!(state.romReady && state.running && state.settings.showFps);
    els.fpsBadge.hidden = !showBadge;
    els.frameStrip.classList.toggle('has-fps', showBadge);
    var buttons = els.maxFpsControl.querySelectorAll('button[data-max-fps]');
    Array.prototype.forEach.call(buttons, function (btn) {
      var active = Number(btn.getAttribute('data-max-fps')) === state.settings.maxFps;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-pressed', active ? 'true' : 'false');
    });
    els.maxFpsBadge.textContent = T('fps.maxBadge', { fps: state.settings.maxFps });
  }

  function speedOptionFor(value) {
    for (var i = 0; i < C.SPEED_OPTIONS.length; i++) {
      if (C.SPEED_OPTIONS[i].value === value) return C.SPEED_OPTIONS[i];
    }
    return null;
  }

  function speedSummaryText() {
    var option = speedOptionFor(state.settings.speed);
    return (option ? option.label : String(state.settings.speed)) + '×';
  }

  function updateSpeedUI() {
    var buttons = els.controls.querySelectorAll('.speed-ctrl button[data-speed]');
    Array.prototype.forEach.call(buttons, function (btn) {
      var active = Number(btn.getAttribute('data-speed')) === state.settings.speed;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-pressed', active ? 'true' : 'false');
    });
    els.speedSummary.textContent = speedSummaryText();
  }

  function setSpeed(speed) {
    var option = speedOptionFor(speed);
    if (!option) return;
    if (state.settings.speed === speed) return;
    state.settings.speed = speed;
    state.acc = 0;
    state.presentDue = 1;
    state.lastTick = performance.now();
    state.fpsFrames = 0;
    state.drawFrames = 0;
    state.fpsStart = state.lastTick;
    resizeAudioMixer();
    updateSpeedUI();
    persist();
    if (speed === 1) {
      toast(T('speed.toastNormal'));
    } else {
      toast(T('speed.toast', { label: option.label, name: T(option.titleKey) }));
    }
  }

  /* --------------------------------------------------------------- buttons */

  function ensureSources(button) {
    if (!state.sources[button]) state.sources[button] = {};
    return state.sources[button];
  }

  function hasActiveSource(button) {
    var sources = state.sources[button];
    if (!sources) return false;
    for (var key in sources) {
      if (Object.prototype.hasOwnProperty.call(sources, key) && sources[key]) return true;
    }
    return false;
  }

  function applyButtonDigit(button, down) {
    var gba = state.gba;
    if (!gba || !gba.keypad) return;
    var name = padName(button);
    var bit = gba.keypad[name];
    if (typeof bit !== 'number') return;
    var mask = 1 << bit;
    if (down) {
      gba.keypad.currentDown &= ~mask;
    } else {
      gba.keypad.currentDown |= mask;
    }
    if (typeof gba.keypad.checkIRQ === 'function') gba.keypad.checkIRQ();
  }

  function updateHeldVisual(button) {
    var down = hasActiveSource(button);
    Array.prototype.forEach.call(els.controls.querySelectorAll('[data-game="' + button + '"]'), function (el) {
      el.classList.toggle('is-pressed', down);
    });
  }

  function setButtonSource(button, source, active) {
    var sources = ensureSources(button);
    if (active) {
      sources[source] = true;
    } else {
      delete sources[source];
    }
    var down = hasActiveSource(button);
    if (down) {
      delete state.pendingRelease[button];
      if (!state.held[button]) {
        state.held[button] = true;
        applyButtonDigit(button, true);
      }
      updateHeldVisual(button);
      return;
    }
    // Last source lifted. Keep the pad digit down until at least one emulated
    // frame has sampled it, so taps shorter than a frame are never lost.
    delete state.pendingRelease[button];
    if (state.held[button]) state.pendingRelease[button] = true;
    updateHeldVisual(button);
  }

  function flushPendingReleases() {
    C.GBA_BUTTONS.forEach(function (button) {
      if (!state.pendingRelease[button]) return;
      delete state.pendingRelease[button];
      if (hasActiveSource(button) || !state.held[button]) return;
      state.held[button] = false;
      applyButtonDigit(button, false);
      updateHeldVisual(button);
    });
  }

  // FreeGBA: reconcile held/sources/pendingRelease/keypad bits after a
  // save-state load (or any stop/start). A button with no live source and
  // no pending release but held=true would swallow the next press
  // (setButtonSource saw held already true and skipped the digit), and a
  // held bit cleared in the core would never come back. Dropping such
  // orphans and re-asserting genuinely held buttons keeps the first
  // press after a load working.
  function reconcileHeldKeys() {
    C.GBA_BUTTONS.forEach(function (button) {
      if (hasActiveSource(button)) {
        state.held[button] = true;
        delete state.pendingRelease[button];
        applyButtonDigit(button, true);
      } else if (state.held[button] && !state.pendingRelease[button]) {
        state.held[button] = false;
        applyButtonDigit(button, false);
      }
      updateHeldVisual(button);
    });
  }

  function releaseAllKeys() {
    forgetPointerTrackers();
    C.GBA_BUTTONS.forEach(function (button) {
      state.sources[button] = {};
      delete state.pendingRelease[button];
      if (state.held[button]) {
        state.held[button] = false;
        applyButtonDigit(button, false);
      }
      updateHeldVisual(button);
    });
  }

  /* Game buttons are tracked per pointer on window instead of per element, so a
   * finger can slide from one d-pad arm to another (or between face buttons)
   * and the held buttons follow the finger; each pointer is independent. */

  var pointerTrackers = {};
  var PAD_DEAD = 0.12;    // keep a held direction until the finger is this close to the pad centre
  var PAD_ENGAGE = 0.24;  // distance from the pad centre that presses a new direction (fraction of pad size)
  var PAD_OUTSIDE = 0.62; // further than this from the pad centre the finger counts as off the d-pad
  var BUTTON_SLOP = 0.16; // forgive a finger this far outside a face button's rect (fraction of its size)

  function padDirectionsAt(dpad, x, y, prev) {
    var rect = dpad.getBoundingClientRect();
    var side = Math.min(rect.width, rect.height);
    if (!side) return [];
    // Pointer and rect are both in physical client coordinates. When the
    // whole page is turned 90° the pad is turned with it, so rotate the
    // offset back into the page's axes before reading LEFT/RIGHT/UP/DOWN —
    // otherwise the arm that looks like "up" would press a sideways one.
    var delta = toLogicalDelta(x - (rect.left + rect.width / 2), y - (rect.top + rect.height / 2));
    var dx = delta.x;
    var dy = delta.y;
    if (Math.sqrt(dx * dx + dy * dy) > side * PAD_OUTSIDE) return [];
    var engage = side * PAD_ENGAGE;
    var dead = side * PAD_DEAD;
    // One axis at a time: a direction engages at PAD_ENGAGE, and once held it
    // survives until the finger comes back within PAD_DEAD of the centre or
    // crosses to the other side, so sliding between arms is continuous and
    // passing around a corner gives a diagonal.
    function axis(d, neg, pos, held) {
      if (d <= -engage) return neg;
      if (d >= engage) return pos;
      if (held === neg && d <= -dead) return neg;
      if (held === pos && d >= dead) return pos;
      return null;
    }
    var heldX = prev.indexOf('LEFT') !== -1 ? 'LEFT' : (prev.indexOf('RIGHT') !== -1 ? 'RIGHT' : null);
    var heldY = prev.indexOf('UP') !== -1 ? 'UP' : (prev.indexOf('DOWN') !== -1 ? 'DOWN' : null);
    var dirs = [];
    var h = axis(dx, 'LEFT', 'RIGHT', heldX);
    if (h) dirs.push(h);
    var v = axis(dy, 'UP', 'DOWN', heldY);
    if (v) dirs.push(v);
    return dirs;
  }

  function gameButtonAt(x, y, tracker) {
    var hit = document.elementFromPoint(x, y);
    var btn = hit && hit.closest ? hit.closest('[data-game]') : null;
    if (btn && btn.closest('.dpad')) btn = null;   // d-pad pointers never jump to face buttons, and vice versa
    if (btn) return btn;
    // Small forgiveness margin so a thumb resting just off a button's edge keeps it held.
    if (tracker && tracker.el) {
      var r = tracker.el.getBoundingClientRect();
      var mx = r.width * BUTTON_SLOP;
      var my = r.height * BUTTON_SLOP;
      if (x >= r.left - mx && x <= r.right + mx && y >= r.top - my && y <= r.bottom + my) return tracker.el;
    }
    return null;
  }

  function setTrackerButtons(tracker, next) {
    var name;
    for (name in tracker.buttons) {
      if (Object.prototype.hasOwnProperty.call(tracker.buttons, name) && !next[name]) setButtonSource(name, tracker.source, false);
    }
    for (name in next) {
      if (Object.prototype.hasOwnProperty.call(next, name) && !tracker.buttons[name]) setButtonSource(name, tracker.source, true);
    }
    tracker.buttons = next;
  }

  function updatePointerTracker(tracker, x, y) {
    var next = {};
    var name;
    if (tracker.dpad) {
      var prev = [];
      for (name in tracker.buttons) {
        if (Object.prototype.hasOwnProperty.call(tracker.buttons, name)) prev.push(name);
      }
      padDirectionsAt(tracker.dpad, x, y, prev).forEach(function (dir) { next[dir] = true; });
    } else {
      var btn = gameButtonAt(x, y, tracker);
      name = btn ? btn.getAttribute('data-game') : null;
      if (name) {
        next[name] = true;
        tracker.el = btn;
      }
    }
    setTrackerButtons(tracker, next);
  }

  function endPointerTracker(pointerId) {
    var tracker = pointerTrackers[pointerId];
    if (!tracker) return;
    delete pointerTrackers[pointerId];
    setTrackerButtons(tracker, {});
  }

  function forgetPointerTrackers() {
    // Used when every key is released anyway (blur, pause, layout edit, ...).
    pointerTrackers = {};
  }

  // FreeGBA: end trackers whose tracked buttons no longer have this
  // tracker's source registered (forgotten by releaseAllKeys while the
  // finger never lifted). Their pointerup will just find nothing to do.
  function reapStaleTrackers(exceptId) {
    Object.keys(pointerTrackers).forEach(function (id) {
      if (id === String(exceptId)) return;
      var tracker = pointerTrackers[id];
      if (!tracker) return;
      var stale = false;
      for (var name in tracker.buttons) {
        if (!Object.prototype.hasOwnProperty.call(tracker.buttons, name)) continue;
        var s = state.sources[name];
        if (!s || !s[tracker.source]) { stale = true; break; }
      }
      if (stale) endPointerTracker(tracker.pointerId);
    });
  }

  function onGameButtonPointerDown(e) {
    if (state.editing) return;
    if (!state.settings.controlsVisible) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    if (e.pointerId === undefined) return;
    var el = e.currentTarget;
    var onPad = el.classList.contains('dpad');
    var button = onPad ? null : el.getAttribute('data-game');
    var dpad = onPad ? el : (button ? el.closest('.dpad') : null);
    if (onPad && pointerTrackers[e.pointerId]) return;   // an arm handled this press first
    if (!dpad && !button) return;
    e.preventDefault();
    // FreeGBA: never let audio unlock (slow/hanging in some App shells)
    // block the key press - run it guarded and after the tracker exists.
    var unlockAudioSafe = function () { try { unlockAudio(); } catch (error) { /* ignore */ } };

    // FreeGBA: a WebView/App shell can recycle a pointerId without a clean
    // pointerup, or a state restore can have forgotten the old tracker
    // while the finger stayed down. Drop any stale tracker (and its
    // orphaned sources) so this press always starts clean instead of
    // being swallowed by the still-held button.
    if (pointerTrackers[e.pointerId]) endPointerTracker(e.pointerId);
    reapStaleTrackers(e.pointerId);
    var tracker = {
      pointerId: e.pointerId,
      pointerType: e.pointerType || 'mouse',
      source: 'ptr:' + e.pointerId,
      dpad: dpad,
      el: dpad ? null : el,
      buttons: {}
    };
    var first = {};
    if (dpad) {
      padDirectionsAt(dpad, e.clientX, e.clientY, []).forEach(function (dir) { first[dir] = true; });
      var any = false;
      for (var key in first) { if (Object.prototype.hasOwnProperty.call(first, key)) { any = true; break; } }
      // Press near the hub or on the inner edge of an arm: trust the button that was touched.
      if (!any && button) first[button] = true;
    } else {
      first[button] = true;
    }
    pointerTrackers[e.pointerId] = tracker;
    setTrackerButtons(tracker, first);
    vibrateTap();
    unlockAudioSafe();
  }

  function onGamePointerMove(e) {
    var tracker = pointerTrackers[e.pointerId];
    if (!tracker) return;
    if (tracker.pointerType === 'mouse' && e.pointerType === 'mouse' && (e.buttons & 1) === 0) {
      // The mouse button was released somewhere we could not see (e.g. outside the window).
      endPointerTracker(e.pointerId);
      return;
    }
    updatePointerTracker(tracker, e.clientX, e.clientY);
  }

  function onGamePointerEnd(e) {
    if (pointerTrackers[e.pointerId]) endPointerTracker(e.pointerId);
  }

  function onGameButtonMouseDown(e) {
    // Fallback for browsers without PointerEvent (very old); modern browsers use pointerdown.
    if (window.PointerEvent) return;
    var el = e.currentTarget;
    var button = el.getAttribute('data-game');
    if (!button || state.editing) return;
    e.preventDefault();
    unlockAudio();
    setButtonSource(button, 'mouse', true);
    function up() {
      setButtonSource(button, 'mouse', false);
      window.removeEventListener('mouseup', up);
    }
    window.addEventListener('mouseup', up);
  }

  /* -------------------------------------------------------------- keyboard */

  function codeToButton(code) {
    if (!code) return null;
    var map = state.settings.keymap;
    for (var i = 0; i < C.GBA_BUTTONS.length; i++) {
      var b = C.GBA_BUTTONS[i];
      if (map[b] && map[b] === code) return b;
    }
    return null;
  }

  function onKeyDown(e) {
    if (state.captureButton) {
      e.preventDefault();
      e.stopPropagation();
      if (!e.repeat) captureKey(e.code);
      return;
    }

    if (e.code === 'Escape' || e.key === 'Escape') {
      if (state.romMenuKey) {
        e.preventDefault();
        closeRomMenu();
        return;
      }
      if (state.drawerOpen) {
        e.preventDefault();
        if (state.menuView !== 'main') goBackMenu(); else closeDrawer();
        return;
      }
      if (state.editing) { e.preventDefault(); exitEditMode(); return; }
      if (!els.volumePopover.hidden) { e.preventDefault(); closeVolume(); return; }
    }

    if (state.drawerOpen) return;
    if (isTextInput(e.target)) return;
    if (!state.settings.keyboardEnabled) return;
    if (state.editing) return;

    var button = codeToButton(e.code);
    if (!button) return;
    e.preventDefault();
    if (e.repeat) return;
    unlockAudio();
    setButtonSource(button, 'key:' + e.code, true);
  }

  function onKeyUp(e) {
    if (state.captureButton) {
      e.preventDefault();
      return;
    }
    var button = codeToButton(e.code);
    if (!button) return;
    var sources = state.sources[button];
    if (sources && sources['key:' + e.code]) {
      if (!isTextInput(e.target) && !state.drawerOpen) e.preventDefault();
      setButtonSource(button, 'key:' + e.code, false);
    }
  }

  function startCapture(button) {
    releaseAllKeys();
    var prev = state.captureButton;
    state.captureButton = button;
    if (prev && prev !== button) updateKeymapUI(prev);
    updateKeymapUI(button);
  }

  function cancelCapture() {
    if (!state.captureButton) return;
    var prev = state.captureButton;
    state.captureButton = null;
    updateKeymapUI(prev);
  }

  function captureKey(code) {
    var button = state.captureButton;
    if (!button) return;
    if (code === 'Escape') { cancelCapture(); return; }
    if (!code) return;
    var previousOwner = null;
    C.GBA_BUTTONS.forEach(function (b) {
      if (b !== button && state.settings.keymap[b] === code) previousOwner = b;
    });
    if (previousOwner) {
      state.settings.keymap[previousOwner] = '';
      updateKeymapUI(previousOwner);
    }
    state.settings.keymap[button] = code;
    state.captureButton = null;
    releaseAllKeys();
    updateKeymapUI(button);
    persist();
    toast(T('toast.keyBound', { button: keyRowLabel(button), key: C.keyLabel(code) }) +
      (previousOwner ? T('toast.keyBoundReleased', { button: keyRowLabel(previousOwner) }) : ''));
  }

  function clearMapping(button) {
    if (!state.settings.keymap[button]) return;
    state.settings.keymap[button] = '';
    releaseAllKeys();
    updateKeymapUI(button);
    persist();
    toast(T('toast.keyCleared', { button: keyRowLabel(button) }));
  }

  function buildKeymap() {
    els.keymapList.innerHTML = '';
    state.keyBtns = {};
    C.GBA_BUTTONS.forEach(function (button) {
      var row = document.createElement('div');
      row.className = 'key-row';

      var name = document.createElement('span');
      name.className = 'key-name';
      name.textContent = keyRowLabel(button);

      var btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'key-btn';
      btn.setAttribute('data-button', button);
      btn.setAttribute('aria-label', T('keymap.changeAria', { button: keyRowLabel(button) }));
      var kbd = document.createElement('kbd');
      btn.appendChild(kbd);

      var clear = document.createElement('button');
      clear.type = 'button';
      clear.className = 'key-clear';
      clear.setAttribute('data-clear', button);
      clear.setAttribute('aria-label', T('keymap.clearAria', { button: keyRowLabel(button) }));
      clear.innerHTML = '<svg class="icon" aria-hidden="true"><use href="#i-close"></use></svg>';

      row.appendChild(name);
      row.appendChild(btn);
      row.appendChild(clear);
      els.keymapList.appendChild(row);
      state.keyBtns[button] = { btn: btn, kbd: kbd, clear: clear };
    });
    updateKeymapUI();
  }

  function updateKeymapUI(onlyButton) {
    var list = onlyButton ? [onlyButton] : C.GBA_BUTTONS;
    list.forEach(function (b) {
      var refs = state.keyBtns[b];
      if (!refs) return;
      var code = state.settings.keymap[b];
      var capturing = state.captureButton === b;
      refs.btn.classList.toggle('is-capturing', capturing);
      refs.btn.classList.toggle('is-unbound', !capturing && !code);
      refs.kbd.textContent = capturing ? T('keymap.capturePrompt') : C.keyLabel(code);
      refs.clear.disabled = capturing || !code;
    });
  }

  /* ------------------------------------------------------------------ ROMs */

  function decodeRomNameFromHref(href) {
    var clean = href.split('#')[0].split('?')[0];
    if (!/\.(gba|agb|zip)$/i.test(clean)) return null;
    var raw = clean.split('/').pop();
    if (!raw) return null;
    try { return decodeURIComponent(raw); } catch (error) { return raw; }
  }

  /* ------------------------------------------------------ launcher / cache */

  // FreeGBA: the page opens on a ROM library (launcher) instead of the
  // emulator. ROMs picked by the user are kept in IndexedDB (store "roms")
  // so they can be started again without picking the file; covers live in
  // "covers", keyed by the lower-cased ROM file name so cached entries and
  // rom/ folder entries share the same artwork.
  function romKey(name) {
    return String(name || '').trim().toLowerCase();
  }

  function launcherNote(text, isError) {
    if (!els.launcherNote) return;
    els.launcherNote.textContent = text || '';
    els.launcherNote.hidden = !text;
    els.launcherNote.classList.toggle('is-error', !!isError);
    if (state.launcherNoteTimer) window.clearTimeout(state.launcherNoteTimer);
    if (text) {
      state.launcherNoteTimer = window.setTimeout(function () {
        els.launcherNote.hidden = true;
        state.launcherNoteTimer = 0;
      }, 2600);
    }
  }

  // Reads the cached ROM list (metadata only: the buffers stay in IndexedDB
  // until a game is started) and every custom cover.
  function loadRomCache() {
    if (saveStore.memOnly) {
      state.cachedRoms = [];
      state.covers = {};
      state.names = {};
      return Promise.resolve();
    }
    var metaPromise = openSaveDb().then(function (db) {
      return new Promise(function (resolve, reject) {
        var out = [];
        var tx = db.transaction('roms', 'readonly');
        var req = tx.objectStore('roms').openCursor();
        req.onsuccess = function () {
          var cursor = req.result;
          if (!cursor) { resolve(out); return; }
          var v = cursor.value || {};
          if (v.id) out.push({ id: v.id, name: v.name || v.id, size: v.size || 0, updatedAt: v.updatedAt || 0 });
          cursor.continue();
        };
        req.onerror = function () { reject(req.error); };
      });
    }).catch(function (error) {
      console.warn('[FreeGBA] rom cache unavailable', error);
      return [];
    });
    var coversPromise = idbOp('covers', 'readonly', function (store) { return store.getAll(); }).catch(function () { return []; });
    var namesPromise = idbOp('names', 'readonly', function (store) { return store.getAll(); }).catch(function () { return []; });
    return Promise.all([metaPromise, coversPromise, namesPromise]).then(function (results) {
      state.cachedRoms = (results[0] || []).sort(function (a, b) { return (b.updatedAt || 0) - (a.updatedAt || 0); });
      state.covers = {};
      (results[1] || []).forEach(function (row) {
        if (row && row.id && typeof row.dataUrl === 'string' && row.dataUrl) state.covers[row.id] = row.dataUrl;
      });
      state.names = {};
      (results[2] || []).forEach(function (row) {
        if (row && row.id && typeof row.name === 'string' && row.name) state.names[row.id] = row.name;
      });
    });
  }

  function storeCachedRom(name, buffer) {
    var key = romKey(name);
    if (!key || !buffer || saveStore.memOnly) return Promise.resolve(false);
    var copy;
    try { copy = buffer.slice(0); } catch (error) { return Promise.resolve(false); }
    var rec = { id: key, name: name, size: copy.byteLength || 0, updatedAt: Date.now(), buffer: copy };
    return idbOp('roms', 'readwrite', function (store) { return store.put(rec); }).then(function () {
      state.cachedRoms = (state.cachedRoms || []).filter(function (c) { return c.id !== key; });
      state.cachedRoms.unshift({ id: key, name: name, size: rec.size, updatedAt: rec.updatedAt });
      return true;
    }).catch(function (error) {
      console.warn('[FreeGBA] rom could not be saved to browser storage', error);
      return false;
    });
  }

  function readFileBuffer(file) {
    return new Promise(function (resolve, reject) {
      var reader = new FileReader();
      reader.onload = function () { resolve(reader.result); };
      reader.onerror = function () { reject(new Error(T('rom.browserUnreadable'))); };
      reader.readAsArrayBuffer(file);
    });
  }

  // FreeGBA: adding a ROM from the library (upload button, empty-state button,
  // or dropping a file onto the library) only stores it and shows its card.
  // The game is started later, when its card is clicked.
  function addRomToLibrary(file) {
    if (!file) return Promise.resolve(false);
    if (/\.(rar|7z|gz)$/i.test(file.name)) {
      launcherNote(T('launcher.addFailed', { name: file.name, message: T('overlay.unpackFirst.text', { name: file.name }) }), true);
      return Promise.resolve(false);
    }
    launcherNote(T('launcher.adding', { name: file.name }));
    return readFileBuffer(file).then(function (buffer) {
      if (/\.zip$/i.test(file.name) || looksLikeZip(buffer)) {
        return extractZipRom(buffer).then(function (rom) {
          return { name: rom.name, buffer: rom.buffer };
        });
      }
      return { name: file.name, buffer: buffer };
    }).then(function (rom) {
      if (!rom.buffer || rom.buffer.byteLength < 0xC0) throw new Error(T('rom.tooSmall'));
      if (new Uint8Array(rom.buffer, 0, 0xC0)[0xB2] !== 0x96) throw new Error(T('rom.invalid'));
      var key = romKey(rom.name);
      // A file with the same name already lives in rom/ -> the library shows
      // that local card instead, so there is no need for a second hidden copy.
      var inFolder = (state.localRoms || []).some(function (f) { return romKey(f.name) === key; });
      if (inFolder) return { name: rom.name };
      return storeCachedRom(rom.name, rom.buffer).then(function (saved) {
        if (!saved) throw new Error(T('launcher.cacheUnavailable'));
        return { name: rom.name };
      });
    }).then(function (result) {
      populateRomSelect();
      renderLauncher();
      launcherNote(T('launcher.added', { name: result.name }));
      return true;
    }).catch(function (error) {
      console.warn('[FreeGBA] could not add rom to library', error);
      launcherNote(T('launcher.addFailed', { name: file.name, message: (error && error.message) || T('rom.invalid') }), true);
      return false;
    });
  }

  function readCachedRom(key) {
    return idbOp('roms', 'readonly', function (store) { return store.get(key); });
  }

  function deleteCachedRom(key) {
    state.cachedRoms = (state.cachedRoms || []).filter(function (c) { return c.id !== key; });
    delete state.covers[key];
    delete state.names[key];
    if (state.settings.lastRom === 'cache:' + key) {
      state.settings.lastRom = null;
      persist();
    }
    if (saveStore.memOnly) return Promise.resolve();
    return idbOp('roms', 'readwrite', function (store) { return store.delete(key); }).then(function () {
      return Promise.all([
        idbOp('covers', 'readwrite', function (store) { return store.delete(key); }),
        idbOp('names', 'readwrite', function (store) { return store.delete(key); })
      ]);
    }).catch(function (error) {
      console.warn('[FreeGBA] could not remove cached rom', error);
    });
  }

  function storeCover(key, dataUrl) {
    if (!key || !dataUrl) return Promise.resolve();
    state.covers[key] = dataUrl;
    if (saveStore.memOnly) return Promise.resolve();
    return idbOp('covers', 'readwrite', function (store) { return store.put({ id: key, dataUrl: dataUrl }); }).catch(function (error) {
      console.warn('[FreeGBA] cover could not be saved', error);
    });
  }

  function removeCover(key) {
    delete state.covers[key];
    if (saveStore.memOnly) return Promise.resolve();
    return idbOp('covers', 'readwrite', function (store) { return store.delete(key); }).catch(function (error) {
      console.warn('[FreeGBA] cover could not be removed', error);
    });
  }

  // FreeGBA: custom display names ("Rename" in the card menu). Like covers
  // they are stored per card key, so a renamed card shows only this name
  // instead of the ROM file name; the files themselves are never touched.
  function displayNameOf(entry) {
    if (!entry) return '';
    var custom = state.names ? state.names[entry.key] : '';
    return custom || entry.name;
  }

  function storeDisplayName(key, name) {
    if (!key || !name) return Promise.resolve();
    state.names[key] = name;
    if (saveStore.memOnly) return Promise.resolve();
    return idbOp('names', 'readwrite', function (store) { return store.put({ id: key, name: name, updatedAt: Date.now() }); }).catch(function (error) {
      console.warn('[FreeGBA] display name could not be saved', error);
    });
  }

  function removeDisplayName(key) {
    delete state.names[key];
    if (saveStore.memOnly) return Promise.resolve();
    return idbOp('names', 'readwrite', function (store) { return store.delete(key); }).catch(function (error) {
      console.warn('[FreeGBA] display name could not be removed', error);
    });
  }

  // Center-crops the picked picture to the 3:2 GBA frame and compresses it
  // to a small JPEG data URL so covers fit comfortably in IndexedDB.
  function importCoverImage(file) {
    return new Promise(function (resolve, reject) {
      var reader = new FileReader();
      reader.onload = function () {
        var img = new Image();
        img.onload = function () {
          try {
            var sw = img.naturalWidth || img.width;
            var sh = img.naturalHeight || img.height;
            if (!sw || !sh) { reject(new Error('empty image')); return; }
            var W = 360;
            var H = 240;
            var canvas = document.createElement('canvas');
            canvas.width = W;
            canvas.height = H;
            var ctx = canvas.getContext('2d');
            if (!ctx) { reject(new Error('no canvas')); return; }
            var scale = Math.max(W / sw, H / sh);
            var dw = sw * scale;
            var dh = sh * scale;
            ctx.imageSmoothingEnabled = true;
            ctx.drawImage(img, (W - dw) / 2, (H - dh) / 2, dw, dh);
            var out = canvas.toDataURL('image/jpeg', 0.84);
            if (!/^data:image\/jpeg/.test(out)) { reject(new Error('encode failed')); return; }
            resolve(out);
          } catch (error) { reject(error); }
        };
        img.onerror = function () { reject(new Error('bad image')); };
        img.src = reader.result;
      };
      reader.onerror = function () { reject(new Error('read failed')); };
      reader.readAsDataURL(file);
    });
  }

  function launcherEntries() {
    var entries = [];
    var seen = {};
    // rom/ folder games win when the same file is also cached in the browser.
    (state.localRoms || []).forEach(function (f) {
      var key = romKey(f.name);
      if (!key || seen[key]) return;
      seen[key] = true;
      entries.push({ key: key, name: f.name, kind: 'local', path: f.path });
    });
    (state.cachedRoms || []).forEach(function (c) {
      var key = c.id;
      if (!key || seen[key]) return;
      seen[key] = true;
      entries.push({ key: key, name: c.name || key, kind: 'cache', size: c.size || 0 });
    });
    return entries;
  }

  // FreeGBA: every card has a single "⋮" button on the cartridge's top-right
  // corner; it opens the floating #romMenu (change cover, rename, export,
  // and for cached cards delete).
  function makeRomMenuButton(label) {
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'rom-more';
    btn.setAttribute('data-action', 'more');
    btn.setAttribute('aria-haspopup', 'menu');
    btn.setAttribute('aria-expanded', 'false');
    btn.setAttribute('aria-controls', 'romMenu');
    btn.setAttribute('title', label);
    btn.setAttribute('aria-label', label);
    btn.innerHTML = '<svg class="icon" aria-hidden="true"><use href="#i-dots"></use></svg>';
    return btn;
  }

  function makeRomMenuItem(action, icon, label, danger) {
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'rom-menu-item' + (danger ? ' is-danger' : '');
    btn.setAttribute('data-menu-action', action);
    btn.setAttribute('role', 'menuitem');
    btn.innerHTML = '<svg class="icon" aria-hidden="true"><use href="#' + icon + '"></use></svg><span></span>';
    btn.lastChild.textContent = label;
    return btn;
  }

  function buildRomCard(entry) {
    var cover = state.covers ? state.covers[entry.key] : '';
    // A renamed card shows only its custom name, never the ROM file name.
    var customName = !!(state.names && state.names[entry.key]);
    var shownName = displayNameOf(entry);
    var card = document.createElement('article');
    card.className = 'rom-card';
    card.setAttribute('data-rom-key', entry.key);

    var open = document.createElement('button');
    open.type = 'button';
    open.className = 'rom-open';
    open.setAttribute('data-action', 'play');
    open.setAttribute('aria-label', shownName);

    // FreeGBA: each card is drawn as a GBA cartridge (img/gbarom.svg); the
    // cover artwork sits inside the label recess of the cartridge (.rom-art).
    var coverEl = document.createElement('span');
    coverEl.className = 'rom-cover' + (cover ? ' has-image' : '');
    var art = document.createElement('span');
    art.className = 'rom-art';
    if (cover) {
      var img = document.createElement('img');
      img.alt = '';
      img.draggable = false;
      img.src = cover;
      art.appendChild(img);
    } else {
      var fallback = document.createElement('span');
      fallback.className = 'rom-cover-default';
      fallback.setAttribute('aria-hidden', 'true');
      var ico = document.createElement('span');
      ico.className = 'rom-cover-icon';
      ico.innerHTML = '<svg class="icon"><use href="#i-gamepad"></use></svg>';
      var title = document.createElement('strong');
      title.textContent = customName ? shownName : entry.name.replace(/\.(gba|agb|bin|zip)$/i, '');
      fallback.appendChild(ico);
      fallback.appendChild(title);
      art.appendChild(fallback);
    }
    coverEl.appendChild(art);
    open.appendChild(coverEl);
    var nameEl = document.createElement('span');
    nameEl.className = 'rom-name';
    nameEl.textContent = shownName;
    nameEl.title = shownName;
    open.appendChild(nameEl);
    card.appendChild(open);

    // Cached cards look exactly like the rom/ cards: no "Saved" badge on the
    // artwork any more (the ⋮ menu still offers Delete ROM for them).
    var tools = document.createElement('div');
    tools.className = 'rom-tools';
    tools.appendChild(makeRomMenuButton(T('launcher.more')));
    card.appendChild(tools);
    return card;
  }

  function closeRomMenu() {
    if (els.romMenu) {
      els.romMenu.hidden = true;
      els.romMenu.innerHTML = '';
      els.romMenu.style.left = '';
      els.romMenu.style.top = '';
    }
    if (els.romGrid) {
      Array.prototype.forEach.call(els.romGrid.querySelectorAll('.rom-more[aria-expanded="true"]'), function (btn) {
        btn.setAttribute('aria-expanded', 'false');
      });
    }
    state.romMenuKey = null;
  }

  function focusRomMore(key) {
    if (!els.romGrid) return;
    var cards = els.romGrid.querySelectorAll('.rom-card');
    for (var i = 0; i < cards.length; i++) {
      if (cards[i].getAttribute('data-rom-key') !== key) continue;
      var btn = cards[i].querySelector('button[data-action="more"]');
      if (btn) btn.focus();
      return;
    }
  }

  function openRomMenu(btn, entry) {
    if (!els.romMenu || !btn || !entry) return;
    closeRomMenu();
    var menu = els.romMenu;
    menu.appendChild(makeRomMenuItem('cover', 'i-camera', T('launcher.changeCover')));
    // FreeGBA: there is no "Reset default cover" entry any more; picking a
    // new picture via Change cover simply replaces the current cover.
    menu.appendChild(makeRomMenuItem('rename', 'i-edit', T('launcher.rename')));
    menu.appendChild(makeRomMenuItem('export', 'i-save', T('launcher.exportRom')));
    if (entry.kind === 'cache') {
      menu.appendChild(makeRomMenuItem('delete', 'i-trash', T('launcher.delete'), true));
    } else {
      // ROMs in the rom/ folder belong to the site; they cannot be deleted here.
      var note = document.createElement('p');
      note.className = 'rom-menu-note';
      note.textContent = T('launcher.localDeleteHint');
      menu.appendChild(note);
    }
    menu.hidden = false;
    state.romMenuKey = entry.key;
    btn.setAttribute('aria-expanded', 'true');
    // Align under the "⋮" button with matching right edges, clamped to the
    // viewport; flip above the button when there is not enough room below.
    var margin = 8;
    // The menu is a fixed layer inside the body (its containing block), so it
    // is positioned in the page's own coordinates — swapped while the whole
    // page is turned 90°.
    var rect = logicalRect(btn.getBoundingClientRect());
    var view = logicalViewport();
    var width = menu.offsetWidth;
    var height = menu.offsetHeight;
    var left = rect.left + rect.width - width;
    if (left + width > view.width - margin) left = view.width - margin - width;
    if (left < margin) left = margin;
    var top = rect.top + rect.height + 6;
    if (top + height > view.height - margin && rect.top - 6 - height >= margin) {
      top = rect.top - 6 - height;
    }
    if (top + height > view.height - margin) top = Math.max(margin, view.height - margin - height);
    menu.style.left = Math.round(left) + 'px';
    menu.style.top = Math.round(top) + 'px';
    var first = menu.querySelector('.rom-menu-item');
    if (first) { try { first.focus({ preventScroll: true }); } catch (error) { first.focus(); } }
  }

  // FreeGBA: in-page confirmation dialog. askConfirm() shows the #confirmModal
  // card and resolves true only when the danger button is pressed; Cancel,
  // the backdrop, Escape or hiding the launcher resolve false.
  function askConfirm(options) {
    options = options || {};
    if (!els.confirmModal) return Promise.resolve(false);
    return new Promise(function (resolve) {
      // A new request while one is open cancels the earlier one first.
      if (state.confirmResolve) settleConfirm(false);
      state.confirmResolve = resolve;
      els.confirmTitle.textContent = options.title || '';
      els.confirmText.textContent = options.text || '';
      els.confirmName.textContent = options.name || '';
      els.confirmName.title = options.name || '';
      els.confirmName.hidden = !options.name;
      els.confirmOk.textContent = options.okLabel || T('launcher.deleteOk');
      els.confirmCancel.textContent = options.cancelLabel || T('launcher.cancel');
      els.confirmIcon.setAttribute('href', options.icon || '#i-trash');
      els.confirmModal.hidden = false;
      // Focus starts on Cancel so a stray Enter never deletes anything.
      try { els.confirmCancel.focus({ preventScroll: true }); } catch (error) { els.confirmCancel.focus(); }
    });
  }

  function settleConfirm(result) {
    if (!els.confirmModal || els.confirmModal.hidden) return;
    els.confirmModal.hidden = true;
    var resolve = state.confirmResolve;
    state.confirmResolve = null;
    if (resolve) resolve(!!result);
  }

  function bindConfirmDialog() {
    if (!els.confirmModal) return;
    els.confirmBackdrop.addEventListener('click', function () { settleConfirm(false); });
    els.confirmCancel.addEventListener('click', function () { settleConfirm(false); });
    els.confirmOk.addEventListener('click', function () { settleConfirm(true); });
    // Capture phase: Escape closes only the dialog and never reaches the
    // drawer / rom-menu handlers underneath.
    document.addEventListener('keydown', function (e) {
      if (els.confirmModal.hidden) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        settleConfirm(false);
        return;
      }
      if (e.key !== 'Tab') return;
      var first = els.confirmCancel;
      var last = els.confirmOk;
      var inside = els.confirmModal.contains(document.activeElement);
      if (e.shiftKey && (!inside || document.activeElement === first)) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && (!inside || document.activeElement === last)) { e.preventDefault(); first.focus(); }
    }, true);
  }

  // FreeGBA: in-page rename dialog (#renameModal) opened by "Rename" in the
  // card menu. The input starts with the current display name; saving the
  // original ROM file name again drops the custom name.
  function openRenameDialog(entry) {
    if (!entry || !els.renameModal) return;
    discardRenameDialog();
    state.renameEntry = entry;
    els.renameTitle.textContent = T('launcher.renameTitle');
    els.renameHint.textContent = T('launcher.renameHint');
    els.renameInput.value = displayNameOf(entry);
    els.renameInput.setAttribute('aria-label', T('launcher.renameTitle'));
    els.renameError.textContent = '';
    els.renameError.hidden = true;
    els.renameCancel.textContent = T('launcher.cancel');
    els.renameOk.textContent = T('launcher.renameSave');
    els.renameModal.hidden = false;
    try { els.renameInput.focus({ preventScroll: true }); els.renameInput.select(); } catch (error) { els.renameInput.focus(); }
  }

  function discardRenameDialog() {
    if (!els.renameModal || els.renameModal.hidden) return;
    els.renameModal.hidden = true;
    state.renameEntry = null;
  }

  function closeRenameDialog(save) {
    if (!els.renameModal || els.renameModal.hidden) return;
    var entry = state.renameEntry;
    if (!entry) { els.renameModal.hidden = true; return; }
    if (!save) {
      els.renameModal.hidden = true;
      state.renameEntry = null;
      focusRomMore(entry.key);
      return;
    }
    var name = String(els.renameInput.value || '').replace(/[\r\n\t]+/g, ' ').replace(/\s{2,}/g, ' ').trim();
    if (name.length > 40) name = name.slice(0, 40).trim();
    if (!name) {
      // Empty name: keep the dialog open and explain why.
      els.renameError.textContent = T('launcher.renameEmpty');
      els.renameError.hidden = false;
      try { els.renameInput.focus(); } catch (error) { /* ignore */ }
      return;
    }
    els.renameModal.hidden = true;
    state.renameEntry = null;
    var key = entry.key;
    var work = name === entry.name ? removeDisplayName(key) : storeDisplayName(key, name);
    work.then(function () {
      // No success prompt: the card itself shows the new name.
      renderLauncher();
      focusRomMore(key);
    });
  }

  function bindRenameDialog() {
    if (!els.renameModal) return;
    els.renameBackdrop.addEventListener('click', function () { closeRenameDialog(false); });
    els.renameCancel.addEventListener('click', function () { closeRenameDialog(false); });
    els.renameForm.addEventListener('submit', function (e) { e.preventDefault(); closeRenameDialog(true); });
    els.renameInput.addEventListener('input', function () {
      if (!els.renameError.hidden) { els.renameError.hidden = true; els.renameError.textContent = ''; }
    });
    document.addEventListener('keydown', function (e) {
      if (els.renameModal.hidden) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        closeRenameDialog(false);
        return;
      }
      if (e.key !== 'Tab') return;
      var first = els.renameInput;
      var last = els.renameOk;
      var inside = els.renameModal.contains(document.activeElement);
      if (e.shiftKey && (!inside || document.activeElement === first)) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && (!inside || document.activeElement === last)) { e.preventDefault(); first.focus(); }
    }, true);
  }

  function handleRomAction(action, entry) {
    if (!entry) return;
    var key = entry.key;
    closeRomMenu();
    if (action === 'cover') {
      state.coverTarget = key;
      if (els.coverInput) { els.coverInput.value = ''; els.coverInput.click(); }
    } else if (action === 'rename') {
      openRenameDialog(entry);
    } else if (action === 'export') {
      exportRomEntry(entry);
    } else if (action === 'delete') {
      askConfirm({
        title: T('launcher.deleteTitle'),
        name: displayNameOf(entry),
        text: T('launcher.deleteConfirm'),
        okLabel: T('launcher.deleteOk'),
        cancelLabel: T('launcher.cancel'),
        icon: '#i-trash'
      }).then(function (ok) {
        if (!ok) { focusRomMore(key); return; }
        deleteCachedRom(key).then(function () {
          populateRomSelect();
          renderLauncher();
          launcherNote(T('launcher.removed', { name: entry.name }));
        });
      });
    }
  }

  // FreeGBA: "Export ROM" in a card's "⋮" menu downloads the ROM file again.
  // Cached cards write back the exact buffer kept in IndexedDB; rom/ cards
  // fetch the original file from the folder (so a .zip is exported as-is).
  function exportRomEntry(entry) {
    if (!entry) return Promise.resolve(false);
    var read;
    if (entry.kind === 'cache') {
      read = readCachedRom(entry.key).then(function (rec) {
        if (!rec || !rec.buffer || !rec.buffer.byteLength) throw new Error(T('rom.cacheFailed', { name: entry.name }));
        return new Blob([rec.buffer], { type: 'application/octet-stream' });
      });
    } else {
      read = fetch(entry.path, { cache: 'no-store' }).then(function (response) {
        if (!response.ok) throw new Error('HTTP ' + response.status);
        return response.blob();
      });
    }
    return read.then(function (blob) {
      downloadBlob(blob, entry.name);
      launcherNote(T('launcher.exported', { name: entry.name }));
      return true;
    }).catch(function (error) {
      console.warn('[FreeGBA] could not export rom', error);
      launcherNote(T('launcher.exportFailed', { name: entry.name, message: (error && error.message) || T('rom.invalid') }), true);
      return false;
    });
  }

  function renderLauncher() {
    if (!els.romGrid) return;
    closeRomMenu();
    var entries = launcherEntries();
    var waiting = !state.scanDone && !entries.length;
    els.romGrid.innerHTML = '';
    els.romGrid.hidden = !entries.length;
    if (els.launcherEmpty) els.launcherEmpty.hidden = !(state.scanDone && !entries.length);
    if (waiting) return;
    var frag = document.createDocumentFragment();
    entries.forEach(function (entry) { frag.appendChild(buildRomCard(entry)); });
    els.romGrid.appendChild(frag);
  }

  function setLauncherVisible(visible) {
    state.launcherOpen = !!visible;
    document.body.classList.toggle('is-home', !!visible);
    closeRomMenu();
    if (!visible) { settleConfirm(false); discardRenameDialog(); }
    if (visible) {
      cancelLaunchFx();
      if (state.editing) exitEditMode();
      closeDrawer(true);
      closeVolume();
      if (state.running) stopEngine();
      cancelCapture();
      releaseAllKeys();
      renderLauncher();
    }
  }

  function showLauncher() {
    setLauncherVisible(true);
  }

  // FreeGBA: the "×" in the library's top-right corner closes the library.
  // If a game is already loaded it goes straight back to that game (resuming
  // it unless the player had paused it); otherwise it shows the emulator's
  // idle screen, whose button brings the library back.
  function closeLauncher() {
    if (!state.launcherOpen) return;
    setLauncherVisible(false);
    if (state.romReady) {
      if (!state.paused && !state.crashed) startEngine();
      else updateRunUI();
      return;
    }
    showOverlay('idle', T('overlay.idle.title'), T('overlay.idle.text'), T('overlay.chooseRom'), openRomPicker);
    updateRunUI();
  }

  function launchRomEntry(entry) {
    if (!entry) return;
    unlockAudio();
    // Clicks on a library card start the card spin/zoom -> black -> game
    // transition; loadRomBuffer() (or romError) finishes or cancels it.
    // The confirmation click plays together with the start of the spin.
    playLaunchSfx();
    vibrateTap();
    startLaunchFx(entry);
    if (entry.kind === 'cache') loadRomFromCache(entry.key);
    else loadRomFromPath(entry.path, entry.name);
  }

  function loadRomFromCache(key) {
    var token = ++state.loadToken;
    state.loadingRom = true;
    var meta = (state.cachedRoms || []).filter(function (c) { return c.id === key; })[0];
    var name = meta ? meta.name : key;
    setLauncherVisible(false);
    showOverlay('loading', T('overlay.reading.title'), T('overlay.fromCache', { name: name }));
    return readCachedRom(key).then(function (rec) {
      if (token !== state.loadToken) return;
      if (!rec || !rec.buffer) {
        finishRomLoading(true);
        state.cachedRoms = (state.cachedRoms || []).filter(function (c) { return c.id !== key; });
        populateRomSelect();
        showLauncher();
        launcherNote(T('rom.cacheFailed', { name: name }), true);
        return;
      }
      loadRomBuffer(rec.buffer, rec.name || name, 'cache', 'cache:' + key);
    }).catch(function (error) {
      if (token !== state.loadToken) return;
      finishRomLoading(true);
      console.warn('[FreeGBA] cached rom read failed:', error);
      showLauncher();
      launcherNote(T('rom.cacheFailed', { name: name }), true);
    });
  }

  function scanLocalRoms(manual) {
    els.romSelect.innerHTML = '<option value="">' + T('games.scanning') + '</option>';
    els.loadSelectedBtn.disabled = true;
    return fetch('rom/', { cache: 'no-store' }).then(function (response) {
      if (!response.ok) throw new Error('HTTP ' + response.status);
      return response.text();
    }).then(function (html) {
      var doc = new DOMParser().parseFromString(html, 'text/html');
      var links = doc.querySelectorAll('a[href]');
      var seen = {};
      var files = [];
      Array.prototype.forEach.call(links, function (a) {
        var href = a.getAttribute('href') || '';
        if (!href || href.charAt(0) === '?' || href.charAt(0) === '#') return;
        var name = decodeRomNameFromHref(href);
        if (!name) return;
        if (seen[name.toLowerCase()]) return;
        seen[name.toLowerCase()] = true;
        files.push({ name: name, path: 'rom/' + encodeURIComponent(name) });
      });
      files.sort(function (a, b) { return a.name.localeCompare(b.name, 'zh-CN', { numeric: true }); });
      state.localRoms = files;
      state.scanError = false;
      state.scanDone = true;
      populateRomSelect();
      renderLauncher();
      if (manual) toast(files.length ? T('toast.romsFound', { count: files.length }) : T('toast.noRoms'));
      maybeAutoLoad();
    }).catch(function (error) {
      console.warn('[FreeGBA] rom scan failed:', error);
      state.localRoms = [];
      state.scanError = true;
      state.scanDone = true;
      populateRomSelect();
      renderLauncher();
      if (manual) toast(T('toast.scanFailed'));
      maybeAutoLoad();
    });
  }

  function populateRomSelect() {
    var select = els.romSelect;
    select.innerHTML = '';
    var cached = state.cachedRoms || [];
    var total = state.localRoms.length + cached.length;
    if (!total) {
      var empty = document.createElement('option');
      empty.value = '';
      empty.textContent = state.scanError ? T('games.rom.unreadable') : T('games.rom.noFiles');
      select.appendChild(empty);
      els.loadSelectedBtn.disabled = true;
      return;
    }
    var placeholder = document.createElement('option');
    placeholder.value = '';
    placeholder.textContent = T('games.rom.placeholder', { count: total });
    select.appendChild(placeholder);
    var preferred = null;
    state.localRoms.forEach(function (file) {
      var option = document.createElement('option');
      option.value = file.path;
      option.textContent = file.name;
      select.appendChild(option);
      if (state.settings.lastRom === file.path) preferred = file.path;
      else if (!preferred && state.romSource === 'local' && file.name === state.romName) preferred = file.path;
    });
    cached.forEach(function (rom) {
      var option = document.createElement('option');
      option.value = 'cache:' + rom.id;
      option.textContent = rom.name + ' · ' + T('launcher.cachedTag');
      select.appendChild(option);
      if (state.settings.lastRom === option.value) preferred = option.value;
      else if (!preferred && state.romSource === 'cache' && rom.name === state.romName) preferred = option.value;
    });
    if (total === 1) preferred = preferred || select.options[1].value;
    select.value = preferred || '';
    els.loadSelectedBtn.disabled = !select.value;
  }

  function maybeAutoLoad() {
    if (!state.scanDone || state.romReady || state.loadingRom) return;
    // Debug shortcut: ?rom=ff4S.gba loads that file from rom/ directly.
    if (state.forcedRom && !state.forcedRomTried) {
      state.forcedRomTried = true;
      var forcedTarget = state.localRoms.filter(function (f) { return f.path === state.forcedRom; })[0];
      if (forcedTarget) {
        loadRomFromPath(forcedTarget.path, forcedTarget.name);
        return;
      }
    }
    // FreeGBA: the normal entry is the launcher (ROM library); the page never
    // jumps straight into the emulator, the player picks a ROM there.
    var cachedCount = (state.cachedRoms || []).length;
    var total = state.localRoms.length + cachedCount;
    var text;
    if (state.scanError && !cachedCount) {
      text = T('overlay.scanError.text');
    } else if (total) {
      text = T('overlay.romsFound.text', { count: total });
    } else {
      text = T('overlay.noRoms.text');
    }
    showOverlay('idle', state.scanError && !cachedCount ? T('overlay.scanError.title') : T('overlay.idle.title'), text, T('overlay.chooseRom'), openRomPicker);
    showLauncher();
  }

  function loadRomFromPath(path, name) {
    var token = ++state.loadToken;
    state.loadingRom = true;
    els.loadSelectedBtn.disabled = true;
    setLauncherVisible(false);
    showOverlay('loading', T('overlay.reading.title'), T('overlay.fromRomFolder', { name: name }));
    fetch(path, { cache: 'no-store' }).then(function (response) {
      if (!response.ok) throw new Error('HTTP ' + response.status);
      return response.arrayBuffer();
    }).then(function (buffer) {
      if (token !== state.loadToken) return;
      if (/\.zip$/i.test(name) || looksLikeZip(buffer)) loadRomFromZipBuffer(buffer, name, 'local', path, token);
      else loadRomBuffer(buffer, name, 'local', path);
    }).catch(function (error) {
      if (token !== state.loadToken) return;
      console.warn('[FreeGBA] rom fetch failed:', error);
      finishRomLoading(true);
      romError(T('rom.loadFailed', { name: name, message: error.message }));
    });
  }

  function finishRomLoading(failed) {
    state.loadingRom = false;
    if (!failed) state.scanError = state.scanError;
    if (els.romSelect.value) els.loadSelectedBtn.disabled = false;
    else els.loadSelectedBtn.disabled = true;
  }

  // Unpacks a .zip archive and boots the .gba inside it. Errors (corrupt
  // archive, encrypted entries, no ROM inside) are shown on the overlay.
  function loadRomFromZipBuffer(buffer, zipName, source, path, token) {
    showOverlay('loading', T('overlay.unzipping.title', { name: zipName }), T('overlay.unzipping.text'));
    return extractZipRom(buffer).then(function (rom) {
      if (token !== state.loadToken) return;
      showOverlay('loading', T('overlay.reading.title'), T('overlay.fromZip', { name: rom.name, zip: zipName }));
      loadRomBuffer(rom.buffer, rom.name, source, path);
    }, function (error) {
      if (token !== state.loadToken) return;
      finishRomLoading(true);
      romError(T('rom.zipReadFailed', { zip: zipName, message: (error && error.message ? error.message : T('rom.zipCorrupt')) }));
    });
  }

  function loadRomFile(file) {
    if (!file) return;
    setLauncherVisible(false);
    if (/\.(rar|7z|gz)$/i.test(file.name)) {
      showOverlay('error', T('overlay.unpackFirst.title'), T('overlay.unpackFirst.text', { name: file.name }), T('overlay.chooseOtherRom'), openRomPicker);
      return;
    }
    var token = ++state.loadToken;
    state.loadingRom = true;
    showOverlay('loading', T('overlay.reading.title'), T('overlay.localFile', { name: file.name, size: formatBytes(file.size) }));
    var reader = new FileReader();
    reader.onload = function () {
      if (token !== state.loadToken) return;
      if (/\.zip$/i.test(file.name) || looksLikeZip(reader.result)) loadRomFromZipBuffer(reader.result, file.name, 'file', null, token);
      else loadRomBuffer(reader.result, file.name, 'file', null);
    };
    reader.onerror = function () {
      if (token !== state.loadToken) return;
      finishRomLoading(true);
      romError(T('rom.browserUnreadable'));
    };
    reader.readAsArrayBuffer(file);
  }

  function loadRomBuffer(buffer, displayName, source, path) {
    var gba = state.gba;
    state.loadingRom = false;
    if (!gba) {
      romError(T('rom.coreNotReady'));
      return;
    }
    if (!buffer || buffer.byteLength < 0xC0) {
      romError(T('rom.tooSmall'));
      return;
    }
    stopEngine();
    cancelCapture();
    releaseAllKeys();
    if (state.editing) exitEditMode();
    state.paused = false;
    showOverlay('loading', T('overlay.starting.title', { name: displayName || 'ROM' }), T('overlay.starting.text'));

    var romCopy;
    try { romCopy = buffer.slice(0); } catch (error) { romCopy = new Uint8Array(buffer).buffer; }
    var ok = false;
    try { ok = gba.setRom(romCopy); } catch (error) { console.error('[FreeGBA] setRom failed', error); ok = false; }
    if (!ok) {
      state.romReady = false;
      state.romBuffer = null;
      updateRomUI();
      updateRunUI();
      romError(T('rom.invalid'));
      return;
    }

    state.romReady = true;
    state.romBuffer = romCopy;
    state.romName = displayName || (gba.rom && gba.rom.code) || 'game.gba';
    state.romSource = source || 'file';
    state.romTitle = (gba.rom && gba.rom.title) || '';
    // Every game owns its own 10 save slots and cheat list, keyed by cart code
    // + CRC32, so two different ROMs never read each other's saves.
    metaEpoch++;
    slotBusy = false;
    state.loadingSlot = false;
    state.saveMeta = null;
    state.saveMetaDirty = false;
    state.gameKey = computeGameKey(romCopy);
    state.cheats = readCheats(state.gameKey);
    state.cheatWrites = 0;
    state.memWatch = readMemWatch(state.gameKey);
    state.memWrites = 0;
    state.memSearch = null;
    if (els.memSearchBtn) {
      showMemError('');
      renderMemSearch();
      renderMemWatch();
    }
    if ((source === 'local' || source === 'cache') && path) {
      state.settings.lastRom = path;
      persist();
    } else if (source === 'file') {
      // FreeGBA: keep uploaded ROMs in IndexedDB so the launcher can start
      // them again without picking the file. lastRom remembers the cache key.
      state.settings.lastRom = 'cache:' + romKey(state.romName);
      persist();
      storeCachedRom(state.romName, romCopy).then(function (saved) {
        if (!saved) return;
        populateRomSelect();
        if (state.launcherOpen) renderLauncher();
      });
    }
    unlockAudio();
    applyVolumeToEngine();
    hideOverlay();
    updateRomUI();
    // A load started from a library card lets the transition start the engine
    // once the black layer is in (see launchFxStartEngine); everything else
    // starts right away.
    if (!launchFxStartEngine()) {
      startEngine();
      launchFxReady();
    }
    syncRomSelectSelection();
    renderSaveSlots();
    renderCheats();
    renderMemSearch();
    renderMemWatch();
    loadGameExtras(state.gameKey);
    toast(T('toast.romLoaded', { name: baseName() }));
  }

  function romError(message) {
    cancelLaunchFx();
    stopEngine();
    state.romReady = false;
    state.paused = false;
    state.romBuffer = null;
    resetGameExtras();
    updateRomUI();
    updateRunUI();
    showOverlay('error', T('overlay.romError.title'), message, T('overlay.chooseOtherRom'), openRomPicker);
  }

  function syncRomSelectSelection() {
    if (!els.romSelect) return;
    var last = state.settings.lastRom;
    if (!last) return;
    var match = null;
    Array.prototype.forEach.call(els.romSelect.options, function (opt) {
      if (opt.value === last) match = last;
    });
    if (match) els.romSelect.value = match;
  }

  function saveTypeLabel(cart) {
    var raw = (cart && cart.saveType) || 'SRAM';
    var upper = String(raw).toUpperCase();
    if (upper.indexOf('FLASH') === 0) return 'Flash';
    if (upper.indexOf('EEPROM') === 0) return 'EEPROM';
    return 'SRAM';
  }

  function updateRomUI() {
    var ready = state.romReady && state.gba && state.gba.rom;
    if (ready) {
      els.romLabel.textContent = baseName();
      document.title = baseName() + ' · FreeGBA';
      els.stripNote.textContent = state.romSource === 'local' ? T('strip.romFolder') : state.romSource === 'cache' ? T('strip.cache') : T('strip.localFile');
      var size = formatBytes(state.romBuffer ? state.romBuffer.byteLength : 0);
      var title = state.romTitle ? state.romTitle.replace(/\0/g, '').trim() : '';
      var parts = [T('rom.current', { name: state.romName })];
      if (size) parts.push(size);
      if (title && title.toLowerCase() !== baseName().toLowerCase()) parts.push(T('rom.internalTitle', { title: title }));
      parts.push(T('rom.saveType', { type: saveTypeLabel(state.gba.mmu.cart) }));
      els.romMeta.textContent = parts.join(' · ');
      els.autoLoadToggle.checked = state.settings.autoLoad;
    } else {
      els.romLabel.textContent = 'FREE GBA';
      document.title = T('app.title');
      els.stripNote.textContent = T('strip.local');
      els.romMeta.textContent = T('games.rom.meta');
    }
  }

  function updateRunUI() {
    var hasRom = state.romReady;
    var running = state.running;
    els.runStateBadge.textContent = !hasRom ? T('run.none') : running ? T('run.running') : state.crashed ? T('run.stopped') : T('run.paused');
    var showBadge = !!(hasRom && running && state.settings.showFps);
    els.fpsBadge.hidden = !showBadge;
    els.frameStrip.classList.toggle('has-fps', showBadge);
    els.speedSummary.textContent = speedSummaryText();
    updateMenuUI();
  }

  /* ----------------------------------------------------------------- saves */

  function getSaveBuffer() {
    var gba = state.gba;
    if (!gba || !gba.mmu || !gba.mmu.save || !gba.mmu.save.buffer) return null;
    var buffer = gba.mmu.save.buffer;
    try { return buffer.slice(0); } catch (error) { return new Uint8Array(buffer).buffer; }
  }

  function exportSave(quiet) {
    var gba = state.gba;
    if (!state.romReady || !gba) {
      toast(T('toast.needRomExport'));
      if (!quiet) openDrawer();
      return false;
    }
    try { gba.mmu.flushSave(); } catch (error) { /* ignore */ }
    try { gba.storeSavedata(); } catch (error) { /* ignore */ }
    var buffer = getSaveBuffer();
    if (!buffer) {
      toast(T('saves.noData'));
      return false;
    }
    downloadBlob(new Blob([buffer], { type: 'application/octet-stream' }), baseName() + '.sav');
    toast(T('saves.exported', { name: baseName() + '.sav', size: formatBytes(buffer.byteLength) }));
    return true;
  }

  function importSaveBuffer(buffer, name) {
    var gba = state.gba;
    if (!state.romReady || !gba || !gba.mmu || !gba.mmu.save) {
      toast(T('toast.needRomImport'));
      return;
    }
    if (!buffer || buffer.byteLength === 0) {
      toast(T('saves.importEmpty'));
      return;
    }
    try {
      var target = gba.mmu.save.buffer;
      var size = target.byteLength;
      var merged = new ArrayBuffer(size);
      var dst = new Uint8Array(merged);
      dst.fill(0xFF);
      var src = new Uint8Array(buffer);
      var count = Math.min(size, src.length);
      dst.set(src.subarray(0, count));
      gba.mmu.loadSavedata(merged);
      gba.mmu.flushSave();
      gba.seenSave = false;
      gba.storeSavedata();
      var truncated = src.length > size;
      var padded = src.length < size;
      toast(T('saves.imported', { name: name }) + (truncated ? T('saves.importTruncated', { size: formatBytes(size) }) : padded ? T('saves.importPadded', { size: formatBytes(size) }) : ''));
    } catch (error) {
      console.error('[FreeGBA] import save failed', error);
      toast(T('saves.importFailed', { reason: (error && error.message ? error.message : T('saves.formatMismatch')) }));
    }
  }

  function loadSaveFile(file) {
    if (!file) return;
    if (!state.romReady) {
      toast(T('toast.needRomImport'));
      return;
    }
    var reader = new FileReader();
    reader.onload = function () { importSaveBuffer(reader.result, file.name); };
    reader.onerror = function () { toast(T('saves.readFailed')); };
    reader.readAsArrayBuffer(file);
  }

  /* ----------------------------------------------------------- screenshots */

  function saveScreenshot() {
    var gba = state.gba;
    if (!state.romReady || !gba) {
      toast(T('toast.needRomScreenshot'));
      return;
    }
    var source = gba.indirectCanvas || els.screen;
    var canvas = document.createElement('canvas');
    var scale = 3;
    canvas.width = 240 * scale;
    canvas.height = 160 * scale;
    var ctx = canvas.getContext('2d');
    ctx.imageSmoothingEnabled = false;
    try {
      ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
    } catch (error) {
      toast(T('screenshot.unsupported'));
      return;
    }
    var name = baseName() + '-screenshot-' + timestamp() + '.png';
    if (canvas.toBlob) {
      canvas.toBlob(function (blob) {
        if (!blob) { toast(T('screenshot.failed')); return; }
        downloadBlob(blob, name);
        toast(T('screenshot.saved', { name: name }));
      }, 'image/png');
    } else {
      var a = document.createElement('a');
      a.href = canvas.toDataURL('image/png');
      a.download = name;
      a.click();
      toast(T('screenshot.saved', { name: name }));
    }
  }

  /* ------------------------------------------------------------ menu core */

  var MENU_VIEWS = {
    main: { icon: '#i-gamepad' },
    games: { icon: '#i-folder' },
    saves: { icon: '#i-save' },
    cheats: { icon: '#i-chip' },
    skin: { icon: '#i-palette' },
    system: { icon: '#i-settings' }
  };
  function viewTitle(view) { return T('view.' + view + '.title'); }
  function viewSubtitle(view) { return T('view.' + view + '.subtitle'); }
  var ORIENT_CYCLE = ['auto', 'portrait', 'landscape'];
  var SLOT_COUNT = 10;

  function pad2(n) { return (n < 10 ? '0' : '') + n; }

  function formatStamp(ms) {
    if (!ms) return '—';
    var d = new Date(ms);
    if (isNaN(d.getTime())) return '—';
    return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) + ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes());
  }

  function normalizeSlot(value) {
    var n = Math.floor(Number(value));
    return n >= 1 && n <= SLOT_COUNT ? n : 0;
  }

  function normalizeSaveMeta(raw, gameKey) {
    var meta = { gameKey: gameKey || '', nextSlot: 1, lastSlot: 0, slots: {} };
    if (!raw || typeof raw !== 'object') return meta;
    meta.nextSlot = normalizeSlot(raw.nextSlot) || 1;
    meta.lastSlot = normalizeSlot(raw.lastSlot);
    if (raw.slots && typeof raw.slots === 'object') {
      for (var slot = 1; slot <= SLOT_COUNT; slot++) {
        var info = raw.slots[slot] || raw.slots[String(slot)];
        if (!info || typeof info !== 'object') continue;
        meta.slots[slot] = {
          updatedAt: Number(info.updatedAt) || 0,
          thumb: typeof info.thumb === 'string' ? info.thumb : '',
          size: Number(info.size) || 0
        };
      }
    }
    if (meta.lastSlot && !meta.slots[meta.lastSlot]) meta.lastSlot = 0;
    return meta;
  }

  function ensureSaveMeta() {
    if (!state.saveMeta) state.saveMeta = normalizeSaveMeta(null, state.gameKey);
    return state.saveMeta;
  }

  function updateMenuUI() {
    var ready = state.romReady;
    // The old "Load game" entry is no longer in the main menu, so its hint
    // element may be missing; everything below still has to run.
    if (els.menuGameHint) els.menuGameHint.textContent = ready ? T('menu.current', { name: baseName() }) : T('menu.games.hint');
    var meta = state.saveMeta;
    var lastSlot = meta ? normalizeSlot(meta.lastSlot) : 0;
    if (!ready) {
      els.menuSaveHint.textContent = T('menu.saves.hint');
    } else if (lastSlot) {
      var info = meta.slots && meta.slots[lastSlot];
      els.menuSaveHint.textContent = T('menu.saves.recent', { slot: lastSlot, time: formatStamp(info && info.updatedAt) });
    } else {
      els.menuSaveHint.textContent = T('menu.saves.empty');
    }
    var enabledCount = 0;
    state.cheats.forEach(function (c) { if (c.enabled) enabledCount++; });
    if (!ready) els.menuCheatHint.textContent = T('view.cheats.subtitle');
    else if (state.cheats.length) els.menuCheatHint.textContent = T('menu.cheats.enabled', { enabled: enabledCount, total: state.cheats.length });
    else els.menuCheatHint.textContent = T('menu.cheats.empty');
    els.menuOrientationValue.textContent = orientLabel(state.settings.orientation);
    var paused = ready && !state.running;
    els.menuPauseText.textContent = paused ? T('menu.pause.resume') : T('menu.pause.title');
    els.menuPauseIcon.setAttribute('href', paused ? '#i-play' : '#i-pause');
    els.menuPauseHint.textContent = !ready ? T('menu.pause.needRom') : paused ? T('menu.pause.resumeHint') : T('menu.pause.hint');
  }

  var CHEAT_TABS = ['cheats', 'memory'];

  // Two tabs inside the cheats view: "金手指" (code list) and "内存" (search,
  // modify, lock). Both panels stay in the DOM; only one is visible.
  function applyCheatTab() {
    var tab = CHEAT_TABS.indexOf(state.cheatTab) === -1 ? 'cheats' : state.cheatTab;
    var buttons = els.drawerBody.querySelectorAll('.cheat-tab[data-cheat-tab]');
    Array.prototype.forEach.call(buttons, function (btn) {
      var active = btn.getAttribute('data-cheat-tab') === tab;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-selected', active ? 'true' : 'false');
      btn.tabIndex = active ? 0 : -1;
    });
    var panels = els.drawerBody.querySelectorAll('.cheat-tab-panel[data-cheat-panel]');
    Array.prototype.forEach.call(panels, function (panel) {
      panel.hidden = panel.getAttribute('data-cheat-panel') !== tab;
    });
    if (tab === 'memory') {
      renderMemSearch();
      renderMemWatch();
    }
  }

  function setCheatTab(tab) {
    if (CHEAT_TABS.indexOf(tab) === -1 || state.cheatTab === tab) return;
    state.cheatTab = tab;
    applyCheatTab();
  }
  function refreshMenuView(view) {
    if (view === 'main') updateMenuUI();
    else if (view === 'games') updateRomUI();
    else if (view === 'saves') renderSaveSlots();
    else if (view === 'cheats') {
      renderCheats();
      applyCheatTab();
      renderMemSearch();
      renderMemWatch();
    }
    else if (view === 'skin') refreshSkinUI();
    else if (view === 'system') refreshSettingsUI();
  }

  function activateMenuView(view) {
    if (!MENU_VIEWS[view]) view = 'main';
    state.menuView = view;
    var meta = MENU_VIEWS[view];
    els.drawerTitle.textContent = viewTitle(view);
    els.drawerSubtitle.textContent = viewSubtitle(view);
    els.drawerTitleIcon.setAttribute('href', meta.icon);
    els.drawerBack.hidden = view === 'main';
    var views = els.drawerBody.querySelectorAll('.menu-view');
    Array.prototype.forEach.call(views, function (node) {
      var active = node.getAttribute('data-view') === view;
      node.hidden = !active;
      node.classList.toggle('is-active', active);
    });
    els.drawerBody.scrollTop = 0;
    refreshMenuView(view);
  }

  function showMenuView(view, resetStack) {
    if (!MENU_VIEWS[view]) view = 'main';
    if (resetStack) {
      state.menuStack = [];
    } else if (state.menuView && view !== state.menuView) {
      state.menuStack.push(state.menuView);
    }
    activateMenuView(view);
  }

  function goBackMenu() {
    var prev = state.menuStack.pop() || 'main';
    activateMenuView(prev);
  }

  function openDrawer(view) {
    if (typeof view !== 'string' || !MENU_VIEWS[view]) view = 'main';
    closeVolume();
    cancelCapture();
    if (!state.drawerOpen) state.lastFocus = document.activeElement;
    state.drawerOpen = true;
    els.app.classList.add('drawer-open');
    els.drawer.classList.add('is-open');
    els.drawer.setAttribute('aria-hidden', 'false');
    showMenuView(view, true);
    if (els.drawerPanel.tabIndex < 0) els.drawerPanel.tabIndex = -1;
    try { els.drawerPanel.focus({ preventScroll: true }); } catch (error) { els.drawerPanel.focus(); }
    updateRomUI();
    updateMenuUI();
  }

  function closeDrawer(skipFocus) {
    if (!state.drawerOpen) return;
    cancelCapture();
    state.drawerOpen = false;
    els.app.classList.remove('drawer-open');
    els.drawer.classList.remove('is-open');
    els.drawer.setAttribute('aria-hidden', 'true');
    if (!skipFocus && state.lastFocus && state.lastFocus.focus) {
      try { state.lastFocus.focus({ preventScroll: true }); } catch (error) { /* ignore */ }
    }
  }

  function setOrientationSetting(value) {
    if (ORIENT_CYCLE.indexOf(value) === -1 || value === state.settings.orientation) return;
    if (state.editing) exitEditMode();
    state.settings.orientation = value;
    persist();
    refreshOrientation();
    updateMenuUI();
    toast(T('toast.orientation', { name: orientLabel(value) }));
  }

  function cycleOrientation() {
    var idx = ORIENT_CYCLE.indexOf(state.settings.orientation);
    if (idx < 0) idx = 0;
    setOrientationSetting(ORIENT_CYCLE[(idx + 1) % ORIENT_CYCLE.length]);
  }

  /* ------------------------------------------------ IndexedDB save storage */

  var DB_NAME = 'freegba';
  // FreeGBA: v2 adds the 'roms' (uploaded ROM buffers) and 'covers' stores.
  var DB_VERSION = 3;
  var saveStore = { db: null, opening: null, failed: false, memOnly: false, memMeta: {}, memStates: {} };

  function openSaveDb() {
    if (saveStore.db) return Promise.resolve(saveStore.db);
    if (saveStore.failed) return Promise.reject(new Error(T('save.err.idbUnavailable')));
    if (saveStore.opening) return saveStore.opening;
    saveStore.opening = new Promise(function (resolve, reject) {
      var idb = null;
      try { idb = window.indexedDB; } catch (error) { idb = null; }
      if (!idb) { saveStore.failed = true; saveStore.memOnly = true; saveStore.opening = null; reject(new Error(T('save.err.idbUnavailable'))); return; }
      var req;
      try { req = idb.open(DB_NAME, DB_VERSION); } catch (error) { saveStore.failed = true; saveStore.memOnly = true; saveStore.opening = null; reject(error); return; }
      req.onupgradeneeded = function () {
        var db = req.result;
        if (!db.objectStoreNames.contains('saveStates')) {
          var states = db.createObjectStore('saveStates', { keyPath: 'key' });
          states.createIndex('gameKey', 'gameKey', { unique: false });
        }
        if (!db.objectStoreNames.contains('slotMeta')) {
          db.createObjectStore('slotMeta', { keyPath: 'gameKey' });
        }
        // FreeGBA: uploaded ROM buffers + custom covers for the launcher.
        if (!db.objectStoreNames.contains('roms')) {
          db.createObjectStore('roms', { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains('covers')) {
          db.createObjectStore('covers', { keyPath: 'id' });
        }
        // FreeGBA: custom card names (rename) for the launcher.
        if (!db.objectStoreNames.contains('names')) {
          db.createObjectStore('names', { keyPath: 'id' });
        }
      };
      req.onsuccess = function () {
        saveStore.db = req.result;
        saveStore.opening = null;
        saveStore.db.onversionchange = function () {
          try { saveStore.db.close(); } catch (error) { /* ignore */ }
          saveStore.db = null;
        };
        resolve(saveStore.db);
      };
      req.onerror = function () {
        saveStore.failed = true;
        saveStore.memOnly = true;
        saveStore.opening = null;
        reject(req.error || new Error(T('save.err.idbOpen')));
      };
    });
    return saveStore.opening;
  }

  function markStoreMemOnly(error) {
    if (!saveStore.memOnly) console.warn('[FreeGBA] save database unavailable, keeping saves in memory', error);
    saveStore.memOnly = true;
  }

  function idbOp(storeName, mode, work) {
    return openSaveDb().then(function (db) {
      return new Promise(function (resolve, reject) {
        var tx, req;
        try {
          tx = db.transaction(storeName, mode);
          req = work(tx.objectStore(storeName));
        } catch (error) { reject(error); return; }
        tx.oncomplete = function () { resolve(req ? req.result : undefined); };
        tx.onerror = function () { reject(tx.error || new Error(T('save.err.idbWrite'))); };
        tx.onabort = function () { reject(tx.error || new Error(T('save.err.idbAbort'))); };
      });
    });
  }

  function saveRecordKey(gameKey, slot) { return gameKey + ':' + slot; }

  function storeReadMeta(gameKey) {
    if (!gameKey) return Promise.resolve(null);
    if (saveStore.memOnly) return Promise.resolve(saveStore.memMeta[gameKey] || null);
    return idbOp('slotMeta', 'readonly', function (s) { return s.get(gameKey); }).then(function (rec) {
      return rec || null;
    }).catch(function (error) {
      markStoreMemOnly(error);
      return saveStore.memMeta[gameKey] || null;
    });
  }

  function storeWriteMeta(meta) {
    if (!meta || !meta.gameKey) return Promise.resolve();
    var copy = JSON.parse(JSON.stringify(meta));
    saveStore.memMeta[meta.gameKey] = copy;
    if (saveStore.memOnly) return Promise.resolve();
    return idbOp('slotMeta', 'readwrite', function (s) { return s.put(copy); }).catch(markStoreMemOnly);
  }

  function storePutState(record) {
    if (saveStore.memOnly) {
      saveStore.memStates[record.key] = record;
      return Promise.resolve();
    }
    return idbOp('saveStates', 'readwrite', function (s) { return s.put(record); }).catch(function (error) {
      markStoreMemOnly(error);
      saveStore.memStates[record.key] = record;
    });
  }

  function storeGetState(gameKey, slot) {
    var key = saveRecordKey(gameKey, slot);
    if (saveStore.memOnly) return Promise.resolve(saveStore.memStates[key] || null);
    return idbOp('saveStates', 'readonly', function (s) { return s.get(key); }).then(function (rec) {
      return rec || null;
    }).catch(function (error) {
      markStoreMemOnly(error);
      return saveStore.memStates[key] || null;
    });
  }

  function storeDeleteState(gameKey, slot) {
    var key = saveRecordKey(gameKey, slot);
    delete saveStore.memStates[key];
    if (saveStore.memOnly) return Promise.resolve();
    return idbOp('saveStates', 'readwrite', function (s) { return s.delete(key); }).catch(markStoreMemOnly);
  }

  /* ------------------------------------------- game identity & serializing */

  var CRC32_TABLE = null;

  function crc32(bytes) {
    if (!CRC32_TABLE) {
      CRC32_TABLE = new Uint32Array(256);
      for (var n = 0; n < 256; n++) {
        var c = n;
        for (var k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
        CRC32_TABLE[n] = c >>> 0;
      }
    }
    var crc = 0xFFFFFFFF;
    for (var i = 0; i < bytes.length; i++) crc = CRC32_TABLE[(crc ^ bytes[i]) & 0xFF] ^ (crc >>> 8);
    return (crc ^ 0xFFFFFFFF) >>> 0;
  }

  // Same ROM → same key; different ROMs never share slots, cheats or metadata.
  function computeGameKey(buffer) {
    var bytes = new Uint8Array(buffer);
    var code = '';
    for (var i = 0xAC; i < 0xB2 && i < bytes.length; i++) {
      var ch = bytes[i];
      if ((ch >= 48 && ch <= 57) || (ch >= 65 && ch <= 90) || (ch >= 97 && ch <= 122)) code += String.fromCharCode(ch);
    }
    return (code || 'GBA') + '-' + crc32(bytes).toString(16) + '-' + bytes.length.toString(16);
  }

  function bytesToBase64(u8) {
    var chunk = 0x8000;
    var parts = [];
    for (var i = 0; i < u8.length; i += chunk) {
      parts.push(String.fromCharCode.apply(null, u8.subarray(i, Math.min(u8.length, i + chunk))));
    }
    return btoa(parts.join(''));
  }

  function base64ToBytes(b64) {
    var bin = atob(b64 || '');
    var out = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  function viewToBase64(view) {
    return bytesToBase64(new Uint8Array(view.buffer, view.byteOffset || 0, view.byteLength));
  }

  function clonePlain(source) {
    var out = {};
    if (!source) return out;
    Object.keys(source).forEach(function (key) {
      var value = source[key];
      if (value === null || typeof value !== 'object') out[key] = value;
    });
    return out;
  }

  // The audio unit's own state is not covered by the core's freeze(); keep the
  // chip registers and FIFO contents so music and effects continue correctly.
  var AUDIO_STATE_SKIP = {
    context: 1, jsAudio: 1, buffers: 1, cpu: 1, core: 1,
    sampleRate: 1, sampleInterval: 1, resampleRatio: 1, cpuFrequency: 1,
    masterEnable: 1, masterVolume: 1, backup: 1, totalSamples: 1, outputPointer: 1,
    fifoA: 1, fifoB: 1, waveData: 1, squareChannels: 1, channel4: 1
  };

  function captureAudioState() {
    var gba = state.gba;
    var audio = gba && gba.audio;
    if (!audio) return null;
    var snap = { fields: {}, square: [], channel4: null, fifoA: [], fifoB: [], waveData: '', samplePointer: 0 };
    Object.keys(audio).forEach(function (key) {
      if (AUDIO_STATE_SKIP[key]) return;
      var value = audio[key];
      if (value === null || typeof value !== 'object') snap.fields[key] = value;
    });
    (audio.squareChannels || []).forEach(function (channel) { snap.square.push(clonePlain(channel)); });
    snap.channel4 = clonePlain(audio.channel4);
    if (audio.fifoA && audio.fifoA.length) snap.fifoA = audio.fifoA.slice(0, audio.FIFO_MAX || 0x200);
    if (audio.fifoB && audio.fifoB.length) snap.fifoB = audio.fifoB.slice(0, audio.FIFO_MAX || 0x200);
    snap.waveData = audio.waveData ? bytesToBase64(audio.waveData) : '';
    snap.samplePointer = audio.samplePointer || 0;
    return snap;
  }

  function restoreAudioState(snap) {
    var gba = state.gba;
    var audio = gba && gba.audio;
    if (!audio || !snap) return;
    if (snap.fields) {
      Object.keys(snap.fields).forEach(function (key) {
        if (!AUDIO_STATE_SKIP[key]) audio[key] = snap.fields[key];
      });
    }
    (audio.squareChannels || []).forEach(function (channel, i) {
      var saved = snap.square && snap.square[i];
      if (!saved) return;
      Object.keys(saved).forEach(function (key) { channel[key] = saved[key]; });
    });
    if (audio.channel4 && snap.channel4) {
      Object.keys(snap.channel4).forEach(function (key) { audio.channel4[key] = snap.channel4[key]; });
    }
    audio.fifoA = snap.fifoA ? snap.fifoA.slice() : [];
    audio.fifoB = snap.fifoB ? snap.fifoB.slice() : [];
    if (audio.waveData) {
      var wave = base64ToBytes(snap.waveData);
      audio.waveData.fill(0);
      audio.waveData.set(wave.subarray(0, audio.waveData.length));
    }
    var max = audio.maxSamples || 16384;
    var ptr = Number(snap.samplePointer) || 0;
    audio.samplePointer = ((ptr % max) + max) % max;
    if (audio.buffers) {
      audio.buffers[0].fill(0);
      audio.buffers[1].fill(0);
    }
  }

  function captureSaveState() {
    var gba = state.gba;
    if (!gba || !state.romReady) return null;
    var mmu = gba.mmu, io = gba.io, irq = gba.irq, video = gba.video, rp = video.renderPath;
    var videoFields = video.freeze();
    delete videoFields.renderPath;
    var palette = new Uint16Array(512);
    for (var i = 0; i < 256; i++) {
      palette[i] = rp.palette.colors[0][i] & 0xFFFF;
      palette[256 + i] = rp.palette.colors[1][i] & 0xFFFF;
    }
    return {
      v: 1,
      cpu: gba.cpu.freeze(),
      ram: bytesToBase64(new Uint8Array(mmu.memory[mmu.REGION_WORKING_RAM].buffer)),
      iram: bytesToBase64(new Uint8Array(mmu.memory[mmu.REGION_WORKING_IRAM].buffer)),
      io: viewToBase64(io.registers),
      irq: C.clone(irq.freeze()),
      video: videoFields,
      palette: bytesToBase64(new Uint8Array(palette.buffer)),
      vram: viewToBase64(rp.vram.buffer),
      oam: viewToBase64(rp.oam.buffer),
      audio: captureAudioState()
    };
  }

  function restoreSaveState(snap) {
    var gba = state.gba;
    if (!gba || !snap || snap.v !== 1) throw new Error(T('save.err.format'));
    var mmu = gba.mmu, io = gba.io, irq = gba.irq, video = gba.video, rp = video.renderPath;

    // 0. Validate every buffer before touching live state, so a corrupt or
    //    foreign snapshot is rejected without half-applying it.
    if (!snap.cpu || typeof snap.ram !== 'string' || typeof snap.iram !== 'string' || typeof snap.io !== 'string') {
      throw new Error(T('save.err.format'));
    }
    var ram = base64ToBytes(snap.ram);
    var iram = base64ToBytes(snap.iram);
    var regs = new Uint16Array(base64ToBytes(snap.io).buffer);
    // EWRAM/IRAM are MemoryView objects (not typed arrays): their size lives
    // on `.buffer.byteLength`, while `.length`/`.byteLength` are undefined.
    if (ram.length !== mmu.memory[mmu.REGION_WORKING_RAM].buffer.byteLength ||
        iram.length !== mmu.memory[mmu.REGION_WORKING_IRAM].buffer.byteLength) {
      throw new Error(T('save.err.ramSize'));
    }
    if (regs.length !== io.registers.length) throw new Error(T('save.err.regSize'));

    // 1. CPU registers and cycle counter.
    gba.cpu.defrost(snap.cpu);

    // 2. Main memories.
    new Uint8Array(mmu.memory[mmu.REGION_WORKING_RAM].buffer).set(ram);
    new Uint8Array(mmu.memory[mmu.REGION_WORKING_IRAM].buffer).set(iram);

    // 3. Interrupt / DMA / timer bookkeeping (deep-copied, never aliased).
    var irqSnap = snap.irq || {};
    irq.enable = irqSnap.enable;
    irq.enabledIRQs = irqSnap.enabledIRQs;
    irq.interruptFlags = irqSnap.interruptFlags;
    irq.dma = C.clone(irqSnap.dma || irq.dma);
    // FreeGBA: copy timer/DMA objects IN PLACE. io._timers caches the
    // irq.timers array (TMxCNT_LO fast path in io.js); replacing
    // irq.timers with a clone left io reading stale timer objects
    // forever after a load - games busy-waiting on a timer counter
    // then hung / never saw input. Mutating the existing objects and
    // re-pointing the cache keeps both views identical.
    var timersSnap = irqSnap.timers || irq.timers;
    if (!irq.timers) irq.timers = [];
    for (var ti = 0; ti < 4; ti++) {
      var srcTimer = timersSnap[ti] || {};
      var dstTimer = irq.timers[ti];
      if (!dstTimer) { dstTimer = {}; irq.timers[ti] = dstTimer; }
      Object.keys(srcTimer).forEach(function (k) { dstTimer[k] = srcTimer[k]; });
    }
    irq.timers.length = 4;
    if (io) io._timers = irq.timers;
    var dmaSnap = irqSnap.dma || irq.dma;
    if (Array.isArray(irq.dma) && Array.isArray(dmaSnap)) {
      for (var di = 0; di < irq.dma.length; di++) {
        var srcDma = dmaSnap[di] || {};
        var dstDma = irq.dma[di];
        if (dstDma && typeof dstDma === "object") {
          Object.keys(srcDma).forEach(function (k) { dstDma[k] = srcDma[k]; });
        } else {
          irq.dma[di] = C.clone(srcDma);
        }
      }
    } else {
      irq.dma = C.clone(dmaSnap);
    }
    irq.nextEvent = irqSnap.nextEvent;
    irq.springIRQ = irqSnap.springIRQ;
    irq.timersEnabled = 0;
    for (var t = 0; t < irq.timers.length; t++) {
      if (irq.timers[t].enable) irq.timersEnabled++;
    }

    // 4. I/O registers, then rebuild the software renderer from its registers.
    io.registers.set(regs);
    var palette = new Uint16Array(base64ToBytes(snap.palette).buffer);
    if (palette.length === 512) rp.palette.overwrite(palette);
    var vram = new Uint16Array(base64ToBytes(snap.vram).buffer);
    rp.vram.buffer.set(vram.subarray(0, Math.min(vram.length, rp.vram.buffer.length)));
    var oam = new Uint16Array(base64ToBytes(snap.oam).buffer);
    if (oam.length >= 512) rp.oam.overwrite(oam.subarray(0, 512));
    // Register replay order matters: DISPCNT first (it picks the background
    // mode), then BGxCNT/scroll/affine, windows, mosaic and blend controls.
    // DISPSTAT/VCOUNT are skipped (timing comes from the snapshot below).
    for (var off = 0x00; off <= io.BLDY; off += 2) {
      if (off === io.DISPSTAT || off === io.VCOUNT) continue;
      io.store16(off, io.registers[off >> 1]);
    }
    try { mmu.adjustTimings(io.registers[io.WAITCNT >> 1]); } catch (error) { /* timings are best-effort */ }

    // 5. Video timing.
    var vf = snap.video || {};
    Object.keys(vf).forEach(function (key) {
      if (key === 'renderPath') return;
      video[key] = vf[key];
    });
    rp.objwinActive = false;
    rp.scanline.stencil.fill(0);

    // 6. Keypad latch. The restored core keeps whatever currentDown it
    // had; reconcile it with what the player is actually holding now
    // (state.held survives a load), so a button held across the load
    // stays pressed and nothing stays stuck from before the save.
    gba.keypad.keyCnt = io.registers[io.KEYCNT >> 1] & 0xC3FF;
    gba.keypad.keyIrqLatched = false;
    if (gba.keypad && typeof gba.keypad.currentDown === "number") {
      var restoredDown = 0x03FF;
      C.GBA_BUTTONS.forEach(function (button) {
        if (state.held && state.held[button]) {
          var bn = padName(button);
          var bb = gba.keypad[bn];
          if (typeof bb === "number") restoredDown &= ~(1 << bb);
        }
      });
      gba.keypad.currentDown = restoredDown;
    }

    // 7. Sound chip state.
    restoreAudioState(snap.audio);
    resetAudioMixer();
  }

  /* --------------------------------------------------------- save states */

  var metaEpoch = 0;
  var slotBusy = false;

  function escapeHtml(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, function (ch) {
      return ch === '&' ? '&amp;' : ch === '<' ? '&lt;' : ch === '>' ? '&gt;' : ch === '"' ? '&quot;' : '&#39;';
    });
  }

  // 240x160 cover grabbed straight from the core's raw frame buffer, never
  // from the scaled on-screen canvas.
  function captureCover() {
    var gba = state.gba;
    var source = gba && gba.indirectCanvas;
    if (!source) return '';
    try {
      var canvas = document.createElement('canvas');
      canvas.width = 240;
      canvas.height = 160;
      var ctx = canvas.getContext('2d');
      if (!ctx) return '';
      ctx.imageSmoothingEnabled = false;
      ctx.drawImage(source, 0, 0, 240, 160);
      return canvas.toDataURL('image/png');
    } catch (error) {
      return '';
    }
  }

  function safeCover(thumb) {
    return typeof thumb === 'string' && /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(thumb) ? thumb : '';
  }

  // Paused loads keep the engine stopped, so the core will not draw a new
  // frame on its own. Repaint the saved 240x160 cover into the core's frame
  // canvas, otherwise the screen would still show the pre-load picture.
  function paintSavedCover(thumb) {
    return new Promise(function (resolve) {
      var src = safeCover(thumb);
      var gba = state.gba;
      if (!src || !gba || !gba.indirectCanvas) { resolve(false); return; }
      var img = new Image();
      img.onload = function () {
        try {
          var ctx = gba.indirectCanvas.getContext('2d');
          if (!ctx) { resolve(false); return; }
          ctx.imageSmoothingEnabled = false;
          ctx.drawImage(img, 0, 0, 240, 160);
          resolve(true);
        } catch (error) { resolve(false); }
      };
      img.onerror = function () { resolve(false); };
      img.src = src;
    });
  }

  function renderSaveSlots() {
    var list = els.saveSlots;
    if (!list) return;
    var ready = !!(state.romReady && state.gba && state.gameKey);
    var meta = ready ? ensureSaveMeta() : null;
    var lastSlot = meta ? normalizeSlot(meta.lastSlot) : 0;
    els.savesGameName.textContent = ready ? T('saves.gameName', { name: state.romName || baseName() }) : T('saves.gameNone');
    els.savesLastBadge.textContent = lastSlot
      ? T('saves.lastBadge', { slot: T('saves.lastSlot', { slot: pad2(lastSlot) }) })
      : T('saves.lastNone');
    var html = '';
    for (var slot = 1; slot <= SLOT_COUNT; slot++) {
      var info = meta && meta.slots[slot];
      var has = !!(info && info.updatedAt);
      var thumb = has ? safeCover(info.thumb) : '';
      var when = has
        ? formatStamp(info.updatedAt) + (info.size ? ' · ' + formatBytes(info.size) : '')
        : T('saves.noSaves');
      var slotText = pad2(slot);
      var thumbHtml = thumb
        ? '<img src="' + thumb + '" alt="' + escapeHtml(T('saves.thumbAlt', { slot: slotText })) + '" draggable="false">'
        : '<span class="slot-empty-mark">' + escapeHtml(T('saves.emptyMark')) + '</span>';
      html += '<div class="slot-row' + (has ? ' has-save' : ' is-empty') + (slot === lastSlot ? ' is-last' : '') + '" data-slot="' + slot + '">' +
        '<div class="slot-thumb">' + thumbHtml + '</div>' +
        '<div class="slot-info">' +
          '<div class="slot-title"><strong>' + escapeHtml(T('saves.slot', { slot: slotText })) + '</strong>' + (slot === lastSlot ? '<span class="slot-tag">' + escapeHtml(T('saves.recentTag')) + '</span>' : '') + '</div>' +
          '<div class="slot-when">' + escapeHtml(when) + '</div>' +
          '<div class="slot-actions">' +
            '<button class="btn btn-small btn-soft slot-save" type="button" data-slot-action="save" data-slot="' + slot + '"' + (ready ? '' : ' disabled') + ' aria-label="' + escapeHtml(T('saves.saveAria', { slot: slotText })) + '">' + escapeHtml(T('saves.btnSave')) + '</button>' +
            '<button class="btn btn-small btn-primary slot-load" type="button" data-slot-action="load" data-slot="' + slot + '"' + (ready && has ? '' : ' disabled') + ' aria-label="' + escapeHtml(T('saves.loadAria', { slot: slotText })) + '">' + escapeHtml(T('saves.btnLoad')) + '</button>' +
          '</div>' +
        '</div>' +
      '</div>';
    }
    list.innerHTML = html;
  }

  function estimateStateBytes(snap) {
    var total = 4096;
    if (!snap) return total;
    Object.keys(snap).forEach(function (key) {
      var value = snap[key];
      if (typeof value === 'string') total += Math.floor(value.length * 3 / 4);
    });
    return total;
  }

  function saveToSlot(slot, options) {
    options = options || {};
    slot = normalizeSlot(slot);
    if (!slot) return Promise.resolve(false);
    if (!state.romReady || !state.gba || !state.gameKey) {
      if (!options.silent) toast(T('toast.needRomSave'));
      return Promise.resolve(false);
    }
    if (slotBusy) return Promise.resolve(false);
    var snap = null;
    try { snap = captureSaveState(); } catch (error) { snap = null; }
    if (!snap) {
      if (!options.silent) toast(T('saves.saveFailState'));
      return Promise.resolve(false);
    }
    var gameKey = state.gameKey;
    var now = Date.now();
    var thumb = captureCover();
    var record = {
      key: saveRecordKey(gameKey, slot),
      gameKey: gameKey,
      slot: slot,
      updatedAt: now,
      thumb: thumb,
      size: estimateStateBytes(snap),
      romName: state.romName,
      state: snap
    };
    // Any metadata read that is still in flight must not overwrite this save.
    metaEpoch++;
    slotBusy = true;
    releaseAllKeys();
    ensureSaveMeta();
    return storePutState(record).then(function () {
      if (state.gameKey !== gameKey) return false;
      var live = ensureSaveMeta();
      live.gameKey = gameKey;
      live.slots[slot] = { updatedAt: now, thumb: thumb, size: record.size };
      live.lastSlot = slot;
      if (options.advanceQuick) live.nextSlot = (slot % SLOT_COUNT) + 1;
      state.saveMetaDirty = true;
      return storeWriteMeta(live).then(function () {
        state.saveMetaDirty = false;
        return true;
      });
    }).then(function (ok) {
      slotBusy = false;
      if (ok && state.gameKey === gameKey) {
        renderSaveSlots();
        updateMenuUI();
        if (!options.silent) toast(T('saves.saved', { slot: pad2(slot), time: formatStamp(now) }));
      }
      return !!ok;
    }, function (error) {
      slotBusy = false;
      state.saveMetaDirty = false;
      if (!options.silent) toast(T('saves.saveFail', { reason: (error && error.message) || T('saves.writeFail') }));
      return false;
    });
  }

  function quickSave() {
    if (!state.romReady || !state.gba || !state.gameKey) {
      toast(T('toast.needRomSave'));
      return Promise.resolve(false);
    }
    var meta = ensureSaveMeta();
    var slot = normalizeSlot(meta.nextSlot) || 1;
    return saveToSlot(slot, { advanceQuick: true });
  }

  function loadFromSlot(slot) {
    slot = normalizeSlot(slot);
    if (!slot) return Promise.resolve(false);
    if (!state.romReady || !state.gba || !state.gameKey) {
      toast(T('toast.needRomLoad'));
      return Promise.resolve(false);
    }
    if (slotBusy) return Promise.resolve(false);
    var gameKey = state.gameKey;
    var meta = ensureSaveMeta();
    var info = meta.slots[slot];
    if (!info) {
      toast(T('saves.emptySlot', { slot: pad2(slot) }));
      return Promise.resolve(false);
    }
    slotBusy = true;
    state.loadingSlot = true;
    return storeGetState(gameKey, slot).then(function (rec) {
      if (state.gameKey !== gameKey) return false;
      if (!rec || !rec.state) {
        toast(T('saves.lostData', { slot: pad2(slot) }));
        return false;
      }
      var wasRunning = state.running;
      // FreeGBA: loading from the save manager must leave the drawer
      // closed - an open drawer keeps its backdrop/panel over the screen
      // and swallows every virtual-key press until manually closed.
      if (state.drawerOpen) closeDrawer(true);
      stopEngine();
      cancelCapture();
      if (state.editing) exitEditMode();
      try {
        restoreSaveState(rec.state);
      } catch (error) {
        state.paused = true;
        updateRunUI();
        presentFrame();
        toast(T('saves.loadFail', { reason: (error && error.message) || T('saves.corrupt') }));
        return false;
      }
      state.pausedByVisibility = false;
      state.paused = !wasRunning;
      hideOverlay();
      updateRomUI();
      // FreeGBA: after restoring, reconcile app held state with the core
      // keypad bits before restarting, so the first press after a load
      // is never swallowed by a stale held flag.
      reconcileHeldKeys();
      if (wasRunning) startEngine(); else updateRunUI();
      presentFrame();
      updateMenuUI();
      var done = function () {
        toast(T('saves.loaded', { slot: pad2(slot), time: formatStamp(rec.updatedAt || info.updatedAt) }));
        return true;
      };
      // Loading while paused: show the saved picture at once, because the
      // core only repaints indirectCanvas when a new frame is emulated.
      if (wasRunning) return done();
      return paintSavedCover(rec.thumb).then(function (painted) {
        if (painted) presentFrame();
        return done();
      });
    }).catch(function (error) {
      toast(T('saves.loadFail', { reason: (error && error.message) || T('saves.unreadable') }));
      return false;
    }).then(function (result) {
      slotBusy = false;
      state.loadingSlot = false;
      // FreeGBA: a release that happened during the load must not stay
      // pending forever (flush only runs inside tick). Flush now and
      // re-assert anything still physically held.
      try { flushPendingReleases(); reconcileHeldKeys(); } catch (error) { /* ignore */ }
      updateRunUI();
      return result;
    });
  }

  function quickLoad() {
    if (!state.romReady || !state.gba || !state.gameKey) {
      toast(T('toast.needRomLoad'));
      return Promise.resolve(false);
    }
    var meta = ensureSaveMeta();
    var slot = normalizeSlot(meta.lastSlot);
    if (!slot) {
      toast(T('saves.noQuick'));
      return Promise.resolve(false);
    }
    return loadFromSlot(slot);
  }

  function loadGameExtras(gameKey) {
    var epoch = ++metaEpoch;
    return storeReadMeta(gameKey).then(function (raw) {
      if (state.gameKey !== gameKey || epoch !== metaEpoch) return;
      state.saveMeta = normalizeSaveMeta(raw, gameKey);
      renderSaveSlots();
      updateMenuUI();
    }, function () { /* keep the empty metadata */ });
  }

  function resetGameExtras() {
    metaEpoch++;
    slotBusy = false;
    state.gameKey = '';
    state.saveMeta = null;
    state.saveMetaDirty = false;
    state.loadingSlot = false;
    state.cheats = [];
    state.cheatWrites = 0;
    state.memWatch = [];
    state.memWrites = 0;
    state.memSearch = null;
    if (els.memSearchBtn) {
      showMemError('');
      renderMemSearch();
      renderMemWatch();
    }
  }

  /* -------------------------------------------------------------- cheats */

  var CHEAT_STORAGE_KEY = 'freegba.cheats.v1';
  var CHEAT_MAX_LINES = 1024;
  var CHEAT_SUMMARY_MAX = 5;
  var cheatDb = null;
  function cheatFormatError() { return T('cheat.formatError'); }

  function hexPad(value, digits) {
    var s = (value >>> 0).toString(16).toUpperCase();
    while (s.length < digits) s = '0' + s;
    return s;
  }

  function loadCheatDatabase() {
    if (cheatDb) return cheatDb;
    cheatDb = {};
    try {
      var raw = window.localStorage.getItem(CHEAT_STORAGE_KEY);
      var parsed = raw ? JSON.parse(raw) : null;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        Object.keys(parsed).forEach(function (key) {
          var list = parsed[key];
          if (!Array.isArray(list)) return;
          var clean = [];
          list.forEach(function (item) {
            if (!item || typeof item.code !== 'string') return;
            clean.push({
              id: String(item.id || ('c' + clean.length + Math.random().toString(36).slice(2, 7))),
              name: String(item.name || '').slice(0, 40),
              code: String(item.code),
              enabled: !!item.enabled
            });
          });
          if (clean.length) cheatDb[key] = clean;
        });
      }
    } catch (error) { cheatDb = {}; }
    return cheatDb;
  }

  function saveCheatDatabase() {
    try { window.localStorage.setItem(CHEAT_STORAGE_KEY, JSON.stringify(cheatDb || {})); } catch (error) { /* storage may be full or blocked */ }
  }

  function readCheats(gameKey) {
    if (!gameKey) return [];
    var list = loadCheatDatabase()[gameKey];
    if (!Array.isArray(list)) return [];
    return list.map(function (c) { return { id: c.id, name: c.name, code: c.code, enabled: !!c.enabled }; });
  }

  function persistCheats() {
    if (!state.gameKey) return;
    var db = loadCheatDatabase();
    if (state.cheats.length) {
      db[state.gameKey] = state.cheats.map(function (c) { return { id: c.id, name: c.name, code: c.code, enabled: !!c.enabled }; });
    } else {
      delete db[state.gameKey];
    }
    saveCheatDatabase();
  }

  function checkCheatRange(addr, bytes) {
    addr = addr >>> 0;
    bytes = bytes || 1;
    if (addr >= 0x02000000 && addr < 0x03000000) {
      if (addr + bytes <= 0x03000000) return '';
      return T('cheat.err.ewramEnd');
    }
    if (addr >= 0x03000000 && addr < 0x04000000) {
      if (addr < 0x03008000 && addr + bytes <= 0x03008000) return '';
      return T('cheat.err.iramRange');
    }
    if (addr >= 0x04000000 && addr < 0x05000000) return T('cheat.err.ioNoWrite');
    return T('cheat.err.otherNoWrite');
  }

  // Conditions may read any mapped GBA address (including I/O registers such
  // as KEYINPUT 04000130 used by button/joker codes); only writes are
  // restricted to EWRAM and IRAM.
  function checkCheatReadRange(addr, bytes) {
    addr = addr >>> 0;
    bytes = bytes || 1;
    if (addr + bytes <= 0x0E010000) return '';
    return T('cheat.err.readRange');
  }

  // One-address helper for callers that only need to check a single value.
  function checkCheatAddress(addr) {
    return checkCheatRange(addr, 1);
  }

  function cheatLineError(lineNo, message, priority) {
    return { error: T('cheat.err.line', { line: lineNo, message: message }), priority: priority || 2, line: lineNo };
  }

  function cheatSizeMask(size) {
    return size === 1 ? 0xFF : size === 2 ? 0xFFFF : 0xFFFFFFFF;
  }

  function swap16(value) {
    return ((value & 0xFF) << 8) | ((value >>> 8) & 0xFF);
  }

  function ror32(value, bits) {
    value = value >>> 0;
    return ((value >>> bits) | (value << (32 - bits))) >>> 0;
  }

  function reallyInRam(addr) {
    return addr >= 0x02000000 && addr < 0x03008000;
  }

  function parAddr(x) {
    x = x >>> 0;
    return ((x & 0xFFFFF) | ((x << 4) & 0x0F000000)) >>> 0;
  }

  // Range check for a run whose last written byte starts at endAddr.
  function cheatRangeErrorAt(addr, endAddr, size) {
    if (endAddr < addr) return checkCheatRange(addr, size);
    return checkCheatRange(addr, (endAddr - addr) + size);
  }

  function cheatRead(gba, size, addr) {
    if (size === 1) return gba.mmu.load8(addr) & 0xFF;
    if (size === 2) return gba.mmu.load16(addr) & 0xFFFF;
    return gba.mmu.load32(addr) >>> 0;
  }

  function cheatStore(gba, size, addr, value) {
    value = value >>> 0;
    if (size === 1) gba.mmu.store8(addr, value & 0xFF);
    else if (size === 2) gba.mmu.store16(addr, value & 0xFFFF);
    else gba.mmu.store32(addr, value);
  }

  /* ---- GameShark / Action Replay TEA-style decryption ---- */

  var GS_SEEDS = [0x09F4FBBD, 0x9681884A, 0x352027E9, 0xF3DEE5A7];
  var PAR_SEEDS = [0x7AA9648F, 0x7FAE6994, 0xC0EFAAD5, 0x42712C57];

  function decryptGameShark(op1, op2, seeds) {
    var a = op1 >>> 0;
    var b = op2 >>> 0;
    var sum = 0xC6EF3720;
    for (var i = 0; i < 32; i++) {
      b = (b - (((((a << 4) + seeds[2]) ^ (a + sum) ^ ((a >>> 5) + seeds[3])) >>> 0))) >>> 0;
      a = (a - (((((b << 4) + seeds[0]) ^ (b + sum) ^ ((b >>> 5) + seeds[1])) >>> 0))) >>> 0;
      sum = (sum - 0x9E3779B9) >>> 0;
    }
    return { op1: a >>> 0, op2: b >>> 0 };
  }

  /* ---- CodeBreaker encrypted codes (9 seed line) ---- */

  function cbRand(state) {
    var roll = (Math.imul(state.rng, 0x41C64E6D) + 0x3039) >>> 0;
    var roll2 = (Math.imul(roll, 0x41C64E6D) + 0x3039) >>> 0;
    var roll3 = (Math.imul(roll2, 0x41C64E6D) + 0x3039) >>> 0;
    var mix = (((roll << 14) & 0xC0000000) | ((roll2 >>> 1) & 0x3FFF8000) | ((roll3 >>> 16) & 0x7FFF)) >>> 0;
    state.rng = roll3;
    return mix;
  }

  function cbSwapIndex(state) {
    var roll = cbRand(state);
    var count = 0x30;
    var bit = 1;
    if (roll === count) roll = 0;
    if (roll < count) return roll;
    while (count < 0x10000000 && count < roll) {
      count = (count << 4) >>> 0;
      bit = (bit << 4) >>> 0;
    }
    while (count < 0x80000000 && count < roll) {
      count = (count << 1) >>> 0;
      bit = (bit << 1) >>> 0;
    }
    var mask = 0;
    for (var guard = 0; guard < 40; guard++) {
      mask = 0;
      if (roll >= count) roll -= count;
      if (roll >= (count >>> 1)) { roll -= count >>> 1; mask = (mask | ror32(bit, 1)) >>> 0; }
      if (roll >= (count >>> 2)) { roll -= count >>> 2; mask = (mask | ror32(bit, 2)) >>> 0; }
      if (roll >= (count >>> 3)) { roll -= count >>> 3; mask = (mask | ror32(bit, 3)) >>> 0; }
      if (!roll || !(bit >>> 4)) break;
      bit = bit >>> 4;
      count = count >>> 4;
    }
    mask = (mask & 0xE0000000) >>> 0;
    if (!mask || !(bit & 7)) return roll;
    if (mask & ror32(bit, 3)) roll += count >>> 3;
    if (mask & ror32(bit, 2)) roll += count >>> 2;
    if (mask & ror32(bit, 1)) roll += count >>> 1;
    return roll;
  }

  function cbReseed(state, op1, op2) {
    op1 = op1 >>> 0;
    op2 = op2 & 0xFFFF;
    state.rng = ((op2 & 0xFF) ^ 0x1111) >>> 0;
    state.table = [];
    for (var n = 0; n < 0x30; n++) state.table.push(n);
    for (var k = 0; k < 0x50; k++) {
      var x = cbSwapIndex(state);
      var y = cbSwapIndex(state);
      var tmp = state.table[x];
      state.table[x] = state.table[y];
      state.table[y] = tmp;
    }
    state.rng = 0x4EFAD1C3;
    for (var a = 0; a < ((op1 >>> 24) & 0xF); a++) state.rng = cbRand(state);
    state.seeds[2] = cbRand(state);
    state.seeds[3] = cbRand(state);
    state.rng = ((op2 >>> 8) ^ 0xF254) >>> 0;
    for (var b = 0; b < (op2 >>> 8); b++) state.rng = cbRand(state);
    state.seeds[0] = cbRand(state);
    state.seeds[1] = cbRand(state);
    state.master = op1;
  }

  function cbDecrypt(state, op1, op2) {
    op1 = op1 >>> 0;
    op2 = op2 & 0xFFFF;
    var buf = [op1 >>> 24, (op1 >>> 16) & 0xFF, (op1 >>> 8) & 0xFF, op1 & 0xFF, op2 >>> 8, op2 & 0xFF];
    for (var i = state.table.length - 1; i >= 0; i--) {
      var ox = i >> 3;
      var oy = state.table[i] >> 3;
      var bx = i & 7;
      var by = state.table[i] & 7;
      var x = (buf[ox] >>> bx) & 1;
      var y = (buf[oy] >>> by) & 1;
      var x2 = buf[ox] & ~(1 << bx);
      if (y) x2 |= 1 << bx;
      buf[ox] = x2 & 0xFF;
      var y2 = buf[oy] & ~(1 << by);
      if (x) y2 |= 1 << by;
      buf[oy] = y2 & 0xFF;
    }
    op1 = ((buf[0] << 24) | (buf[1] << 16) | (buf[2] << 8) | buf[3]) >>> 0;
    op2 = (buf[4] << 8) | buf[5];
    op1 = (op1 ^ state.seeds[0]) >>> 0;
    op2 = (op2 ^ state.seeds[1]) & 0xFFFF;

    buf = [op1 >>> 24, (op1 >>> 16) & 0xFF, (op1 >>> 8) & 0xFF, op1 & 0xFF, op2 >>> 8, op2 & 0xFF];
    var master = state.master >>> 0;
    for (var a = 0; a < 5; a++) buf[a] = (buf[a] ^ ((master >>> 8) & 0xFF) ^ buf[a + 1]) & 0xFF;
    buf[5] = (buf[5] ^ ((master >>> 8) & 0xFF)) & 0xFF;
    for (var b = 5; b > 0; b--) buf[b] = (buf[b] ^ (master & 0xFF) ^ buf[b - 1]) & 0xFF;
    buf[0] = (buf[0] ^ (master & 0xFF)) & 0xFF;
    op1 = ((buf[0] << 24) | (buf[1] << 16) | (buf[2] << 8) | buf[3]) >>> 0;
    op2 = (buf[4] << 8) | buf[5];
    op1 = (op1 ^ state.seeds[2]) >>> 0;
    op2 = (op2 ^ state.seeds[3]) & 0xFFFF;
    return { op1: op1, op2: op2 };
  }

  /* ---- Op tree + builder ---- */

  function CheatBuilder() {
    this.root = { nodes: [] };
    this.stack = [this.root];
    this.score = 0;
    this.opCount = 0;
  }

  CheatBuilder.prototype.addNode = function (node) {
    var top = this.stack[this.stack.length - 1];
    top.nodes.push(node);
    if (node.type !== 'noop') this.opCount++;
    while (this.stack.length > 1) {
      var gate = this.stack[this.stack.length - 1];
      if (gate.kind !== 'gate') break;
      gate.remaining--;
      if (gate.remaining > 0) break;
      this.stack.pop();
    }
    return node;
  };

  CheatBuilder.prototype.pushGate = function (node, count) {
    count = count | 0;
    if (count <= 0) return null;
    node.thenNodes = [];
    this.addNode(node);
    this.stack.push({ kind: 'gate', remaining: count, nodes: node.thenNodes });
    return node;
  };

  CheatBuilder.prototype.pushBlock = function (node) {
    node.thenNodes = [];
    node.elseNodes = null;
    this.addNode(node);
    this.stack.push({ kind: 'block', nodes: node.thenNodes, ifNode: node, inElse: false });
    return node;
  };

  CheatBuilder.prototype.elseBlock = function () {
    var top = this.stack[this.stack.length - 1];
    if (!top || top.kind !== 'block' || top.inElse) return false;
    top.ifNode.elseNodes = [];
    this.stack[this.stack.length - 1] = { kind: 'block', nodes: top.ifNode.elseNodes, ifNode: top.ifNode, inElse: true };
    return true;
  };

  CheatBuilder.prototype.endBlock = function () {
    var top = this.stack[this.stack.length - 1];
    if (!top || top.kind !== 'block') return false;
    this.stack.pop();
    return true;
  };

  function cheatWriteText(node) {
    var bits = node.size * 8;
    var addr = hexPad(node.addr >>> 0, 8);
    var value = hexPad((node.value >>> 0) & cheatSizeMask(node.size), bits / 4);
    if (node.type === 'assign') return T('cheat.desc.write', { bits: bits, addr: addr, value: value });
    if (node.type === 'or') return T('cheat.desc.or', { bits: bits, addr: addr, value: value });
    if (node.type === 'and') return T('cheat.desc.and', { bits: bits, addr: addr, value: value });
    if (node.type === 'add') return T('cheat.desc.add', { bits: bits, addr: addr, value: value });
    if (node.type === 'fill') {
      if (node.count === 1) return T('cheat.desc.write', { bits: bits, addr: addr, value: value });
      var stepText = '';
      if (node.valueStep) stepText = T('cheat.desc.valueStep', { step: hexPad(node.valueStep & cheatSizeMask(node.size), bits / 4) });
      if (node.addrStep !== node.size) stepText += T('cheat.desc.addrStep', { step: node.addrStep });
      return T('cheat.desc.fill', { bits: bits, count: node.count, addr: addr, value: value, extra: stepText });
    }
    if (node.type === 'list16') return T('cheat.desc.list16', { count: node.values.length, addr: addr });
    if (node.type === 'assignList') return T('cheat.desc.assignList', { bits: bits, count: node.addresses.length, first: hexPad(node.addresses[0] >>> 0, 8) });
    if (node.type === 'indirect') return T('cheat.desc.indirect', { bits: bits, ptr: hexPad(node.ptr >>> 0, 8), value: value });
    return '';
  }

  function cheatCondText(node) {
    if (node.type === 'ifButton') {
      var names = [];
      var bits = node.mask & 0x3FF;
      var order = ['A', 'B', 'SELECT', 'START', 'RIGHT', 'LEFT', 'UP', 'DOWN', 'R', 'L'];
      var values = [1, 2, 4, 8, 0x10, 0x20, 0x40, 0x80, 0x100, 0x200];
      for (var i = 0; i < order.length; i++) if (bits & values[i]) names.push(order[i]);
      var label = names.length ? names.join('+') : T('cheat.desc.noButtons');
      // CodeBreaker D00000X0: X=0 exact combo, X=1 not all of the listed buttons
      // held, X=2 at least one of the listed buttons held.
      if (node.mode === 1) return T('cheat.desc.notCombo', { label: label });
      if (node.mode === 2) return T('cheat.desc.anyButton', { label: label });
      return T('cheat.desc.onlyButton', { label: label });
    }
    var addr = hexPad(node.addr >>> 0, 8);
    var value = hexPad((node.value >>> 0) & cheatSizeMask(node.width), node.width * 2);
    var sym = { eq: '=', ne: '≠', slt: '<', sgt: '>', sle: '≤', sge: '≥', ult: '<', ugt: '>', ule: '≤', uge: '≥', and: '&' }[node.cond] || '?';
    if (node.cond === 'and') return T('cheat.desc.condAnd', { bits: node.width * 8, addr: addr, value: value });
    return T('cheat.desc.cond', { bits: node.width * 8, addr: addr, sym: sym, value: value });
  }

  function describeCheatOps(nodes) {
    var frags = [];
    for (var i = 0; i < nodes.length; i++) {
      var node = nodes[i];
      var text = '';
      if (node.type === 'if' || node.type === 'ifButton') {
        var thenText = describeCheatOps(node.thenNodes || []);
        var elseText = node.elseNodes ? describeCheatOps(node.elseNodes) : '';
        if (thenText && elseText) text = T('cheat.desc.ifElse', { cond: cheatCondText(node), then: thenText, else: elseText });
        else if (thenText) text = T('cheat.desc.ifThen', { cond: cheatCondText(node), then: thenText });
        else if (elseText) text = T('cheat.desc.ifElseOnly', { cond: cheatCondText(node), else: elseText });
      } else if (node.type !== 'disableIf') {
        text = cheatWriteText(node);
      }
      if (text) frags.push(text);
    }
    if (frags.length > CHEAT_SUMMARY_MAX) {
      return frags.slice(0, CHEAT_SUMMARY_MAX - 1).join(T('cheat.desc.sep')) + T('cheat.desc.more', { count: frags.length });
    }
    return frags.join(T('cheat.desc.sep'));
  }

  function finishCheatBuilder(builder, format, encrypted, emptyPriority) {
    var summary = describeCheatOps(builder.root.nodes);
    if (!builder.opCount || !summary) {
      return { ok: false, noopOnly: true, format: format, error: T('cheat.err.noopOnly'), priority: emptyPriority || 2 };
    }
    return {
      ok: true,
      format: format,
      encrypted: !!encrypted,
      ops: builder.root.nodes,
      summary: summary,
      score: builder.score
    };
  }

  /* ---- RAW "AAAAAAAA:VV" ---- */

  var RAW_CHEAT_LINE = /^(?:0x)?([0-9a-f]{1,8})\s*:\s*(?:0x)?([0-9a-f]+)$/i;

  function compileRawCheat(lines) {
    var builder = new CheatBuilder();
    for (var i = 0; i < lines.length; i++) {
      var m = RAW_CHEAT_LINE.exec(lines[i]);
      if (!m) return cheatLineError(i + 1, T('cheat.err.rawMixed') + cheatFormatError(), 2);
      var digits = m[2].length;
      if (digits !== 2 && digits !== 4 && digits !== 8) {
        return cheatLineError(i + 1, T('cheat.err.rawValue'), 4);
      }
      var size = digits / 2;
      var addr = parseInt(m[1], 16) >>> 0;
      var rangeError = checkCheatRange(addr, size);
      if (rangeError) return cheatLineError(i + 1, rangeError, 4);
      builder.addNode({ type: 'assign', addr: addr, size: size, value: parseInt(m[2], 16) & cheatSizeMask(size) });
      builder.score += 0x60;
    }
    return finishCheatBuilder(builder, 'RAW', false, 3);
  }

  /* ---- CodeBreaker ---- */

  function addCodeBreakerCond(builder, type, op1, op2, lineNo) {
    var addr = (op1 & 0x0FFFFFFE) >>> 0;
    var value = op2 & 0xFFFF;
    var cond;
    if (type === 0x7) cond = 'eq';
    else if (type === 0xA) cond = 'ne';
    // CodeBreaker's "greater/less than" compares the 16-bit memory value as
    // unsigned (same as VBA-M and mGBA's core).
    else if (type === 0xB) cond = 'ugt';
    else if (type === 0xC) cond = 'ult';
    else cond = 'and';
    var rangeError = checkCheatReadRange(addr, 2);
    if (rangeError) return cheatLineError(lineNo, rangeError, 4);
    builder.pushGate({ type: 'if', cond: cond, width: 2, addr: addr, value: value }, 1);
    builder.score += 0x60;
    return null;
  }

  function compileCodeBreaker(pairs, encrypted) {
    var builder = new CheatBuilder();
    for (var i = 0; i < pairs.length; i++) {
      var p = pairs[i];
      var op1 = p.op1 >>> 0;
      var op2 = p.op2 & 0xFFFF;
      var lineNo = p.lineNo || (i + 1);
      var type = (op1 >>> 28) & 0xF;
      var addr;
      var rangeError;
      if (type === 0x0 || type === 0x1) {
        // Game ID / hook: recognised, nothing to write to RAM.
        continue;
      }
      if (type === 0x9) {
        return cheatLineError(lineNo, T('cheat.err.cbSeedPlacement'), 2);
      }
      if (type === 0x2 || type === 0x6) {
        addr = (op1 & 0x0FFFFFFE) >>> 0;
        rangeError = checkCheatRange(addr, 2);
        if (rangeError) return cheatLineError(lineNo, rangeError, 4);
        builder.addNode({ type: type === 0x2 ? 'or' : 'and', addr: addr, size: 2, value: op2 });
        builder.score += p.op2Digits > 4 ? (p.op2 <= 0xFFFF ? 0x65 : 0x20) : 0x68;
        continue;
      }
      if (type === 0x3) {
        addr = (op1 & 0x0FFFFFFF) >>> 0;
        rangeError = checkCheatRange(addr, 1);
        if (rangeError) return cheatLineError(lineNo, rangeError, 4);
        builder.addNode({ type: 'assign', addr: addr, size: 1, value: op2 & 0xFF });
        builder.score += 0x60;
        continue;
      }
      if (type === 0x8) {
        addr = (op1 & 0x0FFFFFFE) >>> 0;
        rangeError = checkCheatRange(addr, 2);
        if (rangeError) return cheatLineError(lineNo, rangeError, 4);
        builder.addNode({ type: 'assign', addr: addr, size: 2, value: op2 });
        builder.score += 0x60;
        continue;
      }
      if (type === 0x7 || type === 0xA || type === 0xB || type === 0xC || type === 0xF) {
        var condError = addCodeBreakerCond(builder, type, op1, op2, lineNo);
        if (condError) return condError;
        continue;
      }
      if (type === 0xE) {
        addr = (op1 & 0x0FFFFFFE) >>> 0;
        rangeError = checkCheatRange(addr, 2);
        if (rangeError) return cheatLineError(lineNo, rangeError, 4);
        builder.addNode({ type: 'add', addr: addr, size: 2, value: op2 });
        builder.score += 0x68;
        continue;
      }
      if (type === 0xD) {
        if (((op1 & 0xFFFFFF0F) >>> 0) !== 0xD0000000 || ((op1 >>> 4) & 0xF) > 2) {
          return cheatLineError(lineNo, T('cheat.err.cbButtonFormat'), 2);
        }
        builder.pushGate({ type: 'ifButton', mode: (op1 >>> 4) & 0xF, mask: op2 & 0x3FF }, 1);
        builder.score += 0x60;
        continue;
      }
      if (type === 0x4) {
        addr = (op1 & 0x0FFFFFFE) >>> 0;
        var init = op2 & 0xFFFF;
        var next = pairs[i + 1];
        if (!next) return cheatLineError(lineNo, T('cheat.err.cbSlideShort'), 3);
        var count = next.op1 & 0xFFFF;
        var valueStep = (next.op1 >>> 16) & 0xFFFF;
        var addrStep = next.op2 >>> 0;
        i++;
        if (count !== 0) {
          rangeError = cheatRangeErrorAt(addr, addr + (count - 1) * addrStep, 2);
          if (rangeError) return cheatLineError(lineNo, rangeError, 4);
          builder.addNode({ type: 'fill', addr: addr, size: 2, value: init, count: count, valueStep: valueStep, addrStep: addrStep });
        }
        builder.score += count > 1 ? 0x65 : 0x45;
        continue;
      }
      if (type === 0x5) {
        addr = (op1 & 0x0FFFFFFE) >>> 0;
        var total = op2 & 0xFFFF;
        var paramCount = Math.ceil(total / 3);
        var available = pairs.length - i - 1;
        if (total > 0 && available < paramCount) {
          return cheatLineError(lineNo, T('cheat.err.cbWriteShort', { need: paramCount, have: available }), 3);
        }
        var values = [];
        for (var q = 0; q < paramCount; q++) {
          var pp = pairs[i + 1 + q];
          var halves = [pp.op1 >>> 16, pp.op1 & 0xFFFF, pp.op2 & 0xFFFF];
          for (var h = 0; h < 3 && values.length < total; h++) values.push(swap16(halves[h]));
        }
        i += paramCount;
        if (total > 0) {
          rangeError = checkCheatRange(addr, total * 2);
          if (rangeError) return cheatLineError(lineNo, rangeError, 4);
          builder.addNode({ type: 'list16', addr: addr, values: values });
        }
        builder.score += 0x65;
        continue;
      }
      return cheatLineError(lineNo, cheatFormatError(), 2);
    }
    return finishCheatBuilder(builder, 'CodeBreaker', encrypted, encrypted ? 1 : 3);
  }

  function compileEncryptedCodeBreaker(pairs) {
    var state = { rng: 0, master: 0, table: [], seeds: [0, 0, 0, 0] };
    cbReseed(state, pairs[0].op1, pairs[0].op2 & 0xFFFF);
    if (pairs.length < 2) {
      return { ok: false, error: T('cheat.err.cbSeedAlone'), priority: 2 };
    }
    var decrypted = [];
    for (var i = 1; i < pairs.length; i++) {
      var d = cbDecrypt(state, pairs[i].op1, pairs[i].op2 & 0xFFFF);
      decrypted.push({ op1: d.op1 >>> 0, op2: d.op2 & 0xFFFF, op2Digits: 4, lineNo: pairs[i].lineNo || (i + 1) });
    }
    var result = compileCodeBreaker(decrypted, true);
    if (result.ok) result.score += 0x500;
    return result;
  }

  /* ---- GameShark / Action Replay v1/v2 (raw opcodes) ---- */

  function compileGameShark(pairs, encrypted) {
    var builder = new CheatBuilder();
    for (var i = 0; i < pairs.length; i++) {
      var p = pairs[i];
      var op1 = p.op1 >>> 0;
      var op2 = p.op2 >>> 0;
      var lineNo = p.lineNo || (i + 1);
      var type = op1 >>> 28;
      var addr, rangeError, count, q, pp;
      if (op2 === 0x001DC0DE) continue;
      if (op1 === 0xDEADFACE) {
        return cheatLineError(lineNo, T('cheat.err.seedChange'), 5);
      }
      if (type === 0x0 || type === 0x1 || type === 0x2) {
        var size = 1 << type; // 0 -> 8-bit, 1 -> 16-bit, 2 -> 32-bit
        addr = (op1 & 0x0FFFFFFF) >>> 0;
        if (size > 1) addr = (addr & ~(size - 1)) >>> 0;
        rangeError = checkCheatRange(addr, size);
        if (rangeError) return cheatLineError(lineNo, rangeError, 4);
        builder.addNode({ type: 'assign', addr: addr, size: size, value: op2 & cheatSizeMask(size) });
        builder.score += 0x30 + (reallyInRam(addr) ? 0x20 : 0x10);
        if (type === 0x2 && p.op2Digits <= 4) builder.score -= 0x20;
        // An 8/16-bit write whose operand spills into higher bits is more
        // likely a PAR fill code misread as raw GameShark; prefer PAR.
        if (type === 0x0 && (op2 & 0xFFFFFF00)) builder.score -= 0x18;
        if (type === 0x1 && (op2 & 0xFFFF0000)) builder.score -= 0x18;
        continue;
      }
      if (type === 0x3) {
        count = op1 & 0xFFFF;
        if (!count) return cheatLineError(lineNo, T('cheat.err.gsListZero'), 4);
        // The original GSA also writes the value to the "address" = value
        // (hardware bug); keep that only when the value happens to be RAM,
        // otherwise the write is ignored just like BIOS/ROM writes would be.
        var addresses = [];
        if (!checkCheatRange(op2 >>> 0, 4)) addresses.push(op2 >>> 0);
        var need = count - 1;
        var qi = i + 1;
        while (need > 0) {
          pp = pairs[qi];
          if (!pp) {
            // With no parameter lines at all the line is almost certainly not a
            // GameShark list code (e.g. a CodeBreaker write to a low address).
            var supplied = qi - (i + 1);
            return cheatLineError(lineNo, T('cheat.err.gsListShort', { need: need }), supplied > 0 ? 4 : 1);
          }
          addresses.push(pp.op1 >>> 0);
          need--;
          if (need > 0) { addresses.push(pp.op2 >>> 0); need--; }
          qi++;
        }
        i = qi - 1;
        if (!addresses.length) {
          // Neither the value-as-address slot nor any listed address is RAM.
          return cheatLineError(lineNo, T('cheat.err.gsListNoRam'), 4);
        }
        for (q = 0; q < addresses.length; q++) {
          rangeError = checkCheatRange(addresses[q], 4);
          if (rangeError) return cheatLineError(lineNo, rangeError, 4);
        }
        builder.addNode({ type: 'assignList', addr: addresses[0], addresses: addresses, size: 4, value: op2 >>> 0 });
        builder.score += 0x45;
        continue;
      }
      if (type === 0x6) {
        // 6AAAAAAA with AAAAAAA < 01000000 is a ROM patch; otherwise the same
        // line is read as a CodeBreaker 16-bit AND, so only report the patch
        // as unsupported for that shape.
        if ((op1 & 0x0F000000) === 0) {
          return cheatLineError(lineNo, T('cheat.err.gsRomPatch'), 5);
        }
        return cheatLineError(lineNo, T('cheat.err.gsType6'), 1);
      }
      if (type === 0x8) {
        // Real GS button codes are 8A1AAAAA / 8A2AAAAA (and 80F00000 slow
        // motion); other 8xxxxxxx lines are usually CodeBreaker 16-bit writes.
        var gsHi = (op1 >>> 20) & 0xFF;
        if (gsHi === 0xA1 || gsHi === 0xA2 || gsHi === 0x0F) {
          return cheatLineError(lineNo, T('cheat.err.gsDeviceKey'), 5);
        }
        return cheatLineError(lineNo, T('cheat.err.gsType8'), 1);
      }
      if (type === 0xD) {
        var cmp = (op2 >>> 20) & 0xFFF;
        if (cmp > 3) return cheatLineError(lineNo, T('cheat.err.gsCondType'), 2);
        addr = ((op1 & 0x0FFFFFFF) & ~1) >>> 0;
        rangeError = checkCheatReadRange(addr, 2);
        if (rangeError) return cheatLineError(lineNo, rangeError, 4);
        // 0 = equal, 1 = not equal, 2 = below-or-equal, 3 = above-or-equal (unsigned).
        builder.pushGate({ type: 'if', cond: ['eq', 'ne', 'ule', 'uge'][cmp], width: 2, addr: addr, value: op2 & 0xFFFF }, 1);
        builder.score += 0x55;
        continue;
      }
      if (type === 0xE) {
        count = (op1 >>> 16) & 0xFF;
        addr = ((op2 & 0x0FFFFFFF) & ~1) >>> 0;
        rangeError = checkCheatReadRange(addr, 2);
        if (rangeError) return cheatLineError(lineNo, rangeError, 4);
        builder.pushGate({ type: 'if', cond: 'eq', width: 2, addr: addr, value: op1 & 0xFFFF }, count);
        builder.score += 0x50;
        continue;
      }
      if (type === 0xF) {
        // Enable/hook code: nothing to do.
        continue;
      }
      return cheatLineError(lineNo, T('cheat.err.gsType', { type: type.toString(16).toUpperCase() }), 2);
    }
    return finishCheatBuilder(builder, 'GameShark / Action Replay v1/v2', encrypted, encrypted ? 1 : 3);
  }

  /* ---- Pro Action Replay v3 ---- */

  function parAddCond(builder, op1, op2, lineNo) {
    var action = (op1 & 0xC0000000) >>> 0;
    var condCode = (op1 & 0x38000000) >>> 27;
    var widthCode = (op1 & 0x06000000) >>> 25;
    var width = widthCode === 3 ? 1 : (1 << widthCode);
    var fake = widthCode === 3;
    if ((op1 & 0x01000000) !== 0 || condCode === 0) return cheatLineError(lineNo, T('cheat.err.parCond'), 2);
    var addr = parAddr(op1);
    var rangeError = checkCheatReadRange(addr, width);
    if (rangeError) return cheatLineError(lineNo, rangeError, 4);
    var cond = ['', 'eq', 'ne', 'slt', 'sgt', 'ult', 'ugt', 'and'][condCode];
    var value = fake ? 0 : (op2 & cheatSizeMask(width));
    var node = { type: 'if', cond: cond, width: width, addr: addr, value: value, never: fake };
    if (action === 0x00000000) {
      builder.pushGate(node, 1);
    } else if (action === 0x40000000) {
      builder.pushGate(node, 2);
    } else if (action === 0x80000000) {
      builder.pushBlock(node);
    } else {
      builder.addNode({ type: 'disableIf', cond: cond, width: width, addr: addr, value: value, never: fake });
    }
    builder.score += 0x35 + (reallyInRam(addr) ? 0x20 : 0x10);
    if (!fake && (op2 & ~cheatSizeMask(width)) !== 0) builder.score -= 0x30;
    return null;
  }

  function parSpecial(builder, pairs, i) {
    var p = pairs[i];
    var op2 = p.op2 >>> 0;
    var lineNo = p.lineNo || (i + 1);
    var top = op2 >>> 24;
    var next, value, step, count, addrStep, addr, rangeError, lo, width;
    if (op2 === 0) return { end: true };
    if (op2 === 0x40000000) {
      builder.endBlock();
      return {};
    }
    if (op2 === 0x60000000) {
      if (!builder.elseBlock()) return cheatLineError(lineNo, T('cheat.err.parElse'), 3);
      return {};
    }
    if (top === 0x08) return {}; // AR slowdown: no effect in an emulator
    if (top === 0x10 || top === 0x12 || top === 0x14) {
      return cheatLineError(lineNo, T('cheat.err.parDeviceKey'), 5);
    }
    if (top === 0x18 || top === 0x1A || top === 0x1C || top === 0x1E) {
      return cheatLineError(lineNo, T('cheat.err.parRomPatch'), 5);
    }
    if (top === 0xC4) return {}; // hook / enable code
    if (top === 0xC6 || top === 0xC7) {
      return cheatLineError(lineNo, T('cheat.err.parIo'), 5);
    }
    if (top === 0x80 || top === 0x82 || top === 0x84) {
      // Slide code: header "00000000 8Waaaaaa", next pair carries the initial
      // value (op1), value step (op2>>24), count (op2>>16) and address step
      // (op2&FFFF, scaled by width).
      next = pairs[i + 1];
      if (!next) return cheatLineError(lineNo, T('cheat.err.parSlideShort'), 3);
      width = top === 0x80 ? 1 : top === 0x82 ? 2 : 4;
      lo = cheatSizeMask(width);
      value = (next.op1 >>> 0) & lo;
      step = (next.op2 >>> 24) & 0xFF;
      count = (next.op2 >>> 16) & 0xFF;
      addrStep = ((next.op2 & 0xFFFF) * width) >>> 0;
      addr = parAddr(op2);
      if (count > 0) {
        rangeError = cheatRangeErrorAt(addr, addr + (count - 1) * addrStep, width);
        if (rangeError) return cheatLineError(lineNo, rangeError, 4);
        builder.addNode({ type: 'fill', addr: addr, size: width, value: value, count: count, valueStep: step, addrStep: addrStep });
      }
      builder.score += 0x45;
      return { consumed: 1 };
    }
    return cheatLineError(lineNo, T('cheat.err.parSpecial', { op: hexPad(op2, 8) }), 2);
  }

  function compileProActionReplay(pairs, encrypted) {
    var builder = new CheatBuilder();
    for (var i = 0; i < pairs.length; i++) {
      var p = pairs[i];
      var op1 = p.op1 >>> 0;
      var op2 = p.op2 >>> 0;
      var lineNo = p.lineNo || (i + 1);
      var sp, rangeError, addr, base, widthCode, width, count, value, offset;
      if (op2 === 0x001DC0DE) continue;
      if (op1 === 0xDEADFACE) {
        return cheatLineError(lineNo, T('cheat.err.seedChange'), 5);
      }
      if (op1 === 0) {
        sp = parSpecial(builder, pairs, i);
        if (sp.error) return sp;
        if (sp.end) break;
        i += sp.consumed || 0;
        continue;
      }
      if ((op1 >>> 24) === 0xC4) continue; // hook
      if ((op1 >>> 24) === 0xC6 || (op1 >>> 24) === 0xC7) {
        return cheatLineError(lineNo, T('cheat.err.parIo'), 5);
      }
      if ((op1 & 0x38000000) !== 0) {
        sp = parAddCond(builder, op1, op2, lineNo);
        if (sp) return sp;
        continue;
      }
      if ((op1 & 0x01000000) !== 0) return cheatLineError(lineNo, T('cheat.err.parType'), 2);
      base = (op1 & 0xC0000000) >>> 0;
      widthCode = (op1 & 0x06000000) >>> 25;
      if (base === 0xC0000000) {
        return cheatLineError(lineNo, T('cheat.err.parIoPlain'), 4);
      }
      if (widthCode === 3) return cheatLineError(lineNo, T('cheat.err.parWidth'), 2);
      width = 1 << widthCode;
      addr = parAddr(op1);
      if (base === 0x00000000) {
        if (width === 4) {
          rangeError = checkCheatRange(addr, 4);
          if (rangeError) return cheatLineError(lineNo, rangeError, 4);
          builder.addNode({ type: 'assign', addr: addr, size: 4, value: op2 >>> 0 });
          builder.score += 0x30 + (reallyInRam(addr) ? 0x20 : 0x10);
        } else {
          count = (op2 >>> (width * 8)) + 1;
          value = op2 & cheatSizeMask(width);
          rangeError = checkCheatRange(addr, count * width);
          if (rangeError) return cheatLineError(lineNo, rangeError, 4);
          if (count === 1) builder.addNode({ type: 'assign', addr: addr, size: width, value: value });
          else builder.addNode({ type: 'fill', addr: addr, size: width, value: value, count: count, valueStep: 0, addrStep: width });
          builder.score += 0x30 + (reallyInRam(addr) ? 0x20 : 0x10);
        }
        continue;
      }
      if (base === 0x40000000) {
        offset = width === 4 ? 0 : (((op2 >>> (width * 8)) * width) >>> 0);
        value = op2 & cheatSizeMask(width);
        rangeError = checkCheatRange(addr, 4);
        if (rangeError) return cheatLineError(lineNo, rangeError, 4);
        builder.addNode({ type: 'indirect', ptr: addr, size: width, offset: offset, value: value });
        builder.score += 0x30 + (reallyInRam(addr) ? 0x20 : 0x10);
        continue;
      }
      if (base === 0x80000000) {
        value = op2 & cheatSizeMask(width);
        if (value !== 0) {
          rangeError = checkCheatRange(addr, width);
          if (rangeError) return cheatLineError(lineNo, rangeError, 4);
          builder.addNode({ type: 'add', addr: addr, size: width, value: value });
          builder.score += 0x20 + (reallyInRam(addr) ? 0x20 : 0x10);
        }
        continue;
      }
      return cheatLineError(lineNo, T('cheat.err.parType'), 2);
    }
    return finishCheatBuilder(builder, 'PAR v3', encrypted, encrypted ? 1 : 3);
  }

  /* ---- Format detection ---- */

  function compilePairCheat(pairs) {
    var candidates = [];
    var errors = [];
    function consider(result, bonus, tag) {
      if (result && result.ok) {
        result.total = result.score + (bonus || 0);
        candidates.push(result);
      } else if (result && result.error) {
        result.tag = tag;
        result.order = errors.length;
        errors.push(result);
      }
    }
    // "DEADFACE xxxxxxxx" is an unambiguous GameShark / PAR seed-change marker.
    for (var d = 0; d < pairs.length; d++) {
      if (pairs[d].op1 === 0xDEADFACE) {
        return { error: cheatLineError(pairs[d].lineNo || (d + 1), T('cheat.err.seedChange'), 5).error };
      }
    }
    var cbRaw = compileCodeBreaker(pairs, false);
    consider(cbRaw, 0, 'cb-raw');
    if (((pairs[0].op1 >>> 28) & 0xF) === 0x9) consider(compileEncryptedCodeBreaker(pairs), 0, 'cb-enc');
    var decGS = [];
    var decPAR = [];
    for (var i = 0; i < pairs.length; i++) {
      var g = decryptGameShark(pairs[i].op1, pairs[i].op2, GS_SEEDS);
      decGS.push({ op1: g.op1, op2: g.op2, op2Digits: 8, lineNo: pairs[i].lineNo });
      var r = decryptGameShark(pairs[i].op1, pairs[i].op2, PAR_SEEDS);
      decPAR.push({ op1: r.op1, op2: r.op2, op2Digits: 8, lineNo: pairs[i].lineNo });
    }
    consider(compileGameShark(decGS, true), 0x300, 'gs-enc');
    consider(compileProActionReplay(decPAR, true), 0x300, 'par-enc');
    consider(compileGameShark(pairs, false), 0, 'gs-raw');
    consider(compileProActionReplay(pairs, false), 0, 'par-raw');

    var best = null;
    for (var c = 0; c < candidates.length; c++) {
      if (!best || candidates[c].total > best.total) best = candidates[c];
    }
    if (best) {
      return { format: best.format, encrypted: best.encrypted, ops: best.ops, summary: best.summary };
    }

    function topError(list, minPriority, maxPriority) {
      var pick = null;
      for (var e = 0; e < list.length; e++) {
        var pr = list[e].priority || 0;
        if (pr < minPriority || pr > maxPriority) continue;
        if (!pick || pr > (pick.priority || 0) || (pr === (pick.priority || 0) && list[e].order < pick.order)) pick = list[e];
      }
      return pick;
    }
    function rawOnly(tag) {
      return errors.filter(function (item) { return item.tag === tag; });
    }

    // Unsupported features in raw form (ROM patch, device button, PAR I/O or
    // ROM patch specials, PAR conditions without a compare type) are reported
    // as-is: they only match very specific opcode shapes.
    var rawUnsupported = topError(errors.filter(function (item) {
      return (item.tag === 'gs-raw' || item.tag === 'par-raw') && (item.priority || 0) >= 5;
    }), 5, 99);
    if (rawUnsupported) return { error: rawUnsupported.error };

    // A line "00000000 xxxxxxxx" is a PAR v3 special code (ELSE, ENDIF, slide,
    // device button, ROM patch ...). Report what PAR makes of it instead of
    // calling the whole code a set of CodeBreaker helper lines.
    var hasParSpecialLine = pairs.some(function (pair) { return pair.op1 === 0; });
    if (hasParSpecialLine) {
      var parRawError = errors.filter(function (item) { return item.tag === 'par-raw'; })[0];
      if (parRawError && (parRawError.priority || 0) >= 2) return { error: parRawError.error };
    }

    // A code made only of CodeBreaker game-ID / hook / seed lines (leading 0, 1
    // or 9) has no effect; prefer that explanation over "BIOS/ROM" errors from
    // other interpretations.
    var cbNoopOnly = pairs.every(function (pair) {
      var nibble = (pair.op1 >>> 28) & 0xF;
      return nibble === 0 || nibble === 1 || nibble === 9;
    });
    if (cbNoopOnly && cbRaw.noopOnly) return { error: cbRaw.error };

    // Structural CodeBreaker errors (bad button mode, missing slide/super
    // parameters) are more useful than errors produced by reading the same
    // lines as another format. Range errors from a CodeBreaker reading are not
    // specific (most random lines write outside RAM) and join the pool below.
    var cbPriority = cbRaw.priority || 0;
    if (cbRaw.error && !cbRaw.noopOnly && cbPriority >= 2 && cbPriority <= 3) return { error: cbRaw.error };

    // Otherwise take the most definite error. On ties a decrypted reading
    // whose failing line has a "round" opcode (address low bits zero or nearly
    // so) wins: real codes look like 14000000 / 02001000, random decryptions
    // almost never do. Without such evidence prefer raw GameShark, raw
    // CodeBreaker, raw PAR, then the decrypted readings.
    var tieRank = { 'gs-raw': 0, 'cb-raw': 1, 'par-raw': 2, 'gs-enc': 3, 'par-enc': 4, 'cb-enc': 5 };
    function decryptConfidence(item, decList) {
      if (!item.line || !decList) return 0;
      var line = decList[item.line - 1];
      if (!line) return 0;
      return (line.op1 & 0xFFFF) <= 0x1FF ? 1 : 0;
    }
    function confidenceOf(item) {
      if (item.tag === 'gs-enc') return decryptConfidence(item, decGS);
      if (item.tag === 'par-enc') return decryptConfidence(item, decPAR);
      return 0;
    }
    function bestByRank(list) {
      var pick = null;
      var pickConf = -1;
      for (var e = 0; e < list.length; e++) {
        var item = list[e];
        var conf = confidenceOf(item);
        var rank = tieRank[item.tag] || 0;
        if (!pick || conf > pickConf || (conf === pickConf && rank < (tieRank[pick.tag] || 0)) ||
            (conf === pickConf && rank === (tieRank[pick.tag] || 0) && item.order < pick.order)) {
          pick = item;
          pickConf = conf;
        }
      }
      return pick;
    }
    var strong = topError(errors, 3, 99);
    if (strong) {
      var samePriority = errors.filter(function (item) { return (item.priority || 0) === (strong.priority || 0); });
      return { error: bestByRank(samePriority).error };
    }
    var weak = topError(errors, 0, 2);
    if (!weak) return { error: cheatFormatError() };
    var weakSame = errors.filter(function (item) { return (item.priority || 0) === (weak.priority || 0); });
    return { error: bestByRank(weakSame).error };
  }

  // Supported inputs:
  //   * RAW writes "AAAAAAAA:VV"
  //   * CodeBreaker raw (8+4 or 8+8) and encrypted (leading 9 seed line)
  //   * GameShark / Action Replay v1/v2 raw and encrypted
  //   * Pro Action Replay v3 raw and encrypted
  // Formats are auto-detected; the best-scoring interpretation wins.
  function parseCheatCode(text) {
    var raw = String(text == null ? '' : text).replace(/\r\n?/g, '\n').replace(/：/g, ':').replace(/[,\uFF0C]/g, ' ');
    var lines = raw.split('\n').map(function (line) {
      var cut = line.indexOf('//');
      if (cut !== -1) line = line.slice(0, cut);
      return line.replace(/\s+/g, ' ').trim();
    }).filter(Boolean);
    if (!lines.length) return { error: T('cheat.err.empty') };
    if (lines.length > CHEAT_MAX_LINES) return { error: T('cheat.err.tooManyLines', { max: CHEAT_MAX_LINES }) };
    var hasColon = lines.some(function (line) { return line.indexOf(':') !== -1; });
    if (hasColon) {
      var rawResult = compileRawCheat(lines);
      if (rawResult.ok) {
        return { format: rawResult.format, encrypted: false, ops: rawResult.ops, summary: rawResult.summary };
      }
      return { error: rawResult.error };
    }
    var pairs = [];
    for (var i = 0; i < lines.length; i++) {
      var tokens = lines[i].split(' ');
      if (tokens.length !== 2 || !/^[0-9a-f]{8}$/i.test(tokens[0]) || !/^[0-9a-f]{1,8}$/i.test(tokens[1])) {
        return { error: cheatFormatLineError(i + 1, lines[i]) };
      }
      pairs.push({
        op1: parseInt(tokens[0], 16) >>> 0,
        op2: parseInt(tokens[1], 16) >>> 0,
        op2Digits: tokens[1].length,
        lineNo: i + 1
      });
    }
    return compilePairCheat(pairs);
  }

  function cheatFormatLineError(lineNo, line) {
    return T('cheat.err.formatLine', { line: lineNo, message: cheatFormatError(), text: line });
  }

  /* ---- Runtime ---- */

  function signedCheatValue(value, width) {
    if (width === 1) return (value << 24) >> 24;
    if (width === 2) return (value << 16) >> 16;
    return value | 0;
  }

  function evalCheatCond(node, gba) {
    if (node.never) return false;
    var actual = cheatRead(gba, node.width, node.addr);
    var operand = (node.value >>> 0) & cheatSizeMask(node.width);
    var actualU = actual >>> 0;
    switch (node.cond) {
      case 'eq': return actualU === (operand >>> 0);
      case 'ne': return actualU !== (operand >>> 0);
      case 'slt': return signedCheatValue(actualU, node.width) < signedCheatValue(operand, node.width);
      case 'sgt': return signedCheatValue(actualU, node.width) > signedCheatValue(operand, node.width);
      case 'sle': return signedCheatValue(actualU, node.width) <= signedCheatValue(operand, node.width);
      case 'sge': return signedCheatValue(actualU, node.width) >= signedCheatValue(operand, node.width);
      case 'ult': return actualU < (operand >>> 0);
      case 'ugt': return actualU > (operand >>> 0);
      case 'ule': return actualU <= (operand >>> 0);
      case 'uge': return actualU >= (operand >>> 0);
      case 'and': return (actualU & operand) !== 0;
      default: return false;
    }
  }

  function evalCheatButton(node, gba) {
    var down = gba.keypad && typeof gba.keypad.currentDown === 'number' ? gba.keypad.currentDown : 0x3FF;
    var pressed = (~down) & 0x3FF;
    var mask = node.mask & 0x3FF;
    if (node.mode === 0) return pressed === mask;
    if (node.mode === 1) return (pressed & mask) !== mask;
    return (pressed & mask) !== 0;
  }

  function execCheatOps(ops, gba, ctx) {
    for (var i = 0; i < ops.length; i++) {
      if (ctx.stop) return;
      var node = ops[i];
      var value, k, addr, ptr, target;
      switch (node.type) {
        case 'assign':
          cheatStore(gba, node.size, node.addr, node.value);
          ctx.writes++;
          break;
        case 'or':
          value = cheatRead(gba, node.size, node.addr) | (node.value >>> 0);
          cheatStore(gba, node.size, node.addr, value);
          ctx.writes++;
          break;
        case 'and':
          value = cheatRead(gba, node.size, node.addr) & (node.value >>> 0);
          cheatStore(gba, node.size, node.addr, value);
          ctx.writes++;
          break;
        case 'add':
          value = (cheatRead(gba, node.size, node.addr) + (node.value >>> 0)) >>> 0;
          cheatStore(gba, node.size, node.addr, value);
          ctx.writes++;
          break;
        case 'fill':
          for (k = 0; k < node.count; k++) {
            addr = (node.addr + k * node.addrStep) >>> 0;
            value = (node.value + k * node.valueStep) >>> 0;
            cheatStore(gba, node.size, addr, value);
            ctx.writes++;
          }
          break;
        case 'list16':
          for (k = 0; k < node.values.length; k++) {
            cheatStore(gba, 2, (node.addr + k * 2) >>> 0, node.values[k]);
            ctx.writes++;
          }
          break;
        case 'assignList':
          for (k = 0; k < node.addresses.length; k++) {
            cheatStore(gba, node.size, node.addresses[k], node.value);
            ctx.writes++;
          }
          break;
        case 'indirect':
          ptr = gba.mmu.load32(node.ptr) >>> 0;
          target = (ptr + node.offset) >>> 0;
          if (!checkCheatRange(target, node.size)) {
            cheatStore(gba, node.size, target, node.value);
            ctx.writes++;
          }
          break;
        case 'if':
          if (evalCheatCond(node, gba)) {
            if (node.thenNodes && node.thenNodes.length) execCheatOps(node.thenNodes, gba, ctx);
          } else if (node.elseNodes && node.elseNodes.length) {
            execCheatOps(node.elseNodes, gba, ctx);
          }
          break;
        case 'ifButton':
          if (evalCheatButton(node, gba) && node.thenNodes && node.thenNodes.length) execCheatOps(node.thenNodes, gba, ctx);
          break;
        case 'disableIf':
          if (!evalCheatCond(node, gba)) ctx.stop = true;
          break;
        default:
          break;
      }
    }
  }

  // Called once per emulated frame, before the core advances.
  function applyCheats(gba) {
    if (!gba || !gba.mmu) return 0;
    var writes = 0;
    for (var i = 0; i < state.cheats.length; i++) {
      var cheat = state.cheats[i];
      if (!cheat.enabled) continue;
      if (!cheat.parsed) cheat.parsed = parseCheatCode(cheat.code);
      var parsed = cheat.parsed;
      if (!parsed || parsed.error || !parsed.ops) continue;
      var ctx = { writes: 0, stop: false };
      try {
        execCheatOps(parsed.ops, gba, ctx);
        writes += ctx.writes;
      } catch (error) { /* never let a cheat break the frame loop */ }
    }
    state.cheatWrites = writes;
    return writes;
  }

  /* ---- Memory search, watch list and locks (EWRAM + IRAM only) ---- */

  var MEM_RESULT_LIMIT = 60;
  var MEM_WATCH_LIMIT = 100;

  function memFormatValue(value, size) {
    var digits = size === 1 ? 2 : size === 2 ? 4 : 8;
    return (((value >>> 0) & cheatSizeMask(size)) >>> 0).toString(16).toUpperCase().padStart(digits, '0');
  }

  function parseMemHex(text, size) {
    var raw = String(text === undefined || text === null ? '' : text).trim().replace(/\s+/g, '');
    if (/^0x/i.test(raw)) raw = raw.slice(2);
    if (!/^[0-9a-fA-F]+$/.test(raw)) {
      return { error: T('mem.err.valHex') };
    }
    raw = raw.replace(/^0+/, '');
    if (!raw) raw = '0';
    var maxDigits = size === 1 ? 2 : size === 2 ? 4 : 8;
    if (raw.length > maxDigits) {
      return { error: T('mem.err.valHexRange', { bits: size * 8, max: cheatSizeMask(size).toString(16).toUpperCase() }) };
    }
    return { ok: true, value: ((parseInt(raw, 16) >>> 0) & cheatSizeMask(size)) >>> 0 };
  }

  function memRadixOf(radix) {
    radix = Number(radix);
    return radix === 2 || radix === 10 ? radix : 16;
  }

  // Parses a search / write value typed in base 16, 10 or 2. Values are
  // capped to the selected width (8 / 16 / 32 bits). Prefixes 0x / 0b / 0d
  // are accepted and ignored.
  function parseMemValue(text, size, radix) {
    radix = memRadixOf(radix);
    if (radix === 16) return parseMemHex(text, size);
    var bits = size * 8;
    var raw = String(text === undefined || text === null ? '' : text).trim().replace(/\s+/g, '');
    if (radix === 2 && /^0b/i.test(raw)) raw = raw.slice(2);
    if (radix === 10 && /^0d/i.test(raw)) raw = raw.slice(2);
    var maxText = radix === 2 ? new Array(bits + 1).join('1') : String(cheatSizeMask(size));
    if (!raw || !(radix === 2 ? /^[01]+$/ : /^[0-9]+$/).test(raw)) {
      var example = radix === 2 ? '1010' : size === 1 ? '99' : size === 2 ? '999' : '99999';
      return {
        error: radix === 2
          ? T('mem.err.valBin', { example: example })
          : T('mem.err.valDec', { example: example })
      };
    }
    raw = raw.replace(/^0+/, '') || '0';
    if (raw.length > maxText.length || (raw.length === maxText.length && raw > maxText)) {
      return {
        error: radix === 2
          ? T('mem.err.valBinRange', { bits: bits })
          : T('mem.err.valDecRange', { bits: bits, max: maxText })
      };
    }
    return { ok: true, value: ((parseInt(raw, radix) >>> 0) & cheatSizeMask(size)) >>> 0 };
  }

  // Digits only (used as the editable input value): 03E7 / 999 / 001111100111.
  function memFormatRadix(value, size, radix) {
    radix = memRadixOf(radix);
    value = ((value >>> 0) & cheatSizeMask(size)) >>> 0;
    if (radix === 10) return String(value);
    if (radix === 2) return value.toString(2).padStart(size * 8, '0');
    return memFormatValue(value, size);
  }

  // Read-only label for "当前 ..." text: 0x03E7 / 999 / 0b001111100111.
  function memDisplayValue(value, size, radix) {
    radix = memRadixOf(radix);
    var text = memFormatRadix(value, size, radix);
    if (radix === 16) return '0x' + text;
    if (radix === 2) return '0b' + text;
    return text;
  }

  function memRadixName(radix) {
    radix = memRadixOf(radix);
    return radix === 10 ? T('mem.radix.dec') : radix === 2 ? T('mem.radix.bin') : T('mem.radix.hex');
  }
  function memSearchMatch(filter, cur, want, prev) {
    if (filter === 'eq') return cur === want;
    if (filter === 'ne') return cur !== want;
    if (filter === 'gt') return cur > want;
    if (filter === 'lt') return cur < want;
    if (filter === 'inc') return cur > prev;
    if (filter === 'dec') return cur < prev;
    if (filter === 'chg') return cur !== prev;
    return false;
  }

  // Reads a value from EWRAM (0x02000000-0x0203FFFF) or IRAM
  // (0x03000000-0x03007FFF). Uses the core's DataView directly when present
  // and falls back to mmu.load8/16/32 for lightweight implementations.
  function memRead(gba, addr, size) {
    var mmu = gba && gba.mmu;
    if (!mmu) return 0;
    addr = addr >>> 0;
    var block = null, base = 0;
    if (addr >= 0x02000000 && addr < 0x03000000) {
      block = mmu.memory && mmu.memory[2]; base = 0x02000000;
    } else if (addr >= 0x03000000 && addr < 0x03008000) {
      block = mmu.memory && mmu.memory[3]; base = 0x03000000;
    }
    if (block && block.view && typeof block.view.getUint8 === 'function') {
      var view = block.view;
      var off = (addr - base) & (view.byteLength - 1);
      if (size === 1) return view.getUint8(off);
      if (size === 2) return view.getUint16(off & (view.byteLength - 2), true);
      return view.getUint32(off & (view.byteLength - 4), true) >>> 0;
    }
    if (size === 1) return (typeof mmu.load8 === 'function' ? mmu.load8(addr) : 0) & 0xFF;
    if (size === 2) return (typeof mmu.load16 === 'function' ? mmu.load16(addr) : 0) & 0xFFFF;
    return (typeof mmu.load32 === 'function' ? mmu.load32(addr) : 0) >>> 0;
  }

  function memScanAll(gba, size, filter, want) {
    var outAddr = [], outVal = [];
    var mmu = gba.mmu;
    var regions = [
      { base: 0x02000000, block: mmu.memory && mmu.memory[2], length: 0x40000 },
      { base: 0x03000000, block: mmu.memory && mmu.memory[3], length: 0x8000 }
    ];
    for (var r = 0; r < regions.length; r++) {
      var region = regions[r];
      var view = region.block && region.block.view;
      var length = region.length;
      if (size === 2) length &= ~1;
      else if (size === 4) length &= ~3;
      for (var off = 0; off < length; off += size) {
        var cur;
        if (view && typeof view.getUint8 === 'function') {
          if (size === 1) cur = view.getUint8(off);
          else if (size === 2) cur = view.getUint16(off, true);
          else cur = view.getUint32(off, true) >>> 0;
        } else {
          cur = memRead(gba, region.base + off, size);
        }
        if (memSearchMatch(filter, cur, want, 0)) {
          outAddr.push(region.base + off);
          outVal.push(cur);
        }
      }
    }
    return { addrs: Uint32Array.from(outAddr), prev: Uint32Array.from(outVal) };
  }

  function memScanCandidates(gba, size, filter, want, prevAddrs, prevVals) {
    var outAddr = [], outVal = [];
    for (var i = 0; i < prevAddrs.length; i++) {
      var addr = prevAddrs[i] >>> 0;
      var cur = memRead(gba, addr, size);
      if (memSearchMatch(filter, cur, want, prevVals[i] >>> 0)) {
        outAddr.push(addr);
        outVal.push(cur);
      }
    }
    return { addrs: Uint32Array.from(outAddr), prev: Uint32Array.from(outVal) };
  }

  // One search round. Without prevAddrs/prevVals the whole EWRAM + IRAM is
  // scanned; with them only the previous matches are re-checked against
  // their snapshot values. Returns the surviving addresses plus a fresh
  // snapshot (prev) for the next round.
  function memSearchRound(gba, size, filter, want, prevAddrs, prevVals) {
    if (size !== 1 && size !== 2 && size !== 4) return { error: T('mem.err.badWidth') };
    if (['eq', 'ne', 'gt', 'lt', 'inc', 'dec', 'chg'].indexOf(filter) === -1) return { error: T('mem.err.badFilter') };
    want = ((want >>> 0) & cheatSizeMask(size)) >>> 0;
    if ((filter === 'inc' || filter === 'dec' || filter === 'chg') && (!prevAddrs || !prevVals)) {
      return { error: T('mem.err.noSnapshot') };
    }
    if (!gba || !gba.mmu) return { error: T('mem.err.notRunning') };
    var scan = prevAddrs ? memScanCandidates(gba, size, filter, want, prevAddrs, prevVals) : memScanAll(gba, size, filter, want);
    return { ok: true, size: size, filter: filter, want: want, addrs: scan.addrs, prev: scan.prev, count: scan.addrs.length };
  }

  // Writes the value of every locked watch entry. Called once per emulated
  // frame right after applyCheats so locked addresses read back the set value.
  function applyMemLocks(gba, watch) {
    var list = watch || state.memWatch || [];
    if (!gba || !gba.mmu) return 0;
    var writes = 0;
    for (var i = 0; i < list.length; i++) {
      var entry = list[i];
      if (!entry || !entry.locked) continue;
      if (checkCheatRange(entry.addr, entry.size)) continue;
      try {
        cheatStore(gba, entry.size, entry.addr, ((entry.value >>> 0) & cheatSizeMask(entry.size)) >>> 0);
        writes++;
      } catch (error) { /* never let a locked value break the frame loop */ }
    }
    state.memWrites = writes;
    return writes;
  }

  /* ---- ZIP ROM import (stored + deflate, pure JS fallback inflater) ---- */

  // Minimal raw-DEFLATE (RFC 1951) decoder used when DecompressionStream is
  // missing or does not support 'deflate-raw'. Follows the structure of
  // zlib's puff.c reference implementation.
  function inflateRawJS(src) {
    src = src instanceof Uint8Array ? src : new Uint8Array(src);
    var out = new Uint8Array(Math.max(4096, src.length * 4));
    var outLen = 0;
    function ensure(extra) {
      if (outLen + extra <= out.length) return;
      var next = new Uint8Array(Math.max(out.length * 2, outLen + extra));
      next.set(out.subarray(0, outLen));
      out = next;
    }
    var pos = 0, bitBuf = 0, bitCnt = 0;
    function bits(n) {
      while (bitCnt < n) {
        if (pos >= src.length) throw new Error(T('zip.err.incomplete'));
        bitBuf |= src[pos++] << bitCnt;
        bitCnt += 8;
      }
      var v = bitBuf & ((1 << n) - 1);
      bitBuf >>>= n;
      bitCnt -= n;
      return v;
    }
    function buildHuffman(lengths, count) {
      var counts = new Uint16Array(16);
      for (var i = 0; i < count; i++) counts[lengths[i]]++;
      counts[0] = 0;
      var offs = new Uint16Array(16);
      var total = 0;
      for (var len = 1; len < 16; len++) { offs[len] = total; total += counts[len]; }
      var symbols = new Uint16Array(total);
      for (var s = 0; s < count; s++) if (lengths[s]) symbols[offs[lengths[s]]++] = s;
      return { counts: counts, symbols: symbols };
    }
    function decodeSym(tree) {
      var code = 0, first = 0, index = 0;
      for (var len = 1; len < 16; len++) {
        code |= bits(1);
        var count = tree.counts[len];
        if (code - count < first) return tree.symbols[index + (code - first)];
        index += count;
        first += count;
        first <<= 1;
        code <<= 1;
      }
      throw new Error(T('zip.err.huffman'));
    }
    var fixedLit = null, fixedDist = null;
    function getFixed() {
      if (fixedLit) return;
      var lit = new Uint8Array(288);
      var i;
      for (i = 0; i < 144; i++) lit[i] = 8;
      for (; i < 256; i++) lit[i] = 9;
      for (; i < 280; i++) lit[i] = 7;
      for (; i < 288; i++) lit[i] = 8;
      fixedLit = buildHuffman(lit, 288);
      var dist = new Uint8Array(32);
      for (i = 0; i < 32; i++) dist[i] = 5;
      fixedDist = buildHuffman(dist, 32);
    }
    var LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
    var LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
    var DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
    var DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
    var CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
    var last = 0;
    while (!last) {
      last = bits(1);
      var type = bits(2);
      if (type === 0) {
        // Stored block: skip to a byte boundary (the remaining bits in the
        // partial byte are padding).
        bitBuf = 0;
        bitCnt = 0;
        if (pos + 4 > src.length) throw new Error(T('zip.err.incomplete'));
        var len = src[pos] | (src[pos + 1] << 8);
        var nlen = src[pos + 2] | (src[pos + 3] << 8);
        pos += 4;
        if ((len ^ 0xFFFF) !== nlen) throw new Error(T('zip.err.stored'));
        if (pos + len > src.length) throw new Error(T('zip.err.incomplete'));
        ensure(len);
        out.set(src.subarray(pos, pos + len), outLen);
        outLen += len;
        pos += len;
      } else if (type === 1 || type === 2) {
        var litTree, distTree;
        if (type === 1) {
          getFixed();
          litTree = fixedLit;
          distTree = fixedDist;
        } else {
          var hlit = bits(5) + 257, hdist = bits(5) + 1, hclen = bits(4) + 4;
          var clLens = new Uint8Array(19);
          for (var c = 0; c < hclen; c++) clLens[CL_ORDER[c]] = bits(3);
          var clTree = buildHuffman(clLens, 19);
          var lens = new Uint8Array(hlit + hdist);
          var idx = 0;
          while (idx < lens.length) {
            var sym = decodeSym(clTree);
            if (sym < 16) {
              lens[idx++] = sym;
            } else {
              var rep, val = 0;
              if (sym === 16) {
                if (!idx) throw new Error(T('zip.err.data'));
                val = lens[idx - 1];
                rep = 3 + bits(2);
              } else if (sym === 17) {
                rep = 3 + bits(3);
              } else {
                rep = 11 + bits(7);
              }
              if (idx + rep > lens.length) throw new Error(T('zip.err.data'));
              while (rep--) lens[idx++] = val;
            }
          }
          litTree = buildHuffman(lens.subarray(0, hlit), hlit);
          distTree = buildHuffman(lens.subarray(hlit), hdist);
        }
        for (;;) {
          var symbol = decodeSym(litTree);
          if (symbol < 256) {
            ensure(1);
            out[outLen++] = symbol;
          } else if (symbol === 256) {
            break;
          } else {
            symbol -= 257;
            if (symbol >= 29) throw new Error(T('zip.err.data'));
            var copyLen = LEN_BASE[symbol] + bits(LEN_EXTRA[symbol]);
            var dsym = decodeSym(distTree);
            if (dsym >= 30) throw new Error(T('zip.err.data'));
            var dist = DIST_BASE[dsym] + bits(DIST_EXTRA[dsym]);
            if (dist > outLen) throw new Error(T('zip.err.distance'));
            ensure(copyLen);
            for (var k = 0; k < copyLen; k++) {
              out[outLen] = out[outLen - dist];
              outLen++;
            }
          }
        }
      } else {
        throw new Error(T('zip.err.blockType'));
      }
    }
    return out.slice(0, outLen);
  }

  // Inflates raw DEFLATE data, preferring the browser's native decoder.
  function inflateRaw(input) {
    input = input instanceof Uint8Array ? input : new Uint8Array(input);
    if (typeof DecompressionStream === 'function' && typeof Response === 'function' && typeof Blob === 'function') {
      try {
        var stream = new Blob([input]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
        return new Response(stream).arrayBuffer().then(function (buf) {
          return new Uint8Array(buf);
        }, function () {
          return inflateRawJS(input);
        });
      } catch (error) { /* 'deflate-raw' unsupported: use the JS decoder */ }
    }
    return Promise.resolve().then(function () { return inflateRawJS(input); });
  }

  function decodeZipName(bytes, flags) {
    function dec(label, fatal) {
      try { return new TextDecoder(label, { fatal: !!fatal }).decode(bytes); } catch (error) { return null; }
    }
    var name = (flags & 0x800) ? dec('utf-8', false) : dec('utf-8', true);
    if (name === null) name = dec('gbk', false) || dec('utf-8', false) || '';
    return name.replace(/\\/g, '/');
  }

  function parseZipEntries(buffer) {
    var u8 = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
    if (u8.byteLength < 22) throw new Error(T('zip.err.tooSmall'));
    var view = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    var eocd = -1;
    var stop = Math.max(0, u8.byteLength - 22 - 65535);
    for (var i = u8.byteLength - 22; i >= stop; i--) {
      if (view.getUint32(i, true) === 0x06054b50 && i + 22 + view.getUint16(i + 20, true) <= u8.byteLength) {
        eocd = i;
        break;
      }
    }
    if (eocd < 0) throw new Error(T('zip.err.noEocd'));
    var total = view.getUint16(eocd + 10, true);
    var cdSize = view.getUint32(eocd + 12, true);
    var cdOffset = view.getUint32(eocd + 16, true);
    if (total === 0xFFFF || cdSize === 0xFFFFFFFF || cdOffset === 0xFFFFFFFF) {
      throw new Error(T('zip.err.zip64'));
    }
    if (cdOffset + cdSize > u8.byteLength) throw new Error(T('zip.err.dirRange'));
    var entries = [];
    var p = cdOffset;
    for (var n = 0; n < total; n++) {
      if (p + 46 > u8.byteLength || view.getUint32(p, true) !== 0x02014b50) {
        throw new Error(T('zip.err.dirEntry'));
      }
      var flags = view.getUint16(p + 8, true);
      var method = view.getUint16(p + 10, true);
      var compSize = view.getUint32(p + 20, true);
      var uncompSize = view.getUint32(p + 24, true);
      var nameLen = view.getUint16(p + 28, true);
      var extraLen = view.getUint16(p + 30, true);
      var commentLen = view.getUint16(p + 32, true);
      var localOffset = view.getUint32(p + 42, true);
      if (p + 46 + nameLen > u8.byteLength) throw new Error(T('zip.err.nameRange'));
      if (compSize === 0xFFFFFFFF || uncompSize === 0xFFFFFFFF || localOffset === 0xFFFFFFFF) {
        throw new Error(T('zip.err.zip64'));
      }
      entries.push({
        name: decodeZipName(u8.subarray(p + 46, p + 46 + nameLen), flags),
        flags: flags,
        method: method,
        compSize: compSize,
        uncompSize: uncompSize,
        localOffset: localOffset
      });
      p += 46 + nameLen + extraLen + commentLen;
    }
    return { entries: entries, bytes: u8, view: view };
  }

  // Picks the .gba/.agb file inside the archive. Resource-fork junk from
  // macOS (__MACOSX/, ._name.gba) is ignored; if several ROMs are present the
  // largest one (by uncompressed size) wins.
  function pickZipRomEntry(entries) {
    var roms = entries.filter(function (entry) {
      var name = entry.name;
      if (!name || /\/$/.test(name)) return false;
      if (/(^|\/)__MACOSX\//.test(name)) return false;
      var leaf = name.split('/').pop();
      if (!/\.(gba|agb)$/i.test(leaf)) return false;
      if (/^\._/.test(leaf)) return false;
      return true;
    });
    if (!roms.length) throw new Error(T('zip.err.noGba'));
    roms.sort(function (a, b) { return b.uncompSize - a.uncompSize; });
    return roms[0];
  }

  function extractZipEntry(zip, entry) {
    return new Promise(function (resolve, reject) {
      if (entry.flags & 1) { reject(new Error(T('zip.err.encrypted'))); return; }
      var u8 = zip.bytes, view = zip.view;
      var off = entry.localOffset;
      if (off + 30 > u8.byteLength || view.getUint32(off, true) !== 0x04034b50) {
        reject(new Error(T('zip.err.header')));
        return;
      }
      var start = off + 30 + view.getUint16(off + 26, true) + view.getUint16(off + 28, true);
      var end = start + entry.compSize;
      if (end > u8.byteLength) { reject(new Error(T('zip.err.dataRange'))); return; }
      var data = u8.subarray(start, end);
      if (entry.method === 0) {
        if (entry.uncompSize && entry.compSize !== entry.uncompSize) { reject(new Error(T('zip.err.sizeMismatch'))); return; }
        resolve(data.slice());
        return;
      }
      if (entry.method !== 8) {
        reject(new Error(T('zip.err.method', { method: entry.method })));
        return;
      }
      inflateRaw(data).then(function (out) {
        if (entry.uncompSize && out.byteLength !== entry.uncompSize) {
          reject(new Error(T('zip.err.sizeMismatch')));
          return;
        }
        resolve(out);
      }, function () {
        reject(new Error(T('zip.err.decompress')));
      });
    });
  }

  // Extracts the ROM from a ZIP archive. Resolves with
  // { name, buffer (ArrayBuffer), bytes, entries } or rejects with a
  // human-readable Error.
  function extractZipRom(buffer) {
    return Promise.resolve().then(function () {
      var zip = parseZipEntries(buffer);
      var entry = pickZipRomEntry(zip.entries);
      return extractZipEntry(zip, entry).then(function (data) {
        var leaf = entry.name.split('/').pop() || 'game.gba';
        var copy = data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
        return { name: leaf, buffer: copy, bytes: data.byteLength, entries: zip.entries.length };
      });
    });
  }

  function looksLikeZip(buffer) {
    try {
      var u8 = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
      return u8.byteLength >= 4 && u8[0] === 0x50 && u8[1] === 0x4B && (u8[2] === 0x03 || u8[2] === 0x05 || u8[2] === 0x07) && (u8[3] === 0x04 || u8[3] === 0x06 || u8[3] === 0x08);
    } catch (error) { return false; }
  }
  function showCheatError(message) {
    if (!els.cheatError) return;
    els.cheatError.textContent = message || '';
    els.cheatError.hidden = !message;
  }

  function renderCheats() {
    var list = els.cheatList;
    if (!list) return;
    var ready = !!state.gameKey;
    var total = state.cheats.length;
    var enabled = 0;
    state.cheats.forEach(function (c) { if (c.enabled) enabled++; });
    els.cheatCountBadge.textContent = !ready ? T('cheat.badge.none') : (enabled < total ? T('cheat.badge.enabled', { enabled: enabled, total: total }) : T('cheat.badge.count', { total: total }));
    els.cheatAddBtn.disabled = !ready;
    els.cheatName.disabled = !ready;
    els.cheatCode.disabled = !ready;
    if (!ready) {
      showCheatError('');
      list.innerHTML = '<p class="cheat-empty">' + escapeHtml(T('cheat.empty.noGame')) + '</p>';
      return;
    }
    if (!total) {
      list.innerHTML = '<p class="cheat-empty">' + escapeHtml(T('cheat.empty.none')) + '</p>';
      return;
    }
    var html = '';
    state.cheats.forEach(function (cheat, index) {
      var parsed = cheat.parsed || parseCheatCode(cheat.code);
      var summary = parsed && parsed.ops ? parsed.summary : (parsed && parsed.error ? parsed.error : '');
      var label = cheat.name || T('cheat.defaultName', { n: index + 1 });
      var codeHtml = String(cheat.code || '').split(/\n+/).map(escapeHtml).join('<br>');
      html += '<div class="cheat-row' + (cheat.enabled ? ' is-on' : '') + '" data-index="' + index + '">' +
        '<div class="cheat-info">' +
          '<strong class="cheat-name">' + escapeHtml(label) + '</strong>' +
          '<code class="cheat-line">' + codeHtml + '</code>' +
          (summary ? '<small class="cheat-desc">' + escapeHtml(summary) + '</small>' : '') +
        '</div>' +
        '<div class="cheat-side">' +
          '<label class="cheat-switch" title="' + escapeHtml(T('cheat.toggleTitle')) + '"><input type="checkbox" class="switch-input" data-cheat-action="toggle" data-index="' + index + '" aria-label="' + escapeHtml(T('cheat.enableAria', { name: label })) + '"' + (cheat.enabled ? ' checked' : '') + '><span class="switch-ui" aria-hidden="true"></span></label>' +
          '<button class="btn btn-small btn-soft cheat-del" type="button" data-cheat-action="delete" data-index="' + index + '" aria-label="' + escapeHtml(T('cheat.deleteAria', { name: label })) + '">' + escapeHtml(T('cheat.deleteBtn')) + '</button>' +
        '</div>' +
      '</div>';
    });
    list.innerHTML = html;
  }

  function addCheatFromForm() {
    if (!state.gameKey) { toast(T('toast.cheatNeedRom')); return false; }
    var codeText = els.cheatCode.value || '';
    var parsed = parseCheatCode(codeText);
    if (parsed.error) {
      showCheatError(parsed.error);
      return false;
    }
    showCheatError('');
    var name = (els.cheatName.value || '').trim().slice(0, 40) || T('cheat.defaultName', { n: state.cheats.length + 1 });
    var code = codeText.replace(/\r/g, '').replace(/：/g, ':').trim().split('\n').map(function (line) {
      return line.replace(/\s+/g, ' ').trim();
    }).filter(Boolean).join('\n');
    state.cheats.push({
      id: 'c' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
      name: name,
      code: code,
      enabled: true,
      parsed: parsed
    });
    persistCheats();
    els.cheatName.value = '';
    els.cheatCode.value = '';
    renderCheats();
    updateMenuUI();
    toast(T('toast.cheatAdded', { name: name }));
    return true;
  }

  function onCheatListClick(e) {
    var btn = e.target && e.target.closest ? e.target.closest('button[data-cheat-action="delete"]') : null;
    if (!btn) return;
    var index = Number(btn.getAttribute('data-index'));
    var cheat = state.cheats[index];
    if (!cheat) return;
    state.cheats.splice(index, 1);
    persistCheats();
    renderCheats();
    updateMenuUI();
    toast(T('toast.cheatDeleted', { name: cheat.name || T('cheat.unnamed') }));
  }

  function onCheatListChange(e) {
    var input = e.target;
    if (!input || input.getAttribute('data-cheat-action') !== 'toggle') return;
    var index = Number(input.getAttribute('data-index'));
    var cheat = state.cheats[index];
    if (!cheat) return;
    cheat.enabled = !!input.checked;
    persistCheats();
    renderCheats();
    updateMenuUI();
    var cheatTitle = cheat.name || T('view.cheats.title');
    toast(cheat.enabled ? T('toast.cheatEnabled', { name: cheatTitle }) : T('toast.cheatDisabled', { name: cheatTitle }));
  }

  /* -------------------------------------------------------- memory search */

  var MEMWATCH_STORAGE_KEY = 'freegba.memwatch.v1';
  var memWatchDb = null;

  function newMemId() { return 'm' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6); }

  function memSizeTag(size) { return T('mem.bits', { bits: size === 1 ? 8 : size === 2 ? 16 : 32 }); }

  function loadMemWatchDatabase() {
    if (memWatchDb) return memWatchDb;
    memWatchDb = {};
    try {
      var raw = window.localStorage.getItem(MEMWATCH_STORAGE_KEY);
      var parsed = raw ? JSON.parse(raw) : null;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) memWatchDb = parsed;
    } catch (error) { memWatchDb = {}; }
    return memWatchDb;
  }

  function persistMemWatch() {
    if (!state.gameKey) return;
    try {
      var db = loadMemWatchDatabase();
      if (state.memWatch.length) {
        db[state.gameKey] = state.memWatch.map(function (entry) {
          return { id: entry.id, addr: entry.addr, size: entry.size, value: entry.value, locked: !!entry.locked };
        });
      } else {
        delete db[state.gameKey];
      }
      window.localStorage.setItem(MEMWATCH_STORAGE_KEY, JSON.stringify(db));
    } catch (error) { /* storage may be full or blocked */ }
  }

  function readMemWatch(gameKey) {
    if (!gameKey) return [];
    var list = loadMemWatchDatabase()[gameKey];
    if (!Array.isArray(list)) return [];
    var out = [];
    var seen = {};
    list.forEach(function (raw) {
      if (!raw || typeof raw !== 'object') return;
      var size = raw.size === 2 ? 2 : raw.size === 4 ? 4 : 1;
      var addr = Number(raw.addr) >>> 0;
      if (checkCheatRange(addr, size)) return;
      addr = (addr & ~(size - 1)) >>> 0;
      var key = size + ':' + addr;
      if (seen[key]) return;
      seen[key] = true;
      if (out.length >= MEM_WATCH_LIMIT) return;
      out.push({
        id: typeof raw.id === 'string' && raw.id ? raw.id.slice(0, 40) : newMemId(),
        addr: addr,
        size: size,
        value: ((Number(raw.value) >>> 0) & cheatSizeMask(size)) >>> 0,
        locked: raw.locked === true
      });
    });
    return out;
  }

  function findMemWatch(addr, size) {
    addr = (addr >>> 0) & ~(size - 1);
    for (var i = 0; i < state.memWatch.length; i++) {
      if (state.memWatch[i].addr === addr && state.memWatch[i].size === size) return state.memWatch[i];
    }
    return null;
  }

  function showMemError(message) {
    if (!els.memSearchError) return;
    els.memSearchError.textContent = message || '';
    els.memSearchError.hidden = !message;
  }

  function memRadix() {
    return memRadixOf(state.settings.memRadix);
  }

  function memInputValue(addr, size) {
    return memFormatRadix(memRead(state.gba, addr, size), size, memRadix());
  }

  function memLiveText(addr, size) {
    if (!state.gba) return T('mem.currentNone');
    return T('mem.current', { value: memDisplayValue(memRead(state.gba, addr, size), size, memRadix()) });
  }

  function memValuePlaceholder(delta) {
    if (delta) return T('mem.placeholder.delta');
    var radix = memRadix();
    if (radix === 10) return T('mem.placeholder.dec');
    if (radix === 2) return T('mem.placeholder.bin');
    return T('mem.placeholder.hex');
  }

  function memValueMaxLength() {
    return memRadix() === 2 ? 34 : 10;
  }

  // Writes one value immediately (used by 修改 / 写入 and when a lock is
  // switched on). Returns true when the write went through.
  function memWriteNow(addr, size, value) {
    if (!state.romReady || !state.gba) { showMemError(T('mem.err.needGameWrite')); return false; }
    var rangeError = checkCheatRange(addr, size);
    if (rangeError) { showMemError(rangeError); return false; }
    try {
      cheatStore(state.gba, size, addr, ((value >>> 0) & cheatSizeMask(size)) >>> 0);
      return true;
    } catch (error) {
      showMemError(T('mem.err.writeFailed', { reason: (error && error.message ? error.message : T('mem.err.unknown')) }));
      return false;
    }
  }

  function addMemWatchEntry(addr, size, value, locked) {
    addr = (addr >>> 0) & ~(size - 1);
    var rangeError = checkCheatRange(addr, size);
    if (rangeError) { showMemError(rangeError); return null; }
    value = ((value >>> 0) & cheatSizeMask(size)) >>> 0;
    var entry = findMemWatch(addr, size);
    if (entry) {
      entry.value = value;
      if (locked) entry.locked = true;
    } else {
      if (state.memWatch.length >= MEM_WATCH_LIMIT) {
        showMemError(T('mem.err.watchLimit', { max: MEM_WATCH_LIMIT }));
        return null;
      }
      entry = { id: newMemId(), addr: addr, size: size, value: value, locked: !!locked };
      state.memWatch.push(entry);
    }
    if (entry.locked) memWriteNow(entry.addr, entry.size, entry.value);
    persistMemWatch();
    renderMemWatch();
    return entry;
  }

  function renderMemResults() {
    var box = els.memResults;
    if (!box) return;
    var search = state.memSearch;
    if (!search || !search.addrs || !search.addrs.length) { box.innerHTML = ''; return; }
    var radix = memRadix();
    var maxLen = memValueMaxLength();
    var html = '';
    var limit = Math.min(search.addrs.length, MEM_RESULT_LIMIT);
    for (var i = 0; i < limit; i++) {
      var addr = search.addrs[i] >>> 0;
      var size = search.size;
      var live = state.gba ? memInputValue(addr, size) : memFormatRadix(search.prev[i], size, radix);
      var shown = state.gba ? memDisplayValue(memRead(state.gba, addr, size), size, radix) : memDisplayValue(search.prev[i], size, radix);
      var hexAddr = hexPad(addr, 8);
      html += '<div class="mem-item" data-mem-row="result" data-addr="' + addr + '" data-size="' + size + '">' +
        '<div class="mem-head"><span class="mem-addr">' + hexAddr + '</span><span class="mem-tag">' + memSizeTag(size) + '</span><span class="mem-live" data-addr="' + addr + '" data-size="' + size + '">' + escapeHtml(T('mem.current', { value: shown })) + '</span></div>' +
        '<div class="mem-ops">' +
          '<input class="text-input mem-input" type="text" maxlength="' + maxLen + '" spellcheck="false" autocomplete="off" value="' + live + '" aria-label="' + escapeHtml(T('mem.aria.writeValue', { addr: hexAddr, radix: memRadixName(radix) })) + '">' +
          '<button type="button" class="mem-btn" data-mem-act="write">' + escapeHtml(T('mem.btn.modify')) + '</button>' +
          '<button type="button" class="mem-btn mem-lock" data-mem-act="lock">' + escapeHtml(T('mem.btn.lock')) + '</button>' +
          '<button type="button" class="mem-btn is-primary" data-mem-act="add">' + escapeHtml(T('mem.btn.add')) + '</button>' +
        '</div>' +
      '</div>';
    }
    box.innerHTML = html;
  }

  function renderMemSearch() {
    if (!els.memSearchBtn) return;
    var ready = !!(state.romReady && state.gba && state.gameKey);
    var search = state.memSearch;
    var delta = els.memFilter && (els.memFilter.value === 'inc' || els.memFilter.value === 'dec' || els.memFilter.value === 'chg');
    els.memSearchBtn.disabled = !ready;
    els.memResetBtn.disabled = !ready && !search;
    els.memWidth.disabled = !ready;
    els.memFilter.disabled = !ready;
    els.memRadix.disabled = !ready;
    els.memRadix.value = String(memRadix());
    els.memValue.disabled = !ready || delta;
    els.memValue.maxLength = memValueMaxLength();
    els.memValue.placeholder = memValuePlaceholder(delta);
    els.memAddBtn.disabled = !ready;
    els.memAddAddr.disabled = !ready;
    els.memAddSize.disabled = !ready;
    els.memSearchBadge.textContent = !ready ? T('mem.badge.none') : !search ? T('mem.badge.noSearch') : T('mem.badge.results', { count: search.count });
    if (!ready) {
      els.memSearchInfo.textContent = T('mem.info.noGame');
    } else if (!search) {
      els.memSearchInfo.textContent = T('mem.info.ready');
    } else if (!search.count) {
      els.memSearchInfo.textContent = T('mem.info.none');
    } else {
      var limit = Math.min(search.count, MEM_RESULT_LIMIT);
      var text = T('mem.info.found', { count: search.count, size: memSizeTag(search.size) });
      text += search.count > limit ? T('mem.info.more', { limit: limit }) : T('mem.info.all');
      els.memSearchInfo.textContent = text;
    }
    renderMemResults();
  }

  function renderMemWatch() {
    if (!els.memWatchList) return;
    els.memWatchCount.textContent = state.memWatch.length ? T('mem.watch.count', { count: state.memWatch.length }) : T('mem.watch.count.zero');
    if (!state.memWatch.length) {
      els.memWatchList.innerHTML = '<p class="mem-empty">' + escapeHtml(T('mem.watch.empty')) + '</p>';
      return;
    }
    var html = '';
    state.memWatch.forEach(function (entry) {
      var hexAddr = hexPad(entry.addr, 8);
      var text = memFormatRadix(entry.value, entry.size, memRadix());
      html += '<div class="mem-item mem-watch-item' + (entry.locked ? ' is-locked' : '') + '" data-mem-row="watch" data-mem-id="' + escapeHtml(entry.id) + '">' +
        '<div class="mem-head"><span class="mem-addr">' + hexAddr + '</span><span class="mem-tag">' + memSizeTag(entry.size) + (entry.locked ? T('mem.tag.locked') : T('mem.tag.watching')) + '</span><span class="mem-live" data-addr="' + entry.addr + '" data-size="' + entry.size + '">' + memLiveText(entry.addr, entry.size) + '</span></div>' +
        '<div class="mem-ops">' +
          '<input class="text-input mem-input" type="text" maxlength="' + memValueMaxLength() + '" spellcheck="false" autocomplete="off" value="' + text + '" aria-label="' + escapeHtml(T('mem.aria.value', { addr: hexAddr, radix: memRadixName(memRadix()) })) + '">' +
          '<button type="button" class="mem-btn" data-mem-act="write">' + escapeHtml(T('mem.btn.write')) + '</button>' +
          '<button type="button" class="mem-btn mem-lock' + (entry.locked ? ' is-locked' : '') + '" data-mem-act="toggleLock" aria-pressed="' + (entry.locked ? 'true' : 'false') + '">' + escapeHtml(entry.locked ? T('mem.btn.locked') : T('mem.btn.lock')) + '</button>' +
          '<button type="button" class="mem-btn is-danger" data-mem-act="remove">' + escapeHtml(T('mem.btn.remove')) + '</button>' +
        '</div>' +
      '</div>';
    });
    els.memWatchList.innerHTML = html;
  }

  function runMemSearch() {
    if (!state.romReady || !state.gba || !state.gameKey) { showMemError(T('mem.err.needGameSearch')); return false; }
    var size = Number(els.memWidth.value) || 1;
    if (size !== 1 && size !== 2 && size !== 4) size = 1;
    var filter = els.memFilter.value;
    var delta = filter === 'inc' || filter === 'dec' || filter === 'chg';
    var want = 0;
    if (!delta) {
      var parsed = parseMemValue(els.memValue.value, size, memRadix());
      if (parsed.error) { showMemError(parsed.error); return false; }
      want = parsed.value;
    }
    var prev = state.memSearch && state.memSearch.size === size ? state.memSearch : null;
    var result = memSearchRound(state.gba, size, filter, want, prev ? prev.addrs : null, prev ? prev.prev : null);
    if (result.error) { showMemError(result.error); return false; }
    showMemError('');
    state.memSearch = result;
    renderMemSearch();
    return true;
  }

  function resetMemSearch(announce) {
    state.memSearch = null;
    showMemError('');
    renderMemSearch();
    if (announce) toast(T('mem.clearDone'));
  }

  function onMemResultsClick(e) {
    var btn = e.target && e.target.closest ? e.target.closest('button[data-mem-act]') : null;
    if (!btn || btn.disabled) return;
    var row = btn.closest('[data-mem-row]');
    if (!row) return;
    var addr = Number(row.getAttribute('data-addr')) >>> 0;
    var size = Number(row.getAttribute('data-size')) || 1;
    var act = btn.getAttribute('data-mem-act');
    var input = row.querySelector('.mem-input');
    var parsed = parseMemValue(input ? input.value : '', size, memRadix());
    if (parsed.error) { showMemError(parsed.error); return; }
    showMemError('');
    var hexAddr = hexPad(addr, 8);
    if (act === 'write') {
      var entry = findMemWatch(addr, size);
      if (!memWriteNow(addr, size, parsed.value)) return;
      if (entry) {
        entry.value = parsed.value;
        persistMemWatch();
        renderMemWatch();
      }
      var live = row.querySelector('.mem-live');
      if (live) live.textContent = memLiveText(addr, size);
      toast(T('mem.toast.modified', { addr: hexAddr, value: memDisplayValue(parsed.value, size, memRadix()) }) + (entry && entry.locked ? T('mem.toast.lockSynced') : ''));
      return;
    }
    if (act === 'lock') {
      var lockedEntry = addMemWatchEntry(addr, size, parsed.value, true);
      if (lockedEntry) {
        var live2 = row.querySelector('.mem-live');
        if (live2) live2.textContent = memLiveText(addr, size);
        toast(T('mem.toast.locked', { addr: hexAddr, value: memDisplayValue(parsed.value, size, memRadix()) }) + T('mem.toast.lockedHint'));
      }
      return;
    }
    if (act === 'add') {
      var added = addMemWatchEntry(addr, size, parsed.value, false);
      if (added) toast(T('mem.toast.added', { addr: hexAddr }));
    }
  }

  function onMemWatchClick(e) {
    var btn = e.target && e.target.closest ? e.target.closest('button[data-mem-act]') : null;
    if (!btn || btn.disabled) return;
    var row = btn.closest('[data-mem-row="watch"]');
    if (!row) return;
    var id = row.getAttribute('data-mem-id');
    var index = -1;
    for (var i = 0; i < state.memWatch.length; i++) if (state.memWatch[i].id === id) { index = i; break; }
    if (index < 0) return;
    var entry = state.memWatch[index];
    var act = btn.getAttribute('data-mem-act');
    var hexAddr = hexPad(entry.addr, 8);
    if (act === 'remove') {
      state.memWatch.splice(index, 1);
      persistMemWatch();
      renderMemWatch();
      toast(entry.locked ? T('mem.toast.removedLocked', { addr: hexAddr }) : T('mem.toast.removed', { addr: hexAddr }));
      return;
    }
    if (act === 'toggleLock') {
      // Use whatever is typed in the row (same radix as the search tools),
      // so "改个数值再点锁定" works without pressing 写入 first.
      var lockInput = row.querySelector('.mem-input');
      var lockParsed = parseMemValue(lockInput ? lockInput.value : '', entry.size, memRadix());
      if (lockParsed.error) { showMemError(lockParsed.error); return; }
      showMemError('');
      entry.value = lockParsed.value;
      entry.locked = !entry.locked;
      if (entry.locked) memWriteNow(entry.addr, entry.size, entry.value);
      persistMemWatch();
      renderMemWatch();
      renderMemResults();
      toast(entry.locked ? T('mem.toast.locked', { addr: hexAddr, value: memDisplayValue(entry.value, entry.size, memRadix()) }) + T('mem.toast.lockedShort') : T('mem.toast.unlocked', { addr: hexAddr }));
      return;
    }
    if (act === 'write') {
      var input = row.querySelector('.mem-input');
      var parsed = parseMemValue(input ? input.value : '', entry.size, memRadix());
      if (parsed.error) { showMemError(parsed.error); return; }
      showMemError('');
      if (!memWriteNow(entry.addr, entry.size, parsed.value)) return;
      entry.value = parsed.value;
      persistMemWatch();
      renderMemWatch();
      renderMemResults();
      toast(T('mem.toast.written', { addr: hexAddr, value: memDisplayValue(entry.value, entry.size, memRadix()) }) + (entry.locked ? T('mem.toast.lockValueUpdated') : ''));
    }
  }

  function onMemListKeydown(e) {
    if (e.key !== 'Enter' || !e.target || !e.target.classList || !e.target.classList.contains('mem-input')) return;
    e.preventDefault();
    var row = e.target.closest('[data-mem-row]');
    if (!row) return;
    var btn = row.querySelector('button[data-mem-act="write"]');
    if (btn) btn.click();
  }

  function addMemByAddress() {
    if (!state.romReady || !state.gba || !state.gameKey) { showMemError(T('mem.err.needGameAdd')); return; }
    var raw = String(els.memAddAddr.value || '').trim().replace(/\s+/g, '');
    if (/^0x/i.test(raw)) raw = raw.slice(2);
    if (!/^[0-9a-fA-F]{1,8}$/.test(raw)) { showMemError(T('mem.err.badAddr')); return; }
    var size = Number(els.memAddSize.value) || 1;
    if (size !== 1 && size !== 2 && size !== 4) size = 1;
    var addr = parseInt(raw, 16) >>> 0;
    addr = (addr & ~(size - 1)) >>> 0;
    var rangeError = checkCheatRange(addr, size);
    if (rangeError) { showMemError(rangeError); return; }
    showMemError('');
    var entry = addMemWatchEntry(addr, size, memRead(state.gba, addr, size), false);
    if (!entry) return;
    els.memAddAddr.value = '';
    toast(T('mem.toast.added', { addr: hexPad(addr, 8) }));
  }

  // Keeps the "当前 ..." values in the results and watch list live while the
  // memory tab is open (reads memory directly, never writes).
  function refreshMemLive() {
    if (!state.romReady || !state.gba || !state.drawerOpen || state.menuView !== 'cheats' || state.cheatTab !== 'memory') return;
    var radix = memRadix();
    var nodes = document.querySelectorAll('#memResults .mem-live, #memWatchList .mem-live');
    for (var i = 0; i < nodes.length; i++) {
      var node = nodes[i];
      var addr = Number(node.getAttribute('data-addr')) >>> 0;
      var size = Number(node.getAttribute('data-size')) || 1;
      var next = T('mem.current', { value: memDisplayValue(memRead(state.gba, addr, size), size, radix) });
      if (node.textContent !== next) node.textContent = next;
    }
  }
  /* ---------------------------------------------------------------- skin */

  function currentSkin() {
    var skin = state.settings.skin || {};
    return {
      background: C.isHexColor(skin.background) ? skin.background : C.DEFAULT_SKIN.background,
      button: C.isHexColor(skin.button) ? skin.button : C.DEFAULT_SKIN.button,
      buttonText: C.isHexColor(skin.buttonText) ? skin.buttonText : C.DEFAULT_SKIN.buttonText
    };
  }

  // The shell, the virtual buttons and the drawer accents are all driven by
  // CSS custom properties, so one place recolours the whole handheld.
  function applySkin() {
    var skin = currentSkin();
    var bg = skin.background;
    var btn = skin.button;
    var root = document.documentElement.style;
    root.setProperty('--skin-bg', bg);
    root.setProperty('--blue-top', C.shadeHex(bg, 0.18));
    root.setProperty('--blue-mid', bg);
    root.setProperty('--blue-deep', C.shadeHex(bg, -0.24));
    root.setProperty('--skin-primary', C.shadeHex(bg, -0.16));
    root.setProperty('--skin-primary-deep', C.shadeHex(bg, -0.3));
    root.setProperty('--skin-head-a', C.shadeHex(bg, -0.2));
    root.setProperty('--skin-head-b', C.shadeHex(bg, -0.4));
    root.setProperty('--skin-head-c', C.shadeHex(bg, -0.55));
    root.setProperty('--skin-head-glow', C.rgbaHex(C.shadeHex(bg, 0.36), 0.45));
    root.setProperty('--skin-btn', btn);
    root.setProperty('--btn-hi', C.shadeHex(btn, 0.46));
    root.setProperty('--btn-mid', C.shadeHex(btn, -0.04));
    root.setProperty('--btn-lo', C.shadeHex(btn, -0.26));
    root.setProperty('--btn-press-hi', C.shadeHex(btn, -0.1));
    root.setProperty('--btn-press-lo', C.shadeHex(btn, -0.32));
    root.setProperty('--btn-ink', skin.buttonText);
    root.setProperty('--btn-ink-edge', C.rgbaHex(C.shadeHex(btn, 0.5), 0.7));
    root.setProperty('--btn-glow', C.rgbaHex(C.shadeHex(btn, 0.62), 1));
    root.setProperty('--btn-edge', C.rgbaHex(C.shadeHex(bg, -0.52), 0.68));
    root.setProperty('--btn-deep', C.rgbaHex(C.shadeHex(bg, -0.64), 0.3));
    root.setProperty('--btn-highlight', C.rgbaHex(C.shadeHex(btn, 0.62), 0.86));
    root.setProperty('--btn-shadow', C.rgbaHex(C.shadeHex(bg, -0.66), 0.36));
    var meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', bg);
  }

  function buildSkinPresets() {
    if (!els.skinPresets) return;
    var html = '';
    C.SKIN_PRESETS.forEach(function (preset) {
      html += '<button class="skin-preset" type="button" data-preset="' + preset.id + '" data-bg="' + preset.background + '" aria-pressed="false" title="' + escapeHtml(T(preset.nameKey)) + '">' +
        '<span class="skin-swatch" style="background:' + preset.background + '">' +
          '<i style="background:' + preset.button + '"></i>' +
          '<b style="background:' + preset.buttonText + '"></b>' +
        '</span>' +
        '<span class="skin-preset-name">' + escapeHtml(T(preset.nameKey)) + '</span>' +
      '</button>';
    });
    els.skinPresets.innerHTML = html;
    refreshSkinUI();
  }

  function refreshSkinUI() {
    if (!els.skinBgColor) return;
    var skin = currentSkin();
    els.skinBgColor.value = skin.background;
    els.skinButtonColor.value = skin.button;
    els.skinButtonTextColor.value = skin.buttonText;
    var presets = els.skinPresets ? els.skinPresets.querySelectorAll('.skin-preset') : [];
    Array.prototype.forEach.call(presets, function (btn) {
      var active = btn.getAttribute('data-preset') === 'blue'
        ? skin.background === C.DEFAULT_SKIN.background && skin.button === C.DEFAULT_SKIN.button
        : btn.getAttribute('data-bg') === skin.background;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-pressed', active ? 'true' : 'false');
    });
  }

  function setSkinPart(part, value) {
    if (part !== 'background' && part !== 'button' && part !== 'buttonText') return;
    if (!C.isHexColor(value)) return;
    var next = currentSkin();
    next[part] = value.toLowerCase();
    state.settings.skin = next;
    persist();
    applySkin();
    refreshSkinUI();
  }

  function applySkinPreset(id) {
    var preset = null;
    C.SKIN_PRESETS.forEach(function (p) { if (p.id === id) preset = p; });
    if (!preset) return;
    state.settings.skin = { background: preset.background, button: preset.button, buttonText: preset.buttonText };
    persist();
    applySkin();
    refreshSkinUI();
    toast(T('skin.switched', { name: T(preset.nameKey) }));
  }

  function resetSkin() {
    state.settings.skin = C.clone(C.DEFAULT_SKIN);
    persist();
    applySkin();
    refreshSkinUI();
    toast(T('skin.resetDone'));
  }

  /* ------------------------------------------------------ button opacity */

  function opacityPercent(value) {
    var n = Math.round(C.clamp(Number(value), 0, 1) * 100);
    if (!isFinite(n)) n = 100;
    return Math.max(0, Math.min(100, n));
  }

  function globalButtonOpacity() {
    var value = Number(state.settings.buttonOpacity);
    return isFinite(value) ? C.clamp(value, 0, 1) : 1;
  }

  function controlOpacityOverride(id) {
    var map = state.settings.controlOpacity;
    if (!map || typeof map !== 'object') return null;
    var value = map[id];
    if (typeof value !== 'number' || !isFinite(value)) return null;
    return C.clamp(value, 0, 1);
  }

  function effectiveControlOpacity(id) {
    var own = controlOpacityOverride(id);
    return own === null ? globalButtonOpacity() : own;
  }

  // One row per virtual button. Moving a row's slider creates a per-button
  // override; "follow global" removes it again.
  function buildButtonOpacityList() {
    if (!els.buttonOpacityList) return;
    var html = '';
    C.CONTROL_IDS.forEach(function (id) {
      var label = controlLabel(id);
      html += '<div class="opacity-row is-following" data-opacity-control="' + id + '">' +
        '<label class="opacity-name" for="opacity-' + id + '">' + escapeHtml(label) + '</label>' +
        '<input id="opacity-' + id + '" type="range" min="0" max="100" step="1" data-opacity-range="' + id + '" aria-label="' + escapeHtml(label) + '">' +
        '<output class="opacity-value" for="opacity-' + id + '">100%</output>' +
        '<button type="button" class="link-btn opacity-follow" data-opacity-follow="' + id + '">' + escapeHtml(T('opacity.followGlobal')) + '</button>' +
      '</div>';
    });
    els.buttonOpacityList.innerHTML = html;
  }

  // Paints the effective transparency onto every virtual button through the
  // --ctrl-opacity custom property (the stylesheet applies it to .ctrl).
  function applyButtonOpacity() {
    var controls = document.querySelectorAll('#controls .ctrl[data-control]');
    Array.prototype.forEach.call(controls, function (el) {
      var id = el.getAttribute('data-control');
      el.style.setProperty('--ctrl-opacity', String(effectiveControlOpacity(id)));
    });
  }

  function updateButtonOpacityUI() {
    if (!els.buttonOpacityRange) return;
    var global = globalButtonOpacity();
    var pct = opacityPercent(global);
    els.buttonOpacityRange.value = String(pct);
    els.buttonOpacityValue.textContent = pct + '%';
    if (!els.buttonOpacityList) return;
    C.CONTROL_IDS.forEach(function (id) {
      var row = els.buttonOpacityList.querySelector('[data-opacity-control="' + id + '"]');
      if (!row) return;
      var own = controlOpacityOverride(id);
      var effective = own === null ? global : own;
      var range = row.querySelector('input[data-opacity-range]');
      var output = row.querySelector('.opacity-value');
      var follow = row.querySelector('[data-opacity-follow]');
      var epct = opacityPercent(effective);
      if (range) { range.value = String(epct); range.disabled = false; }
      if (output) output.textContent = epct + '%';
      row.classList.toggle('is-following', own === null);
      row.classList.toggle('is-custom', own !== null);
      if (follow) {
        follow.disabled = own === null;
        follow.textContent = own === null ? T('opacity.following') : T('opacity.followGlobal');
        follow.title = own === null ? T('opacity.followTitleOn') : T('opacity.followTitleOff');
      }
    });
  }

  function setGlobalButtonOpacity(value) {
    var next = C.clamp(Number(value) / 100, 0, 1);
    if (!isFinite(next)) return;
    next = Math.round(next * 100) / 100;
    if (state.settings.buttonOpacity === next) { updateButtonOpacityUI(); return; }
    state.settings.buttonOpacity = next;
    persist();
    applyButtonOpacity();
    updateButtonOpacityUI();
  }

  function setControlOpacity(id, value) {
    if (C.CONTROL_IDS.indexOf(id) === -1) return;
    var next = C.clamp(Number(value) / 100, 0, 1);
    if (!isFinite(next)) return;
    next = Math.round(next * 100) / 100;
    if (!state.settings.controlOpacity || typeof state.settings.controlOpacity !== 'object') state.settings.controlOpacity = {};
    state.settings.controlOpacity[id] = next;
    persist();
    applyButtonOpacity();
    updateButtonOpacityUI();
  }

  function followGlobalOpacity(id) {
    if (C.CONTROL_IDS.indexOf(id) === -1) return;
    var map = state.settings.controlOpacity;
    if (!map || !Object.prototype.hasOwnProperty.call(map, id)) return;
    delete map[id];
    persist();
    applyButtonOpacity();
    updateButtonOpacityUI();
    toast(T('opacity.followed', { name: controlLabel(id) }));
  }

  function resetAllOpacity() {
    state.settings.buttonOpacity = 1;
    state.settings.controlOpacity = {};
    persist();
    applyButtonOpacity();
    updateButtonOpacityUI();
    toast(T('opacity.resetAllDone'));
  }
  /* ------------------------------------------------------------ quick dock */

  var QUICK_LONG_PRESS_MS = 550;

  // Tap = quick save / quick load. Hold for ~0.55s = open the save manager.
  // Keyboard activation sends a click without pointerdown, so it stays a tap.
  function bindQuickDock(btn, shortAction, longAction) {
    if (!btn) return;
    var press = { timer: 0, long: false, active: false };
    function clearTimer() {
      if (press.timer) {
        window.clearTimeout(press.timer);
        press.timer = 0;
      }
      btn.classList.remove('is-pressing');
    }
    function fireLong() {
      press.timer = 0;
      press.long = true;
      btn.classList.remove('is-pressing');
      state.dockPress = { btn: btn, until: Date.now() + 1000 };
      vibrateTap();
      // FreeGBA: the drawer opens under the finger while the button is still
      // held, so releasing it would click whatever slot button (保存/读取) has
      // moved under the finger. Swallow the very next click, which is the one
      // synthesized by that release.
      var cleanup = function () {
        document.removeEventListener('click', swallow, true);
        window.removeEventListener('pointerup', onRelease, true);
        window.removeEventListener('pointercancel', onRelease, true);
      };
      var swallow = function (event) {
        event.preventDefault();
        event.stopPropagation();
        cleanup();
      };
      var onRelease = function () {
        // The release click normally arrives right after pointerup; if there is
        // none, stop guarding shortly after so later taps are never eaten.
        window.setTimeout(cleanup, 400);
      };
      document.addEventListener('click', swallow, true);
      window.addEventListener('pointerup', onRelease, true);
      window.addEventListener('pointercancel', onRelease, true);
      longAction();
    }
    btn.addEventListener('pointerdown', function (e) {
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      clearTimer();
      press.long = false;
      press.active = true;
      state.dockPress = null;
      btn.classList.add('is-pressing');
      press.timer = window.setTimeout(fireLong, QUICK_LONG_PRESS_MS);
    });
    btn.addEventListener('pointerup', function () {
      press.active = false;
      clearTimer();
    });
    btn.addEventListener('pointercancel', function () {
      press.active = false;
      press.long = false;
      state.dockPress = null;
      clearTimer();
    });
    btn.addEventListener('pointerleave', function () {
      if (press.active) {
        press.active = false;
        clearTimer();
      }
    });
    btn.addEventListener('contextmenu', function (e) { e.preventDefault(); });
    btn.addEventListener('click', function (e) {
      e.preventDefault();
      if (press.long) {
        press.long = false;
        return;
      }
      var pending = state.dockPress;
      if (pending && pending.btn === btn && Date.now() <= pending.until) {
        state.dockPress = null;
        return;
      }
      state.dockPress = null;
      shortAction();
    });
  }

  /* ------------------------------------------------------- drawer & volume */

  function toggleVolume() {
    var willOpen = els.volumePopover.hidden;
    els.volumePopover.hidden = !willOpen;
    updateSoundUI();
  }

  function closeVolume() {
    if (els.volumePopover.hidden) return;
    els.volumePopover.hidden = true;
    updateSoundUI();
  }

  /* ----------------------------------------------------------- refresh UI */

  function refreshSettingsUI() {
    updateOrientationUI();
    updateControlsVisibilityUI();
    updateSmoothingUI();
    updateFpsUI();
    updateSpeedUI();
    updateSoundUI();
    updateKeymapUI();
    updateButtonOpacityUI();
    els.keyboardToggle.checked = state.settings.keyboardEnabled;
    els.vibrationToggle.checked = state.settings.vibration;
    els.autoLoadToggle.checked = state.settings.autoLoad;
    els.volumeRange.disabled = false;
  }

  function applySettings() {
    els.app.setAttribute('data-orientation', state.orientation);
    refreshSettingsUI();
    applyLayout();
    applyButtonOpacity();
    updateEditBar();
    applyVolumeToEngine();
  }

  /* -------------------------------------------------------------- language */

  function buildLanguageOptions() {
    if (!els.languageSelect || !I) return;
    var html = '';
    I.languages().forEach(function (lang) {
      html += '<option value="' + escapeHtml(lang.code) + '">' + escapeHtml(lang.name) + '</option>';
    });
    els.languageSelect.innerHTML = html;
    els.languageSelect.value = I.getLanguage();
  }

  // Called after I.setLanguage(): static markup has already been re-translated
  // by i18n.js, here we rebuild every piece of text that app.js renders itself.
  function onLanguageChange() {
    if (els.languageSelect && I) els.languageSelect.value = I.getLanguage();
    buildKeymap();
    buildButtonOpacityList();
    buildSkinPresets();
    if (state.scanDone) populateRomSelect();
    renderLauncher();
    updateRomUI();
    if (!state.romReady) maybeAutoLoad();
    updateRunUI();
    updateMenuUI();
    renderSaveSlots();
    renderCheats();
    applyCheatTab();
    // applyCheatTab() only repaints the memory lists when that tab is open,
    // so refresh them here as well (search info, watch buttons, badges).
    renderMemSearch();
    renderMemWatch();
    updateFpsUI();
    updateSpeedUI();
    updateSoundUI();
    updateEditBar();
    if (MENU_VIEWS[state.menuView]) {
      els.drawerTitle.textContent = viewTitle(state.menuView);
      els.drawerSubtitle.textContent = viewSubtitle(state.menuView);
    }
  }

  /* ---------------------------------------------------------------- events */

  function bindEvents() {
    // Language selector: switches the UI immediately and remembers the choice.
    if (els.languageSelect) {
      els.languageSelect.addEventListener('change', function () {
        if (!I) return;
        var applied = I.setLanguage(els.languageSelect.value);
        state.settings.language = applied;
        persist();
      });
    }
    window.addEventListener('freegba:languagechange', onLanguageChange);
    bindConfirmDialog();
    bindRenameDialog();

    // Overlay action button
    els.overlayAction.addEventListener('click', function () {
      var handler = state.overlayHandler;
      if (handler) handler();
    });

    // Dock: main menu, quick save / load (tap = quick action, hold = save
    // manager), volume popover.
    els.menuBtn.addEventListener('click', function () { openDrawer('main'); });
    bindQuickDock(els.saveBtn, function () { quickSave(); }, function () { openDrawer('saves'); });
    bindQuickDock(els.loadBtn, function () { quickLoad(); }, function () { openDrawer('saves'); });
    els.volumeBtn.addEventListener('click', function (e) { e.stopPropagation(); toggleVolume(); });

    // Volume popover
    els.muteBtn.addEventListener('click', function () { setMuted(!state.settings.muted); });
    els.quickVolume.addEventListener('input', function () { setVolume(els.quickVolume.value); });
    document.addEventListener('pointerdown', function (e) {
      if (els.volumePopover.hidden) return;
      if (els.volumePopover.contains(e.target) || els.volumeBtn.contains(e.target)) return;
      closeVolume();
    }, true);

    // Drawer: root menu and its sub-views share one panel; "back" walks the
    // navigation stack and Escape does the same.
    els.drawerBackdrop.addEventListener('click', function () { closeDrawer(); });
    els.drawerClose.addEventListener('click', function () { closeDrawer(); });
    els.drawerBack.addEventListener('click', goBackMenu);
    els.drawerBody.addEventListener('click', function (e) {
      var tabBtn = e.target && e.target.closest ? e.target.closest('.cheat-tab[data-cheat-tab]') : null;
      if (tabBtn) {
        setCheatTab(tabBtn.getAttribute('data-cheat-tab'));
        return;
      }
      var go = e.target && e.target.closest ? e.target.closest('[data-menu-go]') : null;
      if (!go) return;
      var view = go.getAttribute('data-menu-go');
      if (MENU_VIEWS[view]) showMenuView(view, false);
    });
    els.drawerBody.addEventListener('keydown', function (e) {
      var tabBtn = e.target && e.target.closest ? e.target.closest('.cheat-tab[data-cheat-tab]') : null;
      if (!tabBtn) return;
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight' && e.key !== 'Home' && e.key !== 'End') return;
      e.preventDefault();
      var next = state.cheatTab === 'cheats' ? 'memory' : 'cheats';
      setCheatTab(next);
      var focusBtn = els.drawerBody.querySelector('.cheat-tab[data-cheat-tab="' + next + '"]');
      if (focusBtn) focusBtn.focus();
    });
    els.menuRestart.addEventListener('click', function () {
      if (!state.romReady) {
        // No game yet: sending the player to the library is more useful than
        // the old "load game" sub-page, which is no longer in the main menu.
        toast(T('toast.loadRomFirst'));
        showLauncher();
        return;
      }
      closeDrawer(true);
      restartGameHard();
    });
    els.menuOrientation.addEventListener('click', cycleOrientation);
    els.menuPause.addEventListener('click', togglePause);

    // Save manager: per-slot save / load buttons
    els.saveSlots.addEventListener('click', function (e) {
      var btn = e.target && e.target.closest ? e.target.closest('button[data-slot-action]') : null;
      if (!btn || btn.disabled) return;
      var slot = normalizeSlot(btn.getAttribute('data-slot'));
      if (!slot) return;
      if (btn.getAttribute('data-slot-action') === 'save') saveToSlot(slot, { advanceQuick: false });
      else loadFromSlot(slot);
    });

    // Cheats
    els.cheatAddBtn.addEventListener('click', addCheatFromForm);
    els.cheatCode.addEventListener('keydown', function (e) {
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        addCheatFromForm();
      }
    });
    [els.cheatName, els.cheatCode].forEach(function (input) {
      input.addEventListener('input', function () { showCheatError(''); });
    });
    els.cheatList.addEventListener('click', onCheatListClick);
    els.cheatList.addEventListener('change', onCheatListChange);

    // Memory search / watch list
    if (els.memSearchBtn) {
      els.memSearchBtn.addEventListener('click', runMemSearch);
      els.memResetBtn.addEventListener('click', function () { resetMemSearch(true); });
      els.memValue.addEventListener('input', function () { showMemError(''); });
      els.memValue.addEventListener('keydown', function (e) {
        if (e.key === 'Enter') { e.preventDefault(); runMemSearch(); }
      });
      els.memWidth.addEventListener('change', function () {
        state.memSearch = null;
        showMemError('');
        renderMemSearch();
      });
      els.memFilter.addEventListener('change', function () { showMemError(''); renderMemSearch(); });
      els.memRadix.addEventListener('change', function () {
        var radix = memRadixOf(els.memRadix.value);
        state.settings.memRadix = radix;
        persist();
        showMemError('');
        renderMemSearch();
        renderMemWatch();
      });
      els.memResults.addEventListener('click', onMemResultsClick);
      els.memWatchList.addEventListener('click', onMemWatchClick);
      els.memResults.addEventListener('keydown', onMemListKeydown);
      els.memWatchList.addEventListener('keydown', onMemListKeydown);
      els.memAddBtn.addEventListener('click', addMemByAddress);
      els.memAddAddr.addEventListener('input', function () { showMemError(''); });
      els.memAddAddr.addEventListener('keydown', function (e) {
        if (e.key === 'Enter') { e.preventDefault(); addMemByAddress(); }
      });
    }

    // Skin
    els.skinPresets.addEventListener('click', function (e) {
      var preset = e.target && e.target.closest ? e.target.closest('.skin-preset') : null;
      if (preset) applySkinPreset(preset.getAttribute('data-preset'));
    });
    els.skinBgColor.addEventListener('input', function () { setSkinPart('background', els.skinBgColor.value); });
    els.skinButtonColor.addEventListener('input', function () { setSkinPart('button', els.skinButtonColor.value); });
    els.skinButtonTextColor.addEventListener('input', function () { setSkinPart('buttonText', els.skinButtonTextColor.value); });
    els.skinResetBtn.addEventListener('click', resetSkin);

    // ROM panel
    els.romSelect.addEventListener('change', function () {
      els.loadSelectedBtn.disabled = !els.romSelect.value;
    });
    els.loadSelectedBtn.addEventListener('click', function () {
      var value = els.romSelect.value;
      if (!value) return;
      if (value.indexOf('cache:') === 0) {
        loadRomFromCache(value.slice(6));
        return;
      }
      var option = els.romSelect.options[els.romSelect.selectedIndex];
      loadRomFromPath(value, option ? option.textContent : value);
    });
    els.openRomBtn.addEventListener('click', function () {
      els.romInput.value = '';
      els.romInput.click();
    });
    els.scanRomsBtn.addEventListener('click', function () { scanLocalRoms(true); });
    els.romInput.addEventListener('change', function () {
      var file = els.romInput.files && els.romInput.files[0];
      if (file) loadRomFile(file);
    });
    els.autoLoadToggle.addEventListener('change', function () {
      state.settings.autoLoad = els.autoLoadToggle.checked;
      persist();
    });

    // Launcher (ROM library): upload, open a card, change covers, rename,
    // export and remove cached ROMs.
    function pickLauncherRom() {
      if (els.launcherRomInput) { els.launcherRomInput.value = ''; els.launcherRomInput.click(); }
      else if (els.romInput) { els.romInput.value = ''; els.romInput.click(); }
    }
    if (els.launcherUploadBtn) els.launcherUploadBtn.addEventListener('click', pickLauncherRom);
    if (els.launcherCloseBtn) els.launcherCloseBtn.addEventListener('click', closeLauncher);
    if (els.launcherEmptyUpload) els.launcherEmptyUpload.addEventListener('click', pickLauncherRom);
    if (els.launcherRomInput) els.launcherRomInput.addEventListener('change', function () {
      var file = els.launcherRomInput.files && els.launcherRomInput.files[0];
      // Adding to the library keeps the player on the library; the new card is
      // started only when it is clicked.
      if (file) addRomToLibrary(file);
    });
    if (els.romGrid) els.romGrid.addEventListener('click', function (e) {
      var btn = e.target && e.target.closest ? e.target.closest('button[data-action]') : null;
      if (!btn) return;
      var card = btn.closest('.rom-card');
      if (!card) return;
      var key = card.getAttribute('data-rom-key');
      var entry = launcherEntries().filter(function (x) { return x.key === key; })[0];
      if (!entry) return;
      var action = btn.getAttribute('data-action');
      if (action === 'play') {
        closeRomMenu();
        launchRomEntry(entry);
      } else if (action === 'more') {
        if (state.romMenuKey === key && els.romMenu && !els.romMenu.hidden) closeRomMenu();
        else openRomMenu(btn, entry);
      }
    });
    if (els.romMenu) els.romMenu.addEventListener('click', function (e) {
      var item = e.target && e.target.closest ? e.target.closest('button[data-menu-action]') : null;
      if (!item) return;
      var key = state.romMenuKey;
      if (!key) { closeRomMenu(); return; }
      var entry = launcherEntries().filter(function (x) { return x.key === key; })[0];
      if (!entry) { closeRomMenu(); return; }
      handleRomAction(item.getAttribute('data-menu-action'), entry);
    });
    // The card menu is transient: any press outside it, scrolling or resizing
    // closes it. Presses on another "⋮" button are left to that button's click
    // handler, which either opens the new menu or toggles this one shut.
    document.addEventListener('pointerdown', function (e) {
      if (!els.romMenu || els.romMenu.hidden) return;
      var target = e.target;
      if (els.romMenu.contains(target)) return;
      if (target && target.closest && target.closest('button[data-action="more"]')) return;
      closeRomMenu();
    }, true);
    if (els.launcher) els.launcher.addEventListener('scroll', function () {
      if (els.romMenu && !els.romMenu.hidden) closeRomMenu();
    }, { passive: true });
    window.addEventListener('resize', function () {
      if (els.romMenu && !els.romMenu.hidden) closeRomMenu();
    });
    if (els.coverInput) els.coverInput.addEventListener('change', function () {
      var file = els.coverInput.files && els.coverInput.files[0];
      var key = state.coverTarget;
      state.coverTarget = null;
      els.coverInput.value = '';
      if (!file || !key) return;
      if (file.type && !/^image\//.test(file.type)) { launcherNote(T('launcher.coverFailed'), true); return; }
      importCoverImage(file).then(function (dataUrl) {
        return storeCover(key, dataUrl).then(function () {
          // No success prompt: the updated cover is visible on the card.
          renderLauncher();
        });
      }).catch(function (error) {
        console.warn('[FreeGBA] cover import failed', error);
        launcherNote(T('launcher.coverFailed'), true);
      });
    });
    if (els.menuLibrary) els.menuLibrary.addEventListener('click', function () { showLauncher(); });

    // Layout panel
    els.orientationControl.addEventListener('click', function (e) {
      var btn = e.target.closest('button[data-orientation]');
      if (!btn) return;
      setOrientationSetting(btn.getAttribute('data-orientation'));
    });
    els.editLayoutBtn.addEventListener('click', enterEditMode);

    // Button transparency
    els.buttonOpacityRange.addEventListener('input', function () { setGlobalButtonOpacity(els.buttonOpacityRange.value); });
    els.buttonOpacityList.addEventListener('input', function (e) {
      var range = e.target && e.target.closest ? e.target.closest('input[data-opacity-range]') : null;
      if (range) setControlOpacity(range.getAttribute('data-opacity-range'), range.value);
    });
    els.buttonOpacityList.addEventListener('click', function (e) {
      var follow = e.target && e.target.closest ? e.target.closest('button[data-opacity-follow]') : null;
      if (follow && !follow.disabled) followGlobalOpacity(follow.getAttribute('data-opacity-follow'));
    });
    els.buttonOpacityReset.addEventListener('click', resetAllOpacity);
    els.controlsToggle.addEventListener('change', function () {
      state.settings.controlsVisible = els.controlsToggle.checked;
      if (!state.settings.controlsVisible && state.editing) exitEditMode();
      updateControlsVisibilityUI();
      persist();
    });
    els.vibrationToggle.addEventListener('change', function () {
      state.settings.vibration = els.vibrationToggle.checked;
      persist();
      if (state.settings.vibration) vibrateTap();
    });
    els.smoothingToggle.addEventListener('change', function () {
      state.settings.smoothing = els.smoothingToggle.checked;
      updateSmoothingUI();
      persist();
    });
    els.showFpsToggle.addEventListener('change', function () {
      state.settings.showFps = els.showFpsToggle.checked;
      updateFpsUI();
      persist();
      toast(state.settings.showFps ? T('toast.fpsShown') : T('toast.fpsHidden'));
    });
    els.maxFpsControl.addEventListener('click', function (e) {
      var btn = e.target.closest('button[data-max-fps]');
      if (!btn) return;
      var value = Number(btn.getAttribute('data-max-fps'));
      if (C.FPS_OPTIONS.indexOf(value) === -1 || state.settings.maxFps === value) return;
      state.settings.maxFps = value;
      state.presentDue = 1;
      updateFpsUI();
      persist();
      toast(T('toast.maxFps', { fps: value }));
    });

    // Keyboard panel
    els.keyboardToggle.addEventListener('change', function () {
      state.settings.keyboardEnabled = els.keyboardToggle.checked;
      releaseAllKeys();
      persist();
      toast(state.settings.keyboardEnabled ? T('toast.keyboardOn') : T('toast.keyboardOff'));
    });
    els.resetKeysBtn.addEventListener('click', function () {
      cancelCapture();
      state.settings.keymap = C.clone(C.DEFAULT_KEYMAP);
      releaseAllKeys();
      updateKeymapUI();
      persist();
      toast(T('toast.keymapReset'));
    });
    els.keymapList.addEventListener('click', function (e) {
      var clearBtn = e.target.closest ? e.target.closest('[data-clear]') : null;
      if (clearBtn) {
        var clearFor = clearBtn.getAttribute('data-clear');
        if (state.captureButton === clearFor) cancelCapture();
        clearMapping(clearFor);
        return;
      }
      var keyBtn = e.target.closest ? e.target.closest('.key-btn') : null;
      if (!keyBtn) return;
      var target = keyBtn.getAttribute('data-button');
      if (state.captureButton === target) cancelCapture(); else startCapture(target);
    });

    // Sound panel
    els.soundToggle.addEventListener('change', function () {
      setMuted(!els.soundToggle.checked);
      if (!state.settings.muted) unlockAudio();
    });
    els.volumeRange.addEventListener('input', function () { setVolume(els.volumeRange.value); });

    // Action panel
    els.screenshotBtn.addEventListener('click', saveScreenshot);
    els.exportSaveBtn.addEventListener('click', function () { exportSave(false); });
    els.importSaveBtn.addEventListener('click', function () {
      if (!state.romReady) { toast(T('toast.needRomImport')); return; }
      els.saveInput.value = '';
      els.saveInput.click();
    });
    els.saveInput.addEventListener('change', function () {
      var file = els.saveInput.files && els.saveInput.files[0];
      if (file) loadSaveFile(file);
    });

    // Edit bar
    els.editScaleRange.addEventListener('input', function () { setScaleFromRange(els.editScaleRange.value); });
    els.editScaleRange.addEventListener('change', function () { persist(); });
    els.editResetOrientation.addEventListener('click', resetOrientationLayout);
    els.editDone.addEventListener('click', exitEditMode);

    // Playfield controls: editing drag + game buttons
    Array.prototype.forEach.call(els.controls.querySelectorAll('.ctrl'), function (el) {
      el.addEventListener('pointerdown', onControlPointerDown);
    });
    Array.prototype.forEach.call(els.controls.querySelectorAll('[data-game]'), function (el) {
      el.addEventListener('pointerdown', onGameButtonPointerDown);
      el.addEventListener('mousedown', onGameButtonMouseDown);
    });
    // The d-pad container also accepts presses (hub, corners, gaps between arms);
    // a press on an arm already started a tracker, so that handler is left alone.
    var dpadEl = els.controls.querySelector('.dpad');
    if (dpadEl) dpadEl.addEventListener('pointerdown', onGameButtonPointerDown);
    // Track fingers on window so they can slide from one button or d-pad arm to another.
    window.addEventListener('pointermove', onGamePointerMove, { passive: true });
    window.addEventListener('pointerup', onGamePointerEnd, true);
    window.addEventListener('pointercancel', onGamePointerEnd, true);
    els.controls.addEventListener('contextmenu', function (e) { e.preventDefault(); });

    // Speed buttons
    Array.prototype.forEach.call(els.controls.querySelectorAll('.speed-ctrl button[data-speed]'), function (btn) {
      btn.addEventListener('pointerdown', function (e) {
        if (state.editing) return; // let the control container handle dragging
        e.preventDefault();
        e.stopPropagation();
        unlockAudio();
        setSpeed(Number(btn.getAttribute('data-speed')));
      });
    });

    // Keyboard
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('keyup', onKeyUp, true);
    window.addEventListener('blur', function () {
      releaseAllKeys();
      cancelCapture();
    });
    document.addEventListener('visibilitychange', function () {
      if (document.hidden) {
        if (state.running) {
          stopEngine();
          state.pausedByVisibility = true;
          updateRunUI();
        }
      } else if (state.pausedByVisibility) {
        state.pausedByVisibility = false;
        if (state.romReady && !state.paused && !state.launcherOpen) startEngine();
      }
    });

    // Pointerdown: cancel capture when clicking elsewhere + unlock audio
    document.addEventListener('pointerdown', function (e) {
      if (state.captureButton) {
        var insideKeyBtn = e.target && e.target.closest && e.target.closest('.key-btn');
        if (!insideKeyBtn) cancelCapture();
      }
      if (e.target && e.target.closest && e.target.closest('#app')) unlockAudio();
    }, true);

    // Window resize / orientation
    window.addEventListener('resize', refreshOrientation);
    window.addEventListener('orientationchange', function () { window.setTimeout(refreshOrientation, 120); });
    if (window.matchMedia) {
      try {
        var mq = window.matchMedia('(orientation: landscape)');
        if (mq.addEventListener) mq.addEventListener('change', refreshOrientation);
        else if (mq.addListener) mq.addListener(refreshOrientation);
      } catch (error) { /* ignore */ }
    }

    // Drag & drop ROM / save
    ['dragenter', 'dragover'].forEach(function (name) {
      window.addEventListener(name, function (e) {
        if (!e.dataTransfer || Array.prototype.indexOf.call(e.dataTransfer.types || [], 'Files') === -1) return;
        e.preventDefault();
        if (name === 'dragenter') state.dragDepth++;
        e.dataTransfer.dropEffect = 'copy';
      });
    });
    window.addEventListener('dragleave', function (e) {
      if (state.dragDepth > 0) state.dragDepth--;
    });
    window.addEventListener('drop', function (e) {
      if (!e.dataTransfer) return;
      e.preventDefault();
      state.dragDepth = 0;
      var files = e.dataTransfer.files;
      if (!files || !files.length) return;
      var file = files[0];
      if (/\.(sav|srm)$/i.test(file.name)) {
        loadSaveFile(file);
      } else if (state.launcherOpen) {
        // Dropping onto the library adds the ROM instead of starting it.
        addRomToLibrary(file);
      } else {
        loadRomFile(file);
      }
    });

    // Clicking the canvas unlocks audio (needed by browsers' autoplay policy)
    els.screen.addEventListener('pointerdown', unlockAudio);
    els.playfield.addEventListener('touchstart', unlockAudio, { passive: true });
  }

  /* ------------------------------------------------------------------ boot */

  function boot() {
    try {
      var params = new URLSearchParams(window.location.search);
      var forced = params.get('orientation');
      if (forced === 'landscape' || forced === 'portrait') state.forcedOrientation = forced;
      var romParam = params.get('rom');
      if (romParam) {
        var romName = romParam.split('/').pop();
        if (/\.(gba|agb|zip)$/i.test(romName)) state.forcedRom = 'rom/' + encodeURIComponent(romName);
      }
    } catch (error) { /* URLSearchParams unavailable: ignore */ }
    state.orientation = computeOrientation();
    buildLanguageOptions();
    applySkin();
    buildButtonOpacityList();
    applySettings();
    buildKeymap();
    buildSkinPresets();
    bindEvents();
    observeScreenSize();
    prewarmLaunchSfx();
    updateRomUI();
    applyCheatTab();
    renderMemSearch();
    renderMemWatch();
    window.setInterval(refreshMemLive, 200);
    updateRunUI();
    refreshOrientation();

    if (!createEngine()) {
      showOverlay('error', T('overlay.coreMissing.title'), T('overlay.coreMissing.text'));
      return;
    }
    applyVolumeToEngine();
    renderLauncher();
    // FreeGBA: open on the ROM library; load cached ROMs first, then scan rom/.
    loadRomCache().then(function () {
      renderLauncher();
      scanLocalRoms(false);
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }

  // Exposed for debugging in the browser console.
  window.FreeGBA = {
    state: state,
    loadRomFromPath: loadRomFromPath,
    loadRomBuffer: loadRomBuffer,
    exportSave: exportSave,
    scanLocalRoms: scanLocalRoms,
    openDrawer: openDrawer,
    closeDrawer: closeDrawer,
    showMenuView: showMenuView,
    goBackMenu: goBackMenu,
    quickSave: quickSave,
    quickLoad: quickLoad,
    saveToSlot: saveToSlot,
    loadFromSlot: loadFromSlot,
    captureSaveState: captureSaveState,
    restoreSaveState: restoreSaveState,
    computeGameKey: computeGameKey,
    parseCheatCode: parseCheatCode,
    applyCheats: applyCheats,
    applyMemLocks: applyMemLocks,
    memSearchRound: memSearchRound,
    parseMemValue: parseMemValue,
    memFormatRadix: memFormatRadix,
    memDisplayValue: memDisplayValue,
    extractZipRom: extractZipRom,
    captureCover: captureCover,
    showLauncher: showLauncher,
    loadRomFromCache: loadRomFromCache,
    loadRomCache: loadRomCache,
    renderLauncher: renderLauncher,
    deleteCachedRom: deleteCachedRom,
    storeCachedRom: storeCachedRom,
    applySkin: applySkin,
    saveStore: saveStore
  };
})();
