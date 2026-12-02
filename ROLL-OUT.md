# Roll out the multi-employee desk

Nothing in this branch has been deployed. Jared will run the deploy. No calls are in progress, so the new behavior turns on in the same deploy. An API restart is about 30 seconds. Update both Windows PCs after the API is up.

Snapshot `/data/apex.sqlite` before the first production boot of this build. The migration only adds columns and tables.

## Flags in `api/fly.toml` (this is what `fly deploy` turns on)

| Flag | Default | What flipping it does |
|---|---|---|
| `ADMIN_GUARDS` | on | Follow-up run, import, sync, automation, and dialer migrate require an admin. Jared and Reuben are admins. |
| `REDACT_UNCLAIMED` | on | Reps see name and state only on New Leads. Admins still see the phone. |
| `SCOPE_LEADS_TO_OWNER` | on | A rep cannot open another rep's lead. |
| `ADMIN_SEE_ALL` | **on** | Admins see every lead's contact details. |
| `LOGIN_RATE_LIMIT` | on | 8 failures per 15 minutes per IP. |
| `MULTIUSER_ONBOARDING` | **on** | Shared invite signup. Change `apex123` in `/admin` after the boot if you want a different code. |
| `ONBOARDING_REQUIRES_APPROVAL` | off | New accounts can sign in after they set a password. |
| `PER_USER_ROUTINES` | **live** | 9 AM texts go from the lead owner's Quo line, in that rep's first name. Owners with no line are skipped. No fallback to Jared. |
| `SERVER_CALLS_TODAY` | **on** | 8:30 AM America/Denver move runs on the API for every owner. |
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

Check `GET /api/health` for `flags`. Open `/admin` with the `ADMIN_PASSWORD` Fly secret (password only; this is not the employee phone or `/dialer` login). Open `/privacy` and `/account/delete`.

Run `POST /api/followups/run?dryRun=true` as Jared and read `perUserPlan` once the mode is `log`. Compare sender and name for Jared's leads and Reuben's leads before anyone sets `live`.

## 2. Production API

From `api/` (not the repo root; the root `fly.toml` builds the legacy `server/`):

```bash
cd api
fly deploy -a apex-angi-leads-api
```

`api/fly.toml` turns onboarding, per-owner texts, the 8:30 Calls for Today job, and admin-see-all on in that deploy. Do not set `QUO_MOCK`. Confirm `JWT_SECRET` and `QUO_API_KEY` are already Fly secrets (by name only).

After the boot, `GET /api/health` should show `perUserRoutines: "live"`, `onboarding: true`, `serverCallsToday: true`, `adminSeesAll: true`.

Set the iPhone link when the TestFlight join URL exists. Android URL after the APK build:

```bash
fly secrets set TESTFLIGHT_URL='https://testflight.apple.com/join/...' -a apex-angi-leads-api
```

Or paste both URLs in `/admin` under Build links. `PUBLIC_APP_URL` is already `https://apex-angi-leads-api.fly.dev` in `fly.toml`, so Android texts use that host.

Rollback to the release that is live today:

```bash
fly deploy -a apex-angi-leads-api --image registry.fly.io/apex-angi-leads-api:deployment-01M8W1X5017Y184Y8DSEQTJYWN
```

## 3. Both Windows dialers (`C:\Users\jared\ApexDialer`)

Do this on both PCs after the API is up. The current dialer does not need to be kept on the old rules.

1. Copy the folder aside (`apex-dialer-backup-YYYYMMDD`).
2. Copy this repo's `dialer\` tree over the install. Keep the existing `.env` (Jared's Apex email and the Quo key stay on these two PCs).
3. Add `USE_SERVER_OUTCOMES=1` to `.env` on both PCs. After-call buttons then use the API rules (first-contact text, follow-up misses, 5-miss Lost).
4. Leave `EMPLOYEE_LOGIN` unset while `APEX_APP_JARED_EMAIL` is set, so these two PCs still sign in as Jared. Leave `QUO_PROXY` unset so answer detection keeps using the local Quo key.
5. Restart the dialer on that PC, then do the other PC.

Employee PCs that are not these two: no Quo key, `EMPLOYEE_LOGIN=1`, `QUO_PROXY=1`, `USE_SERVER_OUTCOMES=1`.

The 8:30 Windows task can stay as a second pass. The server job and the task share one move-per-day marker, and the move is idempotent.

`HANGUP_ON_VOICEMAIL` stays `0` unless someone has checked the Quo hang-up shortcut on that PC.

## 4. Employee app (do not submit)

There is no App Store listing and no Play Store listing. Admins text a private link from `/admin`. The same accounts can open the web dialer at `https://apex-angi-leads-api.fly.dev/dialer` (served by this API; no extra deploy). The Windows dialer is unchanged.

### What the repo already uses (do not change it)

Checked `mobile/app.json`, `mobile/eas.json`, and git history (commits `04c523d`, `5ab2f1d`, `ef447f3`, and `mobile/INSTALL.md` from `ef447f3`):

| Piece | Value |
|---|---|
| App name | APEX Drafting |
| Expo slug | `apex-drafting` |
| iOS bundle id | `com.apexdrafting.leads` (set in the first commit, never changed) |
| Android package | `com.apexdrafting.leads` |
| URL scheme | `apexdrafting` |
| EAS project id | **Not in git.** A placeholder `replace-after-eas-init` was added and then removed. `ef447f3` says the first real `eas init` / `eas build` writes the id. Do not invent a UUID and do not create a second Expo project. |
| How iOS was documented | `preview` is `distribution: internal` (ad hoc install link for devices on the Apple team). `production` is the store/TestFlight profile, then `eas submit`. The repo does not record which of those two is the build already on Reuben's phone. |
| How Android was documented | `preview` builds an APK (`buildType: apk`) and EAS prints an install link. Unknown sources on Samsung. |

Reuben's iPhone already has this app from Jared's Apple Developer account. A new build updates that install only if the bundle id stays `com.apexdrafting.leads` and the Apple team stays the same. TestFlight is the path from here: same app record, new build. If the phone copy was the internal/ad hoc `preview` build, installing the TestFlight build of this same bundle id replaces it. Do not change the bundle id, slug, or Apple team.

Jared already has the Apple Developer account. No D-U-N-S and no new organization enrollment. `eas submit` to TestFlight asks for his Apple sign-in once, at publish time. Do not submit now.

```bash
cd mobile
npx tsc --noEmit
# when Jared asks. Do not eas submit in this step.
npx eas-cli build -p ios --profile production
npx eas-cli build -p android --profile preview
```

After the iOS build exists and Jared is ready:

```bash
npx eas-cli submit -p ios --profile testflight
```

That is the only submit. It needs his Apple sign-in. It does not create a public App Store listing.

Android: when the preview APK build finishes, put its URL and version in `/admin` (or `ANDROID_APK_URL` and `ANDROID_APK_VERSION`). The invite text for Android points at `/download/android?t=<expiring token>` with the Samsung unknown-sources steps. iPhone texts use `TESTFLIGHT_URL`.

```bash
fly secrets set TESTFLIGHT_URL='https://testflight.apple.com/join/...' PUBLIC_APP_URL='https://apex-angi-leads-api.fly.dev' -a apex-angi-leads-api
```

Privacy policy: `https://apex-angi-leads-api.fly.dev/privacy`. Account deletion is in Settings and at `/account/delete`. iOS encryption flag is set (HTTPS only). TestFlight builds expire after 90 days; upload the next one the same way.

`EXPO_PUBLIC_API_URL` is baked into the EAS profiles as `https://apex-angi-leads-api.fly.dev`, same as the September builds.

## 5. Tests before any deploy

```bash
cd api && npm test
cd dialer && REMOTE_STATE=0 python -m pytest -q tests
cd mobile && npx tsc --noEmit
```

API tests mock Quo. Do not point them at the live workspace.

## Still manual

- Jared's existing Apple Developer account is enough for TestFlight. No D-U-N-S and no new enrollment. The one-time Apple sign-in happens when he runs `eas submit`, not before.
- There is no Play Store track. Android installs are the private APK page.
- Each new rep needs a Quo seat and a number that is on the workspace A2P registration before API texts to US numbers will deliver. The app cannot buy the seat. App-invite texts go out from the admin's own Quo line.
- Ash does not have a seeded login. She joins with the invite code, then an admin sets her role to admin.
- Notion Sales Rep for a new rep needs `users.notion_user_id` or an entry in `NOTION_SALES_REP_MAP`. Without it, the claim still succeeds and the Notion person field is skipped.
