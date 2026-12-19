import assert from 'node:assert/strict';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import type { DatabaseSync } from 'node:sqlite';
import { Gw2Client } from '../gw2/client.js';
import { createTestImporter, fixtureItems, runImport } from '../test/fixtures.js';
import { startFakeGw2Api, type FakeGw2Api } from '../test/fakeGw2Api.js';
import { failOrphanedUpdates, MAX_MISSING_SHARE, type Importer } from './importer.js';

let api: FakeGw2Api;
let db: DatabaseSync;
let importer: Importer;

// item_changes rows of one update, as stored.
const changesOf = (updateId: number) =>
    db
        .prepare(
            'SELECT item_id, kind, changed_fields, game_types_before, game_types_after FROM item_changes WHERE update_id = ? ORDER BY item_id',
        )
        .all(updateId) as {
        item_id: number;
        kind: string;
        changed_fields: string | null;
        game_types_before: string | null;
        game_types_after: string | null;
    }[];
// Item IDs found in the English full-text index (FTS5 MATCH query).
const ftsIds = (match: string) =>
    (
        db.prepare('SELECT rowid FROM items_fts WHERE items_fts MATCH ? ORDER BY rowid').all(match) as {
            rowid: number;
        }[]
    ).map((row) => row.rowid);

// Item IDs found in the German full-text index.
const deFtsIds = (match: string) =>
    (
        db.prepare('SELECT rowid FROM items_fts_de WHERE items_fts_de MATCH ? ORDER BY rowid').all(match) as {
            rowid: number;
        }[]
    ).map((row) => row.rowid);

describe('Importer', () => {
    beforeEach(async () => {
        api = await startFakeGw2Api(fixtureItems());
        ({ db, importer } = createTestImporter(api.url, { maxMissingShare: 1 }));
    });
    afterEach(() => api.close());

    it('first run: all items are added, derived columns are correct', async () => {
        const status = await runImport(importer);
        assert.equal(status.phase, 'done');
        assert.equal(status.running, false);
        assert.equal(status.total, 7);
        assert.equal(status.processed, 7);

        const update = db.prepare('SELECT * FROM updates WHERE id = ?').get(status.updateId) as Record<string, unknown>;
        assert.equal(update.status, 'done');
        assert.equal(update.build_id, 123456);
        assert.equal(update.added, 7);
        assert.equal(update.changed, 0);
        assert.equal(update.removed, 0);
        assert.ok(update.finished_at);

        const kit = db.prepare('SELECT * FROM items WHERE id = 1').get() as Record<string, unknown>;
        assert.equal(kit.subtype, 'Default');
        assert.equal(kit.is_candidate, 1);
        assert.equal(kit.game_types, '["Dungeon","Pve","Wvw"]'); // stored sorted
        const banner = db.prepare('SELECT is_candidate FROM items WHERE id = 2').get() as { is_candidate: number };
        assert.equal(banner.is_candidate, 0);

        assert.deepEqual(ftsIds('"golem"*'), [1, 8778]);
    });

    it('second run: detects added, changed (incl. game_types) and removed and keeps FTS in sync', async () => {
        const first = await runImport(importer);

        // Item 1 loses Dungeon, item 2 is renamed, item 3 disappears, item 9 is new.
        api.items.get(1)!.game_types = ['Pve', 'Wvw'];
        api.items.get(2)!.name = 'Banner of Courage';
        api.items.delete(3);
        api.items.set(9, { ...structuredClone(api.items.get(6)!), id: 9, name: 'Glowing Rock' });

        const second = await runImport(importer);
        assert.equal(second.phase, 'done');
        const update = db
            .prepare('SELECT added, changed, removed FROM updates WHERE id = ?')
            .get(second.updateId) as Record<string, number>;
        assert.deepEqual({ ...update }, { added: 1, changed: 2, removed: 1 });

        assert.deepEqual(
            changesOf(second.updateId!).map((c) => ({ ...c })),
            [
                {
                    item_id: 1,
                    kind: 'changed',
                    changed_fields: '["game_types"]',
                    game_types_before: '["Dungeon","Pve","Wvw"]',
                    game_types_after: '["Pve","Wvw"]',
                },
                {
                    item_id: 2,
                    kind: 'changed',
                    changed_fields: '["name"]',
                    game_types_before: '["Pve","Wvw"]',
                    game_types_after: '["Pve","Wvw"]',
                },
                {
                    item_id: 3,
                    kind: 'removed',
                    changed_fields: null,
                    game_types_before: '["Dungeon","Pve"]',
                    game_types_after: null,
                },
                {
                    item_id: 9,
                    kind: 'added',
                    changed_fields: null,
                    game_types_before: null,
                    game_types_after: '["Pve"]',
                },
            ],
        );

        const kit = db
            .prepare('SELECT is_candidate, first_seen_update, last_changed_update FROM items WHERE id = 1')
            .get() as Record<string, number>;
        assert.deepEqual(
            { ...kit },
            { is_candidate: 0, first_seen_update: first.updateId, last_changed_update: second.updateId },
        );
        const old = db.prepare('SELECT removed FROM items WHERE id = 3').get() as { removed: number };
        assert.equal(old.removed, 1);

        assert.deepEqual(ftsIds('name : "strength"*'), []);
        assert.deepEqual(ftsIds('name : "courage"*'), [2]);
        // Integrity check of the external-content index
        db.exec(`INSERT INTO items_fts(items_fts, rank) VALUES ('integrity-check', 1)`);

        // Third run without changes: nothing to do
        const third = await runImport(importer);
        assert.equal(changesOf(third.updateId!).length, 0);
    });

    it('stores German texts in item_texts and in the German index', async () => {
        api.german.set(1, { name: 'Mini-Golem-Bausatz', description: 'Beschreibung des Bausatzes.' });
        const status = await runImport(importer);
        assert.equal(status.phase, 'done');
        assert.equal(status.error, null);
        const text = db
            .prepare(`SELECT name, description FROM item_texts WHERE item_id = 1 AND lang = 'de'`)
            .get() as Record<string, string>;
        assert.deepEqual({ ...text }, { name: 'Mini-Golem-Bausatz', description: 'Beschreibung des Bausatzes.' });
        // Items without a translation get the English text
        const other = db.prepare(`SELECT name FROM item_texts WHERE item_id = 2`).get() as { name: string };
        assert.equal(other.name, 'Banner of Strength');
        assert.equal((db.prepare('SELECT COUNT(*) AS n FROM item_texts').get() as { n: number }).n, 7);
        assert.deepEqual(deFtsIds('"bausatz"*'), [1]);
        assert.ok(api.requests.some((r) => r.includes('lang=de')));
    });

    it('a pure translation change creates no item_change, the German text is updated', async () => {
        api.german.set(1, { name: 'Mini-Golem-Bausatz' });
        await runImport(importer);
        api.german.set(1, { name: 'Mini-Golem-Set' });
        const second = await runImport(importer);
        assert.equal(changesOf(second.updateId!).length, 0);
        const update = db
            .prepare('SELECT added, changed, removed FROM updates WHERE id = ?')
            .get(second.updateId) as Record<string, number>;
        assert.deepEqual({ ...update }, { added: 0, changed: 0, removed: 0 });
        const text = db.prepare(`SELECT name FROM item_texts WHERE item_id = 1`).get() as { name: string };
        assert.equal(text.name, 'Mini-Golem-Set');
        assert.deepEqual(deFtsIds('"bausatz"*'), []);
        assert.deepEqual(deFtsIds('"set"*'), [1]);
    });

    it('error in the German part: English data stays, update is done with a notice', async () => {
        api.failGerman = true;
        const status = await runImport(importer);
        assert.equal(status.phase, 'done');
        assert.match(status.error ?? '', /German texts not loaded completely/);
        const update = db
            .prepare('SELECT status, error, added FROM updates WHERE id = ?')
            .get(status.updateId) as Record<string, unknown>;
        assert.equal(update.status, 'done');
        assert.equal(update.added, 7);
        assert.match(String(update.error), /German texts/);
        assert.equal((db.prepare('SELECT COUNT(*) AS n FROM item_texts').get() as { n: number }).n, 0);

        // The next update fetches the texts and clears the notice.
        api.failGerman = false;
        const next = await runImport(importer);
        assert.equal(next.error, null);
        assert.equal((db.prepare('SELECT COUNT(*) AS n FROM item_texts').get() as { n: number }).n, 7);
    });

    it('retries on 429 and 5xx and copes with 206 Partial Content', async () => {
        api.ghostIds = [99999]; // listed, but without details
        api.failures = [429, 429, 503];
        const status = await runImport(importer);
        assert.equal(status.phase, 'done', String(status.error));
        assert.equal(status.total, 8);
        // One build request (1 failure + success) and IDs request (2 failures + success) -> retries happened
        assert.ok(api.requests.length >= 3 + 3);
        const count = db.prepare('SELECT COUNT(*) AS n FROM items').get() as { n: number };
        assert.equal(count.n, 7);
    });

    it('sets the update to failed when all attempts fail', async () => {
        api.failures = [500, 500, 500, 500, 500, 500, 500, 500, 500, 500];
        const status = await runImport(importer);
        assert.equal(status.phase, 'failed');
        assert.match(status.error ?? '', /500/);
        const update = db.prepare('SELECT status, error FROM updates WHERE id = ?').get(status.updateId) as Record<
            string,
            string
        >;
        assert.equal(update.status, 'failed');
        assert.match(update.error!, /500/);
        const count = db.prepare('SELECT COUNT(*) AS n FROM items').get() as { n: number };
        assert.equal(count.n, 0);
    });

    it('allows only one import at a time', async () => {
        importer.start();
        assert.throws(() => importer.start(), /already running/);
        await importer.waitForIdle();
    });

    it('failOrphanedUpdates sets orphaned runs to failed', async () => {
        db.prepare(`INSERT INTO updates (started_at, status) VALUES ('2026-01-01T00:00:00Z', 'running')`).run();
        failOrphanedUpdates(db);
        const row = db.prepare('SELECT status, error FROM updates').get() as Record<string, string>;
        assert.equal(row.status, 'failed');
        assert.ok(row.error);
    });
});

describe('ID list guard', () => {
    // 40 generated items with IDs 1000-1039.
    const generatedItems = () =>
        Array.from({ length: 40 }, (_, index) => ({
            ...fixtureItems()[0]!,
            id: 1000 + index,
            name: `Generated Item ${index}`,
        }));
    const removedCount = () =>
        (db.prepare('SELECT COUNT(*) AS n FROM items WHERE removed = 1').get() as { n: number }).n;
    const itemCount = () => (db.prepare('SELECT COUNT(*) AS n FROM items').get() as { n: number }).n;
    // Removes the first `count` generated items from the fake API's ID list.
    const dropFromApi = (count: number) => {
        for (let id = 1000; id < 1000 + count; id++) api.items.delete(id);
    };

    beforeEach(async () => {
        api = await startFakeGw2Api(generatedItems());
    });
    afterEach(() => api.close());

    it('uses a 5 % default limit', () => {
        assert.equal(MAX_MISSING_SHARE, 0.05);
    });

    it('does not block the first import into an empty database', async () => {
        ({ db, importer } = createTestImporter(api.url));
        const status = await runImport(importer);
        assert.equal(status.phase, 'done');
        assert.equal(itemCount(), 40);
    });

    it('does not block an empty ID list on an empty database', async () => {
        api.items.clear();
        ({ db, importer } = createTestImporter(api.url));
        const status = await runImport(importer);
        assert.equal(status.phase, 'done', String(status.error));
        const update = db.prepare('SELECT added FROM updates WHERE id = ?').get(status.updateId) as { added: number };
        assert.equal(update.added, 0);
    });

    it('imports when exactly 5 % of the known items are missing', async () => {
        ({ db, importer } = createTestImporter(api.url));
        await runImport(importer);
        dropFromApi(2);
        const status = await runImport(importer);
        assert.equal(status.phase, 'done', String(status.error));
        assert.equal(removedCount(), 2);
    });

    it('fails and writes nothing when more than 5 % are missing (default limit)', async () => {
        ({ db, importer } = createTestImporter(api.url));
        await runImport(importer);
        const before = db.prepare('SELECT id, name, removed, hash FROM items ORDER BY id').all();
        dropFromApi(3);
        api.items.get(1039)!.name = 'Renamed'; // a change that must not be written either
        const status = await runImport(importer);
        assert.equal(status.phase, 'failed');
        assert.match(status.error ?? '', /^ID list from \/v2\/items looks incomplete: 3 of 40/);
        const update = db.prepare('SELECT status, error FROM updates WHERE id = ?').get(status.updateId) as Record<
            string,
            string
        >;
        assert.equal(update.status, 'failed');
        assert.match(update.error!, /looks incomplete/);
        assert.deepEqual(db.prepare('SELECT id, name, removed, hash FROM items ORDER BY id').all(), before);
        assert.equal(removedCount(), 0);
        assert.equal(changesOf(status.updateId!).length, 0);
    });

    it('respects a custom maxMissingShare', async () => {
        ({ db, importer } = createTestImporter(api.url, { maxMissingShare: 1 }));
        await runImport(importer);
        dropFromApi(30);
        const status = await runImport(importer);
        assert.equal(status.phase, 'done', String(status.error));
        assert.equal(removedCount(), 30);
    });

    it('fails on an empty ID list when the database is filled', async () => {
        ({ db, importer } = createTestImporter(api.url));
        await runImport(importer);
        api.items.clear();
        const status = await runImport(importer);
        assert.equal(status.phase, 'failed');
        assert.match(status.error ?? '', /looks incomplete: 40 of 40/);
        assert.equal(removedCount(), 0);
        assert.equal(changesOf(status.updateId!).length, 0);
    });

    it('does not count items that are already removed as active', async () => {
        ({ db, importer } = createTestImporter(api.url));
        await runImport(importer);
        dropFromApi(2);
        await runImport(importer); // 2 of 40 -> removed
        // 38 active now. Dropping 2 more is 5.26 % (fails); if the removed ones counted it would be 5 % (passes).
        api.items.delete(1002);
        api.items.delete(1003);
        const status = await runImport(importer);
        assert.equal(status.phase, 'failed');
        assert.match(status.error ?? '', /looks incomplete: 2 of 38/);
        assert.equal(removedCount(), 2);
    });

    it('does not fail again for items that stay removed', async () => {
        ({ db, importer } = createTestImporter(api.url));
        await runImport(importer);
        dropFromApi(2);
        await runImport(importer);
        const status = await runImport(importer); // same ID list: the 2 removed ones are not active any more
        assert.equal(status.phase, 'done', String(status.error));
    });
});

describe('Gw2Client', () => {
    let server: FakeGw2Api;
    before(async () => {
        server = await startFakeGw2Api(fixtureItems());
    });
    after(() => server.close());

    it('returns an empty list for completely unknown IDs', async () => {
        const client = new Gw2Client({ baseUrl: server.url, minIntervalMs: 0, retryBaseDelayMs: 1 });
        assert.deepEqual(await client.getItems([424242]), []);
    });

    it('getBuildId returns null on error', async () => {
        server.buildId = null;
        const client = new Gw2Client({ baseUrl: server.url, minIntervalMs: 0, retryBaseDelayMs: 1, maxAttempts: 2 });
        assert.equal(await client.getBuildId(), null);
    });

    it('throttles to the minimum interval', async () => {
        const client = new Gw2Client({ baseUrl: server.url, minIntervalMs: 50 });
        const start = Date.now();
        await Promise.all([client.getItemIds(), client.getItemIds(), client.getItemIds()]);
        assert.ok(Date.now() - start >= 100);
    });
});
