import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.leads import (
    e164,
    incoming_stop,
    is_do_not_contact,
    is_stop_text,
    never_text_reason,
    never_text_message,
    last_no_answer_at,
    outbound_called_today,
    public_lead,
    lead_region,
    default_follow_up_date,
    validate_follow_up_date,
    next_business_day,
    reason_to_skip,
    auto_dial_skip_reason,
    auto_queue_block_reason,
    skip_reason_label,
    sort_queue,
    build_client_card,
    extract_angi_notes,
    extract_angi_interview,
    build_recent_conversation,
    parse_pipeline_angi_notes,
    lookup_pipeline_angi_notes,
    match_angi_notes_cache,
    set_angi_notes_cache_for_tests,
    _index_angi_notes_cache,
)

# Never let a real on-disk Customer Pipeline snapshot leak into unit tests.
set_angi_notes_cache_for_tests({}, disable_disk=True)


def test_e164():
    assert e164("(435) 990-3556") == "+14359903556"
    assert e164("4359903556") == "+14359903556"
    assert e164("+14359903556") == "+14359903556"
    assert e164("14359903556") == "+14359903556"
    assert e164("") is None
    assert e164("123") is None


def test_dnc_list():
    assert is_do_not_contact("Christopher Espinoza")
    assert is_do_not_contact("christopher  espinoza")
    assert is_do_not_contact("Vanessa Lindskog")
    assert is_do_not_contact("Susan Bauckham")
    assert is_do_not_contact("P Taggart")
    assert is_do_not_contact("Patricia Taggart")
    assert is_do_not_contact("Lori Rampton")
    assert not is_do_not_contact("Jay Govil")
    assert not is_do_not_contact("Chris Smith")
    assert not is_do_not_contact("Elijah Sellers")
    assert not is_do_not_contact("")


def test_stop_texts():
    assert is_stop_text("STOP")
    assert is_stop_text("  stop please")
    assert is_stop_text("unsubscribe")
    assert not is_stop_text("Please don't stop working on the plans")
    assert incoming_stop([
        {"direction": "outgoing", "text": "STOP"},
        {"direction": "incoming", "text": "Thanks"},
    ]) is False
    assert incoming_stop([{"direction": "incoming", "text": "STOP"}]) is True


def test_called_today():
    now = datetime(2026, 11, 12, 17, 0, tzinfo=timezone.utc)  # 10 AM MT
    today_call = {"direction": "outgoing", "createdAt": "2026-11-12T16:00:00Z"}
    yesterday = {"direction": "outgoing", "createdAt": "2026-11-11T16:00:00Z"}
    inbound = {"direction": "incoming", "createdAt": "2026-11-12T16:00:00Z"}
    assert outbound_called_today([today_call], now=now)
    assert not outbound_called_today([yesterday], now=now)
    assert not outbound_called_today([inbound], now=now)


def test_reason_to_skip_dnc_sold_stop_called():
    lead = {"id": "1", "customerName": "Christopher Espinoza", "phone": "619-578-1783", "stage": "no_answer"}
    assert reason_to_skip(lead) == "do_not_contact"
    lead = {"id": "2", "customerName": "Jay Govil", "phone": "", "stage": "no_answer"}
    assert reason_to_skip(lead) == "no_phone"
    lead = {"id": "3", "customerName": "Jay Govil", "phone": "4155551212", "stage": "sold"}
    assert reason_to_skip(lead) == "sold"
    lead = {"id": "4", "customerName": "Jay Govil", "phone": "4155551212", "stage": "no_answer"}
    assert reason_to_skip(lead, notion={"status": "Final Set"}) == "current_client"
    assert reason_to_skip(lead, notion={"status": "Lost"}) == "lost"
    assert reason_to_skip(lead, messages=[{"direction": "incoming", "text": "stop"}]) == "stop"
    now = datetime(2026, 11, 12, 18, 0, tzinfo=timezone.utc)
    assert reason_to_skip(
        lead,
        calls=[{"direction": "outgoing", "createdAt": "2026-11-12T16:00:00Z"}],
        now=now,
    ) == "already_called_today"
    assert reason_to_skip(lead, already_logged_ids={"4"}) == "already_called_today"
    assert reason_to_skip(lead) is None


def test_sort_oldest_first():
    a = {"id": "a", "events": [{"type": "no_answer", "createdAt": "2026-11-01T00:00:00Z"}]}
    b = {"id": "b", "events": [{"type": "no_answer", "createdAt": "2026-10-01T00:00:00Z"}]}
    c = {"id": "c", "events": [{"type": "no_answer", "createdAt": "2026-11-10T00:00:00Z"}]}
    ids = [l["id"] for l in sort_queue([a, b, c])]
    assert ids == ["b", "a", "c"]


def test_client_card_includes_history():
    lead = {
        "id": "x",
        "customerName": "Jay Govil",
        "phone": "4155550101",
        "email": "j@example.com",
        "fullAddress": "1232 28th Ave, San Francisco, CA",
        "service": "Unit merger",
        "stage": "no_answer",
        "events": [{"type": "no_answer", "note": "Didn't answer", "createdAt": "2026-11-10T00:00:00Z"}],
        "interview": [{"question": "When?", "answer": "Soon"}],
    }
    card = build_client_card(
        lead,
        notion={"url": "https://notion.so/abc", "status": "New Lead", "notes": "Deed restriction", "quoteAmount": 0},
        messages=[{"direction": "outgoing", "text": "Hi Jay", "createdAt": "2026-11-10T01:00:00Z"}],
        calls=[{"direction": "outgoing", "status": "no-answer", "duration": 0, "createdAt": "2026-11-10T01:05:00Z", "summary": "No answer"}],
    )
    assert card["name"] == "Jay Govil"
    assert card["address"].startswith("1232")
    assert card["interview"][0]["answer"] == "Soon"
    assert card["angiNotes"]["interview"][0]["answer"] == "Soon"
    assert card["angiNotes"]["empty"] is False
    assert card["angiNotes"].get("text") in (None, "")
    assert card["notion"]["notes"] == "Deed restriction"
    assert card["recentTexts"][0]["text"] == "Hi Jay"
    assert card["recentCalls"][0]["summary"] == "No answer"
    kinds = [m["kind"] for m in card["recentMessages"]]
    assert "text" in kinds and "call" in kinds
    # Newest first: call at 01:05, text at 01:00
    assert card["recentMessages"][0]["kind"] == "call"
    pub = public_lead(lead)
    assert pub["e164"] == "+14155550101"


def test_public_lead_keeps_every_phone():
    pub = public_lead({
        "id": "P",
        "customerName": "Pat Permit",
        "phone": "801-555-3101",
        "phones": ["801-555-3101", "801-555-3102"],
        "stage": "claimed",
    }, list_name="active")
    assert pub["phone"] == "801-555-3101"
    assert pub["phones"] == ["801-555-3101", "801-555-3102"]
    single = public_lead({"id": "S", "customerName": "Solo", "phone": "8015552101", "stage": "claimed"}, list_name="active")
    assert single["phones"] == ["8015552101"]


def test_lead_region():
    assert lead_region({"state": "ut"}) == "UT"
    assert lead_region({"state": "Utah"}) == "UT"
    assert lead_region({"fullAddress": "1232 28th Ave, San Francisco, CA 94122"}) == "CA"
    assert lead_region({"address": "Denver, Colorado"}) == "CO"
    assert lead_region({"city": "Ogden", "state": "UT"}) == "UT"
    assert lead_region({"customerName": "No Place"}) is None
    pub = public_lead({
        "id": "U", "customerName": "Pat", "phone": "8015550000",
        "email": "p@x.com", "fullAddress": "1 Main, Boise, ID 83702",
        "service": "ADU", "stage": "unclaimed",
    }, list_name="unclaimed")
    assert pub["state"] == "ID"
    assert pub["name"] == "Pat"
    assert "phone" not in pub and "email" not in pub and "address" not in pub


def test_follow_up_date_validation():
    from datetime import datetime, timedelta
    from zoneinfo import ZoneInfo
    today = datetime.now(ZoneInfo("America/Denver")).date()
    assert default_follow_up_date() == (today + timedelta(days=2)).isoformat()
    assert validate_follow_up_date(today.isoformat()) == today.isoformat()
    future = (today + timedelta(days=10)).isoformat()
    assert validate_follow_up_date(future) == future
    try:
        validate_follow_up_date((today - timedelta(days=1)).isoformat())
        assert False
    except ValueError as e:
        assert "past" in str(e).lower()
    try:
        validate_follow_up_date("11/14/2026")
        assert False
    except ValueError:
        pass




def test_next_business_day():
    """Mon-Thu -> next calendar day; Fri/Sat/Sun -> Monday. America/Denver."""
    from datetime import datetime
    from zoneinfo import ZoneInfo

    mt = ZoneInfo("America/Denver")

    def day(y, m, d, hour=10):
        return next_business_day(datetime(y, m, d, hour, 0, tzinfo=mt))

    # 2026-11-23 is a Monday -> Tuesday
    assert day(2026, 11, 23) == "2026-11-24"
    # Tuesday -> Wednesday
    assert day(2026, 11, 24) == "2026-11-25"
    # Thursday -> Friday
    assert day(2026, 11, 26) == "2026-11-27"
    # Friday -> Monday
    assert day(2026, 11, 27) == "2026-11-30"
    # Saturday -> Monday
    assert day(2026, 11, 28) == "2026-11-30"
    # Sunday -> Monday
    assert day(2026, 11, 29) == "2026-11-30"
    # Year boundary: Friday 2027-01-01 -> Monday 2027-01-04
    assert day(2027, 1, 1) == "2027-01-04"
    # Naive datetime is treated as America/Denver
    assert next_business_day(datetime(2026, 11, 27, 15, 0)) == "2026-11-30"
    # UTC late Friday is still Friday in Denver (UTC-7): 2026-11-28 05:00Z = Nov 27 10pm MT
    assert next_business_day(datetime(2026, 11, 28, 5, 0, tzinfo=timezone.utc)) == "2026-11-30"
    # UTC Saturday midnight is still Friday in Denver: 2026-11-28 06:30Z = Nov 27 11:30pm MT
    assert next_business_day(datetime(2026, 11, 28, 6, 30, tzinfo=timezone.utc)) == "2026-11-30"
    # UTC Saturday 7:00Z is Saturday midnight Denver -> Monday
    assert next_business_day(datetime(2026, 11, 28, 7, 0, tzinfo=timezone.utc)) == "2026-11-30"


def test_auto_dial_skips_only_dnc_stop_and_no_phone():
    """Hard auto-skip stays DNC/STOP/no-phone; already-called is a queue block only."""
    lead = {"id": "4", "customerName": "Jay Govil", "phone": "4155551212", "stage": "no_answer"}
    now = datetime(2026, 11, 12, 18, 0, tzinfo=timezone.utc)
    assert auto_dial_skip_reason(
        lead,
        calls=[{"direction": "outgoing", "createdAt": "2026-11-12T16:00:00Z"}],
        now=now,
        already_logged_ids={"4"},
    ) is None
    assert auto_dial_skip_reason(lead, notion={"status": "Final Set"}) is None
    assert auto_dial_skip_reason(lead, notion={"status": "Lost"}) is None
    assert auto_dial_skip_reason({**lead, "stage": "sold"}) is None

    assert auto_dial_skip_reason({"id": "1", "customerName": "Christopher Espinoza", "phone": "619-578-1783"}) == "do_not_contact"
    assert auto_dial_skip_reason({"id": "2", "customerName": "Jay", "phone": ""}) == "no_phone"
    assert auto_dial_skip_reason(lead, messages=[{"direction": "incoming", "text": "stop"}]) == "stop"
    assert skip_reason_label("do_not_contact") == "Do not contact"
    assert skip_reason_label("stop") == "Opted out (STOP)"
    assert skip_reason_label("no_phone") == "No phone number"
    # Queue exclusion (not a hard skip): already called today is blocked from
    # auto-dial but is not a DNC-style auto_dial_skip_reason.
    assert auto_queue_block_reason(
        lead,
        calls=[{"direction": "outgoing", "createdAt": "2026-11-12T16:00:00Z"}],
        now=now,
        already_logged_ids={"4"},
    ) == "already_called_today"
    assert auto_queue_block_reason({"id": "1", "customerName": "Christopher Espinoza", "phone": "619-578-1783"}) == "do_not_contact"
    assert auto_queue_block_reason(lead, notion={"status": "Final Set"}) is None


def test_angi_notes_from_description_and_interview():
    lead = {
        "id": "x",
        "customerName": "Jay Govil",
        "phone": "4155550101",
        "description": "Need plans for a garage ADU, two stories.",
        "angiNotice": None,
        "interview": [{"question": "When do you want to start?", "answer": "This spring"}],
    }
    angi = extract_angi_notes(lead)
    assert angi["empty"] is False
    assert "garage ADU" in angi["text"]
    assert angi["interview"][0]["answer"] == "This spring"
    # System import lines are not customer notes.
    sys_lead = {"id": "y", "customerName": "Ann", "phone": "4155550001", "description": "Synced from angi-poll"}
    assert extract_angi_notes(sys_lead)["empty"] is True
    assert extract_angi_notes({"id": "z"})["empty"] is True


def test_recent_conversation_newest_first_limit_10():
    messages = [
        {"id": f"M{i}", "direction": "outgoing", "text": f"t{i}", "createdAt": f"2026-11-13T16:0{i}:00Z"}
        for i in range(8)
    ]
    calls = [
        {"id": f"C{i}", "direction": "outgoing", "status": "completed", "createdAt": f"2026-11-13T17:0{i}:00Z", "duration": 10}
        for i in range(5)
    ]
    items = build_recent_conversation(messages, calls, limit=10)
    assert len(items) == 10
    ats = [r["at"] for r in items]
    assert ats == sorted(ats, reverse=True)
    assert items[0]["kind"] == "call"


ROGER_NOTES = (
    "Angi Job #332278639. I am wanting to build a detached garage. NOTE: filed New Build "
    "on the detached-accessory-structure reading - a detached garage needs a permitted "
    "structural set of its own, which is the line that separates it from the prefab-scale "
    "shed Other bucket. Size, storey count and whether a permit set is wanted are all "
    "unstated, so confirm the scope before quoting. Full street address, and area code 336 "
    "is local to the Thomasville NC site."
)
CURT_NOTES = (
    "Angi Job #331085728. adu unit 16' x 32' with a 6' x 32' porch on the south side "
    "1 bedbath kithenliving room NOTE: filed as an ADU"
)
JESSE_NOTES = (
    "Angi Job #331256335. I have a total budget of $280,000 for a residential project, "
    "and I already own the land. I'm in the planning phase and will need architectural "
    "services to design the home to suit this budget and site. NOTE: a new home on land "
    "the customer already owns, at a full street address, with a stated budget — clean and quotable."
)
CHRISTINE_NOTES = (
    "Angi Job #332272198. No customer comments provided in lead email. "
    "Alt phone: (601) 555-1946. NOTE: no stated scope anywhere"
)


def test_parse_pipeline_angi_notes_customer_and_staff():
    roger = parse_pipeline_angi_notes(ROGER_NOTES)
    assert roger["empty"] is False
    assert roger["angiJobNumber"] == "332278639"
    assert roger["text"] == "I am wanting to build a detached garage."
    assert roger["staffNote"].startswith("filed New Build")
    curt = parse_pipeline_angi_notes(CURT_NOTES)
    assert "adu unit 16' x 32'" in curt["text"]
    assert "porch on the south side" in curt["text"]
    jesse = parse_pipeline_angi_notes(JESSE_NOTES)
    assert "total budget of $280,000" in jesse["text"]
    assert "already own the land" in jesse["text"]
    none = parse_pipeline_angi_notes(CHRISTINE_NOTES)
    assert none["empty"] is True
    assert none["knownEmpty"] is True
    assert none["text"] is None
    assert none["staffNote"].startswith("no stated scope")
    # Generic service stub is not a customer comment.
    stub = parse_pipeline_angi_notes("Angi Job #324580401. Draftsperson/CADD lead.")
    assert stub["empty"] is True
    assert stub["text"] is None
    # Customer note labeled after the stub.
    labeled = parse_pipeline_angi_notes(
        "Angi Job #323907324. Draftsperson/CADD lead. Customer note: 'Not on site yet'."
    )
    assert labeled["text"] == "Not on site yet"
    # A staff memo without the Angi Job prefix is not shown as Customer comments (Angi).
    memo = parse_pipeline_angi_notes("Deed restriction")
    assert memo["empty"] is True
    assert memo["text"] is None
    assert memo["knownEmpty"] is False


def test_extract_angi_notes_from_notion_when_apex_empty():
    lead = {"id": "r", "customerName": "ROGER Artz", "phone": "3365554211", "description": "Synced from angi-poll"}
    notion = {"notes": ROGER_NOTES, "jobId": "JOB-1770", "name": "ROGER Artz"}
    angi = extract_angi_notes(lead, notion=notion)
    assert angi["empty"] is False
    assert angi["text"] == "I am wanting to build a detached garage."
    assert angi["source"] == "notion"
    assert angi["angiJobNumber"] == "332278639"
    # Apex description still wins when it is a real customer comment.
    apex = extract_angi_notes(
        {"id": "r", "customerName": "ROGER Artz", "description": "I typed this on Angi"},
        notion=notion,
    )
    assert apex["text"] == "I typed this on Angi"
    assert apex["source"] == "apex"


def test_angi_notes_cache_match_by_phone_name_and_job():
    rows = [
        {"name": "ROGER Artz", "jobId": "JOB-1770", "phone": "(336) 555-4211", "notes": ROGER_NOTES, "angiJobNumber": "332278639"},
        {"name": "Curt Wilson", "jobId": "JOB-1331", "phone": "5551112222", "notes": CURT_NOTES},
        {"name": "Roger Phillips", "jobId": "JOB-1600", "phone": "5550001111", "notes": "Angi Job #1. driveway work."},
    ]
    cache = _index_angi_notes_cache(rows)
    roger = {"customerName": "ROGER Artz", "phone": "3365554211"}  # same last10
    # 336-575-4211 last10 is 3365554211
    hit = match_angi_notes_cache({"customerName": "ROGER Artz", "phone": "(336) 555-4211"}, cache=cache)
    assert hit and "detached garage" in hit["notes"]
    # Name-only (no phone) still matches a unique full name.
    hit2 = match_angi_notes_cache({"customerName": "roger artz"}, cache=cache)
    assert hit2["jobId"] == "JOB-1770"
    # Must not match Roger Phillips when looking up Roger Artz.
    # Job ID and Angi job # / lead URL.
    hit3 = match_angi_notes_cache({"jobId": "JOB-1770"}, cache=cache)
    assert hit3["name"] == "ROGER Artz"
    hit4 = match_angi_notes_cache({"angiUrl": "https://office.angi.com/leads/332278639"}, cache=cache)
    assert hit4["name"] == "ROGER Artz"
    # Last-name-only must not match.
    assert match_angi_notes_cache({"customerName": "Artz"}, cache=cache) is None
    # Card uses the cache when Apex and live Notion are empty.
    card = build_client_card(
        {"id": "c", "customerName": "Curt Wilson", "phone": "5551112222"},
    )
    # Default test cache is empty — pass via extract path through lookup with cache
    # by temporarily installing the cache.
    set_angi_notes_cache_for_tests(cache, disable_disk=True)
    try:
        card = build_client_card(
            {"id": "c", "customerName": "Curt Wilson", "phone": "5551112222"},
        )
        assert card["angiNotes"]["empty"] is False
        assert "adu unit 16' x 32'" in card["angiNotes"]["text"]
        # Christine-style known empty
        set_angi_notes_cache_for_tests(
            _index_angi_notes_cache([
                {"name": "Christine Jackson", "phone": "6015550000", "notes": CHRISTINE_NOTES},
            ]),
            disable_disk=True,
        )
        c2 = extract_angi_notes({"customerName": "Christine Jackson", "phone": "6015550000"})
        assert c2["empty"] is True
        assert c2["knownEmpty"] is True
        assert c2["text"] is None
        assert c2["staffNote"]
    finally:
        set_angi_notes_cache_for_tests({}, disable_disk=True)


def test_never_text_reason_covers_dnc_stop_sold_and_current_client():
    assert never_text_reason({"customerName": "Christopher Espinoza", "phone": "6195781783"}) == "do_not_contact"
    assert never_text_reason({"customerName": "Vanessa Lindskog"}) == "do_not_contact"
    assert never_text_reason({"customerName": "Susan Bauckham"}) == "do_not_contact"
    assert never_text_reason({"customerName": "Patricia Taggart"}) == "do_not_contact"
    assert never_text_reason({"customerName": "Lori Rampton"}) == "do_not_contact"
    assert never_text_reason({"customerName": "Jay Govil", "phone": "4155550101"}) is None
    assert never_text_reason(
        {"customerName": "Jay Govil", "phone": "4155550101"},
        messages=[{"direction": "incoming", "text": "STOP"}],
    ) == "stop"
    assert never_text_reason({"customerName": "Jay Govil", "stage": "sold"}) == "sold"
    assert never_text_reason({"customerName": "Jay Govil", "notion": {"status": "Final Set"}}) == "current_client"
    assert never_text_reason({"customerName": "Jay Govil", "currentClient": True}) == "current_client"
    msg = never_text_message("do_not_contact", "Christopher Espinoza")
    assert "never-text" in msg.lower()
    assert "Christopher Espinoza" in msg
    assert "no text was sent" in msg.lower()
