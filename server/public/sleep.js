// The Sleep tab: the list of nights beside a view of one night. app.js passes in its helpers.
// Rows of the chart are told apart by label and position, never by colour, so it works for colour-blind eyes.
const KINDS = ['snoring', 'breathing', 'gasp', 'cough', 'talking', 'other', 'quiet'];
const KIND_LABEL = { snoring: 'Snoring', breathing: 'Breathing', gasp: 'Gasps', cough: 'Coughs, sneezes', talking: 'Talking', other: 'Other sounds', quiet: 'Long quiet gaps' };
const ONE = { cough: 'Cough or sneeze', gasp: 'Gasp', quiet: 'Quiet gap' };
const SVG = 'http://www.w3.org/2000/svg';
const LISTEN_MS = 30000; // how much plays when you click the chart

function el(tag, props = {}, ...children) {
  const e = document.createElement(tag);
  Object.assign(e, props);
  e.append(...children.filter((c) => c != null && c !== ''));
  return e;
}
function svg(tag, attrs, text) {
  const e = document.createElementNS(SVG, tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  if (text != null) e.textContent = text;
  return e;
}

export function sleepTab({ api, getJson, fmtTime, fmtDate, fmtDur }) {
  const list = document.getElementById('nightList');
  const view = document.getElementById('sleep');
  const audio = new Audio();
  audio.controls = true;
  let stopAt = null;
  let loaded = null; // which recording the player holds
  let seq = 0;
  let current = null;
  let redraw = null;
  new ResizeObserver(() => redraw?.()).observe(view);
  audio.ontimeupdate = () => { if (stopAt != null && audio.currentTime >= stopAt) { stopAt = null; audio.pause(); } };

  const short = (ms) => (ms < 60000 ? `${Math.round(ms / 1000)} s` : fmtDur(ms));
  const when = (n) => (fmtDate(n.start) === fmtDate(n.end)
    ? `${fmtDate(n.start)}, ${fmtTime(n.start)} – ${fmtTime(n.end)}`
    : `${fmtDate(n.start)}, ${fmtTime(n.start)} – ${fmtDate(n.end)}, ${fmtTime(n.end)}`);
  const clock = (ts) => new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  const eventName = (e) => (e.kind === 'other' && e.label ? e.label.charAt(0).toUpperCase() + e.label.slice(1).replace(/_/g, ' ') : ONE[e.kind] ?? KIND_LABEL[e.kind]);

  async function show() {
    list.replaceChildren(el('div', { className: 'empty', textContent: 'Loading…' }));
    let nights;
    try {
      nights = await getJson('/api/sleep?limit=400');
    } catch (e) {
      list.replaceChildren(el('div', { className: 'empty', textContent: `Could not load: ${e.message}` }));
      return;
    }
    list.replaceChildren();
    if (!nights.length) {
      list.append(el('div', { className: 'empty', textContent: 'No nights yet. Record one on the Sleep tab of the app; it uploads over Wi-Fi after you press Stop.' }));
      view.replaceChildren(el('p', { className: 'note', textContent: 'Nothing to show yet.' }));
      return;
    }
    for (const n of nights) {
      const parts = [n.room, `snoring ${n.totals.snoring.count ? short(n.totals.snoring.ms) : 'none'}`,
        n.audioHere < n.audioTotal ? `${n.audioHere} of ${n.audioTotal} recordings here` : ''].filter(Boolean);
      const b = el('button', { className: 'night', type: 'button' }, el('span', { className: 'k', textContent: when(n) }), el('span', { className: 'd', textContent: parts.join(' · ') }));
      b.dataset.id = n.id;
      b.onclick = () => open(n.id);
      list.append(b);
    }
    await open(nights.some((n) => n.id === current) ? current : nights[0].id);
  }

  async function open(id) {
    const mine = ++seq;
    current = id;
    for (const b of list.querySelectorAll('.night')) b.setAttribute('aria-current', String(b.dataset.id === id));
    let data;
    try {
      data = await getJson(`/api/sleep/${id}`);
    } catch (e) {
      if (mine === seq) view.replaceChildren(el('p', { className: 'note', textContent: `Could not load that night: ${e.message}` }));
      return;
    }
    if (mine === seq) draw(data.night, new Set(data.audioHere));
  }

  function hide() {
    audio.pause();
  }

  function draw(night, here) {
    audio.pause();
    const status = el('span', { className: 'note', role: 'status' });

    async function listen(from, to) {
      const seg = night.audio.find((s) => from >= s.start && from < s.end) ?? night.audio.find((s) => s.start < to && s.end > from);
      if (!seg) { status.textContent = `Nothing was recorded at ${clock(from)}.`; return; }
      if (!here.has(seg.n)) { status.textContent = "That recording hasn't been uploaded yet."; return; }
      const key = `${night.id}/${seg.n}`;
      status.textContent = 'Loading…';
      try {
        if (loaded !== key) {
          const blob = await (await api(`/api/sleep/${night.id}/audio/${seg.n}`)).blob();
          if (audio.src) URL.revokeObjectURL(audio.src);
          audio.src = URL.createObjectURL(blob);
          loaded = key;
          await new Promise((ok, no) => { audio.onloadedmetadata = ok; audio.onerror = () => no(new Error("this browser can't play it")); });
        }
        const begin = Math.max(0, (from - seg.start) / 1000 - 2);
        audio.currentTime = begin;
        stopAt = Math.min(begin + 30, (to - seg.start) / 1000 + 2);
        await audio.play();
        status.textContent = `Playing from ${clock(seg.start + begin * 1000)}`;
      } catch (e) {
        loaded = null;
        status.textContent = `Could not play it: ${e.message}`;
      }
    }

    const facts = [night.room, `${short(night.recordedMs)} recorded`, night.finished ? '' : 'stopped before you pressed Stop'].filter(Boolean).join(' · ');
    const problems = night.problems.map((p) => el('div', { textContent: `${fmtTime(p.ts)}: ${p.why}` }));
    const chart = el('div', { className: 'nightChart' });
    const kinds = KINDS.filter((k) => night.totals[k].count);
    const tiles = el('div', { className: 'tiles' }, ...kinds.map((k) => el('div', { className: 'tile' },
      el('span', { className: 'd', textContent: KIND_LABEL[k] }),
      el('span', { className: 'v', textContent: k === 'snoring' || k === 'breathing' ? short(night.totals[k].ms) : String(night.totals[k].count) }))));

    const filter = el('select', { ariaLabel: 'Which sounds to list' }, el('option', { value: '', textContent: `All sounds (${night.events.length})` }),
      ...kinds.map((k) => el('option', { value: k, textContent: `${KIND_LABEL[k]} (${night.totals[k].count})` })));
    const rows = el('tbody');
    const quietNote = el('p', { className: 'note', textContent: "Quiet gaps are steady breathing or snoring that went quiet, then came back. Turning over looks the same, so they're only something to listen to. They aren't evidence of sleep apnoea." });
    function fill() {
      const events = night.events.filter((e) => !filter.value || e.kind === filter.value);
      quietNote.hidden = !events.some((e) => e.kind === 'quiet');
      rows.replaceChildren(...events.map((e) => {
        const play = el('button', { type: 'button', textContent: '▶ Play', ariaLabel: `Play ${eventName(e)} at ${clock(e.start)}` });
        play.onclick = () => listen(e.start, e.end);
        return el('tr', {}, el('td', { textContent: clock(e.start) }), el('td', { textContent: eventName(e) }), el('td', { textContent: short(e.end - e.start) }),
          el('td', { textContent: e.confidence == null ? '–' : `${e.confidence}%` }), el('td', {}, play));
      }));
    }
    filter.onchange = fill;
    filter.value = kinds[0] ?? '';
    fill();

    view.replaceChildren(
      el('h2', { textContent: when(night) }), el('p', { className: 'note', textContent: facts }),
      problems.length ? el('div', { className: 'note' }, ...problems) : '',
      tiles, chart,
      el('p', { className: 'note', textContent: 'Loudness is measured above the quietest part of the night. The lower, blue part of each bar is typical; the grey above it is the loudest moment. Click anywhere on the chart to hear 30 seconds from there.' }),
      el('div', { className: 'player' }, audio, status),
      night.events.length ? el('div', { className: 'row' }, filter) : el('p', { className: 'note', textContent: 'No sounds were recognised.' }),
      quietNote,
      night.events.length ? el('table', {}, el('thead', {}, el('tr', {}, ...['Time', 'Sound', 'Lasted', 'How sure', ''].map((h) => el('th', { textContent: h })))), rows) : '',
    );
    redraw = () => drawChart(chart, night, kinds, listen);
    redraw();
  }

  function drawChart(box, night, kinds, listen) {
    const width = Math.floor(box.clientWidth);
    if (width < 200 || Number(box.dataset.width) === width) return;
    box.dataset.width = width;
    const left = 118;
    const right = 12;
    const plotH = 120;
    const rowH = 26;
    const plotW = width - left - right;
    const lanes = kinds.map((k) => ({ label: KIND_LABEL[k], spans: night.events.filter((e) => e.kind === k), css: 'span' }));
    if (night.notRecorded.length) lanes.push({ label: 'Not recorded', spans: night.notRecorded, css: 'span hollow' });
    const lanesTop = plotH + 18;
    const bottom = lanesTop + lanes.length * rowH;
    const height = bottom + 24;
    const span = Math.max(1, night.end - night.start);
    const x = (ts) => left + ((ts - night.start) / span) * plotW;
    const s = svg('svg', { width, height, role: 'img', 'aria-label': 'Loudness and sounds through the night. The table below lists the same sounds.' });

    // Loudness: blue = typical, the taller grey = the loudest moment.
    const { typical, peak, stepMs } = night.levels;
    const top = Math.ceil(Math.max(20, ...peak.map((v) => v ?? 0)) / 10) * 10;
    const y = (db) => 8 + (plotH - 8) * (1 - db / top);
    for (const db of [0, top / 2, top]) {
      s.append(svg('line', { x1: left, x2: width - right, y1: y(db), y2: y(db), class: 'grid' }));
      s.append(svg('text', { x: left - 8, y: y(db) + 4, 'text-anchor': 'end', class: 'axis' }, `${db}${db === top ? ' dB' : ''}`));
    }
    s.append(svg('text', { x: 0, y: y(top) + 4, class: 'lane' }, 'Loudness'));
    const n = Math.min(typical.length, Math.floor(plotW / 3));
    for (let i = 0; i < n; i++) {
      const a = Math.floor((i * typical.length) / n);
      const b = Math.max(a + 1, Math.floor(((i + 1) * typical.length) / n));
      const mids = typical.slice(a, b).filter((v) => v != null);
      if (!mids.length) continue;
      const hi = Math.max(...peak.slice(a, b).filter((v) => v != null));
      const mid = mids.reduce((sum, v) => sum + v, 0) / mids.length;
      const bx = left + (i * plotW) / n;
      const bw = Math.max(1, plotW / n - 1);
      s.append(svg('rect', { x: bx, width: bw, y: y(hi), height: Math.max(1, y(0) - y(hi)), class: 'loud' }));
      s.append(svg('rect', { x: bx, width: bw, y: y(mid), height: Math.max(1, y(0) - y(mid)), class: 'typical' }));
    }

    lanes.forEach((lane, i) => {
      const ly = lanesTop + i * rowH;
      s.append(svg('text', { x: 0, y: ly + 17, class: 'lane' }, lane.label));
      s.append(svg('line', { x1: left, x2: width - right, y1: ly + rowH - 1, y2: ly + rowH - 1, class: 'grid' }));
      for (const e of lane.spans) {
        const w = Math.max(3, x(e.end) - x(e.start));
        s.append(svg('rect', { x: Math.min(x(e.start), width - right - w), width: w, y: ly + 6, height: rowH - 13, rx: 2, class: lane.css }));
      }
    });

    // Clock times, on whole hours (or minutes, for a short recording).
    const steps = [1, 5, 15, 30, 60, 120, 180, 240].map((m) => m * 60000);
    const step = steps.find((v) => (span / v) * 64 <= plotW) ?? 360 * 60000;
    const midnight = new Date(night.start).setHours(0, 0, 0, 0);
    for (let t = midnight + Math.ceil((night.start - midnight) / step) * step; t <= night.end; t += step) {
      if (x(t) > width - 28) break;
      s.append(svg('text', { x: Math.max(left + 18, x(t)), y: bottom + 17, 'text-anchor': 'middle', class: 'axis' }, fmtTime(t)));
    }

    // Hover: a line at that moment, and everything known about it.
    const line = svg('line', { y1: 8, y2: bottom, class: 'cross', visibility: 'hidden' });
    s.append(line);
    const tip = el('div', { className: 'tip', hidden: true });
    const at = (ev) => {
      const px = ev.clientX - s.getBoundingClientRect().left;
      return px < left || px > width - right ? null : night.start + ((px - left) / plotW) * span;
    };
    s.onpointermove = (ev) => {
      const ts = at(ev);
      tip.hidden = ts == null;
      line.setAttribute('visibility', ts == null ? 'hidden' : 'visible');
      if (ts == null) return;
      line.setAttribute('x1', x(ts));
      line.setAttribute('x2', x(ts));
      const i = Math.min(typical.length - 1, Math.floor((ts - night.levels.start) / stepMs));
      const slack = (2 / plotW) * span; // a couple of pixels either side, so thin marks can be hit
      const heard = night.events.filter((e) => ts >= e.start - slack && ts <= e.end + slack);
      tip.replaceChildren(el('strong', { textContent: clock(ts) }),
        el('div', { textContent: typical[i] == null ? 'Not recorded' : `${typical[i]} dB typical, ${peak[i]} dB loudest` }),
        ...heard.map((e) => el('div', { textContent: `${eventName(e)}${e.confidence == null ? '' : ` (${e.confidence}% sure)`}` })));
      tip.style.left = `${Math.min(x(ts) + 12, width - 210)}px`;
    };
    s.onpointerleave = () => { tip.hidden = true; line.setAttribute('visibility', 'hidden'); };
    s.onclick = (ev) => { const ts = at(ev); if (ts != null) listen(ts, ts + LISTEN_MS); };
    box.replaceChildren(s, tip);
  }

  return { show, hide };
}
