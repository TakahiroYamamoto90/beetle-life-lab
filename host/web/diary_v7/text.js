// 観察日記 v7（/diary-v7; docs/BLL_Observation_Diary_v7_Final_Implementation_Brief_20261209.md）: copy of diary_v6/text.js.
// v7 changes: the end of an episode follows the firmware order (budget before the AI stop), the day's photo
// composition (photoComposition) and the hour overview helpers at the end. From v6: copy of diary_v5/text.js.
// From v5: copy of diary_v4/text.js
// with the v5 daily photo summary and sequence stats at the end (wording of the scores for keepers).
// From v4: the v3 reading
// model (copy of diary_v3/text.js) plus the v4 read-only derivations at the end (check status, consecutive
// observations, action summary, gallery, recorded hours). Earlier versions are kept for comparison.
// From v3:
// per-day reading model built from the same GET /api/review/diary entries as v1. Pure functions
// (no DOM), loadable in Node for tests. Days are JST; signals and photos are counted at their own
// time, measured time is split at midnight. Nothing here claims larva activity (UNKNOWN); photo
// labels are the human labels of 観察ノート, the image AI is kept apart and never promoted.
import {HUMAN_LABEL, POSE_JA, dayKey, duration, timeOfDay} from '../diary/text.js';

export {HUMAN_LABEL, POSE_JA, duration, timeOfDay};
export const AI_MIN_SCORE = 80;  // kVisionLarvaMinScore (firmware config.h)
export const MAX_CAPTURES = 3;  // PolicyConfig::maxCapturesPerEpisode (observation_core.h)
const HOUR = 3600e3;

export function dayStartMs(key) { return Date.parse(key + 'T00:00:00+09:00'); }
export function shiftDay(key, n) { return dayKey(new Date(dayStartMs(key) + n * 24 * HOUR + HOUR).toISOString()); }
export function dayTitleOf(key) {
  return new Date(dayStartMs(key) + HOUR).toLocaleDateString('ja-JP', {timeZone: 'Asia/Tokyo', month: 'long', day: 'numeric', weekday: 'short'});
}
export function clock(ms) { return timeOfDay(new Date(ms).toISOString()); }

/** [start, end] ms of a measurement (end = start + recorded length), or null without a start time. */
export function runSpan(e) {
  const a = Date.parse(e.started_at_pc || '');
  if (!isFinite(a)) return null;
  return [a, a + Math.max(0, e.duration_s || 0) * 1000];
}

/** Human label of one photo: {label, checked}. A photo not in 観察ノート counts as not checked. */
export function humanOf(p, labels) {
  const l = labels[p.action_id]?.label || null;
  return {label: l, checked: !!l && l !== 'unreviewed'};
}
export const humanVisible = (p, labels) => labels[p.action_id]?.label === 'larva_visible';
export const aiVisible = p => p.ai?.class_name === 'VISIBLE_LARVA' && (p.ai.score ?? 0) >= AI_MIN_SCORE;

/** Entries of one case -> Map(dayKey -> day). Each day: runs overlapping it, measured ms in the day,
 *  signal times, photos (unique action ids, at their time), waits at their time. */
export function buildDays(entries) {
  const days = new Map(), seen = new Set();
  const day = key => {
    if (!days.has(key)) days.set(key, {key, runs: [], measuredMs: 0, spans: [], signals: [], photos: [], waits: 0, from: null, to: null});
    return days.get(key);
  };
  for (const e of entries) {
    const span = runSpan(e);
    if (!span) continue;
    let a = span[0];
    do {  // split the measured time at JST midnight
      const key = dayKey(new Date(a).toISOString()), end = Math.min(span[1], dayStartMs(key) + 24 * HOUR);
      const d = day(key);
      d.runs.push(e); d.spans.push([a, end]); d.measuredMs += end - a;
      d.from = d.from == null ? a : Math.min(d.from, a); d.to = d.to == null ? end : Math.max(d.to, end);
      a = end;
    } while (a < span[1]);
    for (const off of e.candidate_offsets_s || []) {
      if (off == null || !isFinite(off)) continue;
      const t = span[0] + off * 1000;
      day(dayKey(new Date(t).toISOString())).signals.push(t);
    }
    for (const p of e.photos || []) {
      if (!p.action_id || seen.has(p.action_id)) continue;  // one record per photo id
      seen.add(p.action_id);
      const pt = photoTime(p, span[0]);  // v3: capture start when recorded
      day(dayKey(new Date(pt.ms).toISOString())).photos.push({...p, run: e.run, ms: pt.ms, timeBasis: pt.basis, timeKnown: pt.basis !== 'RUN_START'});
    }
    for (const w of e.waits_pc || []) {
      const t = Date.parse(w || '');
      day(dayKey(new Date(isFinite(t) ? t : span[0]).toISOString())).waits += 1;
    }
  }
  for (const d of days.values()) {
    d.runs = [...new Set(d.runs)].sort((x, y) => (x.started_at_pc < y.started_at_pc ? -1 : 1));
    d.signals.sort((x, y) => x - y); d.photos.sort((x, y) => x.ms - y.ms);
  }
  return days;
}

/** Newest first. */
export function dayKeys(days) { return [...days.keys()].sort().reverse(); }

/** Photo label counts of a day: human visible, human checked, not checked; image AI visible (apart). */
export function photoCounts(photos, labels) {
  const c = {total: photos.length, visible: 0, checked: 0, unchecked: 0, aiVisible: 0, aiOnly: 0};
  for (const p of photos) {
    const h = humanOf(p, labels);
    if (h.checked) c.checked += 1; else c.unchecked += 1;
    if (h.label === 'larva_visible') c.visible += 1;
    if (aiVisible(p)) { c.aiVisible += 1; if (!h.checked) c.aiOnly += 1; }
  }
  return c;
}

/** Representative photos: human-visible photos of the day, first one per episode (run + candidate)
 *  in time order, then the others; at most max. all = every human-visible photo in time order. */
export function representative(photos, labels, max = 6) {
  const all = photos.filter(p => humanVisible(p, labels)).sort((a, b) => a.ms - b.ms || (a.step ?? 0) - (b.step ?? 0));
  const firsts = [], rest = [], eps = new Set();
  for (const p of all) {
    const k = p.run + '#' + p.candidate_seq;
    (eps.has(k) ? rest : firsts).push(p); eps.add(k);
  }
  return {picked: [...firsts, ...rest].slice(0, max).sort((a, b) => a.ms - b.ms), all};
}

/** Image-AI "visible" photos that no human has checked yet (never shown as confirmed). */
export function aiOnly(photos, labels) {
  return photos.filter(p => aiVisible(p) && !humanOf(p, labels).checked);
}

/** 24 hourly bins of a day: measured minutes and signals. measured 0 = no measurement (not zero signals). */
export function hourly(d) {
  const t0 = dayStartMs(d.key), bins = Array.from({length: 24}, (_, h) => ({hour: h, measuredMin: 0, signals: 0}));
  for (const [a, b] of d.spans) {
    for (let h = Math.max(0, Math.floor((a - t0) / HOUR)); h < 24 && t0 + h * HOUR < b; h++) {
      const lo = Math.max(a, t0 + h * HOUR), hi = Math.min(b, t0 + (h + 1) * HOUR);
      if (hi > lo) bins[h].measuredMin += (hi - lo) / 60e3;
    }
  }
  for (const t of d.signals) { const h = Math.floor((t - t0) / HOUR); if (h >= 0 && h < 24) bins[h].signals += 1; }
  return bins;
}

/** The deterministic day sentence (brief §5.3). Counts only; no claim about the larva. */
export function daySentence(d, counts) {
  if (!d || !d.runs.length) return 'この日の計測記録はありません。';
  const out = [`この日は ${duration(d.measuredMs / 1000)} の計測記録があります（${d.runs.length} 回の計測、断続的）。`];
  if (!d.signals.length) out.push('計測中、活動の合図は記録されませんでした。');
  else out.push(`活動の合図が ${d.signals.length} 回記録され、写真を ${counts.total} 枚撮影しました。`);
  if (counts.visible) out.push(`人が幼虫を確認した写真が ${counts.visible} 枚あります。`);
  if (counts.unchecked) out.push('撮影された写真の一部はまだ確認されていません。');
  return out.join('');
}

/** One measurement in the list (v2 wording: no "静かでした"). */
export function recordSentence(e, labels = {}) {
  if (!e.candidates) return '計測中、活動の合図は記録されませんでした。';
  const out = [`活動の合図が ${e.candidates} 回ありました。`];
  if (!e.forwarded) out.push('この計測では撮影していません。');
  else {
    const poses = [...new Set((e.photos || []).map(p => POSE_JA[p.pose] || p.pose))];
    if (e.captures) out.push(`${poses.length ? poses.join('・') + 'から' : ''}写真を ${e.captures} 枚撮りました。`);
    if (e.failed) out.push(`${e.failed} 回は撮影できませんでした。`);
    if (e.waits) out.push(`${e.waits} 回は撮らずに待ちました。`);
  }
  const c = photoCounts(e.photos || [], labels);
  if (c.visible) out.push(`人が幼虫を確認した写真は ${c.visible} 枚です。`);
  else if (c.total && !c.checked) out.push('写真はまだ人が確認していません。');
  return out.join('');
}

/** Photos of a record to show first: human-visible, then the others, by time; at most n. */
export function recordThumbs(photos, labels, n = 3) {
  const vis = photos.filter(p => humanVisible(p, labels)), other = photos.filter(p => !humanVisible(p, labels));
  return [...vis, ...other].slice(0, n);
}

/** The day as one time line (v2 「合図と写真の時系列」): the measured spans (runs closer than
 *  joinMs are joined) and, in time order, every signal with what followed it (photo, wait,
 *  failed capture, in step order) and the time since the previous signal. A signal whose previous
 *  one lies in another measured span says so (acrossBreak): the time between is partly unmeasured.
 *  Steps of a signal outside the day stay with their signal. Nothing here says the larva moved. */
export function dayTimeline(d, joinMs = 60e3) {
  const t0 = dayStartMs(d.key), t1 = t0 + 24 * HOUR;
  const spans = [];
  for (const [a, b] of [...d.spans].sort((x, y) => x[0] - y[0])) {
    const last = spans[spans.length - 1];
    if (last && a - last[1] <= joinMs) last[1] = Math.max(last[1], b); else spans.push([a, b]);
  }
  const spanOf = t => spans.findIndex(([a, b]) => t >= a - 1e3 && t <= b + 1e3);
  const photoById = new Map();
  for (const e of d.runs) for (const p of e.photos || []) if (p.action_id) photoById.set(p.action_id, {...p, run: e.run, ms: photoTime(p, Date.parse(e.started_at_pc)).ms});
  for (const p of d.photos) photoById.set(p.action_id, p);  // with its time (v3)
  const signals = [];
  for (const e of d.runs) {
    const span = runSpan(e);
    if (!span) continue;
    const list = e.signals || (e.candidate_offsets_s || []).map((t_s, i) => ({seq: i + 1, t_s, by: []}));
    const steps = new Map();
    for (const o of e.outcomes || []) {
      if (!steps.has(o.seq)) steps.set(o.seq, []);
      const t = Date.parse(o.time_pc || '');
      steps.get(o.seq).push({...o, ms: isFinite(t) ? t : null, photo: o.kind === 'PHOTO' ? photoById.get(o.action_id) || null : null});
    }
    for (const s of list) {
      if (s.t_s == null || !isFinite(s.t_s)) continue;
      const t = span[0] + s.t_s * 1000;
      if (t < t0 || t >= t1) continue;
      signals.push({t, run: e.run, seq: s.seq, by: s.by || [], forest_p: s.forest_p ?? null, ratio: s.ratio ?? null, b2_score: s.b2_score ?? null,
        entry: e, forwarded: e.forwarded !== false,
        steps: (steps.get(s.seq) || []).sort((x, y) => (x.step ?? 0) - (y.step ?? 0))});
    }
  }
  signals.sort((x, y) => x.t - y.t);
  signals.forEach((s, i) => {
    const prev = signals[i - 1];
    s.sinceMs = prev ? s.t - prev.t : null;
    s.acrossBreak = !!prev && spanOf(prev.t) !== spanOf(s.t);
    s.hour = Math.floor((s.t - t0) / HOUR);
  });
  return {spans, signals};
}

/** "3分12秒" style length of a gap between two signals. */
export function gapText(ms) {
  if (ms == null || !isFinite(ms)) return '';
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}秒`;
  if (s < 3600) return `${Math.floor(s / 60)}分${s % 60 ? (s % 60) + '秒' : ''}`;
  return `${Math.floor(s / 3600)}時間${Math.floor(s % 3600 / 60)}分`;
}

/** What started a signal, in words (record's triggered_by; not a larva detection). */
export const TRIGGER_JA = {FOREST: '振動AI', RATIO_3: '揺れの大きさ', B2: '細かい振動'};
export function triggerText(by) { return (by || []).map(k => TRIGGER_JA[k] || k).join('・'); }

// ---------- 観察日記 v3 (docs/BLL_Observation_Diary_v3_Visual_Implementation_Brief_20261208.md) ----------

/** Image AI output as shown: the class the model chose and the score OF THAT CLASS (2-class INT8
 *  softmax x100, 0-100, not a calibrated probability). Never 100 - score, never the other class.
 *  state: visible | not_visible | none (no output stored) | error (score outside 0-100). */
export function aiView(ai) {
  if (!ai || !ai.class_name || ai.score == null) return {state: 'none', label: '判定なし', text: 'AI 判定なし'};
  const v = Number(ai.score);
  if (!isFinite(v) || v < 0 || v > 100) return {state: 'error', label: '判定なし', text: 'AI 判定なし'};
  const vis = ai.class_name === 'VISIBLE_LARVA';
  if (!vis && ai.class_name !== 'NO_VISIBLE_LARVA') return {state: 'error', label: '判定なし', text: 'AI 判定なし'};
  const label = vis ? '写っている' : '写っていない', cls = label;
  return {state: vis ? 'visible' : 'not_visible', label, classLabel: cls, score: v, pct: v,
    candidate: vis && v >= AI_MIN_SCORE, text: `AI ${label} ${v}`};
}

/** Human label as shown: visible / not_visible / other (unclear, unusable, excluded) / unreviewed. */
export function humanView(p, labels) {
  const l = labels[p.action_id]?.label || null;
  if (l === 'larva_visible') return {state: 'visible', text: '人が確認：写っている'};
  if (l === 'background') return {state: 'not_visible', text: '人が確認：写っていない'};
  if (!l || l === 'unreviewed') return {state: 'unreviewed', text: ''};
  return {state: 'other', text: `人が確認：${HUMAN_LABEL[l]?.text || l}`};
}

/** When a photo was taken: the capture start the PC received (actuation log) if recorded, else the
 *  PC receipt of the decision record (seconds to ~30 s later), else the run start. */
export function photoTime(p, runStartMs) {
  const c = Date.parse(p.captured_pc || ''), d = Date.parse(p.time_pc || '');
  if (isFinite(c)) return {ms: c, basis: 'CAPTURE'};
  if (isFinite(d)) return {ms: d, basis: 'DECISION_RECEIPT'};
  return {ms: runStartMs, basis: 'RUN_START'};
}

const byTime = (a, b) => a.ms - b.ms || String(a.action_id).localeCompare(String(b.action_id));
/** Highlight groups of a day (brief 5.1), deterministic (time, then photo id), first one per
 *  episode before the others: human-visible; AI-visible candidates no human has checked (a photo a
 *  human marked not visible is never an AI candidate); the rest. */
export function highlightGroups(photos, labels, max = 6) {
  const firstPer = list => {
    const firsts = [], rest = [], eps = new Set();
    for (const p of [...list].sort(byTime)) { const k = p.run + '#' + p.candidate_seq; (eps.has(k) ? rest : firsts).push(p); eps.add(k); }
    return [...firsts, ...rest].slice(0, max);
  };
  const human = photos.filter(p => humanView(p, labels).state === 'visible');
  const ai = photos.filter(p => aiView(p.ai).candidate && humanView(p, labels).state === 'unreviewed');
  const other = photos.filter(p => !human.includes(p) && !ai.includes(p));
  return {human: firstPer(human), ai: firstPer(ai), other: firstPer(other), counts: {human: human.length, ai: ai.length, other: other.length}};
}

/** Executed steps of one signal from the records (no planned or skipped views are drawn):
 *  photos/failed captures with the view, waits that held back the answer (SUPPRESS), how the
 *  episode ended, and what the arm did after it, from the actuation log BY TIME (the log's
 *  candidate_seq is the newest signal when the line was written, not the episode that ended):
 *  PARK = a park began between the episode's last capture start and the next move/capture of the
 *  run; STAYED = none did (reused when the next action was a capture from the same view, no move);
 *  null when the last capture is not in the log. */
export function episodeSteps(sig, entry, nextSig) {
  const steps = sig.steps.filter(x => x.kind !== 'END').map(x => x.kind === 'WAIT' ? {...x, waitType: 'SUPPRESS'} : x);
  const endRec = sig.steps.find(x => x.kind === 'END');
  const shots = steps.filter(x => x.kind === 'PHOTO' || x.kind === 'FAILED');
  const last = shots[shots.length - 1];
  let end = null;
  if (!steps.length) end = {code: 'NO_RECORD', text: '撮影なし'};
  else if (steps.every(x => x.kind === 'WAIT')) end = {code: 'WAITED', text: '撮影なし'};
  // v7: the firmware checks the capture budget before the AI stop (observation_core.h decide()), and an AI
  // stop leaves no reason record; so the episode stopped on the AI only when its last photo is a visible
  // candidate (>= 80) and the budget was not used up. A budget end that took every view is not "skipped".
  else if (endRec?.reasons?.includes('EPISODE_BUDGET_EXHAUSTED') || shots.length >= MAX_CAPTURES) {
    const n = new Set(shots.map(x => x.pose)).size;
    end = {code: 'BUDGET', text: n >= 3 ? '3方向を撮影して終了' : '撮影の上限で終了'};
  }
  else if (last?.photo && aiView(last.photo.ai).candidate) end = {code: 'AI_VISIBLE', text: 'AI判定で撮影終了'};
  else if (endRec?.reasons?.includes('ALL_VIEWS_RECENTLY_CHECKED')) end = {code: 'ALL_CHECKED', text: '終了'};
  else end = {code: 'ENDED', text: '終了'};
  const arm = (entry?.arm || []).map(a => ({...a, ms: Date.parse(a.time_pc || '')})).filter(a => isFinite(a.ms)).sort((a, b) => a.ms - b.ms);
  const mine = new Set(steps.map(x => x.action_id).filter(Boolean));
  const lastCap = last && last.kind === 'PHOTO' ? arm.find(a => a.kind === 'CAPTURE_BEGIN' && a.action_id === last.action_id) : null;
  let after = null;
  if (lastCap) {
    const next = arm.find(a => a.ms > lastCap.ms && (a.kind === 'CAPTURE_BEGIN' || a.kind === 'MOVE_BEGIN') && !mine.has(a.action_id));
    const park = arm.find(a => a.kind === 'PARK_BEGIN' && a.ms > lastCap.ms && (!next || a.ms < next.ms));
    const pose = POSE_JA[last.pose] || last.pose;
    if (park) after = {code: 'PARK', pose: 'FRONT', text: 'カメラは前へ戻る'};
    else {
      const reused = !!next && next.kind === 'CAPTURE_BEGIN' && next.pose === last.pose;
      after = {code: 'STAYED', pose: last.pose, reused,
        text: reused ? `カメラは${pose}で待機（次もここから）` : `カメラは${pose}で待機`};
    }
  }
  return {steps, end, after};
}

/** Scores of one signal, each on its own scale (never compared with each other). Missing = not
 *  stored, never 0. Bars use a fixed range per kind; a value above it keeps its number (over). */
export function signalScores(sig, scales = {}) {
  const out = [], by = sig.by || [];
  const bar = (v, max) => ({pct: Math.max(0, Math.min(100, v / max * 100)), over: v > max});
  if (sig.forest_p != null && isFinite(sig.forest_p)) {
    const s = scales.forest || {};
    out.push({key: 'forest', name: '振動AIスコア', value: sig.forest_p, text: sig.forest_p.toFixed(3), scale: '',
      threshold: s.threshold ?? null, triggered: by.includes('FOREST'), ...bar(sig.forest_p, 1), thrPct: s.threshold != null ? s.threshold * 100 : null});
  }
  if (sig.ratio != null && isFinite(sig.ratio)) {
    const s = scales.ratio || {}, max = (s.threshold || 3) * 4;
    out.push({key: 'ratio', name: '揺れの変化（直前との比）', value: sig.ratio, text: `${sig.ratio.toFixed(1)}倍`, scale: '',
      threshold: s.threshold ?? null, triggered: by.includes('RATIO_3'), ...bar(sig.ratio, max), thrPct: s.threshold != null ? s.threshold / max * 100 : null});
  }
  if (sig.b2_score != null && isFinite(sig.b2_score)) {
    const s = scales.b2 || {}, max = (s.threshold || 4) * 4;
    out.push({key: 'b2', name: '細かい揺れ', value: sig.b2_score, text: sig.b2_score.toFixed(1), scale: '',
      threshold: s.threshold ?? null, triggered: by.includes('B2'), ...bar(sig.b2_score, max), thrPct: s.threshold != null ? s.threshold / max * 100 : null});
  }
  return out;
}

/** Photo markers of the time line, binned (binMin minutes): human-visible, AI candidate (not
 *  checked by a human), other. keep(p) is the list filter; the day totals are not changed by it. */
export function photoBins(d, labels, binMin = 30, keep = () => true) {
  const t0 = dayStartMs(d.key), n = Math.round(24 * 60 / binMin);
  const bins = Array.from({length: n}, (_, i) => ({i, human: 0, ai: 0, other: 0}));
  for (const p of d.photos) {
    if (!keep(p)) continue;
    const i = Math.floor((p.ms - t0) / (binMin * 60e3));
    if (i < 0 || i >= n) continue;
    const h = humanView(p, labels).state;
    if (h === 'visible') bins[i].human += 1; else if (h === 'unreviewed' && aiView(p.ai).candidate) bins[i].ai += 1; else bins[i].other += 1;
  }
  return bins;
}

// ---------- 観察日記 v4 (docs/BLL_Observation_Diary_v4_Concept_Implementation_Brief_20261209.md) ----------

/** 写真の確認状況 of a day (brief 6): from the human labels of 観察ノート only; a label service that
 *  could not be read is not "unchecked"; no count is guessed from the visible labels. */
export function checkStatus(photos, labels, error) {
  if (error) return {state: 'ERROR', text: '確認状況を取得できません', sub: null};
  const c = photoCounts(photos, labels);
  if (!c.total) return {state: 'NO_PHOTOS', text: '写真なし', sub: null};
  if (!c.checked) return {state: 'UNCHECKED', text: '未確認', sub: `${c.total}枚とも未確認`};
  if (c.checked === c.total) return {state: 'ALL', text: `${c.total}/${c.total}枚 確認済み`, sub: `可視 ${c.visible}枚`};
  if (!c.visible) return {state: 'NONE_VISIBLE', text: `確認済み ${c.checked}枚・可視 0枚`, sub: `${c.total}枚中`};
  return {state: 'PARTIAL', text: `${c.checked}/${c.total}枚 確認済み`, sub: `うち可視 ${c.visible}枚`};
}

const shotSteps = sig => sig.steps.filter(x => x.kind === 'PHOTO' || x.kind === 'FAILED');
const armOf = entry => (entry?.arm || []).map(a => ({...a, ms: Date.parse(a.time_pc || '')})).filter(a => isFinite(a.ms)).sort((a, b) => a.ms - b.ms);
/** Did the arm move between two captures? From the actuation log only: 'none' when both capture
 *  starts are recorded and no move/park began between them, 'moved' when one did, 'unknown' when
 *  the log does not cover both (no record is not "no motion"). */
export function motionBetween(arm, fromId, toId) {
  const a = arm.find(x => x.kind === 'CAPTURE_BEGIN' && x.action_id === fromId), b = arm.find(x => x.kind === 'CAPTURE_BEGIN' && x.action_id === toId);
  if (!a || !b || b.ms < a.ms) return 'unknown';
  return arm.some(x => x.ms > a.ms && x.ms < b.ms && (x.kind === 'MOVE_BEGIN' || x.kind === 'PARK_BEGIN')) ? 'moved' : 'none';
}

/** 同じ方向からの連続観察 (brief 7), derived read-only from the day's signals (dayTimeline):
 *  anchor = an episode that ended on an AI-visible photo with the arm staying at that view (actuation
 *  log); each following signal of the same run whose first capture is that view for the reason
 *  LARVA_LAST_SEEN_HERE is a re-take (signals without a capture are kept apart, not counted). The
 *  sequence ends at a park (PARK, the next signal is the re-exploration), a look at other views in the
 *  same episode (EXPLORED), another first view or reason (CHANGED), a missing arm record (UNKNOWN) or
 *  the end of the run (RUN_END). Only an anchor with at least one re-take makes a card. */
export function observationSequences(signals) {
  const runs = new Map(), out = [];
  for (const s of signals) { if (!runs.has(s.run)) runs.set(s.run, []); runs.get(s.run).push(s); }
  for (const [run, list] of runs) {
    for (let i = 0; i < list.length; i++) {
      const s = list[i], ep = episodeSteps(s, s.entry, list[i + 1]);
      const shots = shotSteps(s), last = shots[shots.length - 1];
      // v7: anchored on the episode's last photo being an AI-visible candidate with the arm staying there
      // (as v4-v6); the end wording (AI stop or budget) does not change which records form a sequence
      if (!last?.photo || !aiView(last.photo.ai).candidate || ep.after?.code !== 'STAYED') continue;
      const P = last.pose, arm = armOf(s.entry);
      const obs = [{seq: s.seq, sig: s, photo: last.photo, role: 'ANCHOR', motion: null}], skipped = [];
      let end = null, next = null, prevId = last.action_id, j = i + 1;
      for (; j < list.length; j++) {
        const n = list[j], ns = shotSteps(n);
        if (!ns.length) { skipped.push(n); continue; }
        const first = ns[0];
        if (first.pose !== P || !first.photo || !(first.reasons || []).includes('LARVA_LAST_SEEN_HERE')) { end = 'CHANGED'; next = n; break; }
        obs.push({seq: n.seq, sig: n, photo: first.photo, role: 'RETAKE', motion: motionBetween(arm, prevId, first.action_id)});
        prevId = first.action_id;
        if (ns.length > 1) { end = 'EXPLORED'; break; }
        const ne = episodeSteps(n, n.entry, list[j + 1]);
        if (ne.after?.code === 'PARK') { end = 'PARK'; next = list.slice(j + 1).find(x => shotSteps(x).length) || null; break; }
        if (!ne.after) { end = 'UNKNOWN'; break; }
      }
      if (!end) end = 'RUN_END';
      if (obs.length > 1) {
        out.push({run, direction: P, t: s.t, anchorSeq: s.seq, observations: obs, skipped, end, next,
          retakes: obs.length - 1, evidenceRefs: obs.map(o => o.photo.action_id)});
        i = end === 'CHANGED' ? j - 1 : Math.min(j, list.length - 1);  // re-takes are not anchors of another card; the signal that changed view may be one
      }
    }
  }
  return out;
}

/** The short action summary of one episode (highlight, brief 5): views taken, where the camera
 *  went after, and the re-takes of its sequence when it is the anchor. Executed facts only. */
export function actionSummary(sig, seq, nextSig) {
  const shots = shotSteps(sig).filter(x => x.kind === 'PHOTO');
  if (!shots.length) return '撮影なし';
  const ep = episodeSteps(sig, sig.entry, nextSig), n = new Set(shots.map(x => x.pose)).size;
  const mine = seq?.observations.find(o => o.sig === sig);
  if (mine && mine.role === 'RETAKE') {
    const k = seq.observations.indexOf(mine);
    return `${POSE_JA[seq.direction]}で待機し、同じ方向から再撮影しました（${k}回目）。`;
  }
  let text = ep.after?.code === 'STAYED' ? `${n}方向を撮影し、${POSE_JA[ep.after.pose] || ep.after.pose}で待機。`
    : ep.after?.code === 'PARK' ? `${n}方向を撮影し、カメラは前へ戻りました。` : `${n}方向を撮影しました。`;
  if (mine && mine.role === 'ANCHOR') text += `続く${seq.retakes}回の合図で同じ方向を再撮影しました。`;
  return text;
}

/** この日の代表写真 (brief 5): human-visible photos, else AI-visible ones a human did not mark not
 *  visible; the best of each hour (human first, then the AI score of the same model), spread over the
 *  hours and episodes, the highlight's episode left out; at most max, in time order. */
export function galleryPicks(photos, labels, main, max = 5) {
  const hv = p => humanView(p, labels).state;
  const ok = p => hv(p) === 'visible' || (aiView(p.ai).candidate && hv(p) !== 'not_visible');
  const ep = p => p.run + '#' + p.candidate_seq, skip = main ? ep(main) : null;
  const rank = p => (hv(p) === 'visible' ? 1000 : 0) + (aiView(p.ai).score || 0);
  const best = new Map();
  for (const p of photos) {
    if (!ok(p) || ep(p) === skip || !p.timeKnown && p.timeKnown !== undefined) continue;
    const h = Math.floor(p.ms / HOUR), cur = best.get(h);
    if (!cur || rank(p) > rank(cur) || (rank(p) === rank(cur) && p.ms < cur.ms)) best.set(h, p);
  }
  let picks = [...best.values()].sort((a, b) => a.ms - b.ms);
  if (picks.length > max) picks = Array.from({length: max}, (_, i) => picks[Math.round(i * (picks.length - 1) / (max - 1 || 1))]);
  return [...new Set(picks)];
}

/** The hours with records (brief 11 zoom): from the first measured hour to the end of the last; [0, 24] without records. */
export function recordedHours(spans, t0) {
  if (!spans.length) return [0, 24];
  const a = Math.max(0, Math.floor((Math.min(...spans.map(x => x[0])) - t0) / HOUR));
  const b = Math.min(24, Math.ceil((Math.max(...spans.map(x => x[1])) - t0) / HOUR));
  return [a, Math.max(a + 1, b)];
}

// ---------- 観察日記 v5 (docs/BLL_Observation_Diary_v5_Final_Refinement_Brief_20261209.md) ----------

/** The day's photo results (brief 4.2), one population: the day's unique photos. aiVisible = the
 *  model's winning class is VISIBLE_LARVA (any score; the policy's stop at >= 80 is counted apart as
 *  aiVisible80); a missing or invalid AI output is aiUnknown, never "not visible". Human counts are
 *  null when the labels could not be read (not 0, not unchecked). */
export function dailyPhotoSummary(photos, labels, error, sequenceCount) {
  const out = {totalPhotos: photos.length, aiVisible: 0, aiVisible80: 0, aiNonVisible: 0, aiUnknown: 0,
    humanVisible: null, humanReviewed: null, humanStatus: error ? 'unavailable' : 'available', sequenceCount};
  for (const p of photos) {
    const v = aiView(p.ai);
    if (v.state === 'visible') { out.aiVisible += 1; if (v.score >= AI_MIN_SCORE) out.aiVisible80 += 1; }
    else if (v.state === 'not_visible') out.aiNonVisible += 1;
    else out.aiUnknown += 1;
  }
  if (!error) { const c = photoCounts(photos, labels); out.humanVisible = c.visible; out.humanReviewed = c.checked; }
  return out;
}

/** One consecutive observation in numbers (brief 6): photos from the same view, re-takes (photos - 1),
 *  the time between the first and the last photo (capture starts; null when a time is unknown) and the
 *  camera position over the whole card: held (every gap 'none' in the actuation log), moved (a move
 *  began in a gap) or unknown (a gap without the record). */
export function sequenceStats(q) {
  const obs = q.observations, a = obs[0].photo, b = obs[obs.length - 1].photo;
  const known = p => p && isFinite(p.ms) && p.timeKnown !== false;
  const gaps = obs.slice(1).map(o => o.motion);
  return {photos: obs.length, retakes: obs.length - 1, gaps,
    elapsedMs: known(a) && known(b) ? b.ms - a.ms : null,
    hold: gaps.every(g => g === 'none') ? 'held' : gaps.some(g => g === 'moved') ? 'moved' : 'unknown'};
}

// ---------- 観察日記 v7 (docs/BLL_Observation_Diary_v7_Final_Implementation_Brief_20261209.md) ----------

/** The day's photos by the image AI (brief 4, F01) for the composition bar: AI-visible (winning class,
 *  any score) and the others (not visible and no AI output together, the latter also counted apart).
 *  pct is null without photos (no 0 %, no NaN). */
export function photoComposition(photos) {
  let visible = 0, unknown = 0;
  for (const p of photos) { const v = aiView(p.ai).state; if (v === 'visible') visible += 1; else if (v !== 'not_visible') unknown += 1; }
  const total = photos.length;
  return {total, visible, other: total - visible, unknown, pct: total ? visible / total * 100 : null};
}

/** Short words for a consecutive observation bracket (brief 6.1): from the stats only. */
export function sequenceTip(q, stats) {
  const pose = POSE_JA[q.direction] || q.direction;
  const hold = stats.hold === 'held' ? '移動せずに' : stats.hold === 'moved' ? '途中で移動して' : '';
  return `${pose}から${stats.photos}枚、同じ方向で${hold}再撮影${stats.retakes}回` + (stats.elapsedMs != null ? `（${gapText(stats.elapsedMs)}）` : '');
}
