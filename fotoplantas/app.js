/* Fotoplantas — floating-plant (Lemna) cover in tank photos, in the browser.
 * Pipeline per photo: EXIF date + QR tank ID -> perspective rectification of the
 * water area (4 corners, shared by the session: fixed camera) -> HSV threshold
 * classification (healthy / chlorotic / senescent / water) -> manual paint/erase
 * edits -> metrics -> approved photos exported as a ZIP (CSV, masks, overlays, config).
 * Photos are read from disk and never uploaded. Code comments in English; UI in Spanish.
 */
(function () {
  'use strict';

  var VERSION = '0.4.0';
  var CLASS_RGB = { 1: [60, 200, 60], 2: [255, 220, 0], 3: [255, 0, 255] };
  var CLASS_NAME = { 1: 'Verde sana', 2: 'Clorótica', 3: 'Senescente' };
  var MAX_RECT_SIDE = 1600;     // longest side of the rectified image (px)
  var QR_MAX_SIDE = 2000;       // resolution used to search the QR code
  var UNDO_MAX = 40;

  // Default thresholds (OpenCV HSV scale), calibrated on the first test photos
  var DEFAULT_PARAMS = {
    h_min: 24,          // below: brown/orange reflections of the tank bottom
    h_yel: 33,          // split chlorotic (below) / healthy green (above)
    h_max: 90,          // above: blue/cyan (air stone, sky reflections)
    s_min: 60, v_min: 60,
    sen_s_max: 50, sen_v_min: 150,         // senescent = pale and bright...
    sen_min_area: 12, sen_max_area: 400,   // ...and frond-sized (larger = glare)
    glare_flag_pct: 2,
    count_max_cover: 90
  };
  var PARAM_META = {
    h_min: ['Tono mínimo de planta (H)', 0, 60],
    h_yel: ['Límite clorótica / verde (H)', 15, 60],
    h_max: ['Tono máximo de planta (H)', 40, 120],
    s_min: ['Saturación mínima de planta (S)', 0, 255],
    v_min: ['Brillo mínimo de planta (V)', 0, 255],
    sen_s_max: ['Senescente: saturación máxima (S)', 0, 255],
    sen_v_min: ['Senescente: brillo mínimo (V)', 0, 255],
    sen_min_area: ['Senescente: área mínima (px)', 1, 100],
    sen_max_area: ['Senescente: área máxima (px)', 50, 3000],
    glare_flag_pct: ['Alerta de reflejo si supera (%)', 0, 20],
    count_max_cover: ['No estimar frondas si la cobertura supera (%)', 50, 100]
  };

  var S = {
    photos: [], idx: -1,
    roi: [],                    // water corners [x,y] in original px: TL, TR, BR, BL
    params: Object.assign({}, DEFAULT_PARAMS),
    frond: [],                  // areas (rectified px) of isolated fronds
    tanks: {},                  // tank ID -> treatment
    view: 'original', tool: 'corners',
    undo: [], exportedAt: 0, lastApproveAt: 0
  };

  var $ = function (id) { return document.getElementById(id); };
  var stage = $('stage'), canvas = $('canvas'), ctx = canvas.getContext('2d');
  function cur() { return S.idx >= 0 ? S.photos[S.idx] : null; }
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
  function nfmt(x, d) { return x == null || isNaN(x) ? '—' : (+x).toFixed(d).replace('.', ','); }
  function dist(a, b) { return Math.hypot(a[0] - b[0], a[1] - b[1]); }

  var flashT;
  function flash(txt, color) {
    var f = $('flash'); f.textContent = txt; f.style.background = color || '#3cc8a0';
    f.classList.add('on'); clearTimeout(flashT); flashT = setTimeout(function () { f.classList.remove('on'); }, 1300);
  }
  function msg(t) { $('stageMsg').textContent = t || ''; }

  // ── Geometry ─────────────────────────────────────────────────────
  // 3x3 homography mapping src -> dst from 4 point pairs (h33 = 1)
  function homography(src, dst) {
    var A = [], b = [];
    for (var i = 0; i < 4; i++) {
      var x = src[i][0], y = src[i][1], u = dst[i][0], v = dst[i][1];
      A.push([x, y, 1, 0, 0, 0, -u * x, -u * y]); b.push(u);
      A.push([0, 0, 0, x, y, 1, -v * x, -v * y]); b.push(v);
    }
    return solve(A, b).concat([1]);
  }
  function solve(A, b) {           // Gaussian elimination, partial pivoting
    var n = b.length, M = A.map(function (r, i) { return r.concat([b[i]]); }), r, c, k;
    for (c = 0; c < n; c++) {
      var p = c;
      for (r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[p][c])) p = r;
      var t = M[c]; M[c] = M[p]; M[p] = t;
      for (r = c + 1; r < n; r++) { var f = M[r][c] / M[c][c]; for (k = c; k <= n; k++) M[r][k] -= f * M[c][k]; }
    }
    var x = new Array(n).fill(0);
    for (r = n - 1; r >= 0; r--) { var s = M[r][n]; for (k = r + 1; k < n; k++) s -= M[r][k] * x[k]; x[r] = s / M[r][r]; }
    return x;
  }

  // ── Persistence (autosave in this browser) ───────────────────────
  // Session config (contour, thresholds, frond calibration, tank table, operator) -> localStorage.
  // Per-photo annotations, keyed by file name (tank, manual edits, approval) -> IndexedDB,
  // since edit masks are too large for localStorage. Edits are stored sparse (index + value).
  var LS_CFG = 'fp.config.v1', LS_WHO = 'fp.operator';
  function roiKey() { return JSON.stringify(S.roi.map(function (q) { return [Math.round(q[0] * 10) / 10, Math.round(q[1] * 10) / 10]; })); }
  function stateKey() { return roiKey() + '|' + JSON.stringify(S.params); }
  var cfgT;
  function saveConfig() {
    clearTimeout(cfgT);
    cfgT = setTimeout(function () {
      try {
        localStorage.setItem(LS_CFG, JSON.stringify({ roi: S.roi, params: S.params, frond: S.frond, tanks: S.tanks }));
        localStorage.setItem(LS_WHO, $('operator').value);
      } catch (e) { /* storage full or private mode: the ZIP still works */ }
    }, 250);
  }
  function loadConfig() {
    try {
      var c = JSON.parse(localStorage.getItem(LS_CFG) || 'null');
      if (c) {
        if (Array.isArray(c.roi) && (c.roi.length === 4)) S.roi = c.roi;
        if (c.params) S.params = Object.assign({}, DEFAULT_PARAMS, c.params);
        if (Array.isArray(c.frond)) S.frond = c.frond;
        if (c.tanks) S.tanks = c.tanks;
      }
      $('operator').value = localStorage.getItem(LS_WHO) || '';
    } catch (e) { /* ignore corrupt storage */ }
    $('tankTable').value = Object.keys(S.tanks).map(function (k) { return k + ',' + S.tanks[k]; }).join('\n');
  }
  var dbP = null;
  function db() {
    if (!dbP) dbP = new Promise(function (res, rej) {
      var r = indexedDB.open('fotoplantas', 1);
      r.onupgradeneeded = function () { r.result.createObjectStore('photos'); };
      r.onsuccess = function () { res(r.result); };
      r.onerror = function () { rej(r.error); };
    });
    return dbP;
  }
  function dbReq(mode, fn) {
    return db().then(function (d) {
      return new Promise(function (res) {
        var tx = d.transaction('photos', mode), q = fn(tx.objectStore('photos'));
        tx.oncomplete = function () { res(q && q.result); };
        tx.onerror = tx.onabort = function () { res(null); };
      });
    }).catch(function () { return null; });
  }
  function dbGet(k) { return dbReq('readonly', function (st) { return st.get(k); }); }
  function dbPut(k, v) { return dbReq('readwrite', function (st) { return st.put(v, k); }); }
  function dbClear() { return dbReq('readwrite', function (st) { return st.clear(); }); }
  function sparseEdits(p) {
    var idx = [], val = [];
    for (var i = 0; i < p.edits.length; i++) if (p.edits[i] >= 0) { idx.push(i); val.push(p.edits[i]); }
    return idx.length ? { W: p.rect.W, H: p.rect.H, roi: roiKey(), idx: Int32Array.from(idx), val: Int8Array.from(val) } : null;
  }
  function savePhoto(p) {
    if (!p) return;
    clearTimeout(p._saveT);
    p._saveT = setTimeout(function () {
      var rec = { name: p.name, size: p.file.size, tank: p.tank, tankSource: p.tankSource,
        approvedKey: p.approved ? stateKey() : null, updated: Date.now(),
        edits: p.rect && p.edits ? sparseEdits(p) : (p.saved && p.saved.edits) || null };
      p.saved = rec;
      dbPut(p.name, rec);
    }, 400);
  }
  function restoreEdits(p) {   // called right after rectification
    var e = p.saved && p.saved.edits;
    if (!e || e.W !== p.rect.W || e.H !== p.rect.H || e.roi !== roiKey()) return;
    for (var i = 0; i < e.idx.length; i++) p.edits[e.idx[i]] = e.val[i];
  }

  // ── Loading photos ───────────────────────────────────────────────
  function isImage(f) { return /^image\//.test(f.type) || /\.(jpe?g|png|webp|bmp|tiff?)$/i.test(f.name); }
  async function addFiles(list) {
    var files = Array.prototype.filter.call(list, isImage), added = 0;
    for (var i = 0; i < files.length; i++) {
      var f = files[i];
      if (S.photos.some(function (p) { return p.name === f.name; })) continue;
      msg('Leyendo ' + (i + 1) + '/' + files.length + ': ' + f.name + ' (fecha y QR)…');
      try { S.photos.push(await loadPhoto(f)); added++; }
      catch (e) { flash('No se pudo leer ' + f.name, '#f07070'); }
    }
    msg('');
    var restored = S.photos.filter(function (p) { return p.restored && !p.results; });
    if (restored.length && S.roi.length === 4) restored.forEach(ensureAnalysis);
    if (restored.length) flash(restored.length + ' foto(s) con anotaciones recuperadas', '#3cc8a0');
    S.photos.sort(function (a, b) { return (a.date - b.date) || a.name.localeCompare(b.name, undefined, { numeric: true }); });
    if (added && !restored.length) flash(added + ' foto(s) cargadas', '#52c98a');
    if (S.idx < 0 && S.photos.length) show(0); else renderAll();
  }
  async function loadPhoto(file) {
    var bmp = await createImageBitmap(file);
    var p = { file: file, name: file.name, bmp: bmp, w: bmp.width, h: bmp.height, date: null, dateSource: 'exif',
      tank: '', tankSource: 'manual', rect: null, auto: null, edits: null, glarePct: 0, results: null, approved: false };
    try { var ex = await exifr.parse(file, ['DateTimeOriginal', 'CreateDate']); p.date = ex && (ex.DateTimeOriginal || ex.CreateDate) || null; }
    catch (e) { /* no EXIF */ }
    if (!p.date) { p.date = new Date(file.lastModified); p.dateSource = 'archivo'; }
    var qr = readQR(bmp);
    if (qr) { p.tank = qr; p.tankSource = 'qr'; }
    var rec = await dbGet(file.name);
    if (rec) {
      p.saved = rec; p.restored = !!(rec.tank || rec.approvedKey || rec.edits);
      if (!qr && rec.tank) { p.tank = rec.tank; p.tankSource = rec.tankSource || 'manual'; }
      p.approved = !!rec.approvedKey && rec.approvedKey === stateKey();
    }
    return p;
  }
  function readQR(bmp) {
    var big = Math.max(bmp.width, bmp.height), scales = [Math.min(1, QR_MAX_SIDE / big)];
    if (scales[0] < 1 && big <= 4800) scales.push(1);
    for (var i = 0; i < scales.length; i++) {
      var w = Math.round(bmp.width * scales[i]), h = Math.round(bmp.height * scales[i]);
      var c = document.createElement('canvas'); c.width = w; c.height = h;
      var cx = c.getContext('2d', { willReadFrequently: true }); cx.drawImage(bmp, 0, 0, w, h);
      var code = jsQR(cx.getImageData(0, 0, w, h).data, w, h, { inversionAttempts: 'attemptBoth' });
      if (code && code.data) return code.data.trim();
    }
    return null;
  }

  // ── Rectification + classification ───────────────────────────────
  function rectify(p) {
    var r = S.roi, W = Math.max(dist(r[0], r[1]), dist(r[3], r[2])), H = Math.max(dist(r[0], r[3]), dist(r[1], r[2]));
    var k = Math.min(1, MAX_RECT_SIDE / Math.max(W, H)); W = Math.round(W * k); H = Math.round(H * k);
    var Hm = homography([[0, 0], [W, 0], [W, H], [0, H]], r);   // rectified -> original
    var c = document.createElement('canvas'); c.width = p.w; c.height = p.h;
    var cx = c.getContext('2d', { willReadFrequently: true }); cx.drawImage(p.bmp, 0, 0);
    var sd = cx.getImageData(0, 0, p.w, p.h).data, out = new Uint8ClampedArray(W * H * 4), pw = p.w;
    for (var v = 0; v < H; v++) for (var u = 0; u < W; u++) {
      var den = Hm[6] * u + Hm[7] * v + Hm[8];
      var x = (Hm[0] * u + Hm[1] * v + Hm[2]) / den, y = (Hm[3] * u + Hm[4] * v + Hm[5]) / den;
      var x0 = Math.floor(x), y0 = Math.floor(y), o = (v * W + u) * 4;
      out[o + 3] = 255;
      if (x0 < 0 || y0 < 0 || x0 >= p.w - 1 || y0 >= p.h - 1) continue;
      var fx = x - x0, fy = y - y0, i00 = (y0 * pw + x0) * 4, i10 = i00 + 4, i01 = i00 + pw * 4, i11 = i01 + 4;
      for (var j = 0; j < 3; j++)
        out[o + j] = (sd[i00 + j] * (1 - fx) + sd[i10 + j] * fx) * (1 - fy) + (sd[i01 + j] * (1 - fx) + sd[i11 + j] * fx) * fy;
    }
    p.rect = { W: W, H: H, rgba: out };
    p.edits = new Int8Array(W * H).fill(-1);
    restoreEdits(p);
    p.auto = null;
  }

  // Connected components (8-neighbourhood) of a binary mask
  function components(mask, W, H) {
    var lab = new Int32Array(W * H), sizes = [0], stack = new Int32Array(W * H), next = 1;
    for (var i = 0; i < mask.length; i++) {
      if (!mask[i] || lab[i]) continue;
      var sp = 0, size = 0; stack[sp++] = i; lab[i] = next;
      while (sp) {
        var j = stack[--sp]; size++;
        var x = j % W, y = (j - x) / W;
        for (var dy = -1; dy <= 1; dy++) {
          var yy = y + dy; if (yy < 0 || yy >= H) continue;
          for (var dx = -1; dx <= 1; dx++) {
            var xx = x + dx; if (xx < 0 || xx >= W) continue;
            var k = yy * W + xx;
            if (mask[k] && !lab[k]) { lab[k] = next; stack[sp++] = k; }
          }
        }
      }
      sizes.push(size); next++;
    }
    return { lab: lab, sizes: sizes };
  }

  function classify(p) {
    var W = p.rect.W, H = p.rect.H, rgba = p.rect.rgba, n = W * H, P = S.params;
    var out = new Uint8Array(n), pale = new Uint8Array(n);
    for (var i = 0; i < n; i++) {
      var r = rgba[i * 4], g = rgba[i * 4 + 1], b = rgba[i * 4 + 2];
      var mx = Math.max(r, g, b), mn = Math.min(r, g, b), d = mx - mn;
      var s = mx ? 255 * d / mx : 0, h = 0;            // OpenCV-like HSV
      if (d > 0) {
        if (mx === r) h = 60 * (((g - b) / d) % 6); else if (mx === g) h = 60 * ((b - r) / d + 2); else h = 60 * ((r - g) / d + 4);
        if (h < 0) h += 360;
      }
      h = Math.round(h / 2) % 180; s = Math.round(s);
      if (s >= P.s_min && mx >= P.v_min && h >= P.h_min && h <= P.h_max) out[i] = h >= P.h_yel ? 1 : 2;
      if (s < P.sen_s_max && mx >= P.sen_v_min) pale[i] = 1;
    }
    var cc = components(pale, W, H), glare = 0;      // small pale blobs = senescent fronds; large = glare
    for (i = 0; i < n; i++) {
      var l = cc.lab[i]; if (!l) continue;
      var sz = cc.sizes[l];
      if (sz >= P.sen_min_area && sz <= P.sen_max_area) out[i] = 3;
      else if (sz > P.sen_max_area) glare++;
    }
    p.auto = out; p.glarePct = 100 * glare / n;
  }

  function ensureAnalysis(p) {
    if (S.roi.length !== 4) return false;
    if (!p.rect) rectify(p);
    if (!p.auto) classify(p);
    compute(p);
    return true;
  }
  function label(p, i) { return p.edits[i] >= 0 ? p.edits[i] : p.auto[i]; }

  // ── Metrics ──────────────────────────────────────────────────────
  function frondArea() {
    if (S.frond.length < 3) return null;
    var s = S.frond.slice().sort(function (a, b) { return a - b; });
    return s[Math.floor(s.length / 2)];
  }
  function compute(p) {
    var n = p.auto.length, c = [0, 0, 0, 0], ed = 0;
    for (var i = 0; i < n; i++) { c[label(p, i)]++; if (p.edits[i] >= 0) ed++; }
    var pct = function (k) { return 100 * c[k] / n; };
    var cover = pct(1) + pct(2) + pct(3), fa = frondArea(), nf = null, method = 'no_disponible';
    if (fa && cover <= S.params.count_max_cover) { nf = Math.round((c[1] + c[2] + c[3]) / fa); method = 'estimado'; }
    var flags = [];
    if (!p.tank) flags.push('sin_pecera');
    else if (p.tankSource !== 'qr') flags.push('pecera_manual');
    if (p.glarePct > S.params.glare_flag_pct) flags.push('reflejo');
    if (p.dateSource !== 'exif') flags.push('fecha_de_archivo');
    p.results = { pct_cobertura: cover, pct_verde: pct(1), pct_clorotica: pct(2), pct_senescente: pct(3),
      n_frondas: nf, metodo_conteo: method, pct_corregido_manual: 100 * ed / n, pct_reflejo: p.glarePct, flags: flags };
  }
  function invalidate(keepRect) {
    S.photos.forEach(function (p) {
      if (!keepRect) { p.rect = null; p.edits = null; }
      p.auto = null; p.results = null; p.approved = false;
      savePhoto(p);
    });
    S.undo = [];
  }

  // ── View: zoom / pan (CSS transform on the canvas) ───────────────
  var vw = { s: 1, tx: 0, ty: 0 };
  function applyView() {
    canvas.style.transform = 'translate(' + vw.tx + 'px,' + vw.ty + 'px) scale(' + vw.s + ')';
    updateBrush();
  }
  function fit() {
    var W = stage.clientWidth, H = stage.clientHeight;
    if (!canvas.width) return;
    vw.s = Math.min(W / canvas.width, H / canvas.height);
    vw.tx = (W - canvas.width * vw.s) / 2; vw.ty = (H - canvas.height * vw.s) / 2; applyView();
  }
  function zoomAt(f, cx, cy) {
    var s2 = Math.max(0.05, Math.min(40, vw.s * f));
    vw.tx = cx - (cx - vw.tx) * s2 / vw.s; vw.ty = cy - (cy - vw.ty) * s2 / vw.s; vw.s = s2; applyView();
  }
  function toImg(e) {   // client coords -> canvas pixel coords
    var b = stage.getBoundingClientRect();
    return [(e.clientX - b.left - vw.tx) / vw.s, (e.clientY - b.top - vw.ty) / vw.s];
  }

  // ── Rendering ────────────────────────────────────────────────────
  function show(i, keepView) {
    if (!S.photos.length) return;
    S.idx = Math.max(0, Math.min(S.photos.length - 1, i));
    stage.classList.add('has-photo'); $('zoombox').hidden = false;
    draw(!keepView);
    renderAll();
  }
  function draw(refit) {
    var p = cur(); if (!p) return;
    var size = canvas.width + 'x' + canvas.height;
    if (S.view === 'analysis' && !ensureAnalysis(p)) {
      setView('original'); flash('Primero marcá las 4 esquinas del agua', '#f4a261');
    }
    if (S.view === 'analysis') drawAnalysis(p); else drawOriginal(p);
    if (refit || size !== canvas.width + 'x' + canvas.height) fit();
  }
  function drawOriginal(p) {
    canvas.width = p.w; canvas.height = p.h;
    ctx.drawImage(p.bmp, 0, 0);
    var r = S.roi, lw = Math.max(2, p.w / 500);
    ctx.lineWidth = lw; ctx.strokeStyle = '#3cc8a0'; ctx.fillStyle = '#3cc8a0';
    if (r.length) {
      ctx.beginPath(); ctx.moveTo(r[0][0], r[0][1]);
      for (var i = 1; i < r.length; i++) ctx.lineTo(r[i][0], r[i][1]);
      if (r.length === 4) ctx.closePath();
      ctx.stroke();
      ctx.font = '600 ' + Math.round(lw * 9) + 'px Barlow, sans-serif';
      r.forEach(function (q, k) {
        ctx.beginPath(); ctx.arc(q[0], q[1], lw * 4, 0, 7); ctx.fill();
        ctx.fillText(String(k + 1), q[0] + lw * 6, q[1] - lw * 6);
      });
    }
    var names = ['superior izquierda', 'superior derecha', 'inferior derecha', 'inferior izquierda'];
    if (r.length < 4) msg('Contorno: clic en la esquina ' + names[r.length] + ' del agua (' + (r.length + 1) + '/4)');
    else msg(S.tool === 'corners' ? 'Contorno listo. Arrastrá una esquina para ajustarlo, o pasá a «Analizada» (V).' : '');
  }
  function drawAnalysis(p) {
    var W = p.rect.W, H = p.rect.H, rgba = p.rect.rgba, a = $('opacity').value / 100, ed = p.edits;
    canvas.width = W; canvas.height = H;
    var img = ctx.createImageData(W, H), d = img.data, dark = 1 - a * 0.7;
    for (var i = 0, n = W * H; i < n; i++) {
      var o = i * 4, k = ed[i] >= 0 ? ed[i] : p.auto[i];
      if (k === 0) { d[o] = rgba[o] * dark; d[o + 1] = rgba[o + 1] * dark; d[o + 2] = rgba[o + 2] * dark; }
      else { var c = CLASS_RGB[k]; d[o] = rgba[o] * (1 - a) + c[0] * a; d[o + 1] = rgba[o + 1] * (1 - a) + c[1] * a; d[o + 2] = rgba[o + 2] * (1 - a) + c[2] * a; }
      if (ed[i] >= 0 && a > 0) {   // outline of manually edited regions
        var x = i % W;
        if (x === 0 || x === W - 1 || i < W || i >= n - W || ed[i - 1] < 0 || ed[i + 1] < 0 || ed[i - W] < 0 || ed[i + W] < 0) {
          d[o] = 0; d[o + 1] = 229; d[o + 2] = 255;
        }
      }
      d[o + 3] = 255;
    }
    ctx.putImageData(img, 0, 0);
    msg(S.tool === 'frond' ? 'Fronda: clic sobre una fronda aislada (' + S.frond.length + ' registradas)' : '');
  }

  function renderAll() { saveConfig(); renderNav(); renderBoxes(); renderList(); renderSide(); setToolUI(); }
  function renderNav() {
    var p = cur(), n = S.photos.length;
    $('curIdx').textContent = p ? (S.idx + 1) + ' / ' + n : '—';
    $('fname').textContent = p ? p.name : '';
    $('doneN').textContent = S.photos.filter(function (q) { return q.approved; }).length + '/' + n;
    $('bPrev').disabled = !p || S.idx === 0; $('bNext').disabled = !p || S.idx >= n - 1; $('bApprove').disabled = !p;
    stage.classList.toggle('done', !!(p && p.approved));
  }
  function tankOptions(sel) {
    var keys = Object.keys(S.tanks);
    if (!keys.length) for (var i = 1; i <= 35; i++) keys.push('P' + String(i).padStart(2, '0'));
    if (sel && keys.indexOf(sel) < 0) keys.unshift(sel);
    return '<option value="">— elegir —</option>' + keys.map(function (k) {
      return '<option' + (k === sel ? ' selected' : '') + '>' + esc(k) + '</option>'; }).join('');
  }
  function renderBoxes() {
    var p = cur(), r = p && p.results;
    var row = function (lbl, val, cls) { return '<tr' + (cls ? ' class="' + cls + '"' : '') + '><td>' + lbl + '</td><td>' + val + '</td></tr>'; };
    var dot = function (v) { return '<i class="dot" style="background:var(' + v + ')"></i>'; };
    $('coverTable').innerHTML = r
      ? row(dot('--c-sana') + 'Verde sana', nfmt(r.pct_verde, 1) + ' %') + row(dot('--c-clor') + 'Clorótica', nfmt(r.pct_clorotica, 1) + ' %') +
        row(dot('--c-sen') + 'Senescente', nfmt(r.pct_senescente, 1) + ' %') + row('Cobertura total', nfmt(r.pct_cobertura, 1) + ' %', 'tot')
      : '<tr><td class="status">' + (p ? 'Marcá el contorno y abrí la vista «Analizada».' : 'Sin foto.') + '</td></tr>';
    $('tankTableView').innerHTML = p
      ? '<tr><td>Pecera</td><td><select id="tankSel">' + tankOptions(p.tank) + '</select></td></tr>' +
        row('Origen', p.tankSource === 'qr' ? 'código QR' : 'manual') +
        row('Tratamiento', esc(S.tanks[p.tank] || '—')) +
        row('Fecha', esc(fmtDate(p.date)) + (p.dateSource !== 'exif' ? ' <span class="warn">(archivo)</span>' : '')) +
        row('N° frondas', r ? (r.n_frondas == null ? '—' : r.n_frondas.toLocaleString('es-AR')) + ' <span class="status">(' + r.metodo_conteo + ')</span>' : '—')
      : '';
    var ts = $('tankSel');
    if (ts) ts.onchange = function () { p.tank = ts.value; p.tankSource = 'manual'; if (p.results) compute(p); savePhoto(p); renderAll(); };
    $('qcTable').innerHTML = r ? row('Corregido a mano', nfmt(r.pct_corregido_manual, 2) + ' %') + row('Reflejo detectado', nfmt(r.pct_reflejo, 1) + ' %') : '';
    $('flags').textContent = r && r.flags.length ? '⚠ ' + r.flags.join(' · ') : '';
  }
  function renderList() {
    var tb = $('listBody');
    if (!S.photos.length) { tb.innerHTML = '<tr><td colspan="12" class="empty">Todavía no hay fotos cargadas.</td></tr>'; $('listCount').textContent = ''; return; }
    tb.innerHTML = S.photos.map(function (p, i) {
      var r = p.results, f = function (k) { return r ? nfmt(r[k], 1) : '—'; };
      return '<tr data-i="' + i + '"' + (i === S.idx ? ' class="cur"' : '') + '><td>' + (i + 1) + '</td><td>' + esc(p.name) + '</td><td>' + esc(p.tank || '—') +
        '</td><td>' + esc(S.tanks[p.tank] || '') + '</td><td>' + esc(fmtDate(p.date).slice(0, 16)) + '</td><td class="num">' + f('pct_cobertura') +
        '</td><td class="num">' + f('pct_verde') + '</td><td class="num">' + f('pct_clorotica') + '</td><td class="num">' + f('pct_senescente') +
        '</td><td class="num">' + (r && r.n_frondas != null ? r.n_frondas : '—') + '</td><td class="warn">' + (r ? esc(r.flags.join(', ')) : '') +
        '</td><td class="' + (p.approved ? 'ok' : 'status') + '">' + (p.approved ? '✓ aprobada' : r ? 'analizada' : 'pendiente') + '</td></tr>';
    }).join('');
    $('listCount').textContent = '(' + S.photos.length + ')';
  }
  function renderSide() {
    $('roiInfo').innerHTML = S.roi.length === 4
      ? '<b>Listo</b> · se aplica a todas las fotos (cámara fija). Cambiarlo recalcula todo y borra las correcciones.'
      : 'Marcá las 4 esquinas del agua (' + S.roi.length + '/4) en la vista Original.';
    var fa = frondArea();
    $('frondInfo').innerHTML = S.frond.length
      ? '<b>' + S.frond.length + '</b> frondas · mediana <b>' + (fa ? fa + ' px' : '(mínimo 3)') + '</b><br><span class="status">' + S.frond.join(', ') + '</span>'
      : 'Sin calibrar: el número de frondas no se estima. Usá ◉ y hacé clic en 5 o más frondas aisladas.';
  }

  // ── Tools ────────────────────────────────────────────────────────
  function setView(v) { S.view = v; document.querySelectorAll('[data-view]').forEach(function (b) { b.classList.toggle('on', b.dataset.view === v); }); }
  function setTool(t) {
    S.tool = t;
    var needs = { corners: 'original', paint: 'analysis', erase: 'analysis', frond: 'analysis' }[t];
    if (needs && needs !== S.view) { setView(needs); draw(true); }
    else if (cur()) draw(false);
    setToolUI();
  }
  function setToolUI() {
    document.querySelectorAll('[data-tool]').forEach(function (b) { b.classList.toggle('on', b.dataset.tool === S.tool); });
    document.querySelectorAll('[data-view]').forEach(function (b) { b.classList.toggle('on', b.dataset.view === S.view); });
    stage.className = stage.className.replace(/\bt-\w+/g, '').trim() + ' t-' + (spaceDown ? 'pan' : S.tool);
    $('btnUndo').disabled = !S.undo.length;
  }

  // brush outline that follows the pointer (radius in rectified px)
  var lastPt = null;
  function updateBrush() {
    var br = $('brush'), on = lastPt && S.view === 'analysis' && (S.tool === 'paint' || S.tool === 'erase') && !spaceDown;
    br.style.display = on ? 'block' : 'none'; if (!on) return;
    var d = 2 * $('radius').value * vw.s;
    br.style.width = br.style.height = d + 'px';
    br.style.left = (lastPt[0] - d / 2) + 'px'; br.style.top = (lastPt[1] - d / 2) + 'px';
    br.classList.toggle('erase', S.tool === 'erase');
  }

  var stroke = null;     // {p, changed: Map(index -> previous edit value)}
  function paintAt(p, x, y) {
    var r = +$('radius').value, val = S.tool === 'erase' ? 0 : +$('paintClass').value, W = p.rect.W, H = p.rect.H;
    var x0 = Math.max(0, Math.floor(x - r)), x1 = Math.min(W - 1, Math.ceil(x + r));
    var y0 = Math.max(0, Math.floor(y - r)), y1 = Math.min(H - 1, Math.ceil(y + r));
    for (var yy = y0; yy <= y1; yy++) for (var xx = x0; xx <= x1; xx++) {
      if ((xx - x) * (xx - x) + (yy - y) * (yy - y) > r * r) continue;
      var k = yy * W + xx;
      if (p.edits[k] === val) continue;
      if (!stroke.changed.has(k)) stroke.changed.set(k, p.edits[k]);
      p.edits[k] = val;
    }
    p.approved = false;
    requestDraw();
  }
  function paintLine(p, a, b) {   // interpolate so fast strokes have no gaps
    var steps = Math.max(1, Math.ceil(dist(a, b) / Math.max(1, $('radius').value / 2)));
    for (var i = 1; i <= steps; i++) paintAt(p, a[0] + (b[0] - a[0]) * i / steps, a[1] + (b[1] - a[1]) * i / steps);
  }
  var drawQueued = false;
  function requestDraw() {
    if (drawQueued) return; drawQueued = true;
    requestAnimationFrame(function () { drawQueued = false; var p = cur(); if (p && S.view === 'analysis') drawAnalysis(p); });
  }
  function endStroke() {
    if (!stroke) return;
    if (stroke.changed.size) {
      S.undo.push({ p: stroke.p, idx: Int32Array.from(stroke.changed.keys()), prev: Int8Array.from(stroke.changed.values()) });
      if (S.undo.length > UNDO_MAX) S.undo.shift();
      compute(stroke.p); savePhoto(stroke.p); renderAll();
    }
    stroke = null;
  }
  function undo() {
    var u = S.undo.pop(); if (!u) { flash('Nada para deshacer', '#92b8cc'); return; }
    if (u.p.edits) for (var i = 0; i < u.idx.length; i++) u.p.edits[u.idx[i]] = u.prev[i];
    u.p.approved = false;
    var j = S.photos.indexOf(u.p);
    if (j !== S.idx) { S.idx = j; setView('analysis'); draw(true); }
    compute(u.p); savePhoto(u.p); requestDraw(); renderAll(); flash('Deshecho', '#92b8cc');
  }

  function calibrateFrond(p, x, y) {
    var W = p.rect.W, H = p.rect.H, i0 = Math.round(y) * W + Math.round(x);
    if (x < 0 || y < 0 || x >= W || y >= H || !label(p, i0)) { flash('Ese punto no es planta', '#f4a261'); return; }
    var mask = new Uint8Array(W * H);
    for (var i = 0; i < mask.length; i++) mask[i] = label(p, i) > 0 ? 1 : 0;
    var cc = components(mask, W, H), area = cc.sizes[cc.lab[i0]], med = frondArea();
    if ((med && area > 3 * med) || area > 3000) { flash('Descartado: ' + area + ' px parece un grupo, no una fronda aislada', '#f4a261'); return; }
    S.frond.push(area);
    flash('Fronda: ' + area + ' px', '#3cc8a0');
    S.photos.forEach(function (q) { if (q.auto) compute(q); });
    renderAll(); drawAnalysis(p);
  }

  // ── Pointer events on the stage ──────────────────────────────────
  var drag = null, spaceDown = false;
  stage.addEventListener('pointerdown', function (e) {
    var p = cur(); if (!p) return;
    // clicks on overlaid controls (zoom buttons) must reach the button, not the image
    if (e.target.closest('button, .zoombox')) return;
    stage.setPointerCapture(e.pointerId);
    var pt = toImg(e);
    if (e.button === 1 || e.button === 2 || spaceDown || S.tool === 'pan') {
      drag = { pan: true, x: e.clientX, y: e.clientY, tx: vw.tx, ty: vw.ty }; stage.classList.add('panning'); e.preventDefault(); return;
    }
    if (e.button !== 0) return;
    if (S.view === 'original' && S.tool === 'corners') {
      var tol = 14 / vw.s, hit = -1;
      S.roi.forEach(function (q, k) { if (dist(q, pt) < tol) hit = k; });
      if (hit >= 0) { drag = { corner: hit }; return; }
      if (S.roi.length < 4) {
        S.roi.push(pt);
        if (S.roi.length === 4) { invalidate(); flash('Contorno listo', '#52c98a'); }
        drawOriginal(p); renderAll();
      }
    } else if (S.view === 'analysis' && (S.tool === 'paint' || S.tool === 'erase')) {
      stroke = { p: p, changed: new Map() }; drag = { paint: true, last: pt }; paintAt(p, pt[0], pt[1]);
    } else if (S.view === 'analysis' && S.tool === 'frond') {
      calibrateFrond(p, pt[0], pt[1]);
    }
  });
  stage.addEventListener('pointermove', function (e) {
    var b = stage.getBoundingClientRect();
    lastPt = !drag && e.target.closest('button, .zoombox') ? null : [e.clientX - b.left, e.clientY - b.top]; updateBrush();
    if (!drag) return;
    var p = cur(), pt = toImg(e);
    if (drag.pan) { vw.tx = drag.tx + e.clientX - drag.x; vw.ty = drag.ty + e.clientY - drag.y; applyView(); }
    else if (drag.corner != null) { S.roi[drag.corner] = pt; drag.moved = true; drawOriginal(p); }
    else if (drag.paint) { paintLine(p, drag.last, pt); drag.last = pt; }
  });
  function pointerUp() {
    if (!drag) return;
    if (drag.corner != null && drag.moved) { invalidate(); flash('Contorno ajustado: se recalculan todas las fotos', '#f4a261'); renderAll(); }
    if (drag.paint) endStroke();
    stage.classList.remove('panning'); drag = null;
  }
  stage.addEventListener('pointerup', pointerUp);
  stage.addEventListener('pointercancel', pointerUp);
  stage.addEventListener('pointerleave', function () { lastPt = null; updateBrush(); });
  stage.addEventListener('contextmenu', function (e) { e.preventDefault(); });
  stage.addEventListener('wheel', function (e) {
    if (!cur()) return; e.preventDefault();
    var b = stage.getBoundingClientRect(); zoomAt(e.deltaY < 0 ? 1.2 : 1 / 1.2, e.clientX - b.left, e.clientY - b.top);
  }, { passive: false });
  window.addEventListener('resize', function () { if (cur()) fit(); });

  // drag & drop of files / folders
  ['dragenter', 'dragover'].forEach(function (t) { stage.addEventListener(t, function (e) { e.preventDefault(); stage.classList.add('dragover'); }); });
  ['dragleave', 'drop'].forEach(function (t) { stage.addEventListener(t, function () { stage.classList.remove('dragover'); }); });
  stage.addEventListener('drop', async function (e) {
    e.preventDefault();
    var items = e.dataTransfer.items, files = [];
    if (items && items[0] && items[0].webkitGetAsEntry) {
      var entries = Array.prototype.map.call(items, function (it) { return it.webkitGetAsEntry(); }).filter(Boolean);
      for (var i = 0; i < entries.length; i++) files = files.concat(await walk(entries[i]));
    } else files = Array.prototype.slice.call(e.dataTransfer.files);
    addFiles(files);
  });
  function walk(entry) {
    return new Promise(function (res) {
      if (entry.isFile) entry.file(function (f) { res([f]); }, function () { res([]); });
      else if (entry.isDirectory) {
        var rd = entry.createReader(), all = [];
        (function more() {
          rd.readEntries(async function (es) {
            if (!es.length) { var out = []; for (var i = 0; i < all.length; i++) out = out.concat(await walk(all[i])); res(out); }
            else { all = all.concat(Array.prototype.slice.call(es)); more(); }
          }, function () { res([]); });
        })();
      } else res([]);
    });
  }

  // ── Buttons ──────────────────────────────────────────────────────
  $('btnOpen').onclick = $('bMore').onclick = function () { $('fileInput').click(); };
  $('btnOpenDir').onclick = function () { $('dirInput').click(); };
  $('fileInput').onchange = function (e) { addFiles(e.target.files); e.target.value = ''; };
  $('dirInput').onchange = function (e) { addFiles(e.target.files); e.target.value = ''; };
  $('btnExamples').onclick = async function () {
    msg('Cargando fotos de ejemplo…'); var files = [];
    for (var i = 1; i <= 5; i++) {
      var r = await fetch('ejemplos/f' + i + '.jpg');
      files.push(new File([await r.blob()], 'ejemplo_' + i + '.jpg', { type: 'image/jpeg', lastModified: Date.now() }));
    }
    addFiles(files);
  };
  document.querySelectorAll('[data-view]').forEach(function (b) {
    b.onclick = function () {
      setView(b.dataset.view);
      if (S.view === 'original' && S.tool !== 'pan') S.tool = 'corners';
      if (S.view === 'analysis' && (S.tool === 'corners')) S.tool = 'paint';
      draw(true); renderAll();
    };
  });
  document.querySelectorAll('[data-tool]').forEach(function (b) { b.onclick = function () { setTool(b.dataset.tool); }; });
  $('btnRoi').onclick = function () { setTool('corners'); };
  $('btnRoiReset').onclick = function () {
    if (S.photos.some(function (p) { return p.edits && p.edits.some(function (v) { return v >= 0; }); }) &&
        !confirm('Rehacer el contorno borra las correcciones con pincel y las aprobaciones de todas las fotos. ¿Seguir?')) return;
    S.roi = []; invalidate(); setView('original'); S.tool = 'corners'; draw(true); renderAll();
  };
  $('btnAnalyzeAll').onclick = function () {
    if (S.roi.length !== 4) { flash('Primero marcá el contorno', '#f4a261'); return; }
    S.photos.forEach(ensureAnalysis); renderAll(); flash('Fotos analizadas: ' + S.photos.length, '#52c98a');
  };
  $('btnFrond').onclick = function () { setTool('frond'); };
  $('btnFrondReset').onclick = function () { S.frond = []; S.photos.forEach(function (q) { if (q.auto) compute(q); }); renderAll(); if (S.view === 'analysis') draw(false); };
  $('opacity').oninput = function () { if (S.view === 'analysis') requestDraw(); };
  $('radius').oninput = updateBrush;
  $('btnUndo').onclick = undo;
  $('bPrev').onclick = function () { show(S.idx - 1); };
  $('bNext').onclick = function () { show(S.idx + 1); };
  $('bApprove').onclick = approve;
  $('listBody').onclick = function (e) { var tr = e.target.closest('tr[data-i]'); if (tr) show(+tr.dataset.i); };

  function approve() {
    var p = cur(); if (!p) return;
    if (!$('operator').value.trim()) { flash('Escribí tu nombre en Operador/a', '#f4a261'); $('operator').focus(); return; }
    if (!ensureAnalysis(p)) { flash('Primero marcá el contorno del agua', '#f4a261'); return; }
    if (!p.tank) { flash('Elegí la pecera antes de aprobar', '#f4a261'); return; }
    compute(p); p.approved = true; savePhoto(p); S.lastApproveAt = Date.now();
    var next = -1;
    for (var i = S.idx + 1; i < S.photos.length; i++) if (!S.photos[i].approved) { next = i; break; }
    if (next >= 0) { flash('Aprobada ✓', '#52c98a'); show(next); }
    else { flash('¡Todas las fotos siguientes están aprobadas!', '#52c98a'); renderAll(); }
  }

  // ── Help popup ───────────────────────────────────────────────────
  function help(on) { $('help').classList.toggle('on', on); }
  $('btnHelp').onclick = function () { help(true); };
  $('helpClose').onclick = function () { help(false); };
  $('help').onclick = function (e) { if (e.target === $('help')) help(false); };

  // ── Parameters ───────────────────────────────────────────────────
  function buildSliders() {
    $('sliders').innerHTML = Object.keys(PARAM_META).map(function (k) {
      var m = PARAM_META[k];
      return '<div class="slider"><span>' + m[0] + '</span><input type="range" data-k="' + k + '" min="' + m[1] + '" max="' + m[2] + '" value="' + S.params[k] + '"><output>' + S.params[k] + '</output></div>';
    }).join('');
    $('sliders').querySelectorAll('input').forEach(function (inp) {
      inp.oninput = function () { inp.nextElementSibling.textContent = inp.value; };
      inp.onchange = function () { S.params[inp.dataset.k] = +inp.value; invalidate(true); if (cur()) draw(false); renderAll(); };
    });
  }
  $('btnParamsReset').onclick = function () { S.params = Object.assign({}, DEFAULT_PARAMS); buildSliders(); invalidate(true); if (cur()) draw(false); renderAll(); };

  // ── Tank table & config ──────────────────────────────────────────
  function parseTanks(txt) {
    var t = {};
    txt.split(/\r?\n/).forEach(function (line) {
      var parts = line.split(/[,;\t]/).map(function (s) { return s.trim(); });
      if (parts[0] && !/^pecera$/i.test(parts[0])) t[parts[0]] = parts.slice(1).join(' ').trim();
    });
    return t;
  }
  $('tankTable').onchange = function () { S.tanks = parseTanks($('tankTable').value); renderAll(); };
  function configObject() {
    return {
      app: 'fotoplantas', version_software: VERSION, version_config: new Date().toISOString(),
      roi_esquinas_px: S.roi.map(function (q) { return [Math.round(q[0] * 10) / 10, Math.round(q[1] * 10) / 10]; }),
      params: S.params, fronda: { muestras_px: S.frond, mediana_px: frondArea() }, tabla_pecera_tratamiento: S.tanks,
      codificacion_mascara: 'PNG en coordenadas rectificadas. Canal R = clase (0 agua, 1 verde_sana, 2 clorotica, 3 senescente); canal G = 255 si el pixel fue corregido a mano; B = 0.'
    };
  }
  $('btnSaveCfg').onclick = function () {
    download(new Blob([JSON.stringify(configObject(), null, 2)], { type: 'application/json' }), 'fotoplantas_config.json');
  };
  $('btnLoadCfg').onclick = function () { $('cfgInput').click(); };
  $('cfgInput').onchange = async function (e) {
    var f = e.target.files[0]; e.target.value = ''; if (!f) return;
    try {
      var c = JSON.parse(await f.text());
      if (c.roi_esquinas_px && c.roi_esquinas_px.length === 4) S.roi = c.roi_esquinas_px;
      if (c.params) S.params = Object.assign({}, DEFAULT_PARAMS, c.params);
      if (c.fronda && Array.isArray(c.fronda.muestras_px)) S.frond = c.fronda.muestras_px;
      if (c.tabla_pecera_tratamiento) {
        S.tanks = c.tabla_pecera_tratamiento;
        $('tankTable').value = Object.keys(S.tanks).map(function (k) { return k + ',' + S.tanks[k]; }).join('\n');
      }
      invalidate(); buildSliders(); if (cur()) draw(true); renderAll(); flash('Configuración cargada', '#52c98a');
    } catch (err) { flash('No se pudo leer la configuración', '#f07070'); }
  };

  // ── Export ───────────────────────────────────────────────────────
  function fmtDate(d, compact) {
    if (!d) return '';
    var z = function (n) { return String(n).padStart(2, '0'); };
    var D = d.getFullYear() + '-' + z(d.getMonth() + 1) + '-' + z(d.getDate()), T = z(d.getHours()) + ':' + z(d.getMinutes()) + ':' + z(d.getSeconds());
    return compact ? D.replace(/-/g, '') + '_' + T.replace(/:/g, '').slice(0, 4) : D + ' ' + T;
  }
  function slug(s) { return String(s).normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^A-Za-z0-9_-]+/g, '_'); }
  function csvCell(v) {
    if (v == null) return '';
    var s = typeof v === 'number' ? (Number.isInteger(v) ? String(v) : v.toFixed(3)) : String(v);
    return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  }
  function toBlob(c, type, q) { return new Promise(function (res) { c.toBlob(res, type, q); }); }
  function download(blob, name) {
    var a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(function () { URL.revokeObjectURL(a.href); }, 3000);
  }

  $('btnExport').onclick = async function () {
    var ok = S.photos.filter(function (p) { return p.approved; });
    if (!ok.length) { flash('No hay fotos aprobadas para descargar', '#f4a261'); return; }
    var op = $('operator').value.trim();
    if (!op) { flash('Escribí tu nombre en Operador/a', '#f4a261'); $('operator').focus(); return; }
    var zip = new JSZip(), cfg = configObject();
    var cols = ['id', 'pecera', 'tratamiento', 'fecha_hora', 'fuente_fecha', 'archivo', 'pct_cobertura', 'pct_verde', 'pct_clorotica',
      'pct_senescente', 'n_frondas', 'metodo_conteo', 'asignacion_pecera', 'operador', 'pct_corregido_manual', 'pct_reflejo', 'flags',
      'version_software', 'version_config'];
    var rows = [cols.join(',')], used = {};
    for (var i = 0; i < ok.length; i++) {
      var p = ok[i]; msg('Armando ZIP ' + (i + 1) + '/' + ok.length + '…');
      ensureAnalysis(p);
      var r = p.results, base = slug(p.tank) + '_' + fmtDate(p.date, true);
      if (used[base]) base += '_' + (++used[base]); else used[base] = 1;
      var row = Object.assign({ id: base + '_' + slug(op), pecera: p.tank, tratamiento: S.tanks[p.tank] || '', fecha_hora: fmtDate(p.date),
        fuente_fecha: p.dateSource, archivo: p.name, asignacion_pecera: p.tankSource, operador: op,
        version_software: VERSION, version_config: cfg.version_config }, r, { flags: r.flags.join('|') });
      rows.push(cols.map(function (c) { return csvCell(row[c]); }).join(','));
      // machine-readable mask
      var W = p.rect.W, H = p.rect.H, mc = document.createElement('canvas'); mc.width = W; mc.height = H;
      var mx = mc.getContext('2d'), mi = mx.createImageData(W, H);
      for (var j = 0; j < W * H; j++) { mi.data[j * 4] = label(p, j); mi.data[j * 4 + 1] = p.edits[j] >= 0 ? 255 : 0; mi.data[j * 4 + 3] = 255; }
      mx.putImageData(mi, 0, 0);
      zip.file('mascaras/' + base + '.png', await toBlob(mc, 'image/png'));
      // visual overlay
      drawAnalysis(p);
      zip.file('superpuestas/' + base + '.jpg', await toBlob(canvas, 'image/jpeg', 0.85));
    }
    zip.file('resultados.csv', '﻿' + rows.join('\n'));
    zip.file('config_usada.json', JSON.stringify(cfg, null, 2));
    var blob = await zip.generateAsync({ type: 'blob' });
    download(blob, 'fotoplantas_' + fmtDate(new Date()).slice(0, 10) + '_' + slug(op) + '.zip');
    S.exportedAt = Date.now();
    draw(false); msg(''); flash('ZIP descargado: ' + ok.length + ' foto(s)', '#52c98a');
  };
  window.addEventListener('beforeunload', function (e) {
    if (S.lastApproveAt > S.exportedAt) { e.preventDefault(); e.returnValue = ''; }
  });

  // ── Keyboard ─────────────────────────────────────────────────────
  document.addEventListener('keydown', function (e) {
    var tag = (e.target.tagName || '').toLowerCase();
    if (e.key === 'Escape') { help(false); return; }
    if (tag === 'input' || tag === 'textarea' || tag === 'select') return;
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') { e.preventDefault(); undo(); return; }
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    var k = e.key, b, st = stage.getBoundingClientRect();
    if (k === '?') { help(!$('help').classList.contains('on')); return; }
    if ($('help').classList.contains('on')) return;
    if (k === ' ') { e.preventDefault(); if (!spaceDown) { spaceDown = true; setToolUI(); updateBrush(); } return; }
    switch (k) {
      case 'ArrowLeft': show(S.idx - 1); break;
      case 'ArrowRight': show(S.idx + 1); break;
      case 'Enter': approve(); break;
      case 'v': case 'V': b = document.querySelector('[data-view="' + (S.view === 'original' ? 'analysis' : 'original') + '"]'); b.click(); break;
      case 'c': case 'C': setTool('corners'); break;
      case 'p': case 'P': setTool('paint'); break;
      case 'e': case 'E': setTool('erase'); break;
      case 'f': case 'F': setTool('frond'); break;
      case 'h': case 'H': setTool('pan'); break;
      case '1': case '2': case '3': $('paintClass').value = k; if (S.tool !== 'paint') setTool('paint'); flash('Pincel: ' + CLASS_NAME[k], '#3cc8a0'); break;
      case '[': $('radius').value = Math.max(1, $('radius').value - 2); updateBrush(); break;
      case ']': $('radius').value = +$('radius').value + 2; updateBrush(); break;
      case '+': case '=': zoomAt(1.25, st.width / 2, st.height / 2); break;
      case '-': zoomAt(0.8, st.width / 2, st.height / 2); break;
      case '0': fit(); break;
      default: return;
    }
    e.preventDefault();
  });
  document.addEventListener('keyup', function (e) { if (e.key === ' ') { spaceDown = false; setToolUI(); updateBrush(); } });
  $('zIn').onclick = function () { var st = stage.getBoundingClientRect(); zoomAt(1.25, st.width / 2, st.height / 2); };
  $('zOut').onclick = function () { var st = stage.getBoundingClientRect(); zoomAt(0.8, st.width / 2, st.height / 2); };
  $('zFit').onclick = fit;

  // ── Init ─────────────────────────────────────────────────────────
  $('operator').oninput = saveConfig;
  $('btnReset').onclick = async function () {
    if (!confirm('Se van a borrar las anotaciones guardadas en este navegador: correcciones con pincel, peceras elegidas a mano y aprobaciones de todas las fotos.\n\nEl contorno, los umbrales, la calibración de frondas y la tabla de tratamientos se mantienen. ¿Seguir?')) return;
    await dbClear();
    S.photos.forEach(function (p) {
      p.saved = null; p.restored = false; p.approved = false;
      if (p.edits) p.edits.fill(-1);
      if (p.tankSource !== 'qr') p.tank = '';
      if (p.auto) compute(p);
    });
    S.undo = []; if (cur()) draw(false); renderAll(); flash('Anotaciones borradas', '#f07070');
  };

  loadConfig(); buildSliders(); setView('original'); renderAll();
  window.FP = { S: S, ensureAnalysis: ensureAnalysis, show: show };   // hook for automated tests
})();
