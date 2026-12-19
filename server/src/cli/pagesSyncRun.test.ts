import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { after, before, beforeEach, describe, it } from 'node:test';
import { serve } from '@hono/node-server';
import type { DatabaseSync } from 'node:sqlite';
import { createApp } from '../app.js';
import { startFakeGw2Api, type FakeGw2Api } from '../test/fakeGw2Api.js';
import { createTestImporter, fixtureItems, runImport } from '../test/fixtures.js';
import { buildStaticExport, writeStaticExport } from './exportStatic.js';
import { nextSyncAt, parseSyncTimes, readSyncConfig, runSync, type SyncConfig } from './pagesSync.js';

// Tests for the parts of pagesSync that need a real app, a database and a git remote (a local bare repo, no SSH).

const tmpDirs: string[] = [];
const tmpDir = () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gw2-pages-sync-run-test-'));
    tmpDirs.push(dir);
    return dir;
};
after(() => {
    for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
});

// Reads every file below a folder into { relativePath: content }.
function readTree(dir: string, prefix = ''): Record<string, string> {
    const files: Record<string, string> = {};
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const relative = path.join(prefix, entry.name);
        if (entry.isDirectory()) Object.assign(files, readTree(path.join(dir, entry.name), relative));
        else files[relative] = fs.readFileSync(path.join(dir, entry.name), 'utf8');
    }
    return files;
}

describe('readSyncConfig', () => {
    it('uses the documented defaults', () => {
        const config = readSyncConfig({ PAGES_REMOTE_URL: 'file:///x.git' });
        assert.equal(config.appUrl, 'http://gw2-items:3000');
        assert.equal(config.timeZone, 'Europe/Berlin');
        assert.deepEqual(config.times, [7 * 60, 20 * 60]);
        assert.equal(config.stateDir, '/state');
        assert.equal(config.deployKeyPath, '/run/secrets/deploy_key');
        assert.match(config.workflowFile, /pages-data-pushed\.yml$/);
        assert.ok(fs.existsSync(config.workflowFile), 'default workflow file must exist when run from source');
    });
    it('treats empty values as unset and strips trailing slashes of APP_URL', () => {
        const config = readSyncConfig({
            PAGES_REMOTE_URL: 'x',
            PAGES_SYNC_AT: '',
            PAGES_SYNC_TZ: ' ',
            APP_URL: 'http://a:1//',
        });
        assert.deepEqual(config.times, [420, 1200]);
        assert.equal(config.timeZone, 'Europe/Berlin');
        assert.equal(config.appUrl, 'http://a:1');
    });
    it('fails clearly without PAGES_REMOTE_URL, also when it is empty or blank', () => {
        assert.throws(() => readSyncConfig({}), /PAGES_REMOTE_URL is not set/);
        assert.throws(() => readSyncConfig({ PAGES_REMOTE_URL: '  ' }), /PAGES_REMOTE_URL is not set/);
    });
    it('fails clearly for an invalid PAGES_SYNC_AT', () => {
        for (const bad of ['7pm', '25:00', '07:00,', '07:00;20:00', '07:60'])
            assert.throws(() => readSyncConfig({ PAGES_REMOTE_URL: 'x', PAGES_SYNC_AT: bad }), /PAGES_SYNC_AT/, bad);
    });
    it('applies overrides', () => {
        const config = readSyncConfig({
            PAGES_REMOTE_URL: 'x',
            PAGES_SYNC_AT: '06:30, 12:00',
            PAGES_SYNC_TZ: 'UTC',
            PAGES_STATE_DIR: '/s',
            PAGES_DEPLOY_KEY_FILE: '/k',
            PAGES_WORKFLOW_FILE: '/w',
        });
        assert.deepEqual(config.times, [390, 720]);
        assert.deepEqual(
            [config.timeZone, config.stateDir, config.deployKeyPath, config.workflowFile],
            ['UTC', '/s', '/k', '/w'],
        );
    });
});

describe('readSyncConfig deploy key check', () => {
    const sshUrls = ['ssh://git@forge/x.git', 'git@forge:owner/x.git'];
    it('requires an existing key file for SSH remotes', () => {
        const dir = tmpDir();
        for (const url of sshUrls) {
            const missing = { PAGES_REMOTE_URL: url, PAGES_DEPLOY_KEY_FILE: path.join(dir, 'none') };
            assert.throws(() => readSyncConfig(missing), /Deploy key not found or not a file/, url);
            assert.throws(() => readSyncConfig({ ...missing, PAGES_DEPLOY_KEY_FILE: dir }), /not a file/, url);
            const key = path.join(dir, 'key');
            fs.writeFileSync(key, 'k');
            assert.equal(readSyncConfig({ ...missing, PAGES_DEPLOY_KEY_FILE: key }).deployKeyPath, key);
        }
    });
    it('needs no key for file:// remotes', () => {
        assert.doesNotThrow(() => readSyncConfig({ PAGES_REMOTE_URL: 'file:///x.git' }));
    });
});

describe('nextSyncAt with several times', () => {
    const next = (iso: string, at: string, zone = 'UTC') =>
        nextSyncAt(new Date(iso), parseSyncTimes(at), zone).toISOString();
    it('picks the earliest slot regardless of list order', () => {
        assert.equal(next('2026-05-01T05:00:00Z', '20:00,12:00,07:00'), '2026-05-01T07:00:00.000Z');
        assert.equal(next('2026-05-01T07:00:00Z', '20:00,12:00,07:00'), '2026-05-01T12:00:00.000Z');
        assert.equal(next('2026-05-01T12:30:00Z', '20:00,12:00,07:00'), '2026-05-01T20:00:00.000Z');
    });
    it('rolls over to the earliest slot of the next day after the last one', () => {
        assert.equal(next('2026-05-01T20:00:00Z', '20:00,12:00,07:00'), '2026-05-02T07:00:00.000Z');
        assert.equal(next('2026-12-31T23:00:00Z', '07:00'), '2027-01-01T07:00:00.000Z');
    });
    it('works with a single time and a non-UTC zone', () => {
        assert.equal(next('2026-07-01T04:59:00Z', '07:00', 'Europe/Berlin'), '2026-07-01T05:00:00.000Z');
    });
});

describe('runSync end to end', () => {
    let fakeApi: FakeGw2Api;
    let db: DatabaseSync;
    let server: ReturnType<typeof serve>;
    let base: string;
    let remote: string;
    let config: SyncConfig;
    // Test hook: status responses for the next calls ({running}); undefined = ask the real importer.
    let statusOverride: ((callNumber: number) => boolean | undefined) | undefined;
    let statusCalls: number;

    const git = (...args: string[]) =>
        execFileSync('git', args, { cwd: remote, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    const remoteRef = () => {
        try {
            return git('rev-parse', 'refs/heads/pages-data');
        } catch {
            return null;
        }
    };
    const putTest = (id: number, status: string) =>
        fetch(`${config.appUrl}/api/items/${id}/test`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ status }),
        });

    before(async () => {
        fakeApi = await startFakeGw2Api(fixtureItems());
        let importer;
        ({ db, importer } = createTestImporter(fakeApi.url, { maxMissingShare: 1 }));
        await runImport(importer);
        const app = createApp(db, null, importer);
        server = serve({
            port: 0,
            hostname: '127.0.0.1',
            fetch: (request) => {
                if (new URL(request.url).pathname === '/api/updates/status') {
                    const running = statusOverride?.(++statusCalls);
                    if (running !== undefined) return Response.json({ running });
                }
                return app.fetch(request);
            },
        });
        await new Promise((resolve) => server.once('listening', resolve));
        base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });
    after(async () => {
        (server as import('node:http').Server).closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
        await fakeApi.close();
    });

    beforeEach(() => {
        statusOverride = undefined;
        statusCalls = 0;
        const dir = tmpDir();
        remote = path.join(dir, 'remote.git');
        execFileSync('git', ['init', '--bare', '--quiet', remote]);
        fs.mkdirSync(path.join(dir, 'state'));
        config = {
            ...readSyncConfig({ PAGES_REMOTE_URL: pathToFileURL(remote).href }),
            appUrl: base,
            stateDir: path.join(dir, 'state'),
            // Not existing on purpose: file:// remotes need no deploy key.
            deployKeyPath: path.join(dir, 'no-such-key'),
        };
    });

    it('first run pushes, an unchanged second run skips, a test-status change pushes again', async () => {
        assert.match(await runSync(config), /^pushed pages-data \(update 1\)/);
        const first = remoteRef();
        assert.ok(first);
        const files = git('ls-tree', '-r', '--name-only', first).split('\n');
        assert.ok(files.includes('site-data/meta.json'));
        assert.ok(files.includes('.github/workflows/pages-data-pushed.yml'));
        assert.equal(git('log', '--format=%P', '-1', first), '');

        assert.equal(await runSync(config), 'content identical, nothing pushed');
        assert.equal(remoteRef(), first);

        const res = await putTest(1, 'works');
        assert.equal(res.status, 200);
        assert.match(await runSync(config), /^pushed/);
        const second = remoteRef();
        assert.notEqual(second, first);
        assert.equal(git('log', '--format=%P', '-1', second!), '', 'still a parentless commit');
        assert.equal(await runSync(config), 'content identical, nothing pushed');
        assert.equal(remoteRef(), second);
    });

    it('skips without pushing while an import runs (before the download)', async () => {
        statusOverride = () => true;
        assert.equal(await runSync(config), 'import running, skipped');
        assert.equal(statusCalls, 1);
        assert.equal(remoteRef(), null);
    });

    it('skips when an import starts during the download', async () => {
        statusOverride = (call) => call >= 2;
        assert.equal(await runSync(config), 'import started during download, skipped');
        assert.equal(statusCalls, 2);
        assert.equal(remoteRef(), null);
    });

    it('a failed push leaves nothing half-done and the next run retries', async () => {
        const goodUrl = config.remoteUrl;
        const broken = { ...config, remoteUrl: pathToFileURL(path.join(path.dirname(remote), 'missing.git')).href };
        await assert.rejects(runSync(broken));
        assert.equal(remoteRef(), null);
        assert.match(await runSync({ ...broken, remoteUrl: goodUrl }), /^pushed/);
        assert.ok(remoteRef());
    });

    it('reports an unreachable app as an error', async () => {
        await assert.rejects(runSync({ ...config, appUrl: 'http://127.0.0.1:1' }));
    });
});

describe('export determinism', () => {
    let fakeApi: FakeGw2Api;
    before(async () => {
        fakeApi = await startFakeGw2Api(fixtureItems());
    });
    after(() => fakeApi.close());

    it('gives byte-identical files for the same data and a different tree after a test-status change', async () => {
        const { db, importer } = createTestImporter(fakeApi.url, { maxMissingShare: 1 });
        await runImport(importer);
        const finishedAt = (
            db.prepare("SELECT finished_at FROM updates WHERE status = 'done' ORDER BY id DESC LIMIT 1").get() as {
                finished_at: string;
            }
        ).finished_at;
        const exportTo = (dir: string) => {
            writeStaticExport(buildStaticExport(db, new Date(finishedAt)), dir);
            return readTree(dir);
        };
        const dir = tmpDir();
        const a = exportTo(path.join(dir, 'a'));
        const b = exportTo(path.join(dir, 'b'));
        assert.ok(Object.keys(a).length > 2);
        assert.deepEqual(a, b);

        db.prepare(
            "INSERT INTO item_tests (item_id, status, note, tested_at, game_types_at_test) SELECT id, 'works', NULL, '2026-01-01T00:00:00Z', game_types FROM items WHERE id = 1",
        ).run();
        const c = exportTo(path.join(dir, 'c'));
        assert.notDeepEqual(a, c);
    });
});
