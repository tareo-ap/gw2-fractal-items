# GW2 Fractal Items

A small web app that loads all Guild Wars 2 items from the official API and shows
which gizmos and consumables might be usable in Fractals of the Mist
(criterion: `game_types` contains `Dungeon`).

Public read-only version: https://tareo-ap.github.io/gw2-fractal-items/

## Structure

| Folder       | Contents                                                                                                           |
| ------------ | ------------------------------------------------------------------------------------------------------------------ |
| `server/`    | Node.js backend with [Hono](https://hono.dev), SQLite via the built-in `node:sqlite`                               |
| `web/`       | React + Vite + TypeScript                                                                                          |
| `shared/`    | Types and shared rules (filters, input validation, CSV format, logic of the static version) used by server and web |
| `scripts/`   | Build of the static version (`build:pages`, `preview:pages`)                                                       |
| `site-data/` | Export for GitHub Pages (JSON, gitignored; created by `npm run export:static`, published on branch `pages-data`)   |

In production it is a single process: the server serves the API under `/api/*` and the built frontend.
During development Vite (port 5173) and the server (port 3000) run separately; Vite proxies `/api` to the server.

## Development

Requires Node.js 24 or newer.

```bash
npm install
npm run dev        # server and web together, then open http://localhost:5173
npm run typecheck
npm test           # backend tests (against a local fake of the GW2 API)
npm run build
```

Server and web can also be started separately: `npm run dev:server` and `npm run dev:web` in two terminals.
On startup the server logs its port and database path. If the port is taken, it says so and exits.

Data is loaded with the "Update" button: the first run fetches all items from the GW2 API
(several hundred requests, throttled to 5 per second), later runs compare against the cache.

Safety check: if the ID list from `/v2/items` looks incomplete (more than 5 % of the known, non-removed items are missing), the update fails before anything is written, so that a truncated API response does not mark items as removed. The first import (empty database) is not checked. If a real patch ever removes more than 5 %, the limit `MAX_MISSING_SHARE` in `server/src/importer/importer.ts` has to be raised.

The interface is available in English (default) and German; the "EN | DE" switch is at the top right and the browser remembers the choice.
In German, item names and descriptions are shown in German too (falling back to English), and search finds German and English terms.
Each update therefore also loads the German texts and takes about twice as long (roughly 14 instead of 7 minutes).
If only the German part fails, the update stays valid and the next run fetches the texts again.

The currently filtered list (all results, including candidates and test results) can be downloaded via the "CSV" and "JSON" links next to the result count. The CSV targets Excel with German settings (semicolon, UTF-8 with BOM).

During development the database is stored in `data/gw2-items.db` (excluded via `.gitignore`).

### Filters and views

Views (tabs): Gizmos, Consumables, Tonics (across both item types), All. Filter defaults:

| Filter                                 | Default | Effect                                                                                                                                                                |
| -------------------------------------- | ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Candidate (`candidate`)                | yes     | Only items whose `game_types` contain `Dungeon`                                                                                                                       |
| Hide placeholders                      | on      | Hides items without a name or icon and names like `((906936))` or `[[913817]]`                                                                                        |
| Hide Food, Utility, ... (`hideCommon`) | on      | Hides consumables of the subtypes Food, Utility, Unlock, Transmutation, Currency, plus Mastery Points, Emote Tomes and currency packs. Not applied in the Tonics view |
| Hide auto-consumed                     | on      | Hides items whose English description says they are consumed automatically when acquired (text based, the API has no flag for it)                                     |
| Hide guild hall & homestead            | on      | Hides items with `details.guild_upgrade_id` and Consumables/Gizmos whose English name or description mentions "homestead"                                             |
| Item type (chips)                      | both    | Tonics view only: Gizmo and/or Consumable                                                                                                                             |
| Subtype (chips)                        | all     | Consumables view only; subtypes already hidden by "Hide Food, Utility, ..." are greyed out                                                                            |

Rarity, game type, test status ("Retest" = tested before the game types changed), removed items and sorting can be set as well. In the table layout a description column is shown (three lines, full text as tooltip). It can be switched off in the settings menu; the choice is stored in the browser.

Existing databases are migrated automatically on startup (e.g. the guild hall filter back-fills `guild_upgrade_id` from the stored data), so no re-import is needed.

## Docker

```bash
docker compose up -d --build
```

The app then runs on http://localhost:3000. The database lives in the volume `gw2-items-data` under `/data`.
The compose file sets `UPDATE_CHECK: 'on'` (automatic check for a new game build, see Configuration).
The optional second service `pages-sync` is only started with `--profile pages-sync` (see "Automatic Pages sync").

## GitHub Pages

Besides the Docker version there is a static, read-only version built from the same code
(list, search, filters, details, changes, comparison, CSV/JSON export; no update button, no test status editing,
no database export, no deleting of states). It loads JSON files instead of calling `/api` and never calls the GW2 API.
Address: https://tareo-ap.github.io/gw2-fractal-items/

Workflow after a game patch:

1. Update locally ("Update" button) and maintain the test status.
2. `npm run export:static` writes the data to `site-data/` (the folder is emptied first). Another database file can be passed: `npm run export:static -- path/to/file.db`. The database is opened read-only, so the server may keep running. The script prints the file count and total size (target: below about 15 MB uncompressed).
3. Publish `site-data/` to the orphan branch `pages-data` (see below). `site-data/` is not tracked on `main`.
4. A push to `pages-data` triggers the small workflow `.github/workflows/pages-data-pushed.yml`, which dispatches `.github/workflows/pages.yml` on `main`. `pages.yml` checks out `pages-data` into `site-data/`, builds with `npm run build:pages` and publishes the site. It also runs on every push to `main` and manually via "Run workflow".

One-time setup on GitHub: Settings → Pages → Source "GitHub Actions".

Published are all non-removed Fractal candidates of type Gizmo or Consumable, plus all items that appear in a change from the second completed update onwards (so that e.g. "Dungeon removed" stays visible). Changes of the first update (full import) are not included.

### The `pages-data` branch

`pages-data` is an orphan branch with a single commit that is replaced by force-push, so the history of `main` does not grow with the data (about 10 MB). It contains `site-data/**` and `.github/workflows/pages-data-pushed.yml`; the source of that workflow file is `scripts/pages-data-pushed.yml` on `main`.

Get the data locally for `npm run build:pages`:

```bash
git fetch origin pages-data && git archive FETCH_HEAD site-data | tar -x
```

or create it from your own database with `npm run export:static`.

Manual update of `pages-data` (fallback if the automatic sync below is not used), after `npm run export:static`:

```bash
git worktree add --orphan -b pages-data-tmp ../pages-data-wt
cp -r site-data ../pages-data-wt/
mkdir -p ../pages-data-wt/.github/workflows
cp scripts/pages-data-pushed.yml ../pages-data-wt/.github/workflows/pages-data-pushed.yml
cd ../pages-data-wt
git add -A
git -c user.name=gw2-items-bot -c user.email=gw2-items-bot@localhost commit -m "Update site data"
git push --force origin HEAD:pages-data
cd -
git worktree remove --force ../pages-data-wt
git branch -D pages-data-tmp
```

The token that the push mirror to GitHub uses needs permission for workflow files, because the branch contains `.github/workflows/`: fine-grained token with Contents (read/write) and Workflows (read/write); classic token with `repo` and `workflow`.

Local preview of the Pages version:

```bash
npm run build:pages     # needs site-data/; builds with VITE_DATA_MODE=static into web/dist
npm run preview:pages   # vite preview, the address (with base path) is printed
```

The base path is `/gw2-fractal-items/` and can be changed with the environment variable `VITE_BASE` (e.g. `VITE_BASE=/ npm run build:pages` on Linux/macOS). `404.html` is a copy of `index.html` so that reloads and deep links such as `/gw2-fractal-items/items/123` work. `npm run build:pages` overwrites `web/dist`; the Docker image still uses `npm run build`.

### Automatic Pages sync (optional)

The optional container `pages-sync` publishes `pages-data` without manual steps. It runs once at container start and then at every time in `PAGES_SYNC_AT` (default 07:00 and 20:00, `Europe/Berlin`). Each run:

1. Skips if an import is running in the app (checked before and after the download).
2. Downloads `/api/export` from the app and builds the static export from it.
3. Pushes one parentless commit as `gw2-items-bot` to `pages-data`, only if the content differs from the remote branch. Changes to the test status are therefore published as well, not only new game builds.

Errors are logged and the next scheduled run continues. Setup on the Docker host, in the folder with `docker-compose.yml`:

1. Create a deploy key. Never commit it: `.gitignore` covers `.env`, but not `pages-deploy-key*`.

    ```bash
    ssh-keygen -t ed25519 -f pages-deploy-key -N '' -C gw2-items-pages-sync
    ```

2. In Forgejo add `pages-deploy-key.pub`: repository → Settings → Deploy keys → Add, with write access enabled.
3. The file `pages-deploy-key` must exist before the container starts. Otherwise Docker creates a directory at that path and the container exits with an error.
4. Create `.env` next to `docker-compose.yml`:

    ```
    PAGES_REMOTE_URL=ssh://git@<forgejo-host>/<owner>/gw2-fractal-items.git
    ```

    | Variable           | Default                 | Meaning                                                             |
    | ------------------ | ----------------------- | ------------------------------------------------------------------- |
    | `PAGES_REMOTE_URL` | none (required)         | SSH URL of the Forgejo repository (`ssh://...` or `user@host:path`) |
    | `PAGES_DEPLOY_KEY` | `./pages-deploy-key`    | Path of the private key on the host                                 |
    | `PAGES_SYNC_AT`    | `07:00,20:00`           | Comma-separated daily times (`HH:MM`)                               |
    | `PAGES_SYNC_TZ`    | `Europe/Berlin`         | Time zone for `PAGES_SYNC_AT`                                       |
    | `APP_URL`          | `http://gw2-items:3000` | Address of the app from inside the compose network                  |

5. Start it:

    ```bash
    docker compose --profile pages-sync up -d --build
    ```

    A plain `docker compose up -d` only starts `gw2-items`; it does not start `pages-sync`. Whether it leaves an already running `pages-sync` container untouched was not verified here.

On the first connection the SSH host key of Forgejo is pinned in the volume `pages-sync-state` (`known_hosts`, `accept-new`). A changed host key is rejected. If it changed legitimately, remove the pinned key and restart:

```bash
docker compose --profile pages-sync run --rm --entrypoint rm pages-sync /state/known_hosts
docker compose --profile pages-sync restart pages-sync
```

Operation:

- Logs: `docker compose logs -f pages-sync`
- One manual run (exit code 0/1): `docker compose run --rm pages-sync once`. Do not run it at the same time as a scheduled run; both use the volume `pages-sync-state`.
- After code changes: `git pull`, then `docker compose --profile pages-sync up -d --build`. Not while an import is running.
- Stop: `docker compose --profile pages-sync stop pages-sync`. Disable permanently: `docker compose --profile pages-sync rm -sf pages-sync` and use `docker compose up -d` without the profile.

The deploy key can push to every branch of the repository. Protect `main` in Forgejo if that matters.

## Backup and moving

- Backup: click "Export" in the app header (or open `/api/export`). This downloads a consistent copy of the database as `gw2-items-YYYY-MM-DD.db`, even while an update is running.
- Restore: stop the server, then run `npm run db:import -- file.db`. The previous database is kept next to it as `gw2-items.db.bak-<timestamp>`. The script aborts if the server is still running.
- Docker: do not use `docker cp`. It creates the file as root, so the app (user `node`, UID 1000) can only read it, and leftover `gw2-items.db-wal`/`-shm` files from the old database can corrupt the new one. Instead stop the container, copy the file with a helper container (the old files are moved to `/data/old/`), then start it again. The volume name is usually `<project folder>_gw2-items-data`; check it with `docker volume ls`.

    ```bash
    docker compose stop
    docker run --rm -v gw2-fractal-items_gw2-items-data:/data -v "$PWD/file.db":/import.db:ro alpine \
      sh -c 'cd /data && mkdir -p old && mv gw2-items.db* old/ 2>/dev/null; cp /import.db gw2-items.db && chown -R 1000:1000 /data'
    docker compose start
    ```

## Configuration

| Variable                           | Default                                            | Meaning                                                                                                                                                                                           |
| ---------------------------------- | -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PORT`                             | `3000`                                             | HTTP port                                                                                                                                                                                         |
| `DB_PATH`                          | `data/gw2-items.db` (Docker: `/data/gw2-items.db`) | SQLite file                                                                                                                                                                                       |
| `WEB_DIST`                         | empty (Docker: `/app/web/dist`)                    | Built frontend; empty = the server only serves the API                                                                                                                                            |
| `GW2_API_BASE`                     | `https://api.guildwars2.com`                       | Base URL of the GW2 API                                                                                                                                                                           |
| `UPDATE_CHECK`                     | `off` (Docker image: `on`)                         | Automatic check for a new game build. A new build ID starts an update; never before the first completed update (initial full import). Invalid values of the following variables disable the check |
| `UPDATE_CHECK_TZ`                  | `Europe/Berlin`                                    | Time zone for all schedule times (IANA name, daylight saving time is handled)                                                                                                                     |
| `UPDATE_CHECK_DAILY_AT`            | `06:00`                                            | Daily check (HH:MM)                                                                                                                                                                               |
| `UPDATE_CHECK_PATCH_WINDOW`        | `Tue 17:00-19:00`                                  | Patch window (weekday `Mon`…`Sun`, from-to); new patches usually arrive on Tuesday evenings. `off` = no window                                                                                    |
| `UPDATE_CHECK_PATCH_EVERY_MINUTES` | `30`                                               | Interval of checks within the patch window (17:00, 17:30, … 19:00). The server does not check right after startup but at the next scheduled time                                                  |

## Legal

Guild Wars 2 © ArenaNet, LLC. Item data and icons come from the official GW2 API. This project is not affiliated with ArenaNet.
