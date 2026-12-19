import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { after, describe, it } from 'node:test';
import { decideSync, nextSyncAt, parseSyncTimes, publishTree } from './pagesSync.js';

const tmpDirs: string[] = [];
const tmpDir = () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gw2-pages-sync-test-'));
    tmpDirs.push(dir);
    return dir;
};
after(() => {
    for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
});

describe('decideSync', () => {
    it('skips while an import runs, whatever the trees are', () => {
        assert.equal(decideSync({ importRunning: true, newTree: 'a', remoteTree: 'b' }), 'skipRunning');
        assert.equal(decideSync({ importRunning: true, newTree: 'a', remoteTree: 'a' }), 'skipRunning');
    });
    it('skips identical trees and pushes otherwise', () => {
        assert.equal(decideSync({ importRunning: false, newTree: 'a', remoteTree: 'a' }), 'skipIdentical');
        assert.equal(decideSync({ importRunning: false, newTree: 'a', remoteTree: 'b' }), 'push');
        assert.equal(decideSync({ importRunning: false, newTree: 'a', remoteTree: null }), 'push');
    });
});

describe('schedule', () => {
    const times = parseSyncTimes('07:00,20:00');
    const next = (iso: string) => nextSyncAt(new Date(iso), times, 'Europe/Berlin').toISOString();
    it('picks the next slot, strictly later than now (Berlin is UTC+1 in January)', () => {
        assert.equal(next('2026-01-10T05:59:00Z'), '2026-01-10T06:00:00.000Z');
        assert.equal(next('2026-01-10T06:00:00Z'), '2026-01-10T19:00:00.000Z');
        assert.equal(next('2026-01-10T20:00:00Z'), '2026-01-11T06:00:00.000Z');
    });
    it('follows the DST change (UTC+2 from 2026-03-29)', () => {
        assert.equal(next('2026-03-28T19:00:00Z'), '2026-03-29T05:00:00.000Z');
    });
    it('rejects invalid times', () => {
        assert.throws(() => parseSyncTimes('7pm'), /PAGES_SYNC_AT/);
        assert.throws(() => parseSyncTimes(''), /PAGES_SYNC_AT/);
    });
});

describe('publishTree', () => {
    const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

    it('pushes one parentless bot commit, skips identical content, fails for a bad remote', () => {
        const base = tmpDir();
        const remote = path.join(base, 'remote.git');
        execFileSync('git', ['init', '--bare', '--quiet', remote]);
        const treeDir = path.join(base, 'tree');
        fs.mkdirSync(path.join(treeDir, 'site-data'), { recursive: true });
        fs.writeFileSync(path.join(treeDir, 'site-data', 'meta.json'), '{}');
        const options = {
            gitDir: path.join(base, 'scratch.git'),
            treeDir,
            remoteUrl: pathToFileURL(remote).href,
            message: 'Export update 1 (build 5)',
        };

        assert.equal(publishTree(options), 'pushed');
        const head = git(remote, 'rev-parse', 'refs/heads/pages-data');
        assert.equal(
            git(remote, 'log', '--format=%an <%ae>|%P|%s', '-1', head),
            'gw2-items-bot <gw2-items-bot@localhost>||Export update 1 (build 5)',
        );
        assert.equal(git(remote, 'ls-tree', '-r', '--name-only', head), 'site-data/meta.json');

        assert.equal(publishTree(options), 'identical');
        assert.equal(git(remote, 'rev-parse', 'refs/heads/pages-data'), head);

        fs.writeFileSync(path.join(treeDir, 'site-data', 'meta.json'), '{"a":1}');
        assert.equal(publishTree(options), 'pushed');
        assert.notEqual(git(remote, 'rev-parse', 'refs/heads/pages-data'), head);

        assert.throws(() => publishTree({ ...options, remoteUrl: pathToFileURL(path.join(base, 'missing.git')).href }));
    });
});
