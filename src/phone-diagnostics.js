import { gpsDecisions } from './performance-gps-status.js';

export function createPhoneDiagnostics(container) {
  container.innerHTML = `<div><dt>iPhoneの測位</dt><dd data-fix>開始待ち</dd></div>
    <div><dt>Macとの通信</dt><dd data-network>接続を確認中</dd></div>
    <div><dt>運転画面の最終判定</dt><dd data-decision>測位待ち</dd></div>`;
  const fixNode = container.querySelector('[data-fix]'), networkNode = container.querySelector('[data-network]');
  const decisionNode = container.querySelector('[data-decision]');
  let fix, feedback, receivedTimestamp, operatorConnected, clockOffset = 0, startedAt, interval;
  let sensorState = '開始待ち', networkState = '接続を確認中', lastNetworkRequest = -Infinity;
  const secondsAgo = time => Math.max(0, Math.floor((Date.now() - time) / 1000)) + '秒前';
  function show(node, value) { if (node.textContent !== value) node.textContent = value; }
  function render() {
    let sensor = sensorState;
    if (fix) {
      const age = Date.now() - fix.timestamp;
      sensor = (sensorState || (age > 3000 ? '更新待ち' : '測位中')) + ' · ±' + Math.round(fix.accuracy) + ' m · ' + secondsAgo(fix.timestamp);
    } else if (startedAt) sensor += ' · ' + Math.max(0, Math.floor((Date.now() - startedAt) / 1000)) + '秒経過';
    show(fixNode, startedAt ? sensor + ' · 1秒ごとに測位を要求中' : sensor);
    show(networkNode, networkState);
    let decision = fix ? '判定待ち' : '測位待ち';
    if (operatorConnected === false) decision = 'Macの運転画面が未接続';
    else if (fix && operatorConnected == null) decision = '運転画面の接続を未確認';
    else if (fix && feedback) {
      const age = secondsAgo(feedback.processedAt - clockOffset);
      const latency = feedback.processedAt - feedback.timestamp;
      decision = gpsDecisions[feedback.decision] + ' · ' + age;
      if (latency >= 0) decision += '（測位から約' + Math.round(latency) + ' ms）';
      if (receivedTimestamp > feedback.timestamp && Date.now() + clockOffset - feedback.processedAt > 3000) {
        decision = '新しい判定待ち · 前回 ' + decision;
      }
    }
    show(decisionNode, decision);
  }
  return {
    start() {
      startedAt = Date.now();
      fix = feedback = null;
      sensorState = '最初の測位待ち';
      clearInterval(interval);
      interval = setInterval(render, 500);
      render();
    },
    stop(message) {
      clearInterval(interval);
      startedAt = fix = feedback = null;
      sensorState = message;
      render();
    },
    sensor(message) { sensorState = message; render(); },
    capture(position) {
      fix = { timestamp: position.timestamp, accuracy: position.coords.accuracy };
      sensorState = '';
      render();
    },
    network(message, sent = performance.now()) {
      if (sent < lastNetworkRequest) return;
      lastNetworkRequest = sent;
      networkState = message;
      render();
    },
    reply(result, sent, offset) {
      if (sent < lastNetworkRequest) return;
      lastNetworkRequest = sent;
      clockOffset = offset;
      operatorConnected = result?.operatorConnected;
      receivedTimestamp = result?.receivedTimestamp;
      if (result?.feedback && Object.hasOwn(gpsDecisions, result.feedback.decision) &&
          (!feedback || result.feedback.timestamp >= feedback.timestamp)) feedback = result.feedback;
      networkState = '接続中 · 応答 ' + Math.round(performance.now() - sent) + ' ms';
      render();
    },
  };
}
