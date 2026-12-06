// Shared by the macOS/Linux and Windows one-command exhibition launchers.
import { spawnSync } from 'node:child_process';
import { constants, existsSync, lstatSync, renameSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readFile, readdir, readlink, rename, rm, rmdir, symlink, unlink } from 'node:fs/promises';
import { createServer } from 'node:net';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const root = resolve(process.env.OMMF_INSTALL_DIR || join(homedir(), 'tarumi-ommf'));
const app = join(root, 'app');
const previous = join(root, 'app.previous');
const movies = join(root, 'mov');
const windows = process.platform === 'win32';
const archive = 'https://codeload.github.com/santa-s4nt4/tarumi-seq/tar.gz/refs/heads/main';

function run(program, args, cwd) {
  const result = spawnSync(program, args, { cwd, stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    if (result.signal === 'SIGINT' || result.status === 130) throw Object.assign(new Error(''), { exitCode: 130 });
    throw new Error(program + ' の実行に失敗しました (' + (result.signal ?? result.status) + ')');
  }
}

function npm(args, cwd) {
  if (windows) {
    // Use the Node distribution's JS entry directly (no cmd.exe path quoting).
    run(process.execPath, [join(dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js'), ...args], cwd);
  } else run('npm', args, cwd);
}

async function checkApp(dir) {
  const pkg = JSON.parse(await readFile(join(dir, 'package.json'), 'utf8'));
  if (pkg.name !== 'tarumi-seq' || !existsSync(join(dir, 'scripts/install-ommf.mjs'))) {
    throw new Error('OMMF展示用のプロジェクトを確認できません: ' + dir);
  }
}

function installDependencies(dir) {
  npm(['ci', '--include=dev', '--include=optional', '--no-audit', '--no-fund'], dir);
}

async function prepareMovies(stage, upgrading) {
  const target = join(stage, 'mov');
  await unlink(join(target, '.gitkeep'));
  await rmdir(target);
  const oldMovies = join(app, 'mov');
  const existing = upgrading && lstatSync(oldMovies, { throwIfNoEntry: false });
  if (existing) {
    if (!existing.isSymbolicLink()) {
      await cp(oldMovies, target, { recursive: true, mode: constants.COPYFILE_FICLONE });
      return;
    }
    await symlink(resolve(app, await readlink(oldMovies)), target, windows ? 'junction' : 'dir');
  } else await symlink(movies, target, windows ? 'junction' : 'dir');
}

async function keepLocalSettings(stage) {
  const names = await readdir(app);
  for (const name of names) {
    if (name === 'data_ommf' || name === '.env' || (name.startsWith('.env.') && name !== '.env.example')) {
      await cp(join(app, name), join(stage, name), { recursive: true, verbatimSymlinks: true });
    }
  }
}

function activateUpdate(stage, work) {
  // Both releases are on the same volume. Keep the last working installation
  // available for recovery even if the process is interrupted between renames.
  const older = join(work, 'older');
  if (existsSync(previous)) renameSync(previous, older);
  try {
    renameSync(app, previous);
    try { renameSync(stage, app); }
    catch (error) { renameSync(previous, app); throw error; }
  } catch (error) {
    if (existsSync(older) && !existsSync(previous)) renameSync(older, previous);
    throw error;
  }
}

async function install(updating) {
  await mkdir(movies, { recursive: true });
  if (!existsSync(app) && existsSync(previous)) {
    await checkApp(previous);
    await rename(previous, app);
  }
  const installed = existsSync(app);
  if (installed) {
    await checkApp(app);
    if (!updating) {
      if (!existsSync(join(app, 'node_modules/vite/bin/vite.js'))) installDependencies(app);
      return;
    }
    if (existsSync(previous)) await checkApp(previous);
  }
  const work = await mkdtemp(join(root, '.install-'));
  try {
    const stage = join(work, 'app');
    await mkdir(stage);
    console.log('GitHubから展示アプリを取得しています…');
    run(windows ? 'curl.exe' : 'curl', ['-fLSs', '--retry', '3', archive, '-o', join(work, 'app.tar.gz')], work);
    run(windows ? 'tar.exe' : 'tar', ['-xzf', join(work, 'app.tar.gz'), '--strip-components=1', '-C', stage], work);
    await checkApp(stage);
    await prepareMovies(stage, installed);
    installDependencies(stage);
    if (installed) {
      await keepLocalSettings(stage);
      activateUpdate(stage, work);
      console.log('展示アプリを更新しました。更新前のアプリ: ' + previous);
      return;
    }
    try { await rename(stage, app); }
    catch (error) {
      // Another invocation may have completed the same installation first.
      if (!existsSync(app)) throw error;
      await checkApp(app);
    }
  } finally { await rm(work, { recursive: true, force: true }); }
}

async function installAndReservePort(port) {
  // Refuse to switch the files under a running Vite server or another
  // installer on the exhibition port. Release the port just before launching.
  const guard = createServer(socket => socket.destroy());
  await new Promise((resolve, reject) => {
    guard.once('error', err => reject(err.code === 'EADDRINUSE'
      ? new Error('ポート ' + port + ' は使用中です。起動中の展示を終了し、ターミナルで Ctrl+C を押してから再実行してください。')
      : err));
    guard.listen(port, '0.0.0.0', resolve);
  });
  try { await install(process.env.OMMF_UPDATE === '1'); }
  finally { await new Promise(resolve => guard.close(resolve)); }
}

try {
  const port = Number(process.env.OMMF_PORT || 5173);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('OMMF_PORT は1〜65535の整数で指定してください。');
  await installAndReservePort(port);
  if (process.env.OMMF_MEDIA_FROM) {
    const { installMovies } = await import(pathToFileURL(join(app, 'scripts/install-ommf-media.mjs')).href);
    try { await installMovies(movies, process.env.OMMF_MEDIA_FROM); }
    catch (error) {
      throw new Error('動画のコピーを完了できません。元のPCのIP・開発サーバー・空き容量を確認して同じコマンドを再実行してください。\n' + error.message);
    }
  }
  console.log('動画の配置先: ' + movies);
  console.log('展示設定: http://localhost:' + port + '/ommf/');
  console.log('展示中はこのターミナルを開いたままにしてください。Ctrl+C で終了します。');
  const args = ['run', 'dev', '--', '--port', String(port)];
  if (process.env.BROWSER !== 'none') args.push('--open', '/ommf/');
  npm(args, app);
} catch (error) {
  if (!error.exitCode) console.error('展示を起動できませんでした。' + error.message);
  process.exitCode = error.exitCode ?? 1;
}
