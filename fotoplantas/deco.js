/* Fotoplantas — decorative Lemna patches (frond outlines, no roots) growing around
 * the edges of the page, behind the panels. Purely ornamental: generated once per
 * viewport size with a fixed seed, so the layout is stable between visits.
 */
(function () {
  'use strict';
  var NS = 'http://www.w3.org/2000/svg';
  var svg = document.getElementById('lmBg');
  if (!svg) return;

  // One frond (top view): slightly asymmetric oval + three faint veins from the node
  var OUTLINE = 'M0,-27 C12,-26.5 20.5,-14 20.5,0 C20.5,14 12,26 1,27 C-10,26.5 -20.5,15 -20.5,1 C-20.5,-13 -12,-26.5 0,-27Z';
  var VEINS = 'M0,20 C-0.6,8 -0.4,-6 0,-18 M0,19 C-6,10 -9,-1 -8.5,-11 M0,19 C6,10 9,-1 8.5,-11';

  // Patches: position as a fraction of the viewport, radius and frond count at 1440 px width
  var PATCHES = [
    { x: -0.01, y: 0.60, r: 230, n: 190 },   // left edge, middle
    { x: 1.01, y: 0.24, r: 210, n: 170 },    // right edge, upper
    { x: 0.10, y: 1.03, r: 200, n: 130 },    // bottom left
    { x: 0.93, y: 0.98, r: 190, n: 130 },    // bottom right
    { x: 0.37, y: 0.10, r: 80, n: 26 },      // small raft in the header gap
    { x: 0.70, y: 1.05, r: 110, n: 45 }      // small raft at the bottom
  ];

  function rng(seed) {   // mulberry32: small deterministic PRNG
    return function () {
      seed = seed + 0x6D2B79F5 | 0;
      var t = Math.imul(seed ^ seed >>> 15, 1 | seed);
      t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
      return ((t ^ t >>> 14) >>> 0) / 4294967296;
    };
  }
  function el(name, attrs, parent) {
    var e = document.createElementNS(NS, name);
    for (var k in attrs) e.setAttribute(k, attrs[k]);
    if (parent) parent.appendChild(e);
    return e;
  }
  function frond(parent, tf) {
    var g = el('g', { transform: tf }, parent);
    el('path', { d: OUTLINE, 'vector-effect': 'non-scaling-stroke' }, g);
    el('path', { d: VEINS, fill: 'none', 'stroke-opacity': '.38', 'vector-effect': 'non-scaling-stroke' }, g);
  }

  function build() {
    var W = window.innerWidth, H = window.innerHeight, k = Math.min(1, Math.max(0.45, W / 1440));
    svg.setAttribute('viewBox', '0 0 ' + W + ' ' + H);
    while (svg.firstChild) svg.removeChild(svg.firstChild);
    var R = rng(20261204);
    PATCHES.forEach(function (p) {
      var cx = p.x * W, cy = p.y * H, r = p.r * k, n = Math.round(p.n * k), placed = [], tries = 0;
      // packed fronds, denser in the centre of the patch (rejection sampling)
      while (placed.length < n && tries < n * 60) {
        tries++;
        var a = R() * Math.PI * 2, d = r * Math.sqrt(-2 * Math.log(R() + 1e-9)) * 0.5;
        var x = cx + Math.cos(a) * d, y = cy + Math.sin(a) * d * 0.85;
        if (x < -40 || y < -40 || x > W + 40 || y > H + 40) continue;
        var s = (0.27 + R() * 0.2) * Math.max(0.8, k), rad = 21 * s, ok = true;
        for (var i = 0; i < placed.length; i++) {
          var q = placed[i];
          if (Math.hypot(q.x - x, q.y - y) < (rad + q.rad) * 0.8) { ok = false; break; }
        }
        if (ok) placed.push({ x: x, y: y, rad: rad, s: s, rot: R() * 360, bud: R() });
      }
      var g = el('g', {}, svg);
      placed.forEach(function (f) {
        var base = 'translate(' + f.x.toFixed(1) + ',' + f.y.toFixed(1) + ') rotate(' + f.rot.toFixed(0) + ')';
        // some fronds carry a daughter budding from the basal pocket (drawn first, so the mother covers it)
        if (f.bud < 0.35) {
          var side = f.bud < 0.17 ? 1 : -1;
          frond(g, base + ' translate(' + (side * 9 * f.s).toFixed(1) + ',' + (21 * f.s).toFixed(1) + ') rotate(' + (side * (55 + f.bud * 120)).toFixed(0) + ') scale(' + (f.s * 0.55).toFixed(3) + ')');
        }
        frond(g, base + ' scale(' + f.s.toFixed(3) + ')');
      });
    });
  }

  var t;
  window.addEventListener('resize', function () { clearTimeout(t); t = setTimeout(build, 200); });
  build();
})();
