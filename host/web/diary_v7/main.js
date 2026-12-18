// 観察日記 v7 (/diary-v7; docs/BLL_Observation_Diary_v7_Final_Implementation_Brief_20261209.md): v6 finished as one
// reading experience — the day's photo composition (AI 写っている / other) with explicit ways to the photos and the
// consecutive observations, the hour overview in a simple mode (measured, signals, shooting / waiting, sequences,
// photos) and the v6 detail mode on the same time axis, an inline preview of the selected observation, sequence or
// photo under the graph, and end wording that follows the firmware order (budget before the AI stop).
// Read-only (GET /api/review/diary, /api/review/windows, /api/review/wave). /diary .. /diary-v6 are kept.
// Keeper screen: no internal wording (human review status, record numbers, thresholds, channels, units).
import {LB, lightbox as lbOpen} from '../common/lightbox.js';
import {orient} from '../common/orient.js';
import {AI_MIN_SCORE, HUMAN_LABEL, POSE_JA, aiView, buildDays, dayKeys, daySentence, dayStartMs, dayTimeline, dayTitleOf,
  duration, episodeSteps, gapText, highlightGroups, hourly, humanView, photoBins, photoCounts, recordSentence, recordThumbs,
  runSpan, signalScores, timeOfDay, triggerText, checkStatus, observationSequences, actionSummary, galleryPicks,
  recordedHours, dailyPhotoSummary, sequenceStats, photoComposition, sequenceTip} from './text.js';
import {CASE_LABEL, HIGHLIGHT} from './display.js';
import {observationModeKey, observationModeText} from '../common/observation_mode.js';

const $ = id => document.getElementById(id);
const S = {data: null, labels: {}, cases: {}, days: new Map(), keys: [], key: null, filter: 'all', tlf: 'all', flows: new Map(),
  waves: new Map(), gen: 0, tl: null, focus: null, seqs: [], labelError: null, zoom: false};
const NONE = '__none__';
let lbBack = null, lbWatch = null;
function lightbox(items, index) {
  lbBack = document.activeElement;
  lbOpen(items, index);
  if (!LB.el) return;
  LB.el.querySelector('.lbclose').focus();
  if (!lbWatch) {
    lbWatch = new MutationObserver(() => { if (LB.el.hidden && lbBack && document.contains(lbBack)) { lbBack.focus(); lbBack = null; } });
    lbWatch.observe(LB.el, {attributes: true, attributeFilter: ['hidden']});
  }
}
const OV = globalThis.BllObservationView;
const SVGNS = 'http://www.w3.org/2000/svg';

function el(tag, cls, text) { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; }
function sv(tag, attrs = {}, text) { const e = document.createElementNS(SVGNS, tag); for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v); if (text != null) e.textContent = text; return e; }
function icon(name) { const s = el('span', 'ms', name); s.setAttribute('aria-hidden', 'true'); return s; }
function withIcon(tag, cls, name, text) { const e = el(tag, cls); e.append(icon(name), text); return e; }
async function getJSON(url) { const r = await fetch(url); const j = await r.json().catch(() => ({})); if (!r.ok) throw new Error(j.error || r.statusText); return j; }
const caseName = id => id === NONE ? 'ケース未指定' : (CASE_LABEL[id] || id);
const poseJa = p => POSE_JA[p] || p || '方向不明';
/** JST time for keepers: 午前5時38分51秒 / 午後3時07分 (0時 = 午前0時, 12時 = 午後0時). */
function jaTime(ms, sec) {
  if (ms == null || !isFinite(ms)) return '';
  const d = new Date(ms + 9 * 3600e3), h = d.getUTCHours(), m = String(d.getUTCMinutes()).padStart(2, '0');
  return `${h < 12 ? '午前' : '午後'}${h % 12}時${m}分` + (sec ? `${String(d.getUTCSeconds()).padStart(2, '0')}秒` : '');
}
const clock = ms => jaTime(ms, false);
const clockSec = ms => jaTime(ms, true);
const photoClock = p => p.timeKnown ? clockSec(p.ms) : '';
const sigId = (run, seq) => `sig-${run}-${seq}`;
const fmtMv = v => v == null || !isFinite(v) ? '—' : v >= 10 ? v.toFixed(1) : v >= 1 ? v.toFixed(2) : v.toPrecision(2);

function fact(name, value, label, sub) {
  const f = el('div', 'fact');
  f.append(el('b', null, String(value)), withIcon('span', null, name, label));
  if (sub) f.append(el('small', null, sub));
  return f;
}

// ---------- photo card (image, view and time, image AI class + score, human check) ----------
function aiRow(p, big = false) {
  const v = aiView(p.ai), row = el('div', 'airow ' + v.state), has = v.state === 'visible' || v.state === 'not_visible';
  if (!has) return row;
  row.append(el('span', 'aitag', `AI：${v.label}`));
  if (has) {
    const bar = el('span', 'sbar'); bar.setAttribute('role', 'img'); bar.setAttribute('aria-label', `AI ${v.label} ${v.score} / 100`);
    const fill = el('i'); fill.style.width = v.pct + '%'; bar.append(fill);
    const val = el('span', 'sval'); val.append(el('b', null, String(v.score)), el('span', 'of', big ? ' / 100' : '/100'));
    row.append(bar, val);
  }
  return row;
}
function lbItem(p) {
  const note = S.labels[p.action_id]?.note;
  return {src: p.url, pose: p.pose,
    caption: [`${photoClock(p)} ・ ${poseJa(p.pose)}`, aiView(p.ai).text].join('\n')};
}
function episodePhotos(p) {
  const s = S.tl?.signals.find(x => x.run === p.run && x.seq === p.candidate_seq);
  const list = s ? s.steps.map(x => x.photo).filter(Boolean) : [];
  return list.some(x => x.action_id === p.action_id) ? list : [p];
}
function photoCard(p, size = '', bare = false) {
  const fig = el('figure', 'pcard ' + size + (humanView(p, S.labels).state === 'visible' ? ' human' : ''));
  const b = el('button', 'tile'); b.type = 'button'; b.title = '拡大';
  const i = el('img'); i.src = p.url; i.loading = 'lazy'; orient(i, p.pose);
  i.onerror = () => { const m = el('span', 'imgerr', '写真を表示できません'); i.replaceWith(m); };
  i.alt = `${photoClock(p)} ${poseJa(p.pose)}の写真。${aiView(p.ai).text}`;
  b.append(i, el('span', 'pose', poseJa(p.pose)));
  b.onclick = () => { const list = episodePhotos(p); lightbox(list.map(lbItem), Math.max(0, list.findIndex(x => x.action_id === p.action_id))); };
  const cap = el('figcaption');
  const when = el('div', 'when'); when.append(el('b', null, poseJa(p.pose)), el('span', null, ' ' + photoClock(p)));
  cap.append(when);
  if (!bare) cap.append(aiRow(p));
  fig.append(b);
  if (!bare) fig.append(cap);  // the highlight says the time, view, AI and human check beside the photo
  return fig;
}

// ---------- observation steps (executed facts) and the case schematic ----------
function chain(sig) {
  const next = S.tl.signals.find(x => x.t > sig.t && x.run === sig.run);
  const {steps, end, after} = episodeSteps(sig, sig.entry, next);
  const ol = el('ol', 'chain');
  ol.append(withIcon('li', 'c-sig', 'vibration', '合図'));
  for (const x of steps) {
    if (x.kind === 'WAIT') {
      const why = OV ? OV.reasonTexts(x.reasons) : x.reasons;
      const li = withIcon('li', 'c-wait', 'pause_circle', '少し待つ');
      ol.append(li);
    } else if (x.kind === 'FAILED' || !x.photo) ol.append(el('li', 'c-fail', `${poseJa(x.pose)} 撮れず`));
    else {
      const v = aiView(x.photo.ai);
      ol.append(el('li', 'c-shot ' + v.state, `${poseJa(x.pose)} ${v.state === 'visible' || v.state === 'not_visible' ? v.label : ''}`.trim()));
    }
  }
  ol.append(el('li', 'c-end', end.text));
  const box = el('div', 'steps');
  box.append(ol);
  if (after) box.append(withIcon('div', 'after ' + after.code.toLowerCase(), after.code === 'PARK' ? 'keyboard_return' : 'location_on',
    after.text));
  return box;
}

/** Fixed drawing of the case and the three camera positions: the visit order as numbers and arrows,
 *  the image-AI class as text, views not taken as dashed circles. Not where the larva is. */
function schematic(sig) {
  const P = {FRONT: [48, 80], TOP: [160, 22], BACK: [272, 80]};
  const next = S.tl.signals.find(x => x.t > sig.t && x.run === sig.run), after = episodeSteps(sig, sig.entry, next).after;
  const svg = sv('svg', {viewBox: '0 0 320 150', class: 'schem', role: 'img'});
  svg.append(sv('rect', {x: 100, y: 52, width: 120, height: 58, rx: 6, class: 'case'}), sv('text', {x: 160, y: 86, class: 'caselab', 'text-anchor': 'middle'}, '飼育ケース'));
  const shots = sig.steps.filter(x => x.kind === 'PHOTO' || x.kind === 'FAILED');
  const order = shots.map(x => x.pose).filter(p => P[p]);
  for (let k = 1; k < order.length; k++) {
    const [x1, y1] = P[order[k - 1]], [x2, y2] = P[order[k]];
    svg.append(sv('path', {d: `M${x1},${y1 - 14} Q${(x1 + x2) / 2},${Math.min(y1, y2) - 30} ${x2},${y2 - 14}`, class: 'route'}));
  }
  const desc = [];
  for (const [pose, [x, y]] of Object.entries(P)) {
    const idx = order.indexOf(pose), shot = idx >= 0 ? shots.filter(s => s.pose === pose).pop() : null;
    const v = shot?.photo ? aiView(shot.photo.ai) : null;
    svg.append(sv('text', {x: x - 21, y: y - 9, class: 'camicon', 'text-anchor': 'middle'}, 'photo_camera'));
    svg.append(sv('circle', {cx: x, cy: y, r: 12, class: 'cam ' + (idx >= 0 ? (v?.state || 'fail') : 'skip')}));
    svg.append(sv('text', {x, y: y + 4, 'text-anchor': 'middle', class: 'camn'}, idx >= 0 ? String(idx + 1) : ''));
    const label = idx < 0 ? '撮影なし' : shot.kind === 'FAILED' ? '撮れず' : (v.state === 'visible' || v.state === 'not_visible') ? v.label : '';
    svg.append(sv('text', {x, y: y + 27, 'text-anchor': 'middle', class: 'caml' + (idx < 0 ? ' skip' : '')}, label ? `${poseJa(pose)}：${label}` : poseJa(pose)));
    const endHere = after && after.pose === pose;
    if (endHere) svg.append(sv('text', {x, y: y + 42, 'text-anchor': 'middle', class: 'camend'}, after.code === 'PARK' ? '↩ 前へ戻る' : '■ ここで待機'));
    desc.push(`${poseJa(pose)} ${idx >= 0 ? idx + 1 + '番目、' : ''}${label}${endHere ? (after.code === 'PARK' ? '、終了後に戻る' : '、終了後ここで待機') : ''}`);
  }
  svg.append(sv('text', {x: 4, y: 146, class: 'caml skip'}, '写っている／写っていない：画像AIの判定'));
  svg.setAttribute('aria-label', '撮影した方向と順番：' + desc.join('、') + '（写っている／写っていないは画像AIの判定）');
  return svg;
}

// ---------- highlight ----------
function signalOf(p) { return S.tl.signals.find(x => x.run === p.run && x.seq === p.candidate_seq) || null; }
function goToSignal(sig) {
  const grpOf = () => [...document.querySelectorAll('#tlList details.hgrp')].find(g => +g.dataset.hour === sig.hour);
  let g = grpOf();
  if (!g || (S.tlf !== 'all' && !sigKeep(sig))) { S.tlf = 'all'; document.querySelector('input[name=tlf][value=all]').checked = true; renderEpisodes(S.days.get(S.key)); g = grpOf(); }
  if (!g) return;
  g.build(); g.open = true;  // rows are built on first open; build now so the row can be found
  const r = $(sigId(sig.run, sig.seq));
  if (!r) return;
  r.scrollIntoView({behavior: 'smooth', block: 'center'});
  r.classList.add('flash'); setTimeout(() => r.classList.remove('flash'), 1600);
}
function seqOf(sig) { return S.seqs.find(q => q.observations.some(o => o.sig === sig)) || null; }
function goToSeq(q) {
  const card = $(`seq-${q.run}-${q.anchorSeq}`);
  if (!card) return;
  const box = $('seqMore'); if (box && box.contains(card)) box.open = true;
  card.scrollIntoView({behavior: 'smooth', block: 'center'});
  card.classList.add('flash'); setTimeout(() => card.classList.remove('flash'), 1600);
}
function renderHighlight(d, c) {
  const g = highlightGroups(d.photos, S.labels, 6);
  $('hlSec').hidden = false;
  const focus = S.focus && d.photos.find(p => p.action_id === S.focus);  // only a photo of this case and day
  const chosen = HIGHLIGHT[`${$('case').value}/${d.key}`], configured = !focus && chosen ? d.photos.find(p => p.action_id === chosen) : null;
  if (S.focus && !focus) S.focus = null;  // unknown or another day's photo: the usual choice, and not kept in the URL
  const main = focus || configured || g.human[0] || g.ai[0] || null;
  const hl = $('hl');
  hl.replaceChildren(); S.mainSig = null;
  if (!d.photos.length) hl.append(el('div', 'empty', 'この日は写真がありません。'));
  else if (!main) hl.append(el('div', 'empty', 'この日の可視候補はありません。'));
  if (main) {
    const card = el('div', 'hlcard');
    card.append(photoCard(main, 'big', true));
    const side = el('div', 'hlside');
    side.append(el('div', 'hltime', `${photoClock(main)}　${poseJa(main.pose)}から撮影`), aiRow(main, true));
    const sig = signalOf(main);
    if (sig) {
      const next = S.tl.signals.find(x => x.t > sig.t && x.run === sig.run), q = seqOf(sig);
      S.mainSig = sig;
      side.append(el('p', 'summary', actionSummary(sig, q, next)), el('div', 'sigtime', `振動の合図 ${clockSec(sig.t)}`), schematic(sig));
      const links = el('div', 'links');
      if (q) { const b = el('button', 'primary'); b.type = 'button'; b.append(icon('burst_mode'), '連続観察を見る'); b.onclick = () => goToSeq(q); links.append(b); }
      const b = el('button', null); b.type = 'button'; b.append(icon('list'), '撮影時の記録を見る'); b.onclick = () => goToSignal(sig);
      const a2 = el('a'); a2.href = `/demo?run=${encodeURIComponent(main.run)}`; a2.append(icon('smart_display'), '観察の様子を見る');
      links.append(b, a2); side.append(links);
    }
    card.append(side);
    hl.append(card);
  }
  const btn = $('allVisible');
  btn.hidden = true;  // keeper screen: no human-review views
  btn.textContent = `人が確認した写真をすべて見る（${g.counts.human}）`;
  btn.onclick = () => { const all = d.photos.filter(p => humanView(p, S.labels).state === 'visible'); lightbox(all.map(lbItem), 0); };
  renderSummary(d);
  const gal = galleryPicks(d.photos, S.labels, main, 5);
  $('galSec').hidden = !gal.length;
  $('gallery').replaceChildren(...gal.map(p => {
    const c = photoCard(p), s = signalOf(p);
    c.querySelector('.tile').onclick = () => lightbox(gal.map(x => ({...lbItem(x), action: {label: '撮影時の記録を見る', run: () => { const y = signalOf(x); if (y) goToSignal(y); }}})), gal.indexOf(p));
    if (s) { const b = el('button', 'tolink'); b.type = 'button'; b.append(icon('list'), '撮影時の記録'); b.onclick = () => goToSignal(s); c.append(b); }
    return c;
  }));
}

// ---------- the day in numbers: results first (v5 brief 4) ----------
function aiVisiblePhotos(d) { return d.photos.filter(p => aiView(p.ai).state === 'visible').sort((a, b) => a.ms - b.ms); }
function aiListItems(list) {
  return list.map(p => ({...lbItem(p), action: {label: '撮影時の記録を見る', run: () => { const s = signalOf(p); if (s) goToSignal(s); }}}));
}
function renderSummary(d) {
  const sum = dailyPhotoSummary(d.photos, S.labels, S.labelError, S.seqs.length), comp = photoComposition(d.photos);
  const box = $('facts'); box.replaceChildren();
  const ai = el('div', 'kpi main ai');
  ai.append(el('span', 'klabel', '幼虫が写っていそうな写真'));
  if (!comp.total) ai.append(el('b', null, '撮影写真なし'));
  else {
    const list = aiVisiblePhotos(d);
    const v = el('b');
    if (list.length) {
      const n = el('button', 'knum'); n.type = 'button'; n.textContent = String(comp.visible);
      n.title = `${list.length}枚の写真を見る`; n.setAttribute('aria-label', `${list.length}枚の写真を見る`);
      n.onclick = () => lightbox(aiListItems(list), 0); v.append(n);
    } else v.append(String(comp.visible));
    v.append(el('small', null, `枚 ／ 全${comp.total}枚`)); ai.append(v);
    const bar = el('div', 'compbar'); bar.setAttribute('role', 'img');
    bar.setAttribute('aria-label', `全${comp.total}枚のうち、AIが写っていると判定 ${comp.visible}枚、そのほか ${comp.other}枚`);
    const f = el('i', 'vis'); f.style.width = comp.pct + '%'; bar.append(f);
    ai.append(bar);
    const lg = el('div', 'complg');
    lg.append(el('span', 'k vis', `AIが写っていると判定 ${comp.visible}`), el('span', 'k oth', `そのほか ${comp.other}`));
    ai.append(lg);
  }
  const sq = el('div', 'kpi main seq');
  const v2 = el('b');
  if (sum.sequenceCount) {
    const n = el('button', 'knum'); n.type = 'button'; n.textContent = String(sum.sequenceCount);
    n.title = '連続観察を見る'; n.setAttribute('aria-label', `連続観察 ${sum.sequenceCount}件を見る`);
    n.onclick = () => $('seqSec').scrollIntoView({behavior: 'smooth'}); v2.append(n);
  } else v2.append(String(sum.sequenceCount));
  v2.append(el('small', null, '件')); sq.append(el('span', 'klabel', '同じ方向からの連続観察'), v2);
  const minor = el('dl', 'kpi minor');
  for (const [k, v] of [['計測した時間', duration(d.measuredMs / 1000)], ['振動の合図', `${d.signals.length}回`], ['撮影した写真', `${comp.total}枚`]]) minor.append(el('dt', null, k), el('dd', null, v));
  box.append(ai, sq, minor);
}

// ---------- 同じ方向からの連続観察 (brief 7) ----------
const MOTION_JA = {none: '移動なし', moved: '移動あり', unknown: ''};
const SEQ_END_JA = {PARK: '前へ戻る', EXPLORED: 'この後、ほかの方向も撮影', CHANGED: '次の合図では別の方向から撮影', UNKNOWN: '', RUN_END: '計測の終わりまで待機'};
function seqCard(q, chosen) {
  const card = el('article', 'seqcard'); card.id = `seq-${q.run}-${q.anchorSeq}`;
  const a = q.observations[0], ep = episodeSteps(a.sig, a.sig.entry, q.observations[1]?.sig), st = sequenceStats(q);
  const head = el('div', 'seqhead');
  head.append(el('b', null, `${poseJa(q.direction)}からの連続観察`), el('span', 'seqt', clock(q.t) + '〜'),
    el('span', 'seqn', st.hold === 'held' ? `同じ方向から${st.photos}枚・移動せず再撮影${st.retakes}回` : `同じ方向から${st.photos}枚・再撮影${st.retakes}回`));
  const first = el('div', 'seqfirst');
  const shots = a.sig.steps.filter(x => x.kind === 'PHOTO' || x.kind === 'FAILED').map(x => {
    const v = x.photo ? aiView(x.photo.ai) : null;
    return `${poseJa(x.pose)}${v && v.state === 'visible' ? `（AI 写っている ${v.score}）` : ''}`;
  });
  first.append(el('span', 'muted', '最初の観察：'), el('span', null, `${shots.join(' → ')} → ${ep.after?.code === 'STAYED' ? `${poseJa(q.direction)}で待機` : '終了'}`));
  const strip = el('div', 'seqstrip'), row = el('div', 'seqrow'), hold = el('div', 'holdrow');
  const items = q.observations.map((o, i) => {
    const t0 = q.observations[0].photo.ms, dt = i && isFinite(o.photo.ms) && isFinite(t0) ? `　最初から +${gapText(o.photo.ms - t0)}` : '';
    return {...lbItem(o.photo), caption: `${i + 1}枚目 ／ ${q.observations.length}枚　${photoClock(o.photo)}${dt}\n${aiView(o.photo.ai).text}`};
  });
  q.observations.forEach((o, i) => {
    const cell = el('div', 'seqcell ' + o.role.toLowerCase());
    const c = photoCard(o.photo, 'seq');
    c.querySelector('.tile').onclick = () => lightbox(items, i);
    cell.append(el('div', 'seqtag', i ? `再撮影${i}` : '最初の撮影'), c);
    if (i && o.motion !== 'none') cell.append(el('div', 'motion ' + o.motion, MOTION_JA[o.motion]));
    row.append(cell);
    // the position line under the photos: left half = the gap before this photo, right half = the gap after it
    const seg = el('div', 'holdseg');
    const last = i === q.observations.length - 1;
    seg.append(el('i', 'half l ' + (i ? o.motion + (last ? ' end' : '') : 'edge')),
      el('i', 'half r ' + (last ? 'edge' : q.observations[i + 1].motion + (i ? '' : ' start'))));
    hold.append(seg);
  });
  const holdText = {held: 'カメラの位置を維持', moved: '途中でカメラが移動', unknown: ''}[st.hold];
  strip.append(row, hold, el('div', 'holdlab ' + st.hold, holdText));
  if (st.elapsedMs != null) strip.append(el('div', 'elapsed', `最初と最後の写真の間隔：${gapText(st.elapsedMs)}`));
  const foot = el('div', 'seqfoot');
  const flow = [SEQ_END_JA[q.end] || ''];
  if (q.next && (q.end === 'PARK' || q.end === 'CHANGED')) {
    const ns = q.next.steps.filter(x => x.kind === 'PHOTO').map(x => poseJa(x.pose));
    if (ns.length) flow.push(`次の合図で再探索（${ns.join(' → ')}）`);
  }
  foot.append(withIcon('span', 'seqend ' + q.end.toLowerCase(), q.end === 'PARK' ? 'keyboard_return' : 'flag', flow.join(' → ')));
  if (q.skipped.length) foot.append(el('span', 'muted', `撮影しなかった合図 ${q.skipped.length}回`));
  const links = el('div', 'links');
  const cmp = el('button', null); cmp.type = 'button'; cmp.append(icon('compare'), '写真を比較');
  cmp.onclick = () => lightbox(items, 0);
  const det = el('button', null); det.type = 'button'; det.append(icon('list'), '撮影時の記録を見る'); det.onclick = () => goToSignal(a.sig);
  const rp = el('a'); rp.href = `/demo?run=${encodeURIComponent(q.run)}`; rp.append(icon('smart_display'), '観察の様子を見る');
  links.append(cmp, det, rp);
  card.append(head, first, strip, foot, links);
  return card;
}
function renderSequences(d) {
  const sec = $('seqSec'), list = $('seqList'), more = $('seqMore'), moreList = $('seqMoreList');
  sec.hidden = !S.seqs.length;
  if (!S.seqs.length) return;
  // the highlight's sequence first, then by time
  const lead = S.mainSig ? seqOf(S.mainSig) : null, shown = lead ? [lead] : [];
  for (const q of [...S.seqs].sort((x, y) => x.t - y.t)) {
    if (shown.length >= 3) break;
    if (!shown.some(x => x === q || x.direction === q.direction)) shown.push(q);
  }
  if (!shown.length) shown.push([...S.seqs].sort((x, y) => x.t - y.t)[0]);
  const rest = S.seqs.filter(q => !shown.includes(q));
  $('seqNote').textContent = `この日 ${S.seqs.length} 件`;
  list.replaceChildren(...shown.map(q => seqCard(q, q === lead && !!S.focus)));
  more.hidden = !rest.length;
  $('seqMoreSum').textContent = `ほかの連続観察${rest.length}件を見る`;
  moreList.replaceChildren();
  let built = false;
  more.open = false;
  more.ontoggle = () => { if (more.open && !built) { built = true; moreList.replaceChildren(...rest.sort((x, y) => x.t - y.t).map(q => seqCard(q, false))); } };
}

// ---------- 24-hour time line: signals per hour, measured spans, photo markers on one axis ----------
/** Photo markers per 30 min: AI 写っている (winning class VISIBLE_LARVA, any score: the same population
 *  and definition as the day summary) and the others (not visible, no AI output). */
function photoMarks(d, binMin = 30) {
  const t0 = dayStartMs(d.key), n = Math.round(24 * 60 / binMin), bins = Array.from({length: n}, (_, i) => ({i, ai: 0, other: 0}));
  for (const p of d.photos) {
    const i = Math.floor((p.ms - t0) / (binMin * 60e3));
    if (i >= 0 && i < n) bins[i][aiView(p.ai).state === 'visible' ? 'ai' : 'other'] += 1;
  }
  return bins;
}
function renderDayTimeline(d) {
  const t0 = dayStartMs(d.key), [h0, h1] = S.zoom ? recordedHours(S.tl.spans, t0) : [0, 24], NH = h1 - h0;
  const W = 960, L = 58, R = 10, PW = W - L - R, HW = PW / NH;
  const X = ms => L + Math.max(0, Math.min(NH * 3600e3, ms - t0 - h0 * 3600e3)) / (NH * 3600e3) * PW;
  const bins = hourly(d).filter(b => b.hour >= h0 && b.hour < h1), max = Math.max(1, ...bins.map(b => b.signals));
  const pb = photoMarks(d).filter(b => b.i >= h0 * 2 && b.i < h1 * 2);
  const VH = 212, svg = sv('svg', {viewBox: `0 0 ${W} ${VH}`, class: 'day', role: 'group', 'aria-label': `1日の流れ（${h0}〜${h1}時）`});
  const T = 14, BH = 100, base = T + BH;  // bars
  svg.append(sv('text', {x: 4, y: T + 10, class: 'rowl'}, '合図'));
  for (const b of bins) {
    const x = L + (b.hour - h0) * HW;
    svg.append(sv('rect', {x: x + 1, y: T, width: HW - 2, height: BH, class: b.measuredMin > 0 ? 'hbg meas' : 'hbg none'}));
    if (b.measuredMin <= 0) continue;
    if (b.signals) {
      const h = Math.max(3, b.signals / max * (BH - 16));
      svg.append(sv('rect', {x: x + HW * .2, y: base - h, width: HW * .6, height: h, class: 'sigbar'}));
      svg.append(sv('text', {x: x + HW / 2, y: base - h - 3, class: 'cnt', 'text-anchor': 'middle'}, String(b.signals)));
    } else svg.append(sv('text', {x: x + HW / 2, y: base - 4, class: 'cnt zero', 'text-anchor': 'middle'}, '0'));
  }
  svg.append(sv('line', {x1: L, x2: L + PW, y1: base, y2: base, class: 'axis'}));
  const step = NH <= 8 ? 1 : NH <= 14 ? 2 : 3;
  for (let h = h0; h <= h1; h++) if ((h - h0) % step === 0 || h === h1) svg.append(sv('text', {x: L + (h - h0) * HW, y: base + 14, class: 'hlab', 'text-anchor': 'middle'}, `${h}時`));
  const MY = base + 24;  // measured spans
  svg.append(sv('text', {x: 4, y: MY + 11, class: 'rowl'}, '計測'), sv('rect', {x: L, y: MY, width: PW, height: 14, rx: 3, class: 'band none'}));
  for (const [a, b] of S.tl.spans) svg.append(sv('rect', {x: X(a), y: MY, width: Math.max(1, X(b) - X(a)), height: 14, class: 'band meas'}));
  const PY = MY + 34, BW = PW / (NH * 2);  // photos, 30-min bins
  svg.append(sv('text', {x: 4, y: PY + 12, class: 'rowl'}, '写真'));
  const rows = [['ai', PY + 8], ['other', PY + 30]];
  for (const b of pb) {
    const cx = L + (b.i - h0 * 2 + .5) * BW;
    for (const [k, cy] of rows) {
      const n = b[k];
      if (!n) continue;
      if (k === 'other') { svg.append(sv('circle', {cx, cy, r: Math.min(6, 2.5 + Math.sqrt(n)), class: 'pm other'})); continue; }
      svg.append(sv('circle', {cx, cy, r: 8.5, class: 'pm ' + k}));
      if (n > 1) svg.append(sv('text', {x: cx, y: cy + 3.5, class: 'pmn ' + k, 'text-anchor': 'middle'}, n > 99 ? '99+' : String(n)));
    }
  }
  // focusable hour columns: tap / Enter shows the details (no hover needed) and links to the list
  for (const b of bins) {
    const ph = pb.filter(x => Math.floor(x.i / 2) === b.hour).reduce((o, x) => ({a: o.a + x.ai, o: o.o + x.other}), {a: 0, o: 0});
    const text = b.measuredMin > 0 ? `${b.hour}時台　計測 ${Math.max(1, Math.round(b.measuredMin))} 分 ・ 合図 ${b.signals} 回 ・ 写真 ${ph.a + ph.o} 枚`
      : `${b.hour}時台　未計測`;
    const hit = sv('rect', {x: L + (b.hour - h0) * HW, y: 0, width: HW, height: VH, class: 'hit', tabindex: 0, role: 'button', 'aria-label': text});
    hit.append(sv('title', {}, text));
    const pick = () => {
      for (const x of svg.querySelectorAll('.hit.sel')) x.classList.remove('sel');
      hit.classList.add('sel');
      const cap = $('tlCap'); cap.replaceChildren(el('span', null, text));
      const grp = [...document.querySelectorAll('#tlList details.hgrp')].find(g => +g.dataset.hour === b.hour);
      if (grp) { const go = el('button', null, 'この時間を見る'); go.type = 'button'; go.onclick = () => { grp.open = true; grp.scrollIntoView({behavior: 'smooth'}); }; cap.append(go); }
    };
    hit.addEventListener('click', pick);
    hit.addEventListener('keydown', ev => { if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); pick(); } });
    svg.append(hit);
  }
  $('daysvg').replaceChildren(svg);
  $('tlCap').textContent = '';
  $('tlSec').hidden = false;
}

// ---------- hour overview (v6): the vibration time series with the episodes stitched together ----------
const winCache = new Map();
function windowsOf(run) {
  if (!winCache.has(run)) winCache.set(run, getJSON(`/api/review/windows?run=${encodeURIComponent(run)}`).catch(err => { winCache.delete(run); throw err; }));
  return winCache.get(run);
}
/** One hour (v7, brief 6-7): the simple mode (measured, signals, shooting / waiting, sequences, photos) and the
 *  detail mode (the v6 lanes) on the same time axis; the range (measured part / 60 min) and the selection are kept
 *  when the mode changes. The trigger inputs are fetched only for the detail mode. A click selects (preview under
 *  the graph); the preview has the explicit ways to the record. */
function hourOverview(d, hour, grp) {
  const t0 = dayStartMs(d.key) + hour * 3600e3, t1 = t0 + 3600e3, gen = S.gen;
  const runs = d.runs.filter(e => { const sp = runSpan(e); return sp && sp[1] > t0 && sp[0] < t1; });
  const meas = S.tl.spans.filter(([a, b]) => b > t0 && a < t1), step = 300e3;
  let v0 = meas.length ? t0 + Math.floor((Math.max(t0, Math.min(...meas.map(x => x[0]))) - t0) / step) * step : t0;
  let v1 = meas.length ? t0 + Math.ceil((Math.min(t1, Math.max(...meas.map(x => x[1]))) - t0) / step) * step : t1;
  if (v1 - v0 < 600e3) { v1 = Math.min(t1, v0 + 600e3); v0 = Math.max(t0, v1 - 600e3); }
  const st = {mode: S.hourMode || 'simple', full: false, sel: null, wins: null, loading: false, tries: 0};
  const box = el('div', 'hourov'), head = el('div', 'hovhead'), sw = el('span', 'hovsw'), area = el('div', 'hovarea'), legend = el('div', 'hourleg'), prev = el('div', 'hovsel');
  prev.setAttribute('aria-live', 'polite');
  const radios = (name, opts, cur, on) => {
    const g = el('span', 'filter'); g.setAttribute('role', 'radiogroup');
    for (const [val, text] of opts) {
      const l = el('label'), r = el('input'); r.type = 'radio'; r.name = `${name}-${hour}-${gen}`; r.value = val; r.checked = val === cur;
      r.onchange = () => on(val); l.append(r, ' ' + text); g.append(l);
    }
    return g;
  };
  sw.append(radios('hm', [['simple', '観察の流れ'], ['detail', '詳しいデータ']], st.mode, v => { st.mode = S.hourMode = v; draw(); }));
  if (!(v0 === t0 && v1 === t1)) sw.append(radios('hr', [['rec', '計測のある範囲'], ['full', '60分']], 'rec', v => { st.full = v === 'full'; draw(); }));
  head.append(el('span', null, `${jaTime(t0, false).replace(/00分$/, '')}台の観察`), sw);
  box.append(head, area, legend, prev);
  const loadWins = () => {
    if (st.loading) return;
    st.loading = true;
    Promise.allSettled(runs.map(e => windowsOf(e.run))).then(res => {
      st.loading = false;
      if (gen !== S.gen || !box.isConnected) return;
      st.wins = res.map((r, i) => ({e: runs[i], w: r.status === 'fulfilled' ? r.value : null}));
      draw();
      const pending = st.wins.filter(x => x.w && x.w.rms_status === 'PENDING');
      if (pending.length && st.tries++ < 10) {
        for (const x of pending) winCache.delete(x.e.run);
        setTimeout(() => { if (grp.open && st.mode === 'detail' && gen === S.gen && box.isConnected) { st.wins = null; draw(); } }, 3000);
      }
    });
  };
  const markSel = () => { for (const e of area.querySelectorAll('[data-key]')) e.classList.toggle('sel', !!st.sel && e.dataset.key === st.sel); };
  const select = key => { st.sel = st.sel === key ? null : key; markSel(); renderSel(d, st, prev, () => { st.sel = null; markSel(); renderSel(d, st, prev); }); };
  const draw = () => {
    const [a, b] = st.full ? [t0, t1] : [v0, v1];
    if (st.mode === 'detail' && !st.wins) { loadWins(); if (!area.firstChild || area.dataset.mode !== 'detail') area.replaceChildren(el('p', 'muted', '読み込み中…')); area.dataset.mode = 'detail'; return; }
    area.dataset.mode = st.mode;
    area.replaceChildren(drawHour(d, a, b, st.mode === 'detail' ? st.wins : null, select));
    legend.replaceChildren(...hourLegend(st.mode));
    markSel();
  };
  draw();
  return box;
}
function hourLegend(mode) {
  const out = [], item = (cls, text) => { const s = el('span'); s.append(el('i', cls), text); out.push(s); };
  item('lg meas', '計測中'); item('lg none', '未計測');
  if (mode === 'detail') { item('lg mask', '合図の判定を止めていた間（撮影中とその直後）'); item('lg thr', '合図の目安'); item('lg ch2', '土の中の揺れ'); item('lg ch1', 'ケースの外の揺れ'); }
  item('lg ep', '撮影（合図から最後の撮影まで）'); item('lg wait', 'その方向で待機');
  item('dot ai', 'AI：写っている'); item('dot', 'そのほかの写真');
  return out;
}
/** The preview of the selected observation (o:run|seq), consecutive observation (q:run|anchorSeq) or photo (p:id). */
function renderSel(d, st, box, clear) {
  box.replaceChildren();
  if (!st.sel) return;
  const [kind, id] = [st.sel[0], st.sel.slice(2)];
  const head = el('div', 'selhead'), cards = el('div', 'cards small'), links = el('div', 'links');
  const off = el('button', null); off.type = 'button'; off.append(icon('close'), '選択解除'); off.onclick = clear;
  const recBtn = sig => { const b = el('button', null); b.type = 'button'; b.append(icon('list'), '撮影時の記録を見る'); b.onclick = () => goToSignal(sig); return b; };
  const cmpBtn = items => { const b = el('button', null); b.type = 'button'; b.append(icon('compare'), '写真を比較'); b.onclick = () => lightbox(items, 0); return b; };
  if (kind === 'o') {
    const [run, seq] = [id.slice(0, id.lastIndexOf('|')), +id.slice(id.lastIndexOf('|') + 1)];
    const sig = S.tl.signals.find(x => x.run === run && x.seq === seq);
    if (!sig) return;
    head.append(el('b', null, `選択した観察：${clockSec(sig.t)} 振動の合図`));
    const photos = sig.steps.map(x => x.photo).filter(Boolean);
    box.append(head, chain(sig));
    if (photos.length) { cards.append(...photos.map(p => photoCard(p))); box.append(cards); if (photos.length > 1) links.append(cmpBtn(photos.map(lbItem))); }
    else box.append(el('p', 'muted', '撮影なし'));
    links.append(recBtn(sig));
  } else if (kind === 'q') {
    const q = S.seqs.find(x => `${x.run}|${x.anchorSeq}` === id);
    if (!q) return;
    const stt = sequenceStats(q), last = q.observations[q.observations.length - 1].photo;
    head.append(el('b', null, `選択した観察：${clockSec(q.observations[0].photo.ms)}〜${clockSec(last.ms)} ${poseJa(q.direction)}からの連続観察`), el('span', 'muted', sequenceTip(q, stt)));
    q.observations.forEach((o, i) => { const c = el('div', 'selcell'); c.append(el('div', 'seqtag', i ? `再撮影${i}` : '最初の撮影'), photoCard(o.photo)); cards.append(c); });
    box.append(head, cards);
    links.append(cmpBtn(q.observations.map((o, i) => ({...lbItem(o.photo), caption: `${i + 1}枚目 ／ ${q.observations.length}枚　${photoClock(o.photo)}\n${aiView(o.photo.ai).text}`}))));
    const toCard = el('button', null); toCard.type = 'button'; toCard.append(icon('burst_mode'), '連続観察のカードへ'); toCard.onclick = () => goToSeq(q);
    links.append(toCard, recBtn(q.observations[0].sig));
  } else if (kind === 'p') {
    const p = d.photos.find(x => x.action_id === id);
    if (!p) return;
    head.append(el('b', null, `選択した写真：${photoClock(p)} ${poseJa(p.pose)}`));
    cards.append(photoCard(p));
    box.append(head, cards);
    const list = episodePhotos(p);
    if (list.length > 1) links.append(cmpBtn(list.map(lbItem)));
    const sig = signalOf(p); if (sig) links.append(recBtn(sig));
  }
  links.append(off);
  box.append(links);
}
function drawHour(d, t0, t1, wins, select) {
  const detail = !!wins, SPAN = t1 - t0, W = 960, L = 86, R = 46, PW = W - L - R, X = ms => L + (Math.max(t0, Math.min(t1, ms)) - t0) / SPAN * PW;
  const Y = detail ? {meas: 22, fp: 40, ra: 96, rms: 152, sig: 204, ep: 220, seq: 240, ph: 262} : {meas: 22, sig: 48, ep: 66, seq: 88, ph: 112};
  const H = {fp: 46, ra: 46, rms: 40}, VH = detail ? 280 : 130;
  const svg = sv('svg', {viewBox: `0 0 ${W} ${VH}`, class: 'hour ' + (detail ? 'detail' : 'simple'), role: 'group', 'aria-label': `${jaTime(t0, false)}〜${jaTime(t1, false)}の観察`});
  const lab = (y, text) => svg.append(sv('text', {x: 4, y, class: 'rowl'}, text));
  const pick = (node, key, label) => {
    node.setAttribute('data-key', key); node.setAttribute('tabindex', 0); node.setAttribute('role', 'button'); node.setAttribute('aria-label', label);
    node.addEventListener('click', ev => { ev.preventDefault(); select(key); });
    node.addEventListener('keydown', ev => { if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); select(key); } });
  };
  // minute grid and labels
  const mins = SPAN / 60e3, gridStep = mins <= 20 ? 1 : 5, labStep = mins <= 30 ? 5 : 15, m0 = Math.round((t0 - dayStartMs(d.key)) / 60e3);
  for (let m = 0; m <= mins + 1e-6; m += gridStep) {
    const x = L + m / mins * PW, abs = m0 + m, hh = Math.floor(abs / 60), mm = abs % 60;
    svg.append(sv('line', {x1: x, x2: x, y1: 16, y2: VH - 6, class: mm % labStep ? 'grid' : 'grid major'}));
    if (mm % labStep === 0) svg.append(sv('text', {x, y: 11, class: 'hlab', 'text-anchor': 'middle'}, mm ? `${hh}時${String(mm).padStart(2, '0')}分` : `${hh}時`));
  }
  // measured spans; everything else is unmeasured (no line is drawn there)
  lab(Y.meas + 9, '計測');
  svg.append(sv('rect', {x: L, y: Y.meas, width: PW, height: 10, rx: 2, class: 'band none'}));
  for (const [a, b] of S.tl.spans) if (b > t0 && a < t1) svg.append(sv('rect', {x: X(a), y: Y.meas, width: Math.max(1, X(b) - X(a)), height: 10, class: 'band meas'}));
  if (detail) drawSignalLanes(svg, wins, t0, t1, X, Y, H, L, PW, lab);
  // signals, shooting (signal -> last capture), the wait / park after them
  lab(Y.sig + 9, '振動の合図'); lab(Y.ep + 11, '撮影・待機'); lab(Y.seq + 11, '連続観察'); lab(Y.ph + 4, '写真');
  for (const sg of S.tl.signals.filter(x => x.t >= t0 && x.t < t1)) {
    const x = X(sg.t), tri = sv('path', {d: `M${x - 4},${Y.sig} L${x + 4},${Y.sig} L${x},${Y.sig + 8} Z`, class: 'sigm'});
    tri.append(sv('title', {}, `${clockSec(sg.t)} 振動の合図${sg.ratio != null ? `（揺れが直前の${sg.ratio.toFixed(1)}倍）` : ''}`));
    svg.append(tri);
    if (!sg.forwarded) continue;
    const next = S.tl.signals.find(x2 => x2.t > sg.t && x2.run === sg.run), ep = episodeSteps(sg, sg.entry, next);
    const shots = ep.steps.filter(x2 => x2.kind === 'PHOTO' && x2.photo && isFinite(x2.photo.ms));
    const end = shots.length ? Math.max(...shots.map(x2 => x2.photo.ms)) : sg.t + 2000;
    const cls = ep.end.code === 'AI_VISIBLE' ? 'ep ai' : ep.end.code === 'WAITED' || ep.end.code === 'NO_RECORD' ? 'ep wait' : 'ep';
    const desc = `${clockSec(sg.t)} 合図 → ${shots.map(x2 => `${poseJa(x2.pose)}${aiView(x2.photo.ai).state === 'visible' ? '（写っている）' : ''}`).join(' → ') || '撮影なし'} → ${ep.end.text}${ep.after ? '。' + ep.after.text : ''}`;
    const g = sv('g', {class: 'epg'});
    g.append(sv('rect', {x: X(sg.t), y: Y.ep, width: Math.max(4, X(end) - X(sg.t)), height: 12, rx: 3, class: cls}), sv('title', {}, desc));
    pick(g, `o:${sg.run}|${sg.seq}`, desc);
    svg.append(g);
    const arm = (sg.entry.arm || []).map(a2 => ({...a2, ms: Date.parse(a2.time_pc || '')})).filter(a2 => isFinite(a2.ms)).sort((p2, q2) => p2.ms - q2.ms);
    if (ep.after?.code === 'STAYED') {
      const nx = arm.find(a2 => a2.ms > end + 500 && ['MOVE_BEGIN', 'CAPTURE_BEGIN', 'PARK_BEGIN'].includes(a2.kind));
      const sp = runSpan(sg.entry), until = nx ? nx.ms : sp ? sp[1] : end;
      if (until > end) { const ln = sv('line', {x1: X(end), x2: X(until), y1: Y.ep + 6, y2: Y.ep + 6, class: 'waitline'}); ln.append(sv('title', {}, `カメラは${poseJa(ep.after.pose)}で待機`)); svg.append(ln); }
    } else if (ep.after?.code === 'PARK') {
      const pk = arm.find(a2 => a2.kind === 'PARK_BEGIN' && a2.ms >= end - 500);
      if (pk && pk.ms >= t0 && pk.ms < t1) { const t = sv('text', {x: X(pk.ms) + 1, y: Y.ep + 10, class: 'park'}, '↩'); t.append(sv('title', {}, `${clockSec(pk.ms)} 前へ戻る`)); svg.append(t); }
    }
  }
  // consecutive observations as brackets
  for (const q of S.seqs) {
    const last = q.observations[q.observations.length - 1].photo.ms, first = q.observations[0].photo.ms;
    if (!(isFinite(first) && isFinite(last)) || last < t0 || first >= t1) continue;
    const stt = sequenceStats(q), x1 = X(first), x2 = X(last), tip = sequenceTip(q, stt);
    const g = sv('g', {class: 'seqg ' + stt.hold});
    g.append(sv('rect', {x: x1 - 2, y: Y.seq - 2, width: x2 - x1 + 4, height: 20, class: 'hitpad'}));
    g.append(sv('path', {d: `M${x1},${Y.seq} V${Y.seq + 6} H${x2} V${Y.seq}`, class: 'bracket'}));
    if (x2 - x1 > 34) g.append(sv('text', {x: (x1 + x2) / 2, y: Y.seq + 16, 'text-anchor': 'middle', class: 'seql'}, `${poseJa(q.direction)}×${stt.photos}`));
    g.append(sv('title', {}, tip));
    pick(g, `q:${q.run}|${q.anchorSeq}`, tip);
    svg.append(g);
  }
  // photos
  for (const p of d.photos) {
    if (!(p.ms >= t0 && p.ms < t1)) continue;
    const vis = aiView(p.ai).state === 'visible', c = sv('circle', {cx: X(p.ms), cy: Y.ph, r: 4.5, class: 'phd' + (vis ? ' ai' : '')});
    const t = `${clockSec(p.ms)} ${poseJa(p.pose)}　${aiView(p.ai).text}`;
    c.append(sv('title', {}, t));
    pick(c, `p:${p.action_id}`, t);
    svg.append(c);
  }
  return svg;
}
/** The detail lanes (v6): trigger inputs as recorded (1 s maximum of the 250 ms windows), the 1-40 Hz signal of
 *  both channels on one scale, the windows the trigger was paused, and a 10 s hover column with the values. */
function drawSignalLanes(svg, wins, t0, t1, X, Y, H, L, PW, lab) {
  const thrF = S.data.trigger_scales?.forest?.threshold ?? wins.find(x => x.w)?.w.forest_threshold ?? null;
  const thrR = S.data.trigger_scales?.ratio?.threshold ?? 3, RMAX = thrR * 4;
  let rmsPending = false;
  const vals = [];
  for (const {w} of wins) {
    if (!w) continue;
    if (w.rms_status !== 'OK') rmsPending = true;
    const st = Date.parse(w.started_at_pc);
    w.t.forEach((t, i) => {
      const ms = st + t * 1000;
      if (ms < t0 || ms > t1 || w.masked[i]) return;
      for (const v of [w.ch2_rms[i], w.ch1_rms[i]]) if (v != null) vals.push(v);
    });
  }
  vals.sort((a, b) => a - b);
  let rmsMax = vals.length ? vals[Math.min(vals.length - 1, Math.floor(vals.length * .99))] : 0;
  const nice = v => { if (v <= 0) return 1; const e = 10 ** Math.floor(Math.log10(v)), f = v / e; return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 5 ? 5 : 10) * e; };
  rmsMax = nice(rmsMax);
  const lane = (name, top, h) => { svg.append(sv('rect', {x: L, y: top, width: PW, height: h, class: 'lane'})); lab(top + 14, name); };
  lane('振動AI', Y.fp, H.fp); lane('揺れの変化', Y.ra, H.ra); lane('揺れの強さ', Y.rms, H.rms);
  svg.append(sv('text', {x: 4, y: Y.ra + 28, class: 'rowl small'}, '直前との比'), sv('text', {x: 4, y: Y.rms + 28, class: 'rowl small'}, '土の中／外'));
  const yF = v => Y.fp + H.fp - Math.max(0, Math.min(1, v)) * H.fp, yR = v => Y.ra + H.ra - Math.max(0, Math.min(RMAX, v)) / RMAX * H.ra;
  const yM = v => Y.rms + H.rms - Math.max(0, Math.min(rmsMax, v)) / rmsMax * H.rms;
  if (thrF != null) svg.append(sv('line', {x1: L, x2: L + PW, y1: yF(thrF), y2: yF(thrF), class: 'thr'}), sv('text', {x: L + PW + 3, y: yF(thrF) + 4, class: 'thrl'}, '目安'));
  svg.append(sv('line', {x1: L, x2: L + PW, y1: yR(thrR), y2: yR(thrR), class: 'thr'}), sv('text', {x: L + PW + 3, y: yR(thrR) + 4, class: 'thrl'}, '目安'));
  const path = (w, key, yf, cls) => {
    const st = Date.parse(w.started_at_pc), stepMs = w.step_s * 1000;
    let dstr = '', prev = null;
    w.t.forEach((t, i) => {
      const v = w[key][i], ms = st + t * 1000;
      if (v == null || ms < t0 || ms > t1) { prev = null; return; }
      dstr += `${prev != null && ms - prev <= stepMs * 1.6 ? 'L' : 'M'}${X(ms).toFixed(1)},${yf(v).toFixed(1)}`; prev = ms;
    });
    if (dstr) svg.append(sv('path', {d: dstr, class: 'ser ' + cls}));
  };
  const cols = new Map();  // 10 s columns for the hover values
  for (const {w} of wins) {
    if (!w) continue;
    const st = Date.parse(w.started_at_pc), stepMs = w.step_s * 1000;
    let a = null;
    w.masked.forEach((m, i) => {
      const ms = st + w.t[i] * 1000 - stepMs / 2;
      if (m && a == null) a = ms;
      if ((!m || i === w.masked.length - 1) && a != null) {
        const b = m ? ms + stepMs : ms;
        if (b > t0 && a < t1) svg.append(sv('rect', {x: X(a), y: Y.fp, width: Math.max(1, X(b) - X(a)), height: Y.rms + H.rms - Y.fp, class: 'mask'}));
        a = null;
      }
    });
    path(w, 'forest_p', yF, 'fp'); path(w, 'ratio', yR, 'ra');
    if (w.rms_status === 'OK') { path(w, 'ch1_rms', yM, 'ch1'); path(w, 'ch2_rms', yM, 'ch2'); }
    w.t.forEach((t, i) => {
      const ms = st + t * 1000;
      if (ms < t0 || ms >= t1) return;
      const k = Math.floor(ms / 10e3) * 10e3, c = cols.get(k) || {fp: null, ra: null, mask: false};
      if (w.forest_p[i] != null) c.fp = Math.max(c.fp ?? 0, w.forest_p[i]);
      if (w.ratio[i] != null) c.ra = Math.max(c.ra ?? 0, w.ratio[i]);
      c.mask ||= !!w.masked[i];
      cols.set(k, c);
    });
  }
  for (const [k, c] of cols) {
    const r = sv('rect', {x: X(k), y: Y.fp, width: Math.max(1, X(k + 10e3) - X(k)), height: Y.rms + H.rms - Y.fp, class: 'hovcol'});
    r.append(sv('title', {}, `${clockSec(k)}から10秒\n振動AI：${c.fp != null ? c.fp.toFixed(2) : '記録なし'}\n揺れの変化：${c.ra != null ? `直前の${c.ra.toFixed(1)}倍` : '記録なし'}` + (c.mask ? '\n合図の判定を止めていた時間を含む' : '')));
    svg.append(r);
  }
  if (rmsPending) svg.append(sv('text', {x: L + 6, y: Y.rms + 24, class: 'note'}, '読み込み中…'));
}

const fmtThr = (k, v) => v == null ? null : k === 'forest' ? v.toFixed(3) : k === 'ratio' ? `${v} 倍` : String(v);
function scoresBlock(sig) {
  const box = el('div', 'scores');
  const list = signalScores(sig, S.data.trigger_scales || {});
  if (!list.length) return box;
  for (const s of list) {
    const row = el('div', 'score');
    const head = el('div', 'shead');
    head.append(el('b', null, s.name), el('span', 'sval', s.text));
    const thr = fmtThr(s.key, s.threshold);
    if (s.triggered) head.append(withIcon('span', 'met', 'check', '目安を超えた'));
    const bar = el('div', 'hbar'); bar.setAttribute('role', 'img');
    bar.setAttribute('aria-label', `${s.name} ${s.text}${s.triggered ? '、目安を超えた' : ''}`);
    const fill = el('i'); fill.style.width = s.pct + '%'; bar.append(fill);
    if (s.thrPct != null) { const m = el('span', 'thr'); m.style.left = s.thrPct + '%'; bar.append(m); }
    row.append(head, bar);
    box.append(row);
  }
  return box;
}
async function waveBlock(sig, box, gen) {
  const t_s = (sig.t - Date.parse(sig.entry.started_at_pc)) / 1000, t0 = Math.max(0, t_s - 1), t1 = t_s + 2, key = `${sig.run}|${sig.seq}`;
  box.replaceChildren(el('p', 'muted', '…'));
  try {
    if (!S.waves.has(key)) S.waves.set(key, getJSON(`/api/review/wave?run=${encodeURIComponent(sig.run)}&t0=${t0.toFixed(3)}&t1=${t1.toFixed(3)}&points=240`));
    const w = await S.waves.get(key);
    if (gen !== S.gen) return;
    const A = Math.max(1e-6, ...w.ch1_min.map(Math.abs), ...w.ch1_max.map(Math.abs), ...w.ch2_min.map(Math.abs), ...w.ch2_max.map(Math.abs));
    const W = 300, H = 46, n = w.t.length, svg = sv('svg', {viewBox: `0 0 ${W + 70} ${2 * H + 30}`, class: 'wave', role: 'img',
      'aria-label': '合図の前後 3 秒の揺れ。上が土の中、下がケースの外'});
    [['ch2', '土の中', 0], ['ch1', 'ケースの外', H + 8]].forEach(([k, name, y0]) => {
      const mid = y0 + H / 2, Y = v => mid - v / A * (H / 2 - 1);
      svg.append(sv('text', {x: 0, y: mid + 4, class: 'wl'}, name), sv('line', {x1: 68, x2: 68 + W, y1: mid, y2: mid, class: 'zero'}));
      let d = '';
      for (let i = 0; i < n; i++) { const x = 68 + i / Math.max(1, n - 1) * W; d += `M${x.toFixed(1)},${Y(w[k + '_max'][i]).toFixed(1)}V${Y(w[k + '_min'][i]).toFixed(1)}`; }
      svg.append(sv('path', {d, class: 'env ' + k}));
    });
    const xs = 68 + (t_s - w.t0) / (w.t1 - w.t0) * W;
    svg.append(sv('line', {x1: xs, x2: xs, y1: 0, y2: 2 * H + 8, class: 'trig'}), sv('text', {x: xs + 3, y: 2 * H + 22, class: 'wl'}, '合図'));
    svg.append(sv('text', {x: 68, y: 2 * H + 22, class: 'wl'}, `${(w.t1 - w.t0).toFixed(1)} 秒`));
    box.replaceChildren(svg, el('small', null, '合図の前後 3 秒の揺れ（土の中とケースの外）'));
  } catch (err) {
    if (gen === S.gen) box.replaceChildren();
  }
}
function detailBlock(sig) {
  const det = el('details', 'sigdet');
  det.append(el('summary', null, sig.steps.some(x => x.kind === 'PHOTO') ? '撮影した理由を見る' : '判断の理由を見る'));
  let built = false;
  det.addEventListener('toggle', () => {
    if (!det.open || built) return;
    built = true;
    const grid = el('div', 'detgrid three'), s1 = el('div'), s2 = el('div'), s3 = el('div'), wave = el('div', 'wavebox');
    s1.append(el('h4', null, '① 揺れの様子'), wave);
    s2.append(el('h4', null, '② 撮影を始めた理由'), scoresBlock(sig));
    const next = S.tl.signals.find(x => x.t > sig.t && x.run === sig.run), ep = episodeSteps(sig, sig.entry, next);
    const res = el('div', 'result');
    res.append(el('div', null, sig.forwarded ? (ep.steps.some(x => x.kind === 'PHOTO') ? `撮影 ${ep.steps.filter(x => x.kind === 'PHOTO').length}枚 → ${ep.end.text}` : ep.end.text) : '撮影なし'));
    if (ep.after) res.append(el('div', 'muted', ep.after.text));
    const links = el('div', 'links'), x = el('a'); x.href = `/demo?run=${encodeURIComponent(sig.run)}`; x.append(icon('smart_display'), '観察の様子を見る'); links.append(x);
    s3.append(el('h4', null, '③ その後の動き'), res, links);
    grid.append(s1, s2, s3); det.append(grid);
    waveBlock(sig, wave, S.gen);
  });
  return det;
}
function signalRow(s) {
  const row = el('div', 'tlrow'); row.id = sigId(s.run, s.seq);
  const body = el('div', 'sig'), head = el('div', 'shead');
  const mode = s.entry?.observation_mode;
  head.append(el('span', `observation-mode-badge mode-${observationModeKey(mode)}`, `観察の方式：${observationModeText(mode)}`), el('b', null, '振動の合図'));
  if (s.ratio != null && isFinite(s.ratio)) {
    head.append(withIcon('span', 'vib', 'vibration', `揺れが直前の${s.ratio.toFixed(1)}倍`));
  }
  if (s.sinceMs != null && !s.acrossBreak) head.append(el('span', 'since', `前回から ${gapText(s.sinceMs)}`));
  body.append(head);
  if (!s.forwarded) body.append(el('span', 'chip', '撮影なし'));
  else {
    body.append(chain(s));
    const photos = s.steps.map(x => x.photo).filter(Boolean);
    if (photos.length) {
      const shots = el('div', 'shots'), cards = el('div', 'cards small');
      cards.append(...photos.map(p => photoCard(p)));
      shots.append(cards, schematic(s)); body.append(shots);
    }
  }
  body.append(detailBlock(s));
  row.append(el('span', 't', clockSec(s.t)), body);
  return row;
}
function spanRow(t, text) { const row = el('div', 'tlrow span'); row.append(el('span', 't', clock(t)), el('span', null, text)); return row; }
const sigPhotos = s => s.steps.map(x => x.photo).filter(Boolean);
function sigKeep(s) {
  if (S.tlf === 'photo') return sigPhotos(s).length > 0;
  return true;
}
function renderEpisodes(d) {
  const tl = S.tl, t0 = dayStartMs(d.key);
  $('epSec').hidden = false;
  const items = [];
  tl.spans.forEach(([a, b], i) => {
    const prev = tl.spans[i - 1];
    items.push({t: a, k: 0, row: () => spanRow(a, a === t0 ? '前日から計測中' : '計測を開始')});
    items.push({t: b, k: 2, row: () => spanRow(Math.min(b, t0 + 864e5 - 1), b >= t0 + 864e5 ? '翌日へ続く' : `計測を終了（${duration((b - a) / 1000)}）`)});
  });
  const shown = tl.signals.filter(sigKeep);
  for (const s of shown) items.push({t: s.t, k: 1, s, row: () => signalRow(s)});
  items.sort((x, y) => x.t - y.t || x.k - y.k);
  const groups = new Map();
  for (const it of items) {
    const h = Math.max(0, Math.min(23, Math.floor((it.t - t0) / 3600e3)));
    if (!groups.has(h)) groups.set(h, []);
    groups.get(h).push(it);
  }
  const list = $('tlList');
  list.replaceChildren();
  for (const [h, its] of groups) {
    const sig = its.filter(x => x.s), ph = sig.flatMap(x => sigPhotos(x.s)), vis = ph.filter(p => humanView(p, S.labels).state === 'visible').length;
    if (S.tlf !== 'all' && !sig.length) continue;
    const g = el('details', 'hgrp'); g.dataset.hour = h; g.dataset.vis = vis ? '1' : ''; g.dataset.sig = sig.length ? '1' : '';
    const sum = el('summary', null, `${h}時台`);
    sum.append(el('small', null, `合図 ${sig.length} ・ 写真 ${ph.length}`));
    g.append(sum);
    let built = false;
    g.build = () => { if (!built) { built = true; g.append(hourOverview(d, h, g)); for (const it of its) g.append(it.row()); } };
    g.addEventListener('toggle', () => { if (g.open) g.build(); });
    list.append(g);
  }
  // all hours start closed (v5 brief 10): the eye goes to the photos and the consecutive observations first
  const ph = shown.reduce((n, s) => n + sigPhotos(s).length, 0);
  $('tlNote').textContent = `合図 ${shown.length} 回 ・ 写真 ${ph} 枚`;
  if (!list.children.length) list.append(el('div', 'empty', S.tlf === 'all' ? 'この日の合図はありません。' : '条件に合う合図はありません。'));
  $('tlOpen').onclick = () => { for (const g of list.querySelectorAll('details.hgrp')) g.open = true; };
}

function renderWhole(entries) {
  const t = {runs: entries.length, s: 0, cand: 0, cap: 0, waits: 0, photos: []};
  for (const e of entries) { t.s += e.duration_s || 0; t.cand += e.candidates; t.cap += e.captures; t.waits += e.waits; t.photos.push(...(e.photos || [])); }
  const c = photoCounts(t.photos, S.labels);
  $('wholeSec').hidden = false;
  $('wholeFacts').replaceChildren(fact('schedule', duration(t.s), '計測した時間'), fact('vibration', t.cand, '振動の合図'),
    fact('photo_camera', t.cap, '写真'),
    fact('calendar_month', S.keys.length, '記録のある日'));
}

function render() {
  S.gen += 1;  // async answers of an earlier day/case are dropped
  const d = S.days.get(S.key);
  if (!d) {
    for (const id of ['hlSec', 'galSec', 'tlSec', 'seqSec', 'epSec']) $(id).hidden = true;
    $('error').textContent = 'このケースの記録はまだありません。';
    return;
  }
  $('error').textContent = '';
  S.tl = dayTimeline(d);
  S.seqs = observationSequences(S.tl.signals);
  const c = photoCounts(d.photos, S.labels);
  renderHighlight(d, c); renderDayTimeline(d); renderSequences(d); renderEpisodes(d);
  const i = S.keys.indexOf(S.key);
  $('prev').disabled = i >= S.keys.length - 1; $('next').disabled = i <= 0;
  $('date').value = S.key;
  try { history.replaceState(null, '', `?case=${encodeURIComponent($('case').value)}&date=${S.key}${S.focus ? `&focus=${encodeURIComponent(S.focus)}` : ''}`); } catch (_) {}
}
function selectCase(id, wantDate) {
  const entries = S.data.entries.filter(e => (e.case_id || NONE) === id);
  S.days = buildDays(entries); S.keys = dayKeys(S.days);
  S.key = wantDate && S.days.has(wantDate) ? wantDate : S.keys[0] || null;
  $('date').replaceChildren(...S.keys.map(k => { const o = el('option', null, dayTitleOf(k)); o.value = k; return o; }));
  renderWhole(entries);
  render();
}
const changeDay = key => { S.key = key; S.focus = null; render(); };

(async () => {
  const noIcons = () => document.body.classList.add('noicons');
  document.fonts.load('24px "Material Symbols Rounded"', 'home').then(f => { if (!f.length) noIcons(); }).catch(noIcons);
  setTimeout(() => { if (!document.fonts.check('24px "Material Symbols Rounded"', 'home')) noIcons(); }, 4000);
  try { S.data = await getJSON('/api/review/diary'); }
  catch (e) { $('error').textContent = '日記を読み込めませんでした。'; return; }
  const col = S.data.collection || {};
  S.labels = col.labels || {}; S.cases = col.cases || {}; S.labelError = col.error || null;
  const counts = new Map();
  for (const e of S.data.entries) counts.set(e.case_id || NONE, (counts.get(e.case_id || NONE) || 0) + 1);
  const sel = $('case');
  for (const [id, n] of [...counts].sort((a, b) => (a[0] === NONE) - (b[0] === NONE) || a[0].localeCompare(b[0]))) {
    const o = el('option', null, caseName(id)); o.value = id; o.title = id; sel.append(o);
  }
  $('info').textContent = '';
  if (!sel.options.length) { $('error').textContent = '記録はまだありません。'; return; }
  const q = new URLSearchParams(location.search), want = q.get('case');
  S.focus = q.get('focus');
  sel.value = want != null && [...sel.options].some(o => o.value === want) ? want : (S.data.entries[0]?.case_id || NONE);
  sel.onchange = () => { S.focus = null; selectCase(sel.value, null); };
  $('date').onchange = () => changeDay($('date').value);
  $('prev').onclick = () => { const i = S.keys.indexOf(S.key); if (i < S.keys.length - 1) changeDay(S.keys[i + 1]); };
  $('next').onclick = () => { const i = S.keys.indexOf(S.key); if (i > 0) changeDay(S.keys[i - 1]); };
  for (const r of document.querySelectorAll('input[name=tlf]')) r.onchange = () => { S.tlf = r.value; const d = S.days.get(S.key); renderDayTimeline(d); renderEpisodes(d); };
  for (const r of document.querySelectorAll('input[name=zoom]')) r.onchange = () => { S.zoom = r.value === 'rec'; renderDayTimeline(S.days.get(S.key)); };
  selectCase(sel.value, q.get('date'));
})();
