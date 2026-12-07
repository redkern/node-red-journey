/*
 * @redkern/node-red-journey: state diagram as SVG for the definition dialog
 * and the "journeys" sidebar (JRN-UI-1, JRN-UI-3). Browser only, no deps.
 */
(function (root) {
  'use strict';

  var W = 150;
  var H = 46;
  var GX = 90;
  var GY = 34;
  var PAD = 24;

  function esc(text) {
    return String(text).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function clip(text, n) {
    text = String(text);
    return text.length > n ? text.slice(0, n - 1) + '…' : text;
  }

  function layout(g) {
    var level = {};
    var initial = null;
    g.nodes.forEach(function (n) { if (n.initial) initial = n.id; });
    if (initial) {
      level[initial] = 0;
      var queue = [initial];
      while (queue.length) {
        var cur = queue.shift();
        g.edges.forEach(function (e) {
          if (e.from === cur && level[e.to] === undefined) {
            level[e.to] = level[cur] + 1;
            queue.push(e.to);
          }
        });
      }
    }
    var max = 0;
    Object.keys(level).forEach(function (k) { max = Math.max(max, level[k]); });
    g.nodes.forEach(function (n) { if (level[n.id] === undefined) level[n.id] = max + 1; });
    var rows = {};
    var pos = {};
    g.nodes.forEach(function (n) {
      var l = level[n.id];
      rows[l] = (rows[l] || 0);
      pos[n.id] = { x: PAD + l * (W + GX), y: PAD + 26 + rows[l] * (H + GY), level: l, row: rows[l] };
      rows[l] += 1;
    });
    var width = 0;
    var height = 0;
    Object.keys(pos).forEach(function (k) {
      width = Math.max(width, pos[k].x + W + PAD);
      height = Math.max(height, pos[k].y + H + PAD + 20);
    });
    return { pos: pos, width: width, height: height };
  }

  /**
   * @param {{nodes: Array, edges: Array}} g graph from RedkernJourneyDefinition.graph()
   * @param {{counts?: Object<string, number>, color?: string}} [options]
   */
  function render(g, options) {
    options = options || {};
    var counts = options.counts || null;
    var color = options.color || '#E2B6E6';
    var L = layout(g);
    var out = [];
    out.push('<svg xmlns="http://www.w3.org/2000/svg" class="redkern-journey-diagram" width="' + L.width + '" height="' + L.height + '" viewBox="0 0 ' + L.width + ' ' + L.height + '" font-family="Helvetica, Arial, sans-serif">');
    out.push('<defs><marker id="rkj-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0,0 L10,5 L0,10 z" fill="#777"/></marker></defs>');
    var pairCount = {};
    g.edges.forEach(function (e) {
      var a = L.pos[e.from];
      var b = L.pos[e.to];
      if (!a || !b) return;
      var key = e.from + '>' + e.to;
      var k = pairCount[key] = (pairCount[key] || 0) + 1;
      var dash = e.kind === 'timer' ? ' stroke-dasharray="5,4"' : '';
      var d;
      var lx;
      var ly;
      if (e.from === e.to) {
        var cx = a.x + W / 2;
        var r = 14 + 8 * (k - 1);
        d = 'M' + (cx - 12) + ',' + a.y + ' C' + (cx - 30) + ',' + (a.y - r * 2) + ' ' + (cx + 30) + ',' + (a.y - r * 2) + ' ' + (cx + 12) + ',' + a.y;
        lx = cx;
        ly = a.y - r * 1.5 - 4;
      } else if (b.level > a.level) {
        var x1 = a.x + W;
        var y1 = a.y + H / 2;
        var x2 = b.x;
        var y2 = b.y + H / 2;
        var bend = (k - 1) * 18;
        d = 'M' + x1 + ',' + y1 + ' C' + (x1 + GX / 2) + ',' + (y1 + bend) + ' ' + (x2 - GX / 2) + ',' + (y2 + bend) + ' ' + x2 + ',' + y2;
        lx = (x1 + x2) / 2;
        ly = (y1 + y2) / 2 + bend - 4;
      } else if (b.level === a.level) {
        var down = b.row > a.row;
        var vx = a.x + W / 2 + (k - 1) * 16 + 20;
        var vy1 = down ? a.y + H : a.y;
        var vy2 = down ? b.y : b.y + H;
        d = 'M' + vx + ',' + vy1 + ' L' + vx + ',' + vy2;
        lx = vx + 6;
        ly = (vy1 + vy2) / 2 + 3;
        out.push('<path d="' + d + '" fill="none" stroke="#777" stroke-width="1.3"' + dash + ' marker-end="url(#rkj-arrow)"/>');
        out.push('<text x="' + lx + '" y="' + ly + '" font-size="10" text-anchor="start" fill="#555" paint-order="stroke" stroke="#fff" stroke-width="3">' + esc(clip(e.label, 28)) + '</text>');
        return;
      } else {
        var sx = a.x + W / 2;
        var tx = b.x + W / 2;
        var sy = a.y + H;
        var ty = b.y + H;
        var depth = 40 + 14 * (k - 1) + Math.abs(a.level - b.level) * 6;
        d = 'M' + sx + ',' + sy + ' C' + sx + ',' + (Math.max(sy, ty) + depth) + ' ' + tx + ',' + (Math.max(sy, ty) + depth) + ' ' + tx + ',' + ty;
        lx = (sx + tx) / 2;
        ly = Math.max(sy, ty) + depth * 0.75 + 4;
      }
      out.push('<path d="' + d + '" fill="none" stroke="#777" stroke-width="1.3"' + dash + ' marker-end="url(#rkj-arrow)"/>');
      out.push('<text x="' + lx + '" y="' + ly + '" font-size="10" text-anchor="middle" fill="#555" paint-order="stroke" stroke="#fff" stroke-width="3">' + esc(clip(e.label, 28)) + '</text>');
    });
    g.nodes.forEach(function (n) {
      var p = L.pos[n.id];
      var fill = n.final ? '#f4e6f5' : color;
      out.push('<g class="redkern-journey-state" data-state="' + esc(n.id) + '">');
      if (n.initial) out.push('<circle cx="' + (p.x - 12) + '" cy="' + (p.y + H / 2) + '" r="5" fill="#555"/><line x1="' + (p.x - 7) + '" y1="' + (p.y + H / 2) + '" x2="' + p.x + '" y2="' + (p.y + H / 2) + '" stroke="#555" stroke-width="1.5"/>');
      out.push('<rect x="' + p.x + '" y="' + p.y + '" width="' + W + '" height="' + H + '" rx="8" fill="' + fill + '" stroke="#8a5a8f" stroke-width="' + (n.initial ? 2 : 1) + '"/>');
      if (n.final) out.push('<rect x="' + (p.x + 3) + '" y="' + (p.y + 3) + '" width="' + (W - 6) + '" height="' + (H - 6) + '" rx="6" fill="none" stroke="#8a5a8f" stroke-width="1"/>');
      out.push('<text x="' + (p.x + W / 2) + '" y="' + (p.y + 19) + '" font-size="12" font-weight="bold" text-anchor="middle" fill="#333">' + esc(clip(n.id, 20)) + '</text>');
      var sub = n.enter && n.enter.length ? '▸ ' + n.enter.join(', ') : (n.final ? 'final' : '');
      if (sub) out.push('<text x="' + (p.x + W / 2) + '" y="' + (p.y + 35) + '" font-size="10" text-anchor="middle" fill="#555">' + esc(clip(sub, 26)) + '</text>');
      if (counts && !n.final) {
        var c = counts[n.id] || 0;
        var label = c >= 1e6 ? (c / 1e6).toFixed(1) + 'M' : c >= 1e3 ? (c / 1e3).toFixed(1) + 'k' : String(c);
        var bw = 10 + label.length * 7;
        out.push('<rect x="' + (p.x + W - bw + 6) + '" y="' + (p.y - 9) + '" width="' + bw + '" height="17" rx="8" fill="#5b2a61"/>');
        out.push('<text x="' + (p.x + W - bw / 2 + 6) + '" y="' + (p.y + 3) + '" font-size="10" text-anchor="middle" fill="#fff">' + esc(label) + '</text>');
      }
      out.push('</g>');
    });
    out.push('</svg>');
    return out.join('');
  }

  root.RedkernJourneyDiagram = { render: render };
})(typeof self !== 'undefined' ? self : this);
