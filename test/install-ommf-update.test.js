import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';

const helper = resolve('scripts/install-ommf.mjs');

test('a Mac mini update keeps media, configuration and local cues and only activates a prepared release',
  { skip: process.platform === 'win32' }, async t => {
    const dir = await mkdtemp(join(tmpdir(), 'ommf upgrade '));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const root = join(dir, 'install'), app = join(root, 'app'), source = join(dir, 'upstream');
    const bin = join(dir, 'bin'), archive = join(dir, 'source.tar.gz');
    const write = (dir, name, value) => writeFile(join(dir, name), value);
    for (const [dir, version] of [[app, 'old'], [source, 'new']]) {
      await mkdir(join(dir, 'scripts'), { recursive: true });
      await mkdir(join(dir, 'data_ommf'));
      await write(dir, 'package.json', JSON.stringify({ name: 'tarumi-seq' }));
      await write(dir, 'scripts/install-ommf.mjs', version);
      await write(dir, 'data_ommf/sync-1127.json', version);
    }
    await mkdir(join(root, 'mov'));
    await write(join(root, 'mov'), 'front.mp4', 'local film');
    await symlink(join(root, 'mov'), join(app, 'mov'), 'dir');
    await write(app, '.env.local', 'VITE_MAPBOX_ACCESS_TOKEN=local-test-value');
    await mkdir(join(source, 'mov'));
    await write(source, 'mov/.gitkeep', '');
    await write(source, 'data_ommf/new-labels.json', 'new defaults');
    execFileSync('tar', ['-czf', archive, '-C', dir, 'upstream']);
    await mkdir(bin);
    await writeFile(join(bin, 'curl'), '#!/bin/sh\nfor arg do output="$arg"; done\ncp "$FIXTURE_ARCHIVE" "$output"\n', { mode: 0o755 });
    await writeFile(join(bin, 'npm'), '#!/bin/sh\ncase "$1" in ci) exit "$INSTALL_RESULT";; run) echo "started";; esac\n', { mode: 0o755 });

    const probe = createServer();
    await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve));
    const port = String(probe.address().port);
    await new Promise(resolve => probe.close(resolve));
    const env = { ...process.env, OMMF_MEDIA_FROM: '', OMMF_UPDATE: '1', OMMF_INSTALL_DIR: root,
      OMMF_PORT: port, FIXTURE_ARCHIVE: archive, PATH: bin + ':' + process.env.PATH, BROWSER: 'none' };
    const run = result => execFileSync(process.execPath, [helper], {
      env: { ...env, INSTALL_RESULT: result }, stdio: 'pipe', encoding: 'utf8',
    });
    assert.throws(() => run('1'));
    assert.equal(await readFile(join(app, 'scripts/install-ommf.mjs'), 'utf8'), 'old');
    assert.match(run('0'), /started/);
    assert.equal(await readFile(join(app, 'scripts/install-ommf.mjs'), 'utf8'), 'new');
    assert.equal(await readFile(join(root, 'app.previous/scripts/install-ommf.mjs'), 'utf8'), 'old');
    assert.equal(await readFile(join(app, '.env.local'), 'utf8'), 'VITE_MAPBOX_ACCESS_TOKEN=local-test-value');
    assert.equal(await readFile(join(app, 'data_ommf/sync-1127.json'), 'utf8'), 'old');
    assert.equal(await readFile(join(app, 'data_ommf/new-labels.json'), 'utf8'), 'new defaults');
    assert.equal(await realpath(join(app, 'mov')), await realpath(join(root, 'mov')));
    assert.equal(await readFile(join(app, 'mov/front.mp4'), 'utf8'), 'local film');
  });
