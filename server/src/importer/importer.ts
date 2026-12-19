import type { DatabaseSync } from 'node:sqlite';
import type { ImportStatus } from '../../../shared/types.js';
import { transaction } from '../db/index.js';
import { IDS_PER_REQUEST, type Gw2Client, type Gw2Item } from '../gw2/client.js';
import { diffItem, hashItem, normalizeGameTypes } from './diff.js';

/** How many items are written per DB transaction. */
const WRITE_BLOCK_SIZE = 1000;

/**
 * Largest share of known (non-removed) items that may be missing from the live ID list. GW2 has about 70 000 items
 * and a patch removes a handful, so more than this means the ID response is broken and the import is aborted.
 * If a real patch ever removes more, every import fails until this limit is raised in the code.
 */
export const MAX_MISSING_SHARE = 0.05;

// Thrown by Importer.start(); the route maps it to HTTP 409.
export class ImportAlreadyRunningError extends Error {
    constructor() {
        super('An import is already running');
        this.name = 'ImportAlreadyRunningError';
    }
}

/** Notice on update and status if the German part could not be loaded completely. */
const GERMAN_INCOMPLETE = 'German texts not loaded completely';

// Fresh status object for "nothing is running".
const idleStatus = (): ImportStatus => ({
    running: false,
    updateId: null,
    phase: 'idle',
    processed: 0,
    total: 0,
    startedAt: null,
    error: null,
});

/** Sets update runs that were still running at the last server shutdown to 'failed'. */
export function failOrphanedUpdates(db: DatabaseSync): void {
    db.prepare(
        `UPDATE updates SET status = 'failed', error = 'Server was stopped during the import', finished_at = ?
     WHERE status = 'running'`,
    ).run(new Date().toISOString());
}

/**
 * Import/update of all items as a background job in the same process. Only one runs at a time.
 *
 * Flow: load IDs -> load all details (in memory only) -> load German texts -> compare with the DB and write.
 * Writing only starts once all details are present. If the download aborts, the DB stays unchanged.
 * Exception: if only the German part fails, the update still counts (see run).
 */
export class Importer {
    // Live progress, polled by the UI via GET /api/updates/status.
    private status: ImportStatus = idleStatus();
    // The running background job (a Promise); null if none has been started.
    private job: Promise<void> | null = null;

    // `private readonly` in the constructor parameters declares and assigns the fields in one go.
    constructor(
        private readonly db: DatabaseSync,
        private readonly client: Gw2Client,
        private readonly options: { maxMissingShare?: number } = {},
    ) {}

    /** Copy of the current progress (a copy, so callers cannot modify the internal state). */
    getStatus(): ImportStatus {
        return { ...this.status };
    }

    /** Starts an import and returns immediately. Throws ImportAlreadyRunningError if one is already running. */
    start(): ImportStatus {
        if (this.status.running) throw new ImportAlreadyRunningError();

        const startedAt = new Date().toISOString();
        // .run() returns { changes, lastInsertRowid }; the latter is the new row's id (autoincrement).
        const { lastInsertRowid } = this.db
            .prepare(`INSERT INTO updates (started_at, status) VALUES (?, 'running')`)
            .run(startedAt);
        const updateId = Number(lastInsertRowid);

        this.status = { ...idleStatus(), running: true, updateId, phase: 'ids', startedAt };
        // Not awaited on purpose: the import runs in the background while the HTTP request returns.
        this.job = this.run(updateId).catch((err: unknown) => this.fail(updateId, err));
        return this.getStatus();
    }

    /** Waits until the running import has finished (for tests and clean shutdown). */
    async waitForIdle(): Promise<void> {
        await this.job;
    }

    // The actual import, phase by phase. Any thrown error ends up in fail().
    private async run(updateId: number): Promise<void> {
        // Phase 1: build ID (game client version, recorded with the update) and the list of all item IDs
        const buildId = await this.client.getBuildId();
        this.db.prepare('UPDATE updates SET build_id = ? WHERE id = ?').run(buildId, updateId);
        // Set removes duplicate IDs.
        const ids = [...new Set(await this.client.getItemIds())];
        this.status.total = ids.length;

        // Guard: a truncated or empty ID list would mark most known items as removed. Fail before anything is written.
        const liveIds = new Set(ids);
        const activeIds = (this.db.prepare('SELECT id FROM items WHERE removed = 0').all() as { id: number }[]).map(
            (row) => row.id,
        );
        const missing = activeIds.filter((id) => !liveIds.has(id)).length;
        const maxMissingShare = this.options.maxMissingShare ?? MAX_MISSING_SHARE;
        if (activeIds.length > 0 && missing / activeIds.length > maxMissingShare) {
            const percent = ((missing / activeIds.length) * 100).toFixed(1);
            throw new Error(
                `ID list from /v2/items looks incomplete: ${missing} of ${activeIds.length} known items missing ` +
                    `(${percent} %, limit ${(maxMissingShare * 100).toFixed(1)} %). Nothing was written.`,
            );
        }

        // Phase 2: details in blocks of 200 IDs
        this.status.phase = 'details';
        const items = new Map<number, Gw2Item>();
        // The API takes at most 200 IDs per request: walk through the ID list in chunks.
        for (let i = 0; i < ids.length; i += IDS_PER_REQUEST) {
            const chunk = ids.slice(i, i + IDS_PER_REQUEST);
            for (const item of await this.client.getItems(chunk)) items.set(item.id, item);
            // Counts requested IDs so progress reaches 100 % even with missing items.
            this.status.processed += chunk.length;
        }

        // Phase 3: German texts (name and description only) in the same blocks, only for items with English details.
        // If this part fails (after the client's retries), it would be a pity to lose the finished English download:
        // the update is still written and marked 'done', and the German texts loaded so far
        // are kept. The notice is in updates.error or ImportStatus.error; the next update catches up.
        this.status.phase = 'details_de';
        this.status.processed = 0;
        this.status.total = items.size;
        const texts = new Map<number, ItemText>();
        let germanError: string | null = null;
        const loadedIds = [...items.keys()];
        try {
            // Same chunking as above, now requesting lang=de.
            for (let i = 0; i < loadedIds.length; i += IDS_PER_REQUEST) {
                const chunk = loadedIds.slice(i, i + IDS_PER_REQUEST);
                for (const item of await this.client.getItems(chunk, 'de')) texts.set(item.id, toText(item));
                this.status.processed += chunk.length;
            }
        } catch (err) {
            console.error(`Import ${updateId}: German texts not loaded completely:`, err);
            germanError = GERMAN_INCOMPLETE;
        }

        this.status.total = ids.length; // restore the counter of the details phase
        this.status.processed = ids.length;

        // Phase 4: compare with the DB and write (hash and diff only over the English state)
        this.status.phase = 'diff';
        const counts = writeItems(this.db, updateId, [...items.values()], new Set(ids));
        writeTexts(this.db, 'de', texts);

        this.db
            .prepare(
                `UPDATE updates SET status = 'done', finished_at = ?, added = ?, changed = ?, removed = ?, error = ? WHERE id = ?`,
            )
            .run(new Date().toISOString(), counts.added, counts.changed, counts.removed, germanError, updateId);
        this.status.phase = 'done';
        this.status.error = germanError;
        this.status.running = false;
    }

    // Marks the update as failed in the DB and in the live status.
    private fail(updateId: number, err: unknown): void {
        const message = err instanceof Error ? err.message : String(err);
        console.error(`Import ${updateId} failed:`, err);
        try {
            this.db
                .prepare(`UPDATE updates SET status = 'failed', error = ?, finished_at = ? WHERE id = ?`)
                .run(message, new Date().toISOString(), updateId);
        } catch (dbErr) {
            console.error('Could not save error status:', dbErr);
        }
        this.status = { ...this.status, running: false, phase: 'failed', error: message };
    }
}

/** Number of added/changed/removed items of one update. */
export interface DiffCounts {
    added: number;
    changed: number;
    removed: number;
}

// Columns read from the items table for the comparison.
interface StoredRow {
    hash: string;
    raw_json: string;
    removed: number;
    game_types: string;
}

/**
 * Compares the loaded items with the DB and writes items + item_changes.
 * liveIds = all IDs that /v2/items currently returns. Items in the DB that are missing there count as removed.
 * Exported so the diff logic can be tested without HTTP.
 */
export function writeItems(db: DatabaseSync, updateId: number, items: Gw2Item[], liveIds: Set<number>): DiffCounts {
    const counts: DiffCounts = { added: 0, changed: 0, removed: 0 };

    // Prepared statements are compiled once and reused for every item. :name placeholders are bound
    // from an object (`.run({ id: 1, ... })`), ? placeholders from positional arguments.
    const selectStored = db.prepare('SELECT hash, raw_json, removed, game_types FROM items WHERE id = ?');
    const insertItem = db.prepare(`
    INSERT INTO items (id, name, description, type, subtype, rarity, level, icon, chat_link, game_types, flags,
                       is_candidate, guild_upgrade_id, raw_json, hash, first_seen_update, last_changed_update, removed)
    VALUES (:id, :name, :description, :type, :subtype, :rarity, :level, :icon, :chat_link, :game_types, :flags,
            :is_candidate, :guild_upgrade_id, :raw_json, :hash, :update_id, :update_id, 0)`);
    const updateItem = db.prepare(`
    UPDATE items SET name = :name, description = :description, type = :type, subtype = :subtype,
      rarity = :rarity, level = :level, icon = :icon, chat_link = :chat_link, game_types = :game_types,
      flags = :flags, is_candidate = :is_candidate, guild_upgrade_id = :guild_upgrade_id,
      raw_json = :raw_json, hash = :hash,
      last_changed_update = :update_id, removed = 0
    WHERE id = :id`);
    const insertChange = db.prepare(`
    INSERT INTO item_changes (update_id, item_id, kind, changed_fields, game_types_before, game_types_after,
                              values_before, values_after)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);

    // Write in blocks of WRITE_BLOCK_SIZE items, one transaction each, to keep transactions reasonably small.
    for (let i = 0; i < items.length; i += WRITE_BLOCK_SIZE) {
        const block = items.slice(i, i + WRITE_BLOCK_SIZE);
        transaction(db, () => {
            for (const item of block) {
                // `row` is undefined if the item is new to the DB.
                const row = selectStored.get(item.id) as StoredRow | undefined;
                const hash = hashItem(item);
                const diff = diffItem(
                    row && {
                        hash: row.hash,
                        rawJson: row.raw_json,
                        removed: row.removed === 1,
                        gameTypes: JSON.parse(row.game_types) as string[],
                    },
                    item,
                    hash,
                );
                if (diff.kind === 'unchanged') continue;

                // Values for the :named placeholders of insertItem/updateItem.
                const params = { ...toColumns(item), hash, update_id: updateId };
                if (row) updateItem.run(params);
                else insertItem.run(params);

                if (diff.kind === 'added') {
                    counts.added++;
                    insertChange.run(
                        updateId,
                        item.id,
                        'added',
                        null,
                        null,
                        JSON.stringify(diff.gameTypesAfter),
                        null,
                        null,
                    );
                } else {
                    counts.changed++;
                    insertChange.run(
                        updateId,
                        item.id,
                        'changed',
                        JSON.stringify(diff.changedFields),
                        JSON.stringify(diff.gameTypesBefore),
                        JSON.stringify(diff.gameTypesAfter),
                        JSON.stringify(diff.valuesBefore),
                        JSON.stringify(diff.valuesAfter),
                    );
                }
            }
        });
    }

    // Removed items: do not delete, only mark, so test status and history are preserved.
    transaction(db, () => {
        // Every non-removed item in the DB that /v2/items no longer lists has been removed from the game.
        const active = db.prepare('SELECT id, game_types FROM items WHERE removed = 0').all() as {
            id: number;
            game_types: string;
        }[];
        const markRemoved = db.prepare('UPDATE items SET removed = 1, last_changed_update = ? WHERE id = ?');
        for (const { id, game_types } of active) {
            if (liveIds.has(id)) continue;
            markRemoved.run(updateId, id);
            insertChange.run(updateId, id, 'removed', null, game_types, null, null, null);
            counts.removed++;
        }
    });

    return counts;
}

/** Translated name and description of an item. */
export interface ItemText {
    name: string;
    description: string | null;
}

// Extracts the translatable texts from an API item; empty description becomes null.
function toText(item: Gw2Item): ItemText {
    return {
        name: typeof item.name === 'string' ? item.name : '',
        description: typeof item.description === 'string' && item.description !== '' ? item.description : null,
    };
}

/**
 * Stores translated texts in item_texts and in the language's full-text index (currently only 'de').
 * Unchanged texts are skipped. Removed items keep their texts (nothing is ever deleted).
 * Not part of the comparison: produces neither hash changes nor item_changes.
 */
export function writeTexts(db: DatabaseSync, lang: 'de', texts: Map<number, ItemText>): void {
    const selectStoredText = db.prepare('SELECT name, description FROM item_texts WHERE item_id = ? AND lang = ?');
    const upsert = db.prepare(`
    INSERT INTO item_texts (item_id, lang, name, description) VALUES (?, ?, ?, ?)
    ON CONFLICT(item_id, lang) DO UPDATE SET name = excluded.name, description = excluded.description`);
    // items_fts_de has its own content: delete the old entry via the rowid, insert the new one.
    const deleteFts = db.prepare('DELETE FROM items_fts_de WHERE rowid = ?');
    const insertFts = db.prepare('INSERT INTO items_fts_de (rowid, name, description) VALUES (?, ?, ?)');

    const entries = [...texts];
    // Blocks of WRITE_BLOCK_SIZE entries, one transaction each.
    for (let i = 0; i < entries.length; i += WRITE_BLOCK_SIZE) {
        transaction(db, () => {
            for (const [id, text] of entries.slice(i, i + WRITE_BLOCK_SIZE)) {
                const storedText = selectStoredText.get(id, lang) as
                    { name: string; description: string | null } | undefined;
                if (storedText && storedText.name === text.name && storedText.description === text.description)
                    continue;
                upsert.run(id, lang, text.name, text.description);
                deleteFts.run(id);
                insertFts.run(id, text.name, text.description);
            }
        });
    }
}

/** Derived columns for the items table (defensive: the API data is not trusted to have every field). */
function toColumns(item: Gw2Item) {
    const gameTypes = normalizeGameTypes(item.game_types);
    const subtype = item.details?.type;
    // Guild hall upgrade the item belongs to (any item type). Safe integers only, so this agrees with
    // migration 5 (json_type = 'integer'): a huge number such as 1e21 is serialized as a real there.
    const guildUpgradeId = item.details?.guild_upgrade_id;
    return {
        id: item.id,
        name: typeof item.name === 'string' ? item.name : '',
        description: typeof item.description === 'string' && item.description !== '' ? item.description : null,
        type: typeof item.type === 'string' ? item.type : 'Unknown',
        subtype: typeof subtype === 'string' ? subtype : null,
        rarity: typeof item.rarity === 'string' ? item.rarity : 'Basic',
        level: typeof item.level === 'number' ? item.level : 0,
        icon: typeof item.icon === 'string' ? item.icon : null,
        chat_link: typeof item.chat_link === 'string' ? item.chat_link : null,
        game_types: JSON.stringify(gameTypes),
        flags: JSON.stringify(Array.isArray(item.flags) ? item.flags : []),
        // Candidate = usable in Fractals of the Mist, i.e. game type "Dungeon". SQLite has no boolean, so 1/0.
        is_candidate: gameTypes.includes('Dungeon') ? 1 : 0,
        guild_upgrade_id: Number.isSafeInteger(guildUpgradeId) ? (guildUpgradeId as number) : null,
        raw_json: JSON.stringify(item),
    };
}
