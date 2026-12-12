// Only these outcomes, never coordinates or operator credentials, go back to the sender.
export const gpsDecisions = Object.freeze({
  applied: '位置を採用',
  assisted: 'ダイヤと照合して位置を補正',
  paused: '測位を採用・地図は手動一時停止中',
  accuracy: '精度不足',
  'off-route': '線路から離れています',
  outside: '選択列車の運行区間外',
  direction: '進行方向と合いません',
  jump: '移動量が大きすぎます',
  invalid: '測位データが無効です',
  stale: '測位時刻が古いか、時計にずれがあります',
  unselected: 'Macで列車を選択してください',
  manual: '手動操作後の新しい測位待ち',
  confirming: '次の測位で位置を確認中',
});
