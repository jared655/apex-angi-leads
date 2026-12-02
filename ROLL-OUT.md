# Roll out the multi-employee desk

Nothing in this branch has been deployed. Do this off calls. An API restart is about 30 seconds. Update one Windows PC at a time.

Snapshot `/data/apex.sqlite` before the first production boot of this build. The migration only adds columns and tables.

## Flags (all default so Jared's current day does not change)

| Flag | Default | What flipping it does |
|---|---|---|
| `ADMIN_GUARDS` | on | Follow-up run, import, sync, automation, and dialer migrate require an admin. Jared and Reuben are admins. |
| `REDACT_UNCLAIMED` | on | Reps see name and state only on New Leads. Admins still see the phone. |
| `SCOPE_LEADS_TO_OWNER` | on | A rep cannot open another rep's lead. |
| `ADMIN_SEE_ALL` | off | Admins keep today's visibility on `GET /leads/:id`. The admin desk has its own full list. |
| `LOGIN_RATE_LIMIT` | on | 8 failures per 15 minutes per IP. |
| `MULTIUSER_ONBOARDING` | **off** | Shared invite signup. |
| `ONBOARDING_REQUIRES_APPROVAL` | off | When on, new accounts stay pending until an admin approves them. |
| `PER_USER_ROUTINES` | **off** | `log` keeps sending today's 9 AM texts and adds a per-owner plan. `live` sends each text from the lead owner's Quo line, in that rep's first name, and skips owners with no line. |
| `SERVER_CALLS_TODAY` | **off** | `1` runs the 8:30 AM America/Denver move on the API. The Windows task can stay until this has been watched. |
| `QUO_FROM_USE_PHONE_NUMBER_ID` | off | Send `from` as the `PN…` id. Off keeps today's E.164 send. |
| `SEED_DEMO_ACCOUNT` | off | With `DEMO_ACCOUNT_PASSWORD` (8+ characters), creates `demo.rep@apexdrafting.local` and one sample lead. |

Production refuses to boot when `NODE_ENV=production` and `JWT_SECRET` is missing or still the dev string. Confirm the Fly secret exists by name only. Do not print it.

Jared (`PNzFMgKCa1`, +14359903556) and Reuben (`PNpXKXvnDX`, +12134147319) are backfilled as admins the first time this build opens the database. Later edits to their rows are kept.

## 1. Staging Fly app

```bash
cd api
fly apps create apex-angi-leads-api-staging
fly volumes create angi_data_staging --region dfw --size 1 -a apex-angi-leads-api-staging
# copy secrets from production by name. Do not paste them into the shell history if you can use fly secrets import.
fly secrets set JWT_SECRET=... QUO_API_KEY=... -a apex-angi-leads-api-staging
fly deploy -c fly.staging.toml -a apex-angi-leads-api-staging
```

Staging env in `api/fly.staging.toml` turns onboarding on and sets `PER_USER_ROUTINES=log`. It does not send the new per-owner texts.

Check `GET /api/health` for `flags`. Log in as Jared. Open `/admin`, `/privacy`, and `/account/delete`.

Run `POST /api/followups/run?dryRun=true` as Jared and read `perUserPlan` once the mode is `log`. Compare sender and name for Jared's leads and Reuben's leads before anyone sets `live`.

## 2. Production API

```bash
cd api
fly deploy -a apex-angi-leads-api
```

`api/fly.toml` keeps onboarding off and routines off. After the boot:

1. `GET /api/health` returns `ok: true` and the flags above.
2. Jared's dialer still logs in with `APEX_APP_JARED_EMAIL` and the buckets match the morning before.
3. Change the invite code in `/admin` before setting `MULTIUSER_ONBOARDING=1`. The seeded code is `apex123` until then, stored as a hash.

Turn routines on one at a time, off calls:

```bash
fly secrets set PER_USER_ROUTINES=log -a apex-angi-leads-api
# watch two or three mornings, then:
fly secrets set PER_USER_ROUTINES=live -a apex-angi-leads-api
fly secrets set SERVER_CALLS_TODAY=1 -a apex-angi-leads-api
```

`live` is the fix for the 9 AM job ignoring the lead owner. Until then the job still sends the way it does today. An owner with no Quo line is not texted and is logged. There is no fallback to Jared's line.

Rollback: `fly releases -a apex-angi-leads-api` and `fly deploy --image <previous>`.

## 3. Windows dialers (`C:\Users\jared\ApexDialer`)

On each PC, copy the folder aside first (`apex-dialer-backup-YYYYMMDD`). Then copy this `dialer\` tree over the install, keep the existing `.env`, and restart.

Jared's PCs: leave `EMPLOYEE_LOGIN` unset. `APEX_APP_JARED_EMAIL` / `APEX_APP_JARED_PASSWORD` keep working. Do not remove the Quo key from those two PCs until you want them on the proxy.

Employee PC:

- Do not copy `QUO_API_KEY`, Notion, or Jared's password into `.env`.
- Set `EMPLOYEE_LOGIN=1`, `QUO_PROXY=1`, `USE_SERVER_OUTCOMES=1`.
- `APEX_API_BASE` points at the API.
- First launch shows name, Quo number, and invite code, then a password.
- Quo desktop is signed in as that employee, and `tel:` opens Quo.

The 8:30 scheduled task can stay until `SERVER_CALLS_TODAY` has run a few mornings. The move is idempotent per user per day.

`HANGUP_ON_VOICEMAIL` stays `0` unless someone has checked the Quo hang-up shortcut on that PC.

## 4. Employee app (do not submit)

```bash
cd mobile
npx tsc --noEmit
# builds only, when Jared asks. Do not eas submit.
npx eas build --platform ios --profile closed
npx eas build --platform android --profile closed
```

- Bundle id stays `com.apexdrafting.leads`.
- `eas.json` profile `closed` builds a store binary. Android submit track in the file is `alpha` (Play closed testing) and `releaseStatus` is `draft`.
- Privacy policy: `https://apex-angi-leads-api.fly.dev/privacy`
- Account deletion: in Settings, and `https://apex-angi-leads-api.fly.dev/account/delete`
- iOS encryption flag is set (HTTPS only).
- Distribution target is Apple unlisted (request the unlisted form at submit time) and Google Play closed testing. TestFlight builds expire after 90 days.

Demo account for review, only on the build you hand the stores:

```bash
fly secrets set SEED_DEMO_ACCOUNT=1 DEMO_ACCOUNT_PASSWORD='(choose one, 8+ characters)' -a apex-angi-leads-api
```

Give that password to App Review. Turn the flag off after the review account exists. The demo line is not a real Quo number, so routines will not text from it.

## 5. Tests before any deploy

```bash
cd api && npm test
cd dialer && REMOTE_STATE=0 python -m pytest -q tests
cd mobile && npx tsc --noEmit
```

API tests mock Quo. Do not point them at the live workspace.

## Still manual

- Apple Developer organization ($99/year) needs a legal entity and a D-U-N-S number, or enroll as an individual.
- Google Play organization ($25) also wants a D-U-N-S for an org account. A personal account created after Nov 13, 2023 needs a closed test with 12 testers for 14 days before production. Closed testing itself does not need that wait.
- Each new rep needs a Quo seat and a number that is on the workspace A2P registration before API texts to US numbers will deliver. The app cannot buy the seat.
- Ash does not have a seeded login. She joins with the invite code, then an admin sets her role to admin.
- Notion Sales Rep for a new rep needs `users.notion_user_id` or an entry in `NOTION_SALES_REP_MAP`. Without it, the claim still succeeds and the Notion person field is skipped.
