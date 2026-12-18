// 観察日記 v5 (/diary-v5; docs/BLL_Observation_Diary_v5_Final_Refinement_Brief_20261209.md): v4 with the results
// first: the day's photos the image AI judged "写っている" and the consecutive observations as the main numbers,
// the consecutive-observation card with the held camera position (actuation log) and the time between the first
// and the last photo, scores as "98 / 100", keeper wording, photo comparison with focus return. Read-only
// (GET /api/review/diary, /api/review/episodes, /api/review/wave). /diary .. /diary-v4 are kept for comparison.
// Nothing here says the larva moved (UNKNOWN); AI judgements are labelled AI, apart from the human check.
import {LB, lightbox as lbOpen} from '../common/lightbox.js';
import {orient} from '../common/orient.js';
import {AI_MIN_SCORE, HUMAN_LABEL, POSE_JA, aiView, buildDays, dayKeys, daySentence, dayStartMs, dayTimeline, dayTitleOf,
  duration, episodeSteps, gapText, highlightGroups, hourly, humanView, photoBins, photoCounts, recordSentence, recordThumbs,
  runSpan, signalScores, timeOfDay, triggerText, checkStatus, observationSequences, actionSummary, galleryPicks,
  recordedHours, dailyPhotoSummary, sequenceStats} from './text.js';
import {CASE_LABEL} from './display.js';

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
  row.append(el('span', 'aitag', has ? `AI：${v.label}` : 'AI判定なし'));
  if (has) {
    const bar = el('span', 'sbar'); bar.setAttribute('role', 'img'); bar.setAttribute('aria-label', `AI ${v.label} ${v.score} / 100`);
    const fill = el('i'); fill.style.width = v.pct + '%'; bar.append(fill);
    const val = el('span', 'sval'); val.append(el('b', null, String(v.score)), el('span', 'of', big ? ' / 100' : '/100'));
    row.append(bar, val);
  }
  return row;
}
/** 人の確認 line of the highlight: only when a human checked the photo (user decision 2026-12-09:
 *  "未確認" raises questions on a keeper / demo screen; the day's check status stays in the summary). */
function humanLine(p) {
  if (S.labelError) return null;
  const h = humanView(p, S.labels), row = el('div', 'humrow ' + h.state);
  if (h.state === 'unreviewed') return null;
  row.append(icon('check_circle'), el('span', null, '人の確認：' + h.text.replace(/^人が確認：/, '')));
  return row;
}
function humanRow(p) {
  const h = humanView(p, S.labels), row = el('div', 'humrow ' + h.state);
  if (h.state === 'unreviewed') return null;
  row.append(icon('check_circle'));
  row.append(el('span', null, h.text));
  return row;
}
function lbItem(p) {
  const note = S.labels[p.action_id]?.note;
  return {src: p.url, pose: p.pose,
    caption: [`${photoClock(p)} ・ ${poseJa(p.pose)}`, [aiView(p.ai).text, humanView(p, S.labels).text].filter(Boolean).join(' ・ '), note || ''].filter(Boolean).join('\n')};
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
  i.alt = `${photoClock(p)} ${poseJa(p.pose)}の写真。${aiView(p.ai).text}。${humanView(p, S.labels).text}`;
  b.append(i, el('span', 'pose', poseJa(p.pose)));
  b.onclick = () => { const list = episodePhotos(p); lightbox(list.map(lbItem), Math.max(0, list.findIndex(x => x.action_id === p.action_id))); };
  const cap = el('figcaption');
  const when = el('div', 'when'); when.append(el('b', null, poseJa(p.pose)), el('span', null, ' ' + photoClock(p)));
  cap.append(when);
  if (!bare) { cap.append(aiRow(p)); const hr = humanRow(p); if (hr) cap.append(hr); }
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
      const li = withIcon('li', 'c-wait', 'pause_circle', '少し待つ'); if (why.length) li.title = why.join('・');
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
  svg.setAttribute('aria-label', '撮影した方向と順番：' + desc.join('、'));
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
  if (S.focus && !focus) S.focus = null;  // unknown or another day's photo: the usual choice, and not kept in the URL
  const main = focus || g.human[0] || g.ai[0] || null;
  const hl = $('hl');
  hl.replaceChildren(); S.mainSig = null;
  if (!d.photos.length) hl.append(el('div', 'empty', 'この日は写真がありません。'));
  else if (!main) hl.append(el('div', 'empty', 'この日の可視候補はありません。'));
  if (main) {
    const card = el('div', 'hlcard');
    card.append(photoCard(main, 'big', true));
    const side = el('div', 'hlside');
    if (focus) side.append(el('div', 'chosen', '選択した観察'));
    side.append(el('div', 'hltime', `${photoClock(main)}　${poseJa(main.pose)}から撮影`), aiRow(main, true));
    const hl2 = humanLine(main); if (hl2) side.append(hl2);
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
  btn.hidden = !g.counts.human;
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
const HUMAN_LINE = {UNCHECKED: () => '人による確認：{t}枚とも未確認', PARTIAL: cs => `人による確認：${cs.text.replace(' 確認済み', '')}（${cs.sub}）`,
  ALL: cs => `人による確認：${cs.text.replace(' 確認済み', '')}（${cs.sub}）`, NONE_VISIBLE: cs => `人による確認：${cs.text}`,
  ERROR: () => '人による確認：取得できません', NO_PHOTOS: () => ''};
function aiVisiblePhotos(d) { return d.photos.filter(p => aiView(p.ai).state === 'visible').sort((a, b) => a.ms - b.ms); }
function renderSummary(d) {
  const sum = dailyPhotoSummary(d.photos, S.labels, S.labelError, S.seqs.length), cs = checkStatus(d.photos, S.labels, S.labelError);
  const box = $('facts'); box.replaceChildren();
  const ai = el('button', 'kpi main ai'); ai.type = 'button';
  ai.append(el('span', 'klabel', '幼虫が写っていそうな写真'));
  if (!sum.totalPhotos) { ai.append(el('b', null, '写真なし')); ai.disabled = true; }
  else {
    const v = el('b'); v.append(String(sum.aiVisible), el('small', null, '枚')); ai.append(v);
    ai.append(el('span', 'ksub', `AI判定 ／ 全${sum.totalPhotos}枚`));
    if (sum.aiUnknown) ai.append(el('span', 'ksub', `AI判定なし ${sum.aiUnknown}枚`));
    const hl = (HUMAN_LINE[cs.state] || (() => ''))(cs).replace('{t}', sum.totalPhotos);
    if (hl) ai.append(el('span', 'ksub human' + (cs.state === 'ERROR' ? ' err' : ''), hl));
    ai.title = `AI の判定で「写っている」側になった写真（判定スコアの大小によらない）。うち判定スコア 80 以上 ${sum.aiVisible80}枚。押すと写真を順に見られます。`;
    const list = aiVisiblePhotos(d);
    ai.disabled = !list.length;
    ai.onclick = () => lightbox(list.map((p, i) => ({...lbItem(p), action: {label: '撮影時の記録を見る', run: () => { const s = signalOf(p); if (s) goToSignal(s); }}})), 0);
  }
  const sq = el('button', 'kpi main seq'); sq.type = 'button';
  const v2 = el('b'); v2.append(String(sum.sequenceCount), el('small', null, '件')); sq.append(el('span', 'klabel', '同じ方向からの連続観察'), v2);
  sq.disabled = !sum.sequenceCount;
  sq.onclick = () => $('seqSec').scrollIntoView({behavior: 'smooth'});
  const minor = el('dl', 'kpi minor');
  for (const [k, v] of [['計測した時間', duration(d.measuredMs / 1000)], ['振動の合図', `${d.signals.length}回`], ['撮影した写真', `${sum.totalPhotos}枚`]]) minor.append(el('dt', null, k), el('dd', null, v));
  box.append(ai, sq, minor);
}

// ---------- 同じ方向からの連続観察 (brief 7) ----------
const MOTION_JA = {none: '移動なし', moved: '移動あり', unknown: '移動の記録なし'};
const SEQ_END_JA = {PARK: '前へ戻る', EXPLORED: 'この後、ほかの方向も撮影', CHANGED: '次の合図では別の方向から撮影', UNKNOWN: 'その後の動作は記録なし', RUN_END: '計測の終わりまで待機'};
function seqCard(q, chosen) {
  const card = el('article', 'seqcard'); card.id = `seq-${q.run}-${q.anchorSeq}`;
  const a = q.observations[0], ep = episodeSteps(a.sig, a.sig.entry, q.observations[1]?.sig), st = sequenceStats(q);
  if (chosen) card.append(el('div', 'chosen', '選択した観察の連続記録'));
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
    cell.append(el('div', 'seqtag', i ? `再撮影${i}（#${o.seq}）` : `最初の撮影（#${o.seq}）`), c);
    if (i && o.motion !== 'none') cell.append(el('div', 'motion ' + o.motion, MOTION_JA[o.motion]));
    row.append(cell);
    // the position line under the photos: left half = the gap before this photo, right half = the gap after it
    const seg = el('div', 'holdseg');
    const last = i === q.observations.length - 1;
    seg.append(el('i', 'half l ' + (i ? o.motion + (last ? ' end' : '') : 'edge')),
      el('i', 'half r ' + (last ? 'edge' : q.observations[i + 1].motion + (i ? '' : ' start'))));
    hold.append(seg);
  });
  const holdText = {held: 'カメラの位置を維持', moved: '途中でカメラが移動（位置の維持ではない）', unknown: '動作記録なし（位置は不明）'}[st.hold];
  strip.append(row, hold, el('div', 'holdlab ' + st.hold, holdText));
  if (st.elapsedMs != null) strip.append(el('div', 'elapsed', `最初と最後の写真の間隔：${gapText(st.elapsedMs)}`));
  const foot = el('div', 'seqfoot');
  const flow = [SEQ_END_JA[q.end] || ''];
  if (q.next && (q.end === 'PARK' || q.end === 'CHANGED')) {
    const ns = q.next.steps.filter(x => x.kind === 'PHOTO').map(x => poseJa(x.pose));
    if (ns.length) flow.push(`#${q.next.seq} 再探索（${ns.join(' → ')}）`);
  }
  foot.append(withIcon('span', 'seqend ' + q.end.toLowerCase(), q.end === 'PARK' ? 'keyboard_return' : 'flag', flow.join(' → ')));
  if (q.skipped.length) foot.append(el('span', 'muted', `撮影なしの合図 ${q.skipped.length}回（写真の枚数には含めない）`));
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
  const lead = S.mainSig ? seqOf(S.mainSig) : null;
  const order = [...S.seqs].sort((x, y) => (y === lead) - (x === lead) || x.t - y.t);
  const shown = order.slice(0, 2), rest = order.slice(2);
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

// ---------- episodes of the day (one row per signal) ----------
const SCORE_TIP = {forest: '1–40 Hz の振動を学習したモデル（RF）の出力。0〜1',
  ratio: '土の中（CH2）の 1–40 Hz の揺れ ÷ 直前の背景の揺れ', b2: '300–1500 Hz の揺れが背景からどれだけ外れたか（単位なし）'};
const fmtThr = (k, v) => v == null ? null : k === 'forest' ? v.toFixed(3) : k === 'ratio' ? `${v} 倍` : String(v);
function scoresBlock(sig) {
  const box = el('div', 'scores');
  const list = signalScores(sig, S.data.trigger_scales || {});
  if (!list.length) { box.append(el('p', 'muted', 'スコアの記録なし')); return box; }
  for (const s of list) {
    const row = el('div', 'score'); row.title = SCORE_TIP[s.key] || '';
    const head = el('div', 'shead');
    head.append(el('b', null, s.name), el('span', 'sval', s.text));
    const thr = fmtThr(s.key, s.threshold);
    if (thr) head.append(el('small', null, `閾値 ${thr}`));
    head.append(s.triggered ? withIcon('span', 'met', 'check', '条件成立') : el('span', 'unmet', '—'));
    const bar = el('div', 'hbar'); bar.setAttribute('role', 'img');
    bar.setAttribute('aria-label', `${s.name} ${s.text}${thr ? `、閾値 ${thr}` : ''}、${s.triggered ? '条件成立' : '条件不成立'}`);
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
      'aria-label': `振動の波形。土の中 ${fmtMv(w.ch2_rms_ac)} mV、ケースの外 ${fmtMv(w.ch1_rms_ac)} mV`});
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
    box.replaceChildren(svg, el('small', null, `縦軸 ±${A.toPrecision(2)} mV（2ch 共通）・ 合図の1秒前〜2秒後`),
      el('div', 'rms', `振動信号の強さ（RMS）　土の中 ${fmtMv(w.ch2_rms_ac)} mV ／ ケースの外 ${fmtMv(w.ch1_rms_ac)} mV`));
    const a = el('a'); a.href = `/review?run=${encodeURIComponent(sig.run)}&t=${t_s.toFixed(2)}`; a.append(icon('open_in_new'), '波形をくわしく見る');
    box.append(a);
  } catch (err) {
    if (gen === S.gen) box.replaceChildren(el('p', 'muted', '波形の記録なし'));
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
    s1.append(el('h4', null, '① センサーの記録'), wave);
    s2.append(el('h4', null, '② 撮影開始の判断'), scoresBlock(sig));
    const next = S.tl.signals.find(x => x.t > sig.t && x.run === sig.run), ep = episodeSteps(sig, sig.entry, next);
    const res = el('div', 'result');
    res.append(el('div', null, sig.forwarded ? (ep.steps.some(x => x.kind === 'PHOTO') ? `撮影 ${ep.steps.filter(x => x.kind === 'PHOTO').length}枚 → ${ep.end.text}` : ep.end.text) : '撮影なし'));
    if (ep.after) res.append(el('div', 'muted', ep.after.text));
    const links = el('div', 'links'), x = el('a'); x.href = `/demo?run=${encodeURIComponent(sig.run)}`; x.append(icon('smart_display'), '観察の様子を見る'); links.append(x);
    s3.append(el('h4', null, '③ 行動の結果'), res, links);
    grid.append(s1, s2, s3); det.append(grid);
    waveBlock(sig, wave, S.gen);
  });
  return det;
}
function signalRow(s) {
  const row = el('div', 'tlrow'); row.id = sigId(s.run, s.seq);
  const body = el('div', 'sig'), head = el('div', 'shead');
  head.append(el('b', null, '振動の合図'));
  if (s.ratio != null && isFinite(s.ratio)) {
    const r = withIcon('span', 'vib', 'vibration', `背景振動の${s.ratio.toFixed(1)}倍`);
    r.title = '土の中（CH2）の 1–40 Hz の揺れ ÷ 直前の背景の揺れ。振幅そのものや幼虫の動きの大きさではありません。';
    head.append(r);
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
    g.build = () => { if (!built) { built = true; for (const it of its) g.append(it.row()); } };
    g.addEventListener('toggle', () => { if (g.open) g.build(); });
    list.append(g);
  }
  // all hours start closed (v5 brief 10): the eye goes to the photos and the consecutive observations first
  const ph = shown.reduce((n, s) => n + sigPhotos(s).length, 0);
  $('tlNote').textContent = `合図 ${shown.length} 回 ・ 写真 ${ph} 枚`;
  if (!list.children.length) list.append(el('div', 'empty', S.tlf === 'all' ? 'この日の合図はありません。' : '条件に合う合図はありません。'));
  $('tlOpen').onclick = () => { for (const g of list.querySelectorAll('details.hgrp')) g.open = true; };
}

// ---------- measurement records (v2, kept under 計測ごとの記録) ----------
function humanText(p) {
  const h = humanOf(p);
  if (!h) return '';
  return humanView(p, S.labels).text;
}
function humanOf(p) { return S.labels[p.action_id]?.label || null; }
function smallTile(p, list, i) {
  const b = el('button', 'tile' + (humanView(p, S.labels).state === 'visible' ? ' larva' : ''));
  b.type = 'button'; b.title = '拡大して見る';
  const im = el('img'); im.src = p.url; im.loading = 'lazy'; orient(im, p.pose); im.alt = `${photoClock(p)}、${poseJa(p.pose)}からの写真。${humanText(p)}`;
  b.append(im, el('span', 'pose', poseJa(p.pose)));
  b.onclick = () => lightbox(list.map(lbItem), i);
  return b;
}
function flowOf(run) {
  if (!S.flows.has(run)) S.flows.set(run, getJSON(`/api/review/episodes?run=${encodeURIComponent(run)}`));
  return S.flows.get(run);
}
function stepLine(s, human) {
  const li = el('li', s.action === 'WAIT' ? 'wait' : '');
  const hidden = new Set(['PASSIVE_CANDIDATE_NEW', 'MODEL_UNVERIFIED', 'LIGHT_UNKNOWN', 'EPISODE_FOLLOW_UP']);
  const why = (s.reason_codes || []).filter(c => !hidden.has(c));
  const reasons = OV ? OV.reasonTexts(why) : why;
  if (s.action === 'WAIT') { li.append(el('b', null, '少し待つ')); return li; }
  li.append(el('b', null, `${poseJa(s.pose)}を撮影`), el('span', 'why', reasons.join('・')));
  const res = el('span', 'res');
  if (s.capture !== 'SUCCESS') res.textContent = '撮れず';
  else {
    const v = aiView(s.ai);
    res.append(el('span', 'ai' + (v.candidate ? ' yes' : ''), v.text));
    const h = human[s.action_id];
    if (h && h !== 'unreviewed') res.append(el('span', 'hum' + (h === 'larva_visible' ? ' yes' : ''), `人が確認：${HUMAN_LABEL[h]?.text || h}`));
  }
  li.append(res);
  return li;
}
function endText(steps) {
  if (!steps.length) return '撮影なし';
  const last = steps[steps.length - 1];
  if (last.action === 'WAIT') return '撮影なし';
  if (last.ai?.class_name === 'VISIBLE_LARVA' && last.ai.score >= AI_MIN_SCORE) return '写っていたので終了';
  if (steps.length >= 3) return '終了';
  return '終了';
}
async function showFlow(e, d, box) {
  box.replaceChildren(el('p', 'muted', '…'));
  try {
    const data = await flowOf(e.run), t0 = Date.parse(data.started_at_pc || e.started_at_pc);
    const day0 = dayStartMs(d.key);
    const eps = (data.episodes || []).filter(x => { const t = t0 + x.t_start_s * 1000; return t >= day0 && t < day0 + 864e5; });
    box.replaceChildren();
    if (!eps.length) { box.append(el('p', 'muted', 'この日の合図はありません。')); return; }
    const human = data.human_labels || {}, list = el('ol', 'flow');
    for (const x of eps) {
      const li = el('li');
      li.append(el('div', 'sig', `${clock(t0 + x.t_start_s * 1000)} 振動の合図`));
      if (x.delivery === 'NOT_FORWARDED') li.append(el('div', 'muted', '撮影なし'));
      const steps = el('ol', 'steps');
      for (const s of x.steps) steps.append(stepLine(s, human));
      li.append(steps, el('div', 'end', '→ ' + endText(x.steps)));
      list.append(li);
    }
    box.append(list);
  } catch (err) { box.replaceChildren(el('p', 'muted', '読み込めませんでした')); }
}
function recordCard(e, d) {
  const photos = d.photos.filter(p => p.run === e.run), span = runSpan(e);
  const card = el('article', 'rec' + (e.candidates ? '' : ' quiet'));
  const when = el('div', 'when');
  when.append(el('b', null, clock(Date.parse(e.started_at_pc))), el('small', null, span ? `〜${clock(span[1])}` : ''), el('small', null, duration(e.duration_s)));
  const body = el('div', 'body');
  body.append(el('p', 'text', recordSentence({...e, photos}, S.labels)));
  const thumbs = recordThumbs(photos, S.labels, 3);
  if (thumbs.length) {
    const strip = el('div', 'thumbs');
    thumbs.forEach((p, i) => strip.append(smallTile(p, thumbs, i)));
    if (photos.length > thumbs.length) {
      const more = el('button', 'more', `全 ${photos.length} 枚を見る`); more.type = 'button';
      more.onclick = () => strip.replaceChildren(...photos.map((p, i) => smallTile(p, photos, i)));
      strip.append(more);
    }
    body.append(strip);
  }
  const links = el('div', 'links'), q = encodeURIComponent(e.run);
  const a = (href, name, text) => { const x = el('a'); x.href = href; x.append(icon(name), text); links.append(x); };
  if (e.candidates && e.forwarded) {
    const b = el('button', 'flowbtn'); b.type = 'button'; b.append(icon('route'), '流れを見る');
    const box = el('div', 'flowbox'); box.hidden = true;
    b.onclick = () => { box.hidden = !box.hidden; if (!box.hidden && !box.children.length) showFlow(e, d, box); };
    links.append(b); body.append(links, box);
  } else body.append(links);
  if (e.candidates) a(`/episodes?run=${q}`, 'auto_stories', 'エピソード');
  if (e.candidates && e.forwarded) a(`/demo?run=${q}`, 'smart_display', 'デモ再生');
  a(`/review?run=${q}`, 'fact_check', '振り返り');
  card.append(when, body);
  return card;
}
function renderList(d) {
  $('listSec').hidden = false;
  const runs = S.filter === 'visible' ? d.runs.filter(e => d.photos.some(p => p.run === e.run && humanView(p, S.labels).state === 'visible')) : d.runs;
  $('listNote').textContent = `${runs.length} 回`;
  $('records').replaceChildren(...runs.map(e => recordCard(e, d)));
  if (!runs.length) $('records').append(el('div', 'empty', '条件に合う記録はありません。'));
}
function renderWhole(entries) {
  const t = {runs: entries.length, s: 0, cand: 0, cap: 0, waits: 0, photos: []};
  for (const e of entries) { t.s += e.duration_s || 0; t.cand += e.candidates; t.cap += e.captures; t.waits += e.waits; t.photos.push(...(e.photos || [])); }
  const c = photoCounts(t.photos, S.labels);
  $('wholeSec').hidden = false;
  $('wholeFacts').replaceChildren(fact('schedule', duration(t.s), '観察した時間'), fact('vibration', t.cand, '振動の合図'),
    fact('photo_camera', t.cap, '写真'), fact('check_circle', c.visible, '人が確認した写真'),
    fact('calendar_month', S.keys.length, '記録のある日'));
}

function render() {
  S.gen += 1;  // async answers of an earlier day/case are dropped
  const d = S.days.get(S.key);
  if (!d) {
    for (const id of ['hlSec', 'galSec', 'tlSec', 'seqSec', 'epSec', 'listSec']) $(id).hidden = true;
    $('error').textContent = 'このケースの記録はまだありません。';
    return;
  }
  $('error').textContent = '';
  S.tl = dayTimeline(d);
  S.seqs = observationSequences(S.tl.signals);
  const c = photoCounts(d.photos, S.labels);
  renderHighlight(d, c); renderDayTimeline(d); renderSequences(d); renderEpisodes(d); renderList(d);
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
  $('v1link').href = `/diary?case=${encodeURIComponent(id)}`;
  $('v2link').href = `/diary-v2?case=${encodeURIComponent(id)}`;
  $('v3link').href = `/diary-v3?case=${encodeURIComponent(id)}`;
  $('v4link').href = `/diary-v4?case=${encodeURIComponent(id)}`;
  renderWhole(entries);
  render();
}
const changeDay = key => { S.key = key; S.focus = null; render(); };

(async () => {
  const noIcons = () => document.body.classList.add('noicons');
  document.fonts.load('24px "Material Symbols Rounded"', 'home').then(f => { if (!f.length) noIcons(); }).catch(noIcons);
  setTimeout(() => { if (!document.fonts.check('24px "Material Symbols Rounded"', 'home')) noIcons(); }, 4000);
  try { S.data = await getJSON('/api/review/diary'); }
  catch (e) { $('error').textContent = '日記を読み込めません: ' + e.message; return; }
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
  for (const r of document.querySelectorAll('input[name=flt]')) r.onchange = () => { S.filter = r.value; renderList(S.days.get(S.key)); };
  selectCase(sel.value, q.get('date'));
})();
