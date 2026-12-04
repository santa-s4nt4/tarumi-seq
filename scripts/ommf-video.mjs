import { spawn } from 'node:child_process';
import { performance } from 'node:perf_hooks';

const fps = 30;
const interval = 1000 / fps;
const filter = 'scale=1920:1080:force_original_aspect_ratio=decrease:force_divisible_by=2:out_color_matrix=bt709:out_range=tv,pad=1920:1080:(ow-iw)/2:(oh-ih)/2,setsar=1';

export function startExhibitVideo({ getFrame, onInit, onSegment, onError }) {
  const ffmpeg = spawn('ffmpeg', [
    '-hide_banner', '-nostdin', '-loglevel', 'error',
    '-f', 'image2pipe', '-framerate', String(fps), '-c:v', 'mjpeg', '-threads', '2',
    '-probesize', '32', '-analyzeduration', '0', '-i', 'pipe:0',
    '-an', '-filter_threads', '2', '-vf', filter,
    '-c:v', 'libx264', '-threads', '4', '-preset', 'veryfast', '-tune', 'zerolatency',
    '-profile:v', 'high', '-level:v', '4.0', '-pix_fmt', 'yuv420p',
    '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-color_range', 'tv',
    '-crf', '17', '-maxrate', '10M', '-bufsize', '5M',
    // One closed, independently decodable GOP per 200 ms media segment.
    '-g', '6', '-keyint_min', '6', '-sc_threshold', '0', '-bf', '0',
    '-movflags', '+frag_keyframe+empty_moov+default_base_moof',
    '-flush_packets', '1', '-f', 'mp4', 'pipe:1',
  ], { stdio: ['pipe', 'pipe', 'pipe'] });

  let stopped = false, timer, stderr = '';
  const exited = new Promise(resolve => ffmpeg.once('close', resolve));
  function close() {
    if (!stopped) {
      stopped = true;
      clearTimeout(timer);
      ffmpeg.stdin.destroy();
      ffmpeg.kill();
    }
    return exited;
  }
  function fail(message, cause) {
    if (stopped) return;
    void close();
    const error = new Error(message, { cause });
    error.code = 'OMMF_FFMPEG';
    onError(error);
  }
  ffmpeg.stderr.on('data', data => { stderr = (stderr + data).slice(-2048); });
  ffmpeg.on('error', error => fail(error.code === 'ENOENT'
    ? 'FFmpegが見つかりません。Macで brew install ffmpeg を実行し、展示を再開してください。'
    : 'FFmpegを起動できませんでした。', error));
  ffmpeg.on('close', () => fail('FFmpegが終了しました。H.264（libx264）に対応するFFmpegを確認してください。', new Error(stderr)));
  // The exit event provides the encoder error if FFmpeg closes its input.
  ffmpeg.stdin.on('error', () => {});

  let rest = Buffer.alloc(0), fileType, movieFragment;
  ffmpeg.stdout.on('data', chunk => {
    if (stopped) return;
    rest = rest.length ? Buffer.concat([rest, chunk]) : chunk;
    while (rest.length >= 8) {
      const length = rest.readUInt32BE(0);
      if (length < 8 || length > 32 * 1024 * 1024) return fail('映像セグメントの読み取りに失敗しました。');
      if (rest.length < length) return;
      const box = rest.subarray(0, length);
      rest = rest.subarray(length);
      switch (box.toString('ascii', 4, 8)) {
        case 'ftyp': fileType = box; break;
        case 'moov': {
          const config = box.indexOf('avcC');
          if (!fileType || config < 0 || config + 8 > length) return fail('H.264の映像設定を読み取れませんでした。');
          const codec = 'avc1.' + box.subarray(config + 5, config + 8).toString('hex');
          onInit(Buffer.concat([fileType, box]), 'video/mp4; codecs="' + codec + '"');
          break;
        }
        case 'moof': movieFragment = box; break;
        case 'mdat':
          if (!movieFragment) return fail('映像セグメントのヘッダーがありません。');
          onSegment(Buffer.concat([movieFragment, box]), true);
          movieFragment = undefined;
          break;
      }
    }
  });

  // CDP emits frames when pixels change. Sample the newest one on a 30 Hz
  // clock, repeating it during stops so the media timeline keeps advancing.
  let nextTick = performance.now();
  function tick() {
    if (stopped) return;
    if (ffmpeg.stdin.writable && !ffmpeg.stdin.writableNeedDrain) {
      const frame = getFrame();
      if (frame) ffmpeg.stdin.write(frame);
    }
    nextTick = Math.max(nextTick + interval, performance.now());
    timer = setTimeout(tick, Math.max(0, nextTick - performance.now()));
  }
  tick();
  return { close };
}
