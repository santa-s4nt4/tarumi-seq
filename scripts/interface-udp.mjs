import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

// Node's UDP API can bind a source address but cannot set Darwin's IP_BOUND_IF.
// Keep one helper per transport so consecutive cues keep their order.
export function interfaceUdp(device) {
  let worker;
  function start() {
    const script = fileURLToPath(new URL('./interface-udp.py', import.meta.url));
    const child = spawn('/usr/bin/python3', ['-u', script, device], { stdio: ['pipe', 'pipe', 'inherit'] });
    const pending = [];
    const current = { child, pending };
    const replies = createInterface({ input: child.stdout });
    replies.on('line', line => pending.shift()?.(line === 'ok' ? null : new Error(device + ' · ' + line)));
    function failed(error) {
      if (worker === current) worker = undefined;
      child.kill();
      for (const complete of pending.splice(0)) complete(error);
    }
    child.stdin.on('error', failed);
    child.on('error', failed);
    child.on('close', () => failed(new Error(device + ' のキュー送信プロセスが終了しました。')));
    return current;
  }
  return {
    send(packet, { host, port }, complete) {
      if (process.platform !== 'darwin') return complete(new Error('有線LANの指定にはmacOSが必要です。'));
      worker ??= start();
      worker.pending.push(complete);
      worker.child.stdin.write(JSON.stringify({ host, port, payload: JSON.stringify(packet) }) + '\n');
    },
    close() { worker?.child.kill(); },
  };
}
