"""Keep every dialer test off the production API and off a real .env.

Imported by pytest before test modules. config.py reads DIALER_SKIP_DOTENV at
import time and then refuses to load ROOT/.env or use a fly.dev base URL.
"""

from __future__ import annotations

import os

os.environ["DIALER_SKIP_DOTENV"] = "1"
os.environ["APEX_API_BASE"] = "http://127.0.0.1:9/api"
for _secret in (
    "QUO_API_KEY",
    "NOTION_TOKEN",
    "APEX_APP_EMAIL",
    "APEX_APP_PASSWORD",
    "APEX_APP_JARED_EMAIL",
    "APEX_APP_JARED_PASSWORD",
):
    os.environ.pop(_secret, None)
