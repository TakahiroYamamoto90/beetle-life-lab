// 観察日記 v2（/diary-v2, docs/BLL_Observation_Diary_Refinement_Developer_Brief_20261208.md）:
// per-day reading model built from the same GET /api/review/diary entries as v1. Pure functions
// (no DOM), loadable in Node for tests. Days are JST; signals and photos are counted at their own
// time, measured time is split at midnight. Nothing here claims larva activity (UNKNOWN); photo
// labels are the human labels of 観察ノート, the image AI is kept apart and never promoted.
import {HUMAN_LABEL, POSE_JA, dayKey, duration, timeOfDay} from '../diary/text.js';

export {HUMAN_LABEL, POSE_JA, duration, timeOfDay};
export const AI_MIN_SCORE = 80;  // kVisionLarvaMinScore (firmware config.h)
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
  if (!e.forwarded) out.push('この計測では観察係（MCU）に合図を送っていないため、撮影していません。');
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
export const TRIGGER_JA = {FOREST: '振動AI（1–40 Hz）', RATIO_3: '揺れの比', B2: '高い帯域（B2）'};
export function triggerText(by) { return (by || []).map(k => TRIGGER_JA[k] || k).join('・'); }

// ---------- 観察日記 v3 (docs/BLL_Observation_Diary_v3_Visual_Implementation_Brief_20261208.md) ----------

/** Image AI output as shown: the class the model chose and the score OF THAT CLASS (2-class INT8
 *  softmax x100, 0-100, not a calibrated probability). Never 100 - score, never the other class.
 *  state: visible | not_visible | none (no output stored) | error (score outside 0-100). */
export function aiView(ai) {
  if (!ai || !ai.class_name || ai.score == null) return {state: 'none', label: '判定なし', text: '画像AI：判定の記録なし'};
  const v = Number(ai.score);
  if (!isFinite(v) || v < 0 || v > 100) return {state: 'error', label: '値が範囲外', text: `画像AI：スコアが範囲外（${ai.score}）`};
  const vis = ai.class_name === 'VISIBLE_LARVA';
  if (!vis && ai.class_name !== 'NO_VISIBLE_LARVA') return {state: 'error', label: '不明なクラス', text: `画像AI：不明なクラス（${ai.class_name}）`};
  const label = vis ? '可視判定' : '非可視判定', cls = vis ? '可視クラス' : '非可視クラス';
  return {state: vis ? 'visible' : 'not_visible', label, classLabel: cls, score: v, pct: v,
    candidate: vis && v >= AI_MIN_SCORE, text: `画像AI：${label}（${cls}のスコア ${v}/100）`};
}

/** Human label as shown: visible / not_visible / other (unclear, unusable, excluded) / unreviewed. */
export function humanView(p, labels) {
  const l = labels[p.action_id]?.label || null;
  if (l === 'larva_visible') return {state: 'visible', text: '人が可視を確認'};
  if (l === 'background') return {state: 'not_visible', text: '人が非可視を確認'};
  if (!l || l === 'unreviewed') return {state: 'unreviewed', text: '人：未確認'};
  return {state: 'other', text: `人：${HUMAN_LABEL[l]?.text || l}`};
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
  if (!steps.length) end = {code: 'NO_RECORD', text: '行動の記録なし'};
  else if (steps.every(x => x.kind === 'WAIT')) end = {code: 'WAITED', text: '撮らずに待って終了'};
  else if (last?.photo && aiView(last.photo.ai).candidate) end = {code: 'AI_VISIBLE', text: '画像AIの可視判定で探索終了'};
  else if (endRec?.reasons?.includes('EPISODE_BUDGET_EXHAUSTED')) end = {code: 'BUDGET', text: '撮影の上限で終了'};
  else if (endRec?.reasons?.includes('ALL_VIEWS_RECENTLY_CHECKED')) end = {code: 'ALL_CHECKED', text: 'すべての方向を最近見たため終了'};
  else end = {code: 'ENDED', text: '終了'};
  const arm = (entry?.arm || []).map(a => ({...a, ms: Date.parse(a.time_pc || '')})).filter(a => isFinite(a.ms)).sort((a, b) => a.ms - b.ms);
  const mine = new Set(steps.map(x => x.action_id).filter(Boolean));
  const lastCap = last && last.kind === 'PHOTO' ? arm.find(a => a.kind === 'CAPTURE_BEGIN' && a.action_id === last.action_id) : null;
  let after = null;
  if (lastCap) {
    const next = arm.find(a => a.ms > lastCap.ms && (a.kind === 'CAPTURE_BEGIN' || a.kind === 'MOVE_BEGIN') && !mine.has(a.action_id));
    const park = arm.find(a => a.kind === 'PARK_BEGIN' && a.ms > lastCap.ms && (!next || a.ms < next.ms));
    const pose = POSE_JA[last.pose] || last.pose;
    if (park) after = {code: 'PARK', pose: 'FRONT', text: '前（待機位置）へ戻す'};
    else {
      const reused = !!next && next.kind === 'CAPTURE_BEGIN' && next.pose === last.pose;
      after = {code: 'STAYED', pose: last.pose, reused,
        text: reused ? `${pose}で待機し、次の合図でそのまま撮影` : next ? `${pose}のまま次の動作へ（戻す記録なし）` : `${pose}のまま（戻す記録なし）`};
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
    out.push({key: 'forest', name: '振動AI（RF）活動側スコア', value: sig.forest_p, text: sig.forest_p.toFixed(3), scale: '0〜1、20本の木の平均（確率として未校正）',
      threshold: s.threshold ?? null, triggered: by.includes('FOREST'), ...bar(sig.forest_p, 1), thrPct: s.threshold != null ? s.threshold * 100 : null});
  }
  if (sig.ratio != null && isFinite(sig.ratio)) {
    const s = scales.ratio || {}, max = (s.threshold || 3) * 4;
    out.push({key: 'ratio', name: '揺れの比（CH2 1–40 Hz ÷ 背景）', value: sig.ratio, text: `${sig.ratio.toFixed(2)} 倍`, scale: `棒は 0〜${max} 倍`,
      threshold: s.threshold ?? null, triggered: by.includes('RATIO_3'), ...bar(sig.ratio, max), thrPct: s.threshold != null ? s.threshold / max * 100 : null});
  }
  if (sig.b2_score != null && isFinite(sig.b2_score)) {
    const s = scales.b2 || {}, max = (s.threshold || 4) * 4;
    out.push({key: 'b2', name: 'B2 スコア（300–1500 Hz、背景からの外れ具合）', value: sig.b2_score, text: sig.b2_score.toFixed(2), scale: `単位なし、棒は 0〜${max}`,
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
