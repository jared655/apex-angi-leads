# Apex Power Dialer

A local Windows app for Jared. It works through the Quo desktop app: this program never places a call itself — it opens a `tel:` link so Quo dials from (435) 990-3556. When a customer answers, a client-info card pops up and a Windows notification appears.

There is no login screen. The app only accepts connections from this computer (`127.0.0.1`).

## How to use it

1. Double-click the **Apex Dialer** desktop shortcut (or the Start menu entry). It starts the server if needed and opens the page in Google Chrome at `http://127.0.0.1:8787`.
2. Set the Quo desktop app as the default for `tel:` links if you have not already: Windows Settings → Apps → Default apps, then search for `tel`.
3. Allow notifications when Chrome asks, so a client card and a Windows notification appear if they pick up.

### Lists

The page shows five lists from the Apex phone app (same data, Jared's account):

- **Calls for Today** — Follow Ups scheduled for today (America/Denver). Every morning at **8:30 AM** the Windows scheduled task **Apex Dialer - Calls for Today** runs `move_todays_followups.py`, which moves every Follow Up lead whose follow-up date is today into this tab (the dialer also does it on startup, and at 8:30 if it was left open, if it has not run yet that day). Leads keep their Follow Up status in the Apex app; nothing is texted or changed there. Any you don't reach stay in the tab the next day (shown with an orange FU date) until you call them. Choosing an outcome works exactly like the other tabs: Didn't Answer, Sold, Lost, Active, or a new future Follow Up date takes the lead out of this tab. **No answer** keeps them in Follow Up, adds one to that lead's No answer counter, and sets the callback for the next business day (Monday–Friday, America/Denver; Friday goes to Monday), so they land in this tab again at 8:30 AM that morning. Run it by hand any time: `.venv\Scripts\python.exe move_todays_followups.py` (safe to repeat). Results go to `data\calls-today.log`.
- **New Leads** — unclaimed inbox. Each row shows only the name and state (or —) plus **Claim**, until the lead is claimed. This refreshes on its own about every 20 seconds and plays a sound / notification when a new one arrives. **Claim** claims the lead as Jared. The Apex API sets it to claimed/Active (`needs_follow_up = 0`), so it shows up on Active here and as Active on the phone app.
- **Didn't Answer**, **Follow Ups**, **Active** — Jared's pipeline. Click a tab to choose which list **Start Dialer** will work through. Click a lead to see their card.

### Search and open any lead (no call)

- **Search bar** (top of the page): type a phone number in any format (`9095550123`, `909-555-0123`, `(909) 555-0123`, `+1 909 555 0123`) or part of a name. It looks across New Leads, Calls for Today, Didn't Answer, Follow Ups, Active, and Sold/Lost (the Apex app's archive). A full 10-digit number with one match opens that lead's client card right away. Several matches show a short list to pick from; none shows "No lead found".
- **Click any lead** in a list (or pick a search result) to open its full client card: all lead info, recent texts and calls, notes, and the Move to buttons (Follow Up with the date picker, **No answer** on Follow Up leads, Didn't Answer, Voicemail, Active, Sold, Lost Job). Each change asks for confirmation before it updates the Apex app. This view never places a call, never counts a 10-strike no-answer attempt, never changes the dial queue position, and never starts the next call — even while Start Dialer is running or a call is active. Sold/Lost leads are read-only. Close with the X, the Close button, Esc, or by clicking outside the card.
- The lead on the live call keeps its normal call card.
- **Follow Up date**: the Follow Up form (after a call or on the open-lead card) has quick buttons (Tomorrow, In 2 days, In 3 days, Next week, In 2 weeks) as well as the date field. While a Follow Up / confirm form is open the page pauses its routine refreshes so the date picker stays open, and Esc or a click outside the card won't throw the form away.

### Calling

- **Start Dialer** / **Stop Dialer** — auto-dials the selected list (Didn't Answer by default), with a short countdown between calls. Stop does not hang up a call already in progress.
- **Call** (bottom of the window) — calls only the lead you clicked. It does not auto-advance.

Do-not-contact names, STOP texts, and leads with no phone are blocked from calling. Current clients and Sold leads are left out of auto-dial but can still be called one at a time from the list.

### After each call

The countdown pauses. Choose:

- **Didn't Answer** — `POST /leads/:id/no-answer` (same as the phone app). The lead moves to Didn't Answer here and on the phone. **This also sends a Didn't Answer text from the Apex app (Fly), the same way the phone app does.** The first time we reach out to a lead (no earlier Didn't Answer, sent text, follow-up, or Sold/Lost on the lead), the text is the friendly first-contact message that starts with the lead's first name ("Hi Jay, this is Jared with APEX Drafting…", or "Hi there," if the name is missing). Any later move into Didn't Answer sends the original generic text. **This is voicemail** uses the same path. If the lead is already on Didn't Answer nothing is texted. If the lead is already on Didn't Answer, no API call is made (so no extra text). This counts toward the 10-attempt Lost Job rule.
- **No answer** (Follow Up and Calls for Today leads) — keeps the lead in Follow Up and `POST /leads/:id/follow-up` with the next business day (Monday–Friday, America/Denver; Friday/Saturday/Sunday go to Monday), the same Apex path as the Follow Up date picker. A per-lead **No answer** counter (stored in the local dialer database, separate from the 10-strike attempts table) goes up by one and is shown on the lead as `No answer: 2`. This button does **not** send a text, does **not** count toward the 10-attempt Lost Job rule, and never auto-Lost. The 9:00 AM Mountain Time follow-up text may still go out on the new date, same as when you pick a Follow Up date yourself. The button is also on each Follow Up list row and on the open-lead card. If Start Dialer is running, it continues to the next call like the other outcomes.
- **Didn't Answer / This is voicemail by bucket** (after-call buttons while dialing; an explicit card **Move to** is unchanged):
  - **New → Active lead, first time reaching out:** moves to Didn't Answer and the Apex app sends the friendly named first-contact text (counts as attempt 1 of 10). Each lead gets its own text with its own first name.
  - **Follow Ups / Calls for Today:** treated as **No answer** — the lead stays in Follow Ups, the No answer counter goes up, the callback moves to the next business day, and **no text is sent by this action**. It does not count toward the 10-attempt Lost Job rule and never auto-Losts (same as the No answer button). The 9:00 AM follow-up text for the new date can still go out, as before.
  - **Already on Didn't Answer:** no API call and no text; counts one attempt toward the 10-miss Lost Job rule (the 10th auto-moves to Lost, no text).
  - The strike count is now read before the Apex call, so a first miss counts as 1, not 2.
- **Optional: hang up on voicemail** — set `HANGUP_ON_VOICEMAIL=1` in `.env` to send Quo's hang-up shortcut to the Quo desktop window when you press **This is voicemail** during a live call (Windows only; off by default; see `app/hangup.py`). Quo has no API or link that ends a call.
- **Follow Up** — `POST /leads/:id/follow-up` with `{ note, date }` where `date` is `YYYY-MM-DD` (same as the phone app / fu-ship). Default is 2 days out, America/Denver; today is allowed, past dates are rejected. The lead moves to Follow Ups. This does **not** send a text immediately. The existing daily job at **9:00 AM Mountain Time** texts leads whose `follow_up_date` is today or earlier and whose follow-up text has not already been sent.
- **Sold** — `POST /leads/:id/sold` with `{ note }` only (no `template`, so the intake email is skipped). No text is sent. The lead drops out of the dialer lists.
- **Lost Job** — `POST /leads/:id/lost` with `{ note }`. No text or email. The lead drops out of the dialer lists. After **10** no-answer / voicemail attempts on a lead, the dialer automatically POSTs this same Lost endpoint (no text) and shows a notice. Existing leads already at 10 or more attempts are **not** moved automatically. Bid Sent leads are not auto-moved to Lost Job.
- **Skip — leave status unchanged** — does not change the Apex app; if auto-dial is on, the next lead is dialed immediately in Quo.

After any of those outcomes while Start Dialer is running, the next `tel:` opens from the same click (Chrome requires a user gesture). There is no 5-second countdown between outcome and the next call.


## Who is skipped from auto-dial

- Do-not-contact: Christopher Espinoza, Vanessa Lindskog, Susan Bauckham, P Taggart, Lori Rampton
- Anyone who texted STOP (or unsubscribe / quit / cancel / end)
- Current clients and Sold / Closed Won / Lost rows (when Notion data is available)
- Leads already called today (Mountain Time), including ones already in this dialer's log
- Leads with no usable phone number

## Local PC install

The live copy lives at `%USERPROFILE%\ApexDialer` (`C:\Users\jared\ApexDialer`). A Python venv, `.env` (never commit this), `launch.vbs`, and desktop / Start menu shortcuts are already set up.

```
LOCAL_MODE=1
HOST=127.0.0.1
PORT=8787
DRY_RUN=0
```

The source of truth for code is `/workspace/apex-dialer` on the box; copy updates to the PC install, then restart the server (or use the shortcut).

With `DRY_RUN=1` the app never returns a live `tel:` URL, so nothing can call anyone.

## Secrets (in the local `.env` only)

`QUO_API_KEY`, `APEX_APP_EMAIL` / `APEX_APP_PASSWORD`, `APEX_APP_JARED_EMAIL` / `APEX_APP_JARED_PASSWORD` (required for Claim and status changes as Jared), `SESSION_SECRET`, optional `NOTION_TOKEN`. Never print these values.

Claim and status updates always log in as Jared (`user_jared`) using the Jared Apex credentials.

## Limits

- Quo's public API cannot place calls. Dialing always happens in the Quo app via a `tel:` link.
- Answer detection on this PC is by polling Quo about every two seconds (no webhook). Stay on the page while you call so the client card can pop up.

## Two-PC sync (home + office)

Shared dialer state (10-strike attempts, Follow Up no-answer counts, Calls for Today, today's outcome log, and a short in-call lock) lives in the Apex app API. Each PC still keeps a local sqlite backup. Start Dialer session, queue position, and the current call stay on that PC.

A running dialer refreshes Apex lists about every 25 seconds, and when you bring the window back into focus. Only run Start Dialer on one PC at a time.

Do not deploy this or copy it to the PCs until Jared is off calls. Migration of the office sqlite is `scripts/migrate_office_dialer_state.py` (dry-run by default). See `DEPLOY_DIALER_SYNC.md`.

