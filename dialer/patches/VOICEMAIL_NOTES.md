# Voicemail -> Didn't Answer first-contact text (PROPOSAL, nothing installed or deployed)
Text = option B (Jared picked). Fallback greeting "Hi there,".
- fly-api/ : src copy of /workspace/apex-api-deploy + changes to quo.ts, leads.ts, package.json (test script), new src/firstContactSms.test.ts. Diff: fly-api.patch.
  Test: cd fly-api && NODE_OPTIONS=--experimental-sqlite DATABASE_PATH=:memory: npx tsx src/firstContactSms.test.ts
- dialer/ : changed files app/state.py, app/config.py, app/hangup.py (new), static/app.js, static/index.html (app.js?v=26), README.md, .env.example, tests/test_voicemail_first_contact.py (new). Diff: dialer.patch (applies cleanly to /workspace/apex-dialer with `patch -p0` after rewriting paths; 120 tests pass with REMOTE_STATE=0).
  Test: cd dialer && REMOTE_STATE=0 python -m pytest -q tests
- Wording: FIRST_CONTACT_TEMPLATE in quo.ts ({first}); override w/o code via Fly env QUO_FIRST_CONTACT_MESSAGE.
- Deploy tree: /workspace/apex-api-deploy (live Fly app has routes only that tree has). NOT angi-flow/server.
- Hang-up on voicemail: HANGUP_ON_VOICEMAIL=0 by default; Windows-only, untested on a real Windows desktop.
- Order: Fly deploy first (approval needed, off calls), then both PCs.
