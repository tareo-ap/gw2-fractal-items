import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ImportStatus } from '../../../shared/types.js';
import { nextCheckAt, parseTime } from '../importer/checkSchedule.js';
import { buildStaticExport, openForExport, writeStaticExport } from './exportStatic.js';

// Publishes the static export to the orphan branch `pages-data` of a git remote (see docs/plan.md, T3).
// Usage: no argument = scheduler loop (one sync at start, then at PAGES_SYNC_AT); `once` = one sync, exit code 0/1.
// Runs in the `pages-sync` container; all git work happens in a bare repo on a volume, never in a checkout.

const BOT_IDENTITY = { name: 'gw2-items-bot', email: 'gw2-items-bot@localhost' };
const BRANCH = 'pages-data';
// Upper bounds so a hanging network call cannot block the scheduler forever.
const GIT_TIMEOUT_MS = 120_000;
const STATUS_TIMEOUT_MS = 30_000;
const EXPORT_TIMEOUT_MS = 5 * 60_000;

/** Outcome of the pure decision whether a sync run has to push. */
export type SyncDecision = 'skipRunning' | 'skipIdentical' | 'push';

/** Decides what a sync run does: never while an import runs, and only if the tree differs from the remote one. */
export function decideSync(input: {
    importRunning: boolean;
    newTree: string;
    remoteTree: string | null;
}): SyncDecision {
    if (input.importRunning) return 'skipRunning';
    return input.newTree === input.remoteTree ? 'skipIdentical' : 'push';
}

/** Parses a comma-separated "HH:MM,HH:MM" list into minutes since midnight. Throws on invalid or empty input. */
export function parseSyncTimes(value: string): number[] {
    const minutes = value.split(',').map((part) => parseTime(part));
    if (minutes.some((minute) => minute === null) || minutes.length === 0)
        throw new Error(`PAGES_SYNC_AT="${value}" is invalid (expected a list like "07:00,20:00")`);
    return minutes as number[];
}

/** Next sync time strictly after `now`: the earliest of the daily times, in the given time zone (DST-safe). */
export function nextSyncAt(now: Date, minutes: number[], timeZone: string): Date {
    // Reuses the build-check schedule code: one daily time each, no patch window.
    const candidates = minutes.map((dailyMinute) =>
        nextCheckAt(now, { timeZone, dailyMinute, window: null, windowEveryMinutes: 1 }),
    );
    return new Date(Math.min(...candidates.map((date) => date.getTime())));
}

// Runs git and returns trimmed stdout; stderr is part of the thrown error message.
function git(args: string[], env: NodeJS.ProcessEnv): string {
    try {
        return execFileSync('git', args, {
            env,
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'pipe'],
            timeout: GIT_TIMEOUT_MS,
        }).trim();
    } catch (err) {
        const stderr = (err as { stderr?: string }).stderr?.trim();
        throw new Error(`git ${args[0]} failed: ${stderr || (err as Error).message}`);
    }
}

/** Where a publish run reads from and writes to. */
export interface PublishOptions {
    /** Bare repo used as scratch space (created on first use), e.g. /state/repo.git. */
    gitDir: string;
    /** Folder whose content becomes the whole tree of the commit. */
    treeDir: string;
    remoteUrl: string;
    message: string;
    /** Extra environment for git, e.g. GIT_SSH_COMMAND. */
    env?: NodeJS.ProcessEnv;
}

/**
 * Commits `treeDir` as one parentless commit and force-pushes it to the remote branch `pages-data`,
 * unless the remote branch already has exactly this tree. Returns what happened.
 */
export function publishTree(options: PublishOptions): 'pushed' | 'identical' {
    const { gitDir, treeDir, remoteUrl, message } = options;
    if (!fs.existsSync(path.join(gitDir, 'HEAD'))) {
        fs.mkdirSync(gitDir, { recursive: true });
        git(['init', '--bare', '--quiet', gitDir], process.env);
    }
    const indexFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'gw2-pages-index-')), 'index');
    const env: NodeJS.ProcessEnv = {
        ...process.env,
        ...options.env,
        GIT_DIR: gitDir,
        GIT_WORK_TREE: treeDir,
        GIT_INDEX_FILE: indexFile,
        GIT_AUTHOR_NAME: BOT_IDENTITY.name,
        GIT_AUTHOR_EMAIL: BOT_IDENTITY.email,
        GIT_COMMITTER_NAME: BOT_IDENTITY.name,
        GIT_COMMITTER_EMAIL: BOT_IDENTITY.email,
        GIT_TERMINAL_PROMPT: '0',
        LC_ALL: 'C', // the missing-branch check below matches git's English error text
    };
    try {
        git(['add', '-A'], env);
        const newTree = git(['write-tree'], env);
        let remoteTree: string | null = null;
        try {
            git(['fetch', '--quiet', remoteUrl, BRANCH], env);
            remoteTree = git(['rev-parse', 'FETCH_HEAD^{tree}'], env);
        } catch (err) {
            // A missing branch means "first publish"; anything else (network, auth, bad URL) must fail the run.
            if (!/couldn't find remote ref/i.test((err as Error).message)) throw err;
        }
        if (decideSync({ importRunning: false, newTree, remoteTree }) === 'skipIdentical') return 'identical';
        const commit = git(['commit-tree', newTree, '-m', message], env);
        git(['push', '--quiet', '--force', remoteUrl, `${commit}:refs/heads/${BRANCH}`], env);
        return 'pushed';
    } finally {
        fs.rmSync(path.dirname(indexFile), { recursive: true, force: true });
    }
}

/** Settings of a sync run, read from the environment by readSyncConfig. */
export interface SyncConfig {
    appUrl: string;
    remoteUrl: string;
    stateDir: string;
    deployKeyPath: string;
    workflowFile: string;
    times: number[];
    timeZone: string;
}

/** Reads and validates the environment. Throws a clear error, e.g. for a missing PAGES_REMOTE_URL. */
export function readSyncConfig(env: NodeJS.ProcessEnv = process.env): SyncConfig {
    // Variable with fallback; empty counts as unset (compose passes empty strings for unset .env values).
    const get = (name: string, fallback: string) => env[name]?.trim() || fallback;
    const remoteUrl = get('PAGES_REMOTE_URL', '');
    if (!remoteUrl) throw new Error('PAGES_REMOTE_URL is not set (SSH URL of the repository, see README)');
    const deployKeyPath = get('PAGES_DEPLOY_KEY_FILE', '/run/secrets/deploy_key');
    // ssh:// or scp-like user@host:path. Docker creates a directory for a missing bind-mount source, hence isFile().
    const usesSsh = remoteUrl.toLowerCase().startsWith('ssh://') || /^[^/:@\s]+@[^/:\s]+:/.test(remoteUrl);
    if (usesSsh && !(fs.statSync(deployKeyPath, { throwIfNoEntry: false })?.isFile() ?? false))
        throw new Error(
            `Deploy key not found or not a file at ${deployKeyPath}; set PAGES_DEPLOY_KEY in .env (the file must exist before the container starts)`,
        );
    return {
        appUrl: get('APP_URL', 'http://gw2-items:3000').replace(/\/+$/, ''),
        remoteUrl,
        stateDir: get('PAGES_STATE_DIR', '/state'),
        deployKeyPath,
        // In the image the file sits at /app/scripts; from source it is found relative to this file.
        workflowFile: get(
            'PAGES_WORKFLOW_FILE',
            path.resolve(import.meta.dirname, '../../../scripts/pages-data-pushed.yml'),
        ),
        times: parseSyncTimes(get('PAGES_SYNC_AT', '07:00,20:00')),
        timeZone: get('PAGES_SYNC_TZ', 'Europe/Berlin'),
    };
}

// Asks the app whether an import is running right now.
async function isImportRunning(appUrl: string): Promise<boolean> {
    const res = await fetch(`${appUrl}/api/updates/status`, { signal: AbortSignal.timeout(STATUS_TIMEOUT_MS) });
    if (!res.ok) throw new Error(`GET /api/updates/status returned ${res.status}`);
    return ((await res.json()) as ImportStatus).running;
}

/** One sync run: download the DB, build the export, publish it if it changed. Returns a log line. */
export async function runSync(config: SyncConfig): Promise<string> {
    if (await isImportRunning(config.appUrl)) return 'import running, skipped';
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gw2-pages-sync-'));
    try {
        const res = await fetch(`${config.appUrl}/api/export`, { signal: AbortSignal.timeout(EXPORT_TIMEOUT_MS) });
        if (!res.ok) throw new Error(`GET /api/export returned ${res.status}`);
        const dbFile = path.join(tmp, 'export.db');
        fs.writeFileSync(dbFile, Buffer.from(await res.arrayBuffer()));
        // An import that started meanwhile could have produced a mixed copy.
        if (await isImportRunning(config.appUrl)) return 'import started during download, skipped';

        const db = openForExport(dbFile);
        let update: { id: number; finished_at: string; build_id: number | null } | undefined;
        try {
            update = db
                .prepare("SELECT id, finished_at, build_id FROM updates WHERE status = 'done' ORDER BY id DESC LIMIT 1")
                .get() as typeof update;
            if (!update) return 'no completed update, nothing to publish';
            // exportedAt = finish time keeps the output identical for identical data.
            const data = buildStaticExport(db, new Date(update.finished_at));
            writeStaticExport(data, path.join(tmp, 'tree', 'site-data'));
        } finally {
            db.close();
        }
        const workflowDir = path.join(tmp, 'tree', '.github', 'workflows');
        fs.mkdirSync(workflowDir, { recursive: true });
        fs.copyFileSync(config.workflowFile, path.join(workflowDir, 'pages-data-pushed.yml'));

        const env: NodeJS.ProcessEnv = {};
        if (fs.existsSync(config.deployKeyPath)) {
            // ssh refuses loose key permissions, and bind mounts on Docker Desktop look world-readable: use a copy.
            const keyFile = path.join(tmp, 'key');
            fs.copyFileSync(config.deployKeyPath, keyFile);
            fs.chmodSync(keyFile, 0o600);
            const knownHosts = path.join(config.stateDir, 'known_hosts');
            // accept-new = trust on first use: the first host key is pinned in the volume, a changed one is rejected.
            env.GIT_SSH_COMMAND = `ssh -i "${keyFile}" -o IdentitiesOnly=yes -o UserKnownHostsFile="${knownHosts}" -o StrictHostKeyChecking=accept-new -o ConnectTimeout=20`;
        }
        const outcome = publishTree({
            gitDir: path.join(config.stateDir, 'repo.git'),
            treeDir: path.join(tmp, 'tree'),
            remoteUrl: config.remoteUrl,
            message: `Export update ${update.id} (build ${update.build_id ?? 'unknown'})`,
            env,
        });
        return outcome === 'pushed' ? `pushed ${BRANCH} (update ${update.id})` : 'content identical, nothing pushed';
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
}

// Logs with a timestamp; errors are logged, never thrown, so the loop keeps running.
async function runAndLog(config: SyncConfig): Promise<void> {
    try {
        console.log(`[${new Date().toISOString()}] pages-sync: ${await runSync(config)}`);
    } catch (err) {
        console.error(`[${new Date().toISOString()}] pages-sync failed: ${err instanceof Error ? err.message : err}`);
    }
}

// Deletes temp dirs of a killed earlier run; they may contain a copy of the deploy key.
function removeStaleTempDirs(): void {
    for (const name of fs.readdirSync(os.tmpdir()))
        if (name.startsWith('gw2-pages-sync-') || name.startsWith('gw2-pages-index-'))
            fs.rmSync(path.join(os.tmpdir(), name), { recursive: true, force: true });
}

// Entry point: `once` = single run with exit code, otherwise run now and then at every scheduled time.
async function main(): Promise<void> {
    let config: SyncConfig;
    try {
        config = readSyncConfig();
    } catch (err) {
        console.error(`pages-sync: ${err instanceof Error ? err.message : err}`);
        process.exit(1);
    }
    if (process.argv[2] === 'once') {
        try {
            console.log(await runSync(config));
        } catch (err) {
            console.error(`pages-sync failed: ${err instanceof Error ? err.message : err}`);
            process.exit(1);
        }
        return;
    }
    removeStaleTempDirs();
    let timer: NodeJS.Timeout | undefined;
    // Container stop: leave immediately (compose also runs an init process so the signal arrives).
    for (const signal of ['SIGTERM', 'SIGINT'] as const)
        process.on(signal, () => {
            clearTimeout(timer);
            process.exit(0);
        });
    const scheduleNext = () => {
        const next = nextSyncAt(new Date(), config.times, config.timeZone);
        console.log(
            `pages-sync: next run at ${next.toISOString()} (${config.timeZone}, ${config.times.length}x daily)`,
        );
        // setTimeout chain (like BuildWatcher): the next slot is computed after each run.
        timer = setTimeout(() => void runAndLog(config).then(scheduleNext), next.getTime() - Date.now());
    };
    await runAndLog(config);
    scheduleNext();
}

// Only run when started directly (not when imported in tests).
if (process.argv[1] && import.meta.filename === process.argv[1]) void main();
