# Deploy shared dialer state (home + office)

Build and test only until Jared says he is off calls. Do not run `fly deploy` or copy files to either PC before that.

## What ships

1. **Apex app (Fly, `apex-angi-leads-api`)** — new `/api/dialer/*` endpoints and sqlite tables on the existing `/data/apex.sqlite` volume (`dialer_attempts`, `dialer_followup_no_answers`, `dialer_calls_today_members`, `dialer_outcomes`, `dialer_locks`). Additive schema; existing lead tables are unchanged.
2. **Dialer on both PCs** — code under `/workspace/apex-dialer` (auto-refresh, remote state client, local sqlite backup). Office sqlite is migrated once with `scripts/migrate_office_dialer_state.py --apply`.

Source for the API changes is `/workspace/angi-flow/server` (current working tree, including prior uncommitted lead-desk work). GitHub `jared655/apex-angi-leads` default branch is older than the live app; deploy from this working tree, not a stale clone of main.

## Backup before deploy (capture rollback target)

From a machine with `flyctl` logged in (this box did not have a Fly token when these changes were built):

```bash
fly auth whoami
fly status --app apex-angi-leads-api
fly releases --app apex-angi-leads-api
fly image show --app apex-angi-leads-api
fly machines list --app apex-angi-leads-api
```

Save the current **release version** and **image ref** (registry.fly.io/apex-angi-leads-api:deployment-…). Live health at build time (29 Nov 2026, ~11:30 AM MT): `GET https://apex-angi-leads-api.fly.dev/api/health` returned `ok: true`, `service: apex-drafting-api`, `revision: 4272`. That is a data-sync revision, not a Fly release number.

Optional volume snapshot:

```bash
fly volume list --app apex-angi-leads-api
fly volume snapshots create <volume-id> --app apex-angi-leads-api
```

## Deploy API (only when off calls)

```bash
cd /workspace/angi-flow   # or the synced copy of this tree
fly deploy --ha=false --app apex-angi-leads-api
```

`--ha=false` keeps a single Machine (sqlite volume). Confirm `fly scale count` stays at 1.

Health after deploy should include `"dialerState": true`:

```bash
curl -sS https://apex-angi-leads-api.fly.dev/api/health
```

Estimated downtime: about 20–40 seconds while the new Machine boots (health check grace 20s). Angi poller restarts with the process. Lead data on the volume is not rebuilt. No expected data loss if deploy fails mid-way: new tables are created with `CREATE TABLE IF NOT EXISTS` on boot.

## Rollback API

```bash
fly releases --app apex-angi-leads-api
fly deploy --image <previous-image-ref> --ha=false --app apex-angi-leads-api
# or, if supported for this app:
# fly releases rollback <previous-version> --app apex-angi-leads-api
```

New dialer tables can remain after rollback; the previous image simply ignores them. Do not drop them unless you intend to lose shared counters.

## Install dialer on both PCs (only when off calls)

Copy the updated `/workspace/apex-dialer` app files over each `%USERPROFILE%\ApexDialer` (do not replace `.env` or wipe `data\dialer.sqlite`). Restart the hidden uvicorn server, then open the shortcut.

Office first, then migrate, then home:

```text
# On a signed-in environment that can reach the API as Jared:
python scripts/migrate_office_dialer_state.py C:\Users\jared\ApexDialer\data\dialer.sqlite
# review counts only; then:
python scripts/migrate_office_dialer_state.py C:\Users\jared\ApexDialer\data\dialer.sqlite --apply
```

Home’s sqlite starts empty and will pull the shared state from the API on first refresh.

## Risks

- Deploying while Jared is on calls can interrupt the phone app and both dialers (API blip).
- Two PCs running Start Dialer at once can still race inside the lock TTL window (default 120s); use one Start Dialer at a time.
- If the API is unreachable, each PC falls back to its local sqlite (they can drift until it is back).
- Fly CLI was not authenticated on the build box, so the current production image ref must be captured at deploy time before `fly deploy`.
