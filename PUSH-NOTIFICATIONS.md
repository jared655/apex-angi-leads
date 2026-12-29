# Lead push notifications

When a new live lead lands on the Apex desk, every signed-in Apex phone gets a high-priority push with the default notification sound.

## What fires a ding

- Live Angi poll, Angi CRM webhook, and demo inject
- Meta / Thumbtack / Website / manual leads once they are stored on the desk (`source` is labeled in the title)
- Website-form leads processed in `WEBSITE_LEADS_MODE=live`
- CSV / JSON bulk uploads send **one** summary (`15 new uploaded leads added`) instead of one ding per row

Seeded sample leads and automated tests do not notify.

Push send is background work. A slow or unreachable Expo Push service never blocks lead ingest.

## Phone rollout

Remote push needs a development or production EAS build. Expo Go cannot register Android remote push.

1. Deploy the API (`cd api && fly deploy -a apex-angi-leads-api`). The boot migration adds a `push_tokens` table and copies any existing `users.expo_push_token` values.
2. Confirm Expo credentials:
   - iOS: APNs key in the Expo project
   - Android: FCM / `google-services.json` uploaded with `eas credentials` (this repo does not commit that file)
3. Rebuild and redistribute the apps:

```bash
cd mobile
eas build --platform android --profile preview
eas build --platform ios --profile preview
# or production / TestFlight profiles
```

4. Each person installs the new build, signs in, and allows notifications.
5. Optional: set Fly secret `EXPO_ACCESS_TOKEN` if the Expo project requires an access token to send pushes.

Tapping a lead notification opens that lead. A bulk-upload summary opens the New Leads desk.

## API

Authenticated:

- `POST /api/auth/push-token` `{ token, platform? }`
- `POST /api/auth/push-token/unregister` `{ token? }`
- `POST /api/push/register` and `POST /api/push/unregister` aliases

The API stores one row per device, sends through `https://exp.host/--/api/v2/push/send`, and deletes tokens Expo reports as `DeviceNotRegistered`.
