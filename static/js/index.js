// Renders the video sections from static/videos/manifest.json.
// Under http(s) the JSON is fetched; under file:// (offline copy) browsers block that
// fetch, so the page falls back to static/videos/manifest.js (window.CATCH_MANIFEST),
// which tools/sync_manifest.py regenerates from the same JSON (contact JSON inlined).
//
// [data-section=id] and [data-tabs="a b c"] render every clip in section order.
// Each clip has its own player: either one composite video or several panel videos
// (input / reconstruction / ...) laid out in a CSS
// grid and played on one clock. Each video may be a hand on/off pair stacked in place; the
// hand_off file is fetched on the first "Hands: Off". An optional per-frame contact JSON is
// drawn as two HTML bars with a playhead. Videos load only when their clip is near the
// viewport, and pause when it leaves.
(function () {
  "use strict";

  var VIDEO_DIR = "static/videos/";
  var POSTER_DIR = VIDEO_DIR + "posters/";
  var DRIFT_S = 0.05;
  var DEFAULT_AR = 4 / 3;
  var mobileQuery = window.matchMedia("(max-width: 600px)");
  // Same breakpoint as the one-column hero in index.css.
  var narrowQuery = window.matchMedia("(max-width: 1080px)");
  var reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  // manifest.js is loaded by a <script> tag in <head>; manifest.json is fetched only if it is missing.
  function loadManifest() {
    if (window.CATCH_MANIFEST || location.protocol === "file:") return Promise.resolve(window.CATCH_MANIFEST);
    return fetch(VIDEO_DIR + "manifest.json", { cache: "no-cache" })
      .then(function (r) {
        if (!r.ok) throw new Error(r.status);
        return r.json();
      })
      .catch(function () { return window.CATCH_MANIFEST; });
  }

  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text) e.textContent = text;
    return e;
  }

  function posterOf(file) { return POSTER_DIR + file.replace(/\.mp4$/, ".jpg"); }

  function makeVideo(cls, label) {
    var v = el("video", cls);
    v.muted = true;
    v.loop = true;
    v.playsInline = true;
    v.preload = "none";
    v.setAttribute("muted", "");
    v.setAttribute("playsinline", "");
    v.setAttribute("aria-label", label);
    return v;
  }

  // A server without HTTP Range support (e.g. `python -m http.server`) makes every
  // currentTime assignment restart the video from 0, and Chrome still reports it as
  // seekable. So probe the server once with a 1-byte Range request; if it does not answer
  // 206, videos are loaded as blobs, which are always seekable. GitHub Pages answers 206;
  // file:// is seekable and skips the probe.
  var rangeProbe = null;
  function serverHasRanges(url) {
    if (location.protocol === "file:") return Promise.resolve(true);
    if (!rangeProbe) {
      rangeProbe = fetch(url, { headers: { Range: "bytes=0-0" } })
        .then(function (r) { return r.status === 206; })
        .catch(function () { return true; });
    }
    return rangeProbe;
  }

  // Loads `file` into `v`; once metadata is in, seeks to startTime() and plays if wanted.
  function setSource(v, file, startTime, autoplay) {
    if (v._file === file) return;
    v._file = file;
    v._seekReady = false;
    var url = VIDEO_DIR + file;
    function start(src) {
      if (v._file !== file) return;
      v.addEventListener("loadedmetadata", function onMeta() {
        v.removeEventListener("loadedmetadata", onMeta);
        v._seekReady = true;
        var t = startTime();
        if (t) v.currentTime = t;
        if (autoplay()) v.play().catch(function () {});
      });
      v.preload = "auto";
      v.src = src;
    }
    serverHasRanges(url).then(function (ok) {
      if (ok) {
        start(url);
        return;
      }
      fetch(url).then(function (r) { return r.blob(); }).then(function (blob) {
        if (v._file !== file) return;
        v._blobUrl = URL.createObjectURL(blob);
        start(v._blobUrl);
      });
    });
  }

  // Resolves an item (for the given scene variant) to its sources.
  function sourcesOf(item, variant) {
    if (!item.variants) return item;
    return item.variants[variant in item.variants ? variant : Object.keys(item.variants)[0]];
  }

  // Panels of a source: [{key, label, hand_on, hand_off} | {key, label, src}].
  function panelsOf(s) {
    if (s.panels) return s.panels;
    return [s.hand_on ? { hand_on: s.hand_on, hand_off: s.hand_off } : { src: s.src }];
  }

  function hasPairs(s) { return panelsOf(s).every(function (p) { return !!p.hand_on; }); }

  function variantKeys(videos) {
    var keys = [];
    videos.forEach(function (item) {
      Object.keys(item.variants || {}).forEach(function (k) { if (keys.indexOf(k) < 0) keys.push(k); });
    });
    return keys.sort();
  }

  function makeSegmented(name, options, onPick) {
    var group = el("div", "control-group");
    group.appendChild(el("span", "control-label", name));
    var seg = el("div", "seg");
    seg.setAttribute("role", "group");
    seg.setAttribute("aria-label", name);
    options.forEach(function (opt) {
      var b = el("button", null, opt.text);
      b.type = "button";
      b.dataset.value = opt.value;
      if (opt.title) b.title = opt.title;
      b.addEventListener("click", function (ev) {
        ev.stopPropagation();
        onPick(opt.value);
      });
      seg.appendChild(b);
    });
    group.appendChild(seg);
    group.setValue = function (value) {
      seg.querySelectorAll("button").forEach(function (b) {
        b.setAttribute("aria-pressed", b.dataset.value === value ? "true" : "false");
      });
    };
    group.setEnabled = function (enabled) {
      seg.querySelectorAll("button").forEach(function (b) { b.disabled = !enabled; });
    };
    return group;
  }

  // Contact JSON: {"fps": 30, "threshold": 0.5, "catch": {"left": [p0, p1, ...], "right": [...]}}
  // (render2 format; "gt" is ignored) or {"fps", "left", "right"}, with per-frame
  // probabilities in [0, 1]; optional "colors": {"left": "#..", "right": "#.."}.
  // manifest.js carries it inline as contact_data (file:// cannot fetch JSON).
  function normContact(d) {
    if (!d) return null;
    var src = d.catch || d, gt = d.gt || {};
    return { fps: d.fps || 30, threshold: d.threshold || 0.5, left: src.left, right: src.right,
      left_gt: gt.left, right_gt: gt.right, colors: d.colors };
  }
  var contactCache = {};
  function loadContact(item) {
    if (item.contact_data) return Promise.resolve(normContact(item.contact_data));
    if (!item.contact) return Promise.resolve(null);
    if (!contactCache[item.contact]) {
      contactCache[item.contact] = fetch(VIDEO_DIR + item.contact)
        .then(function (r) { return r.ok ? r.json() : null; })
        .then(normContact)
        .catch(function () { return null; });
    }
    return contactCache[item.contact];
  }

  var HAND_COLORS = { left: "#3f86c6", right: "#d9739f", left_gt: "#8d95a4", right_gt: "#8d95a4" };
  var HAND_NAMES = { left: "Left hand", right: "Right hand", left_gt: "GT", right_gt: "GT" };
  var CONTACT_ROWS = ["left", "left_gt", "right", "right_gt"];

  function Contact(legendText) {
    this.root = el("div", "contact");
    this.root.hidden = true;
    this.root.appendChild(el("p", "contact-title", legendText));
    this.rows = {};
    this.head = el("i", "contact-head");
    var track = el("div", "contact-tracks");
    var self = this;
    CONTACT_ROWS.forEach(function (hand) {
      var row = el("div", "contact-row" + (/_gt$/.test(hand) ? " is-gt" : ""));
      var name = el("span", "contact-name");
      var dot = el("b", "contact-dot");
      name.appendChild(dot);
      name.appendChild(document.createTextNode(HAND_NAMES[hand]));
      var canvas = el("canvas", "contact-canvas");
      canvas.setAttribute("role", "img");
      canvas.setAttribute("aria-label", (/_gt$/.test(hand) ? HAND_NAMES[hand.slice(0, -3)] + ", dataset contact labels" :
        HAND_NAMES[hand] + ", " + legendText));
      row.appendChild(name);
      row.appendChild(canvas);
      track.appendChild(row);
      self.rows[hand] = { row: row, dot: dot, canvas: canvas };
    });
    this.root.appendChild(track);
    track.appendChild(this.head);
    this.track = track;
  }

  Contact.prototype.set = function (data) {
    this.data = data;
    this.root.hidden = !data;
    if (data) this.draw();
  };

  Contact.prototype.draw = function () {
    var data = this.data, self = this;
    if (!data) return;
    CONTACT_ROWS.forEach(function (hand) {
      var r = self.rows[hand], p = data[hand];
      var color = (data.colors && data.colors[hand]) || HAND_COLORS[hand];
      r.row.hidden = !p;
      r.dot.style.background = color;
      if (!p) return;
      var c = r.canvas, w = c.clientWidth || 300, h = c.clientHeight || 10;
      var dpr = window.devicePixelRatio || 1;
      c.width = Math.round(w * dpr);
      c.height = Math.round(h * dpr);
      var g = c.getContext("2d");
      g.scale(dpr, dpr);
      g.fillStyle = "#eef0f4";
      g.fillRect(0, 0, w, h);
      var n = p.length;
      for (var i = 0; i < n; i++) {
        if (p[i] <= 0.02) continue;
        g.globalAlpha = p[i] >= data.threshold ? 1 : 0.15 + 0.5 * p[i];
        g.fillStyle = color;
        g.fillRect(i * w / n, 0, w / n + 0.5, h);
      }
      g.globalAlpha = 1;
    });
  };

  Contact.prototype.seek = function (t) {
    if (!this.data) return;
    var n = (this.data.left || this.data.right).length;
    var fps = this.data.fps || 30;
    var f = Math.min(1, (t * fps) / n);
    this.head.style.left = "calc(var(--name-w) + (100% - var(--name-w)) * " + f.toFixed(4) + ")";
  };

  var observer = "IntersectionObserver" in window ? new IntersectionObserver(function (entries) {
    entries.forEach(function (e) {
      e.target._player.inView = e.isIntersecting;
      e.target._player.update();
    });
  }, { rootMargin: "200px 0px" }) : null;

  function Player(section, manifest, opts, clipIndex) {
    var self = this;
    var videos = section.videos;
    this.section = section;
    this.videos = videos;
    opts = opts || {};
    this.capVh = opts.capVh || 62;
    this.inset = !!opts.inset;
    this.cropTop = opts.cropTop || 0;
    this.handKey = !!opts.handKey;
    this.variantNotes = section.variant_notes || {};
    this.variantNote = manifest.variant_note || "";
    this.handsOn = true;
    this.active = true;
    this.inView = !observer;
    this.loaded = false;
    this.userPaused = false;
    this.userStarted = !reduceMotion;
    this.variants = variantKeys(videos);
    this.variant = this.variants[0];
    this.sceneLabels = manifest.variant_labels || {};
    var anyPair = !opts.noControls && videos.some(function (item) {
      if (item.variants) return Object.keys(item.variants).some(function (k) { return hasPairs(item.variants[k]); });
      return hasPairs(item);
    });

    this.root = el("div", "player");
    this.root._player = this;
    this.root.dataset.player = section.id;
    if (clipIndex != null) this.root.id = "clip-" + section.id + "-" + clipIndex;

    if (section.blurb) this.root.appendChild(el("p", "blurb", section.blurb));

    this.stage = el("div", "stage");
    this.grid = el("div", "panel-grid");
    this.stage.appendChild(this.grid);
    this.stage.addEventListener("click", function () { self.togglePlay(); });
    this.stage.tabIndex = 0;
    this.stage.setAttribute("role", "button");
    this.stage.addEventListener("keydown", function (ev) {
      if (ev.key === " " || ev.key === "Enter") {
        ev.preventDefault();
        self.togglePlay();
      }
    });

    var overlay = el("div", "stage-toolbar");
    if (!opts.noControls) {
      this.stageTitle = el("p", "stage-title");
      overlay.appendChild(this.stageTitle);
    }
    if (this.variants.length && !opts.noControls) {
      this.sceneCtl = makeSegmented("Scene", this.variants.map(function (k) {
        return { value: k, text: self.sceneLabels[k] || k.toUpperCase() };
      }), function (k) { self.setVariant(k); });
      overlay.appendChild(this.sceneCtl);
    }
    if (anyPair) {
      this.handCtl = makeSegmented("Hand mesh", [{ value: "on", text: "Show" }, { value: "off", text: "Hide" }],
        function (v) { self.setHands(v === "on"); });
      this.handCtl.classList.add("hand-toggle");
      this.handCtl.title = "Hide the hands to see the object trajectory alone";
      overlay.appendChild(this.handCtl);
    }
    if (!opts.noControls) {
      this.pauseBtn = el("button", "pause-btn");
      this.pauseBtn.type = "button";
      this.pauseBtn.addEventListener("click", function () { self.togglePlay(); });
      overlay.appendChild(this.pauseBtn);
    }

    this.playBtn = el("button", "play-btn");
    this.playBtn.type = "button";
    this.playBtn.setAttribute("aria-label", "Play");
    this.playBtn.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5v14l11-7z"/></svg>';
    this.stage.appendChild(this.playBtn);
    if (overlay.childNodes.length) this.root.appendChild(overlay);
    this.root.appendChild(this.stage);

    this.contact = new Contact(section.contact_legend || manifest.contact_legend || "");
    this.root.appendChild(this.contact.root);

    var bar = el("div", "player-bar");
    this.caption = el("p", "player-caption");
    bar.appendChild(this.caption);
    this.root.appendChild(bar);

    this.notes = [this.contact.root, bar];
    if (section.note) {
      var sectionNote = el("p", "player-note", section.note);
      this.root.appendChild(sectionNote);
      this.notes.push(sectionNote);
    }
    this.itemNote = el("p", "player-note");
    this.itemNote.hidden = true;
    this.root.appendChild(this.itemNote);
    this.notes.push(this.itemNote);

    if (section.figure) this.root.appendChild(makeFigure(section.figure));

    mobileQuery.addEventListener("change", function () { self.layout(); });
    // notesTo: on narrow screens the fine print under the stage (contact bars, notes) moves into
    // another container (hero: after the TL;DR and links), so the video and the links come first.
    this.notesTarget = opts.notesTo ? document.querySelector(opts.notesTo) : null;
    if (this.notesTarget) {
      narrowQuery.addEventListener("change", function () { self.placeNotes(); });
      this.placeNotes();
    }
    window.addEventListener("resize", function () {
      self.contact.draw();
    });

    this.select(0);
    this.syncLoop();
    if (observer) observer.observe(this.root);
  }

  Player.prototype.placeNotes = function () {
    var host = narrowQuery.matches ? this.notesTarget : null;
    var after = this.stage;
    this.notes.forEach(function (n) {
      if (host) host.appendChild(n);
      else after.parentNode.insertBefore(n, after.nextSibling);
      after = n;
    });
    this.contact.draw();
  };

  Player.prototype.wantsPlay = function () {
    return this.active && this.inView && !this.userPaused && this.userStarted;
  };

  Player.prototype.showingOff = function () { return this.pair && !this.handsOn && this.offReady(); };
  Player.prototype.offReady = function () {
    return this.cells.every(function (c) { return c.off._seekReady; });
  };
  Player.prototype.master = function () {
    var c = this.cells[0];
    return this.showingOff() ? c.off : c.on;
  };
  Player.prototype.allVideos = function () {
    var out = [];
    this.cells.forEach(function (c) {
      out.push(c.on);
      if (c.off._file) out.push(c.off);
    });
    return out;
  };

  // Builds the panel cells for the current clip. Video sources are attached in load().
  Player.prototype.build = function () {
    var self = this;
    var item = this.videos[this.idx];
    var s = sourcesOf(item, this.variant);
    var panels = panelsOf(s);
    this.panels = panels;
    this.pair = hasPairs(s);
    this.layoutMode = item.layout || s.layout || (panels.length >= 5 ? "lead" : "row");
    this.grid.textContent = "";
    this.grid.classList.toggle("multi", panels.length > 1);
    this.cells = panels.map(function (p) {
      var isInput = p.key === "input";
      var cell = el("div", "panel " + (isInput ? "panel--input" : "panel--render") + (p.key ? " panel--key-" + p.key : ""));
      var stack = el("div", "video-stack");
      var label = (p.label ? p.label + ": " : "") + (item.caption || item.label || "");
      var on = makeVideo("hand-on", label);
      var off = makeVideo("hand-off", label + " (hands hidden)");
      stack.appendChild(on);
      stack.appendChild(off);
      cell.appendChild(stack);
      if (p.label) {
        var lab = el("span", "panel-label", p.label);
        if (self.handKey && !isInput) {
          // Hand colour key next to the first 3D view (the colours of the rendered hands).
          var key = el("span", "hand-key");
          [["l", "Left hand"], ["r", "Right hand"]].forEach(function (h) {
            key.appendChild(el("i", "dot dot-" + h[0]));
            key.appendChild(document.createTextNode(h[1]));
          });
          lab.appendChild(key);
        }
        cell.appendChild(lab);
      }
      self.grid.appendChild(cell);
      var c = { cell: cell, stack: stack, on: on, off: off, panel: p, ar: DEFAULT_AR };
      on.addEventListener("loadedmetadata", function () {
        if (on.videoWidth) {
          c.ar = on.videoWidth / on.videoHeight;
          self.layout();
        }
      });
      return c;
    });
    this.stage.classList.toggle("placeholder", !!item.placeholder);
    this.postered = false;
    this.layout();
    this.applyHands();
  };

  // Posters (and the frame sizes read from them) are fetched only once the player is shown,
  // so hidden tabs cost nothing on page load.
  Player.prototype.attachPosters = function () {
    if (this.postered || !this.cells) return;
    var self = this;
    this.postered = true;
    this.cells.forEach(function (c) {
      var file = posterOf(c.panel.hand_on || c.panel.src);
      c.on.poster = file;
      var img = new Image();
      img.onload = function () {
        if (img.naturalWidth && !c.on.videoWidth) {
          c.ar = img.naturalWidth / img.naturalHeight;
          self.layout();
        }
      };
      img.src = file;
    });
  };

  // Sizes the grid so the whole stage stays within capVh of the viewport height.
  // row: panels side by side at equal height; lead: the first panel on the left, the others
  // in a 2x2 block at half height. On phones: 1 column for 1-2 panels, else 2 columns.
  Player.prototype.layout = function () {
    if (!this.cells) return;
    var ars = this.cells.map(function (c) { return c.ar; });
    var n = ars.length, g = this.grid;
    var cols, total, lead = this.layoutMode === "lead" && n >= 3;
    var inset = this.inset && n === 2;
    this.grid.classList.toggle("inset", inset);
    this.cells.forEach(function (c, i) {
      c.stack.style.setProperty("--ar", c.ar);
      c.cell.style.gridRow = "";
      c.cell.style.gridColumn = "";
      c.cell.classList.toggle("is-inset", inset && i === 0);
    });
    if (inset) {
      // Hero: the 3D view fills the stage; the input video sits as an inset in its corner.
      // cropTop (fraction of the frame height) trims the top of the 3D view in CSS.
      var arCrop = ars[1] / (1 - this.cropTop);
      this.cells[1].stack.style.setProperty("--ar", arCrop);
      this.cells[1].stack.classList.toggle("is-cropped", this.cropTop > 0);
      cols = "1fr";
      total = arCrop;
    } else if (mobileQuery.matches && n > 1) {
      // Phones: panels stacked in one column (2x2 blocks are too small to read at 390 px).
      cols = n <= 2 || lead ? "1fr" : "1fr 1fr";
      if (n > 2 && !lead && n % 2 === 1) this.cells[0].cell.style.gridColumn = "1 / -1";
      total = null;
    } else if (lead) {
      var a1 = ars[1];
      cols = ars[0] + "fr " + a1 / 2 + "fr " + a1 / 2 + "fr";
      this.cells[0].cell.style.gridRow = "span 2";
      total = ars[0] + a1;
    } else {
      cols = ars.map(function (a) { return a + "fr"; }).join(" ");
      total = ars.reduce(function (a, b) { return a + b; }, 0);
    }
    g.style.gridTemplateColumns = cols;
    var w = total ? "min(100%, calc(" + this.capVh + "vh * " + total.toFixed(4) + "))" : "100%";
    this.root.style.setProperty("--stage-w", w);
    this.contact.draw();
  };

  // Called when visibility (scroll or tab) changes: load on first need, play or pause.
  Player.prototype.update = function () {
    if (this.active && this.inView) this.attachPosters();
    if (this.wantsPlay()) {
      if (!this.loaded) this.load();
      this.allVideos().forEach(function (v) { if (v._seekReady) v.play().catch(function () {}); });
    } else {
      this.allVideos().forEach(function (v) { v.pause(); });
    }
    var playing = this.wantsPlay() || (!this.userPaused && this.userStarted);
    this.playBtn.hidden = playing || !this.active;
    this.stage.classList.toggle("is-paused", !playing);
    this.stage.setAttribute("aria-label", playing ? "Pause video" : "Play video");
    if (this.pauseBtn) {
      this.pauseBtn.textContent = playing ? "Pause" : "Play";
      this.pauseBtn.setAttribute("aria-pressed", playing ? "false" : "true");
    }
  };

  Player.prototype.togglePlay = function () {
    if (!this.userStarted) {
      this.userStarted = true;
      this.userPaused = false;
    } else {
      this.userPaused = !this.userPaused;
    }
    this.update();
  };

  // Attaches sources to the current cells (hand_off only once hands have been turned off).
  Player.prototype.load = function (startAt) {
    var self = this;
    var t0 = startAt || 0;
    var start = function () { return t0; };
    var autoplay = function () { return self.wantsPlay(); };
    this.loaded = true;
    this.cells.forEach(function (c) {
      setSource(c.on, c.panel.hand_on || c.panel.src, start, autoplay);
      if (self.pair && !self.handsOn) setSource(c.off, c.panel.hand_off, start, autoplay);
    });
  };

  Player.prototype.select = function (i, keepTime) {
    var self = this;
    var t = keepTime && this.cells ? this.master().currentTime : 0;
    var item = this.videos[i];
    this.idx = i;
    this.caption.textContent = item.caption || "";
    if (this.stageTitle) {
      this.stageTitle.textContent = item.label || "";
      if (item.id) this.stageTitle.appendChild(el("span", "stage-id", item.id));
    }
    var vnote = item.variants ? (this.variant in this.variantNotes ? this.variantNotes[this.variant] : this.variantNote) : "";
    var note = [item.note || "", vnote].filter(Boolean).join(" ");
    this.itemNote.textContent = note;
    this.itemNote.hidden = !note;
    if (this.handCtl) this.handCtl.setEnabled(hasPairs(sourcesOf(item, this.variant)));
    if (this.sceneCtl) {
      this.sceneCtl.setEnabled(!!item.variants);
      this.sceneCtl.setValue(this.variant);
    }
    this.build();
    this.contact.set(null);
    var src = sourcesOf(item, this.variant);
    loadContact(src.contact || src.contact_data ? src : item).then(function (data) { if (self.idx === i) self.contact.set(data); });
    if (this.loaded || this.wantsPlay()) this.load(t);
    this.update();
  };

  Player.prototype.setVariant = function (k) {
    if (k === this.variant) return;
    this.variant = k;
    this.select(this.idx, true);
  };

  Player.prototype.setHands = function (on) {
    if (on === this.handsOn || !this.pair) return;
    var self = this;
    var t = this.master().currentTime;
    this.handsOn = on;
    if (!on && this.loaded) {
      var autoplay = function () { return self.wantsPlay(); };
      this.cells.forEach(function (c) {
        setSource(c.off, c.panel.hand_off, function () { return self.master().currentTime || t; }, autoplay);
      });
    }
    this.applyHands();
  };

  // Shows hand_off videos only once all of them can seek, so a toggle never flashes black.
  Player.prototype.applyHands = function () {
    var showOff = this.showingOff();
    this.cells.forEach(function (c) { c.stack.classList.toggle("show-off", showOff); });
    this._shownOff = showOff;
    if (this.handCtl) this.handCtl.setValue(this.handsOn ? "on" : "off");
  };

  // One clock per player: every video follows the first panel's visible video, so panels
  // and the hidden half of each hand pair stay within DRIFT_S. A browser may pause hidden
  // muted videos; they are restarted here.
  Player.prototype.syncLoop = function () {
    var self = this;
    function tick() {
      if (self.cells && self.loaded) {
        if (self.showingOff() !== self._shownOff) {
          var from = self._shownOff ? self.cells[0].off : self.cells[0].on;
          self.cells.forEach(function (c) {
            var to = self._shownOff ? c.on : c.off;
            if (to._seekReady) to.currentTime = from.currentTime;
          });
          self.applyHands();
        }
        var m = self.master();
        if (self.wantsPlay() && m._seekReady && !m.paused && !m.seeking) {
          self.allVideos().forEach(function (v) {
            if (v === m || !v._seekReady || v.seeking) return;
            if (v.paused) v.play().catch(function () {});
            if (Math.abs(v.currentTime - m.currentTime) > DRIFT_S) v.currentTime = m.currentTime;
          });
        }
        if (m._seekReady) self.contact.seek(m.currentTime);
      }
      requestAnimationFrame(tick);
    }
    requestAnimationFrame(tick);
  };

  function makeFigure(figure) {
    var container = el("div", "paper-figure");
    var fig = el("figure", "figure");
    var img = el("img");
    img.src = figure.src;
    img.alt = figure.caption || "";
    img.loading = "lazy";
    img.addEventListener("load", function () {
      if (img.naturalHeight > img.naturalWidth) fig.classList.add("narrow");
    });
    fig.appendChild(img);
    if (figure.caption) fig.appendChild(el("figcaption", null, figure.caption));
    container.appendChild(fig);
    return container;
  }

  function appendSection(root, section, manifest, opts) {
    if (!section || !section.videos || !section.videos.length) return;
    if (section.videos.length === 1) {
      root.appendChild(new Player(section, manifest, opts, 0).root);
      return;
    }
    if (section.blurb) root.appendChild(el("p", "blurb", section.blurb));
    section.videos.forEach(function (item, i) {
      var clipSection = Object.assign({}, section, { videos: [item], blurb: null, note: null, figure: null });
      root.appendChild(new Player(clipSection, manifest, opts, i).root);
    });
    if (section.note) root.appendChild(el("p", "player-note section-note", section.note));
    if (section.figure) root.appendChild(makeFigure(section.figure));
  }

  function buildTabs(root, ids, byId, manifest) {
    var sections = ids.map(function (id) { return byId[id]; })
      .filter(function (s) { return s && s.videos && s.videos.length; });
    sections.forEach(function (s) {
      var panel = el("div", "tab-panel");
      panel.id = "panel-" + s.id;
      appendSection(panel, s, manifest);
      root.appendChild(panel);
    });
    // Keep older dataset links pointing at the section's open list.
    var legacy = /^#results-(.+)$/.exec(location.hash);
    if (legacy) {
      var target = document.getElementById("panel-" + legacy[1]);
      if (target) target.scrollIntoView();
    }
  }

  function setupCopy() {
    document.querySelectorAll("[data-copy]").forEach(function (b) {
      b.addEventListener("click", function () {
        var node = document.getElementById(b.dataset.copy);
        var done = function () {
          b.textContent = "Copied";
          setTimeout(function () { b.textContent = "Copy"; }, 1500);
        };
        if (navigator.clipboard && window.isSecureContext) {
          navigator.clipboard.writeText(node.textContent).then(done, function () {});
        } else {
          var r = document.createRange();
          r.selectNodeContents(node);
          var sel = window.getSelection();
          sel.removeAllRanges();
          sel.addRange(r);
          if (document.execCommand("copy")) done();
          sel.removeAllRanges();
        }
      });
    });
  }

  // Scroll reveal. Nothing is hidden at load: the first user scroll arms the reveal for the
  // [data-reveal] blocks still below the fold, which then fade in as they enter the view.
  // A page that is never scrolled (print, a static screenshot) shows everything as is.
  function setupReveal() {
    if (reduceMotion || !observer) return;
    var nodes = Array.prototype.slice.call(document.querySelectorAll("[data-reveal]"));
    var io = new IntersectionObserver(function (entries) {
      entries.forEach(function (e) {
        if (!e.isIntersecting) return;
        e.target.classList.add("is-in");
        io.unobserve(e.target);
      });
    }, { rootMargin: "0px 0px -6% 0px" });
    function arm() {
      window.removeEventListener("scroll", arm);
      var vh = window.innerHeight;
      nodes.forEach(function (n) {
        if (n.getBoundingClientRect().top > vh) {
          n.classList.add("reveal");
          io.observe(n);
        }
      });
    }
    window.addEventListener("scroll", arm, { passive: true });
    window.addEventListener("beforeprint", function () {
      nodes.forEach(function (n) { n.classList.add("is-in"); });
    });
  }

  // The top bar is transparent over the hero and gets a paper backdrop once the page scrolls.
  function setupNav() {
    var nav = document.querySelector(".topnav");
    if (!nav) return;
    // Phones: the section links open from a Menu button and close on pick.
    var toggle = nav.querySelector(".nav-toggle");
    if (toggle) {
      toggle.addEventListener("click", function () {
        var open = !nav.classList.contains("is-open");
        nav.classList.toggle("is-open", open);
        toggle.setAttribute("aria-expanded", open ? "true" : "false");
      });
      nav.querySelectorAll(".topnav-links a").forEach(function (a) {
        a.addEventListener("click", function () {
          nav.classList.remove("is-open");
          toggle.setAttribute("aria-expanded", "false");
        });
      });
    }
    function onScroll() { nav.classList.toggle("is-scrolled", window.scrollY > 8); }
    window.addEventListener("scroll", onScroll, { passive: true });
    onScroll();
  }

  document.addEventListener("DOMContentLoaded", function () {
    setupCopy();
    setupReveal();
    setupNav();
    loadManifest().then(function (manifest) {
      if (!manifest) {
        console.error("manifest not found: run python tools/sync_manifest.py");
        return;
      }
      var byId = {};
      manifest.sections.forEach(function (s) { byId[s.id] = s; });
      document.querySelectorAll("[data-section]").forEach(function (root) {
        var s = byId[root.dataset.section];
        var opts = { capVh: root.dataset.capVh ? +root.dataset.capVh : null, noControls: "noControls" in root.dataset,
          inset: "inset" in root.dataset, handKey: "handKey" in root.dataset,
          cropTop: root.dataset.cropTop ? +root.dataset.cropTop : 0, notesTo: root.dataset.notesTo || null };
        appendSection(root, s, manifest, opts);
      });
      document.querySelectorAll("[data-tabs]").forEach(function (root) {
        buildTabs(root, root.dataset.tabs.split(/\s+/), byId, manifest);
      });
    });
  });
})();
