// Human-readable observation policy mode. Missing historical data stays explicitly unknown.
const LABELS = {
  follow: '追従方式（見えた方向を次の候補でも優先）',
  explore: '探索方式（未確認の方向を優先）',
  hold: '追従・待機方式（見えた方向でアームを保持）'
};

export function observationModeKey(mode) {
  return typeof mode === 'string' ? mode : mode?.effective || 'unknown';
}

export function observationModeText(mode) {
  if (!mode) return '未記録（当時の方式を確認できません）';
  if (typeof mode === 'string') return LABELS[mode] || `不明な方式（${mode}）`;
  const effective = mode.effective;
  if (!effective) return mode.status === 'ERROR'
    ? `設定エラー（${mode.error || '詳細なし'}）`
    : '未記録（当時の方式を確認できません）';
  const label = LABELS[effective] || `不明な方式（${effective}）`;
  if (mode.status === 'ERROR') return `${label}・設定エラー: ${mode.error || '詳細なし'}`;
  if (mode.requested && mode.requested !== effective) return `${label}・要求 ${mode.requested} は適用されず`;
  if (mode.status === 'UNSUPPORTED_FIRMWARE') return `${label}・FW固定`;
  return label;
}
