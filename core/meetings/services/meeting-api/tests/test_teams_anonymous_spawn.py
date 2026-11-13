"""Teams spawns stay anonymous, whatever BOT_AUTHENTICATED says (neu-meet patch 0010).

The stored session is the Google bot login, so authenticated mode means something only for
``google_meet``. ``request_bot`` is the one function behind ``POST /bots`` and the auto-join sweep,
so gating it there covers both paths. Drives the SHIPPED ``request_bot`` over the in-memory fakes.
"""
from __future__ import annotations

import json

import pytest

from meeting_api.bot_spawn import request_bot
from meeting_api.bot_spawn.fakes import FakeRuntimeClient, InMemoryMeetingRepo
from meeting_api.bot_spawn.invocation import conforms_invocation
from meeting_api.bot_spawn.ports import AuthSessionBusy

SECRET = "test-admin-token"
USER = 7
MEET_ID = "abc-defg-hij"
TEAMS_ID = "397421056486982"

AUTH_FIELDS = ("authenticated", "userdataS3Path", "s3Endpoint", "s3Bucket", "s3AccessKey", "s3SecretKey")


def _set_auth_env(monkeypatch):
    env = {
        "BOT_AUTHENTICATED": "true",
        "BOT_USERDATA_S3_PATH": "userdata/bot-identity-1",
        "BOT_S3_ENDPOINT": "http://minio:9000",
        "BOT_S3_BUCKET": "vexa",
        "BOT_S3_ACCESS_KEY": "userdata-key",
        "BOT_S3_SECRET_KEY": "userdata-secret",
        "TRANSCRIPTION_SERVICE_URL": "https://stt.vexa.ai",
        "TRANSCRIPTION_SERVICE_TOKEN": "tok-test",
    }
    for k, v in env.items():
        monkeypatch.setenv(k, v)


async def _spawn(repo, runtime, platform, native_id, meeting_url=None):
    return await request_bot(
        repo, runtime, user_id=USER, platform=platform,
        native_meeting_id=native_id, meeting_url=meeting_url, bot_name="VexaBot",
        redis_url="redis://redis:6379/0", meeting_api_url="http://meeting-api:8080",
        token_secret=SECRET,
    )


def _invocation(runtime, index=-1):
    inv = json.loads(runtime.specs[index]["env"]["VEXA_BOT_CONFIG"])
    conforms_invocation(inv)
    return inv


async def test_teams_spawn_has_no_auth_block_with_the_knob_on(monkeypatch):
    _set_auth_env(monkeypatch)
    repo, runtime = InMemoryMeetingRepo(), FakeRuntimeClient()
    meeting = await _spawn(repo, runtime, "teams", TEAMS_ID)
    inv = _invocation(runtime)
    assert not any(f in inv for f in AUTH_FIELDS)
    # nothing keyed to the Google session is stored on the row either
    assert "auth_userdata_path" not in repo._meetings[meeting["id"]]["data"]


async def test_teams_spawn_does_not_conflict_with_a_live_authenticated_meet_bot(monkeypatch):
    _set_auth_env(monkeypatch)
    repo, runtime = InMemoryMeetingRepo(), FakeRuntimeClient()
    await _spawn(repo, runtime, "google_meet", MEET_ID)           # holds the stored session
    with pytest.raises(AuthSessionBusy):                          # control: a second Meet bot still queues
        await _spawn(repo, runtime, "google_meet", "bbb-bbbb-bbb")
    await _spawn(repo, runtime, "teams", TEAMS_ID)                # Teams never touches the session
    assert len(runtime.specs) == 2
    assert not any(f in _invocation(runtime) for f in AUTH_FIELDS)


async def test_meet_spawn_still_authenticated(monkeypatch):
    _set_auth_env(monkeypatch)
    repo, runtime = InMemoryMeetingRepo(), FakeRuntimeClient()
    await _spawn(repo, runtime, "google_meet", MEET_ID)
    inv = _invocation(runtime)
    assert inv["authenticated"] is True
    assert inv["userdataS3Path"] == "userdata/bot-identity-1"
    assert inv["s3AccessKey"] == "userdata-key"


async def test_zoom_spawn_not_authenticated(monkeypatch):
    _set_auth_env(monkeypatch)
    repo, runtime = InMemoryMeetingRepo(), FakeRuntimeClient()
    await _spawn(repo, runtime, "zoom", "81234567890",
                 meeting_url="https://us02web.zoom.us/j/81234567890")
    assert not any(f in _invocation(runtime) for f in AUTH_FIELDS)
