"""Behind the platform gateway: base path, the shared sign-in cookie, CSRF and the redirect to the platform login."""

from __future__ import annotations

import base64
import json
from pathlib import Path
from typing import Any

import pytest
from atliq.agents import Principal, PrincipalSigner

from atliq_agentbuilder import main as main_module
from atliq_agentbuilder.config import ConfigError, Settings
from atliq_agentbuilder.core.paths import login_redirect, normalize_base_path, same_origin_path, with_base

KEY = base64.b64encode(b"platform-session-key-0123456789abcdef").decode()
OTHER_KEY = base64.b64encode(b"another-session-key-0123456789abcdef!").decode()
PLATFORM = {
    "base_path": "/builder",
    "platform_url": "/",
    "platform_login_url": "/login",
    "platform_session_key": KEY,
}


def cookie_for(
    key: str = KEY,
    user: str = "maya",
    roles: tuple[str, ...] = ("ops",),
    issuer: str = "atliq-platform",
    ttl: int = 43200,
    now: Any = None,
) -> str:
    signer = PrincipalSigner(base64.b64decode(key), ttl_s=ttl, issuer=issuer, now=now)
    return signer.sign(Principal(id=user, roles=roles), run_id="platform", agent="platform")


@pytest.fixture
def static_dir(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> Path:
    static = tmp_path / "static"
    (static / "assets").mkdir(parents=True)
    (static / "index.html").write_text(
        '<!doctype html><html><head><meta charset="UTF-8" /><link rel="icon" href="/favicon.svg" />'
        '<script src="/theme-init.js"></script><script type="module" src="/assets/index.js"></script>'
        '<link rel="stylesheet" href="/assets/index.css"></head><body><div id="root"></div></body></html>',
        encoding="utf-8",
    )
    (static / "assets" / "index.js").write_text("console.log('app')", encoding="utf-8")
    monkeypatch.setattr(main_module, "STATIC_DIR", static)
    return static


# ------------------------------------------------------------------------------------------ settings and helpers


def test_base_path_is_normalised_and_checked() -> None:
    assert normalize_base_path("") == "" and normalize_base_path("/") == ""
    assert normalize_base_path("builder") == "/builder" and normalize_base_path("/builder/") == "/builder"
    assert normalize_base_path("/a/b") == "/a/b"
    for bad in ("//evil.com", "/a/../b", "/a b", "/a?x=1", "http://x"):
        with pytest.raises(ValueError):
            normalize_base_path(bad)
    assert with_base("/builder", "/v1/runs") == "/builder/v1/runs" and with_base("", "/v1/runs") == "/v1/runs"
    assert with_base("/builder", "/") == "/builder/"


def test_next_must_be_a_path_of_this_origin() -> None:
    assert same_origin_path("/builder/runs?x=1") == "/builder/runs?x=1"
    for bad in (
        "//evil.com",
        "https://evil.com",
        "/\\evil.com",
        "evil",
        "",
        None,
        "/a\r\nb",
        "javascript:alert(1)",
    ):
        assert same_origin_path(bad) == "/"
    assert (
        login_redirect("/login", "/builder/runs?x=1&y=2") == "/login?next=%2Fbuilder%2Fruns%3Fx%3D1%26y%3D2"
    )
    assert login_redirect("/login", "//evil.com") == "/login?next=%2F"


def test_platform_settings_come_from_the_environment() -> None:
    cfg = Settings.from_env(
        {
            "BASE_PATH": "builder/",
            "PLATFORM_URL": "/",
            "PLATFORM_LOGIN_URL": "/login",
            "PLATFORM_SESSION_KEY": KEY,
            "RAG_INTERNAL_URL": "http://rag:8701/",
        }
    )
    assert (cfg.base_path, cfg.platform_url, cfg.rag_url, cfg.rag_internal_url) == (
        "/builder",
        "/",
        "/rag",
        "http://rag:8701",
    )
    assert (
        Settings.from_env({"PLATFORM_URL": "http://localhost:8700/"}).rag_url == "http://localhost:8700/rag"
    )
    urlsafe = (
        base64.urlsafe_b64encode(bytes(range(40, 80))).decode().rstrip("=")
    )  # URL-safe alphabet, no padding
    assert Settings.from_env({"PLATFORM_SESSION_KEY": urlsafe}).platform_key_bytes == bytes(range(40, 80))
    assert cfg.session_cookie_name == "atliq_builder_session" and cfg.cookie_path == "/builder"
    assert cfg.platform_key_bytes == base64.b64decode(KEY)
    plain = Settings.from_env({})
    assert (plain.base_path, plain.platform_url, plain.platform_key_bytes) == ("", "", None)
    assert plain.session_cookie_name == "atliq_session" and plain.cookie_path == "/"
    for env in (
        {"PLATFORM_SESSION_KEY": "not base64!"},
        {"PLATFORM_SESSION_KEY": base64.b64encode(b"short").decode()},
        {"BASE_PATH": "/a/../b"},
        {"PLATFORM_LOGIN_URL": "javascript:alert(1)"},
        {"PLATFORM_URL": "//evil.com"},
    ):
        with pytest.raises(ConfigError):
            Settings.from_env(env)


# ------------------------------------------------------------------------------------------ the console page


async def test_index_gets_the_base_path_and_the_page_config(make_platform: Any, static_dir: Path) -> None:
    p = await make_platform(**PLATFORM, rag_internal_url="http://rag:8701")
    async with p.client(None, cookies={"atliq_session": cookie_for()}) as c:
        page = (await c.get("/agents")).text
    assert (
        'href="/builder/favicon.svg"' in page
        and 'src="/builder/theme-init.js"' in page
        and 'src="/builder/assets/index.js"' in page
    )
    assert page.index("window.__ATLIQ__") < page.index("/builder/theme-init.js")
    config = json.loads(page.split("window.__ATLIQ__=")[1].split(";</script>")[0])
    assert config["basePath"] == "/builder" and config["platformUrl"] == "/" and config["ragUrl"] == "/rag"
    assert config["ragInternalUrl"] == "http://rag:8701" and config["platformLoginUrl"] == "/login"
    assert "session" not in json.dumps(config).lower() and KEY not in page


async def test_standalone_index_is_unchanged_apart_from_an_empty_config(
    platform: Any, static_dir: Path
) -> None:
    async with platform.client(None) as c:
        page = (await c.get("/runs")).text
    assert 'src="/assets/index.js"' in page and 'href="/favicon.svg"' in page
    config = json.loads(page.split("window.__ATLIQ__=")[1].split(";</script>")[0])
    assert (
        config["basePath"] == ""
        and config["platformUrl"] == ""
        and config["platformLoginUrl"] == ""
        and config["ragUrl"] == ""
    )


async def test_static_files_are_served_below_the_stripped_prefix(
    make_platform: Any, static_dir: Path
) -> None:
    p = await make_platform(**PLATFORM)
    async with p.client(None) as c:
        assert (await c.get("/assets/index.js")).text == "console.log('app')"
        assert (await c.get("/health")).json()["status"] == "ok"


async def test_openapi_and_docs_know_the_base_path(make_platform: Any) -> None:
    p = await make_platform(**PLATFORM)
    async with p.client(None) as c:
        spec = (await c.get("/openapi.json")).json()
        assert spec["servers"] == [{"url": "/builder"}]
        docs = (await c.get("/docs")).text
        assert "/builder/openapi.json" in docs
        missing = await c.get("/v1/nothing")
        assert missing.status_code == 404 and missing.json()["error"]["code"] == "NOT_FOUND"


async def test_the_unbuilt_placeholder_links_to_the_prefixed_docs(
    make_platform: Any, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    monkeypatch.setattr(main_module, "STATIC_DIR", tmp_path / "none")
    p = await make_platform(base_path="/builder")
    async with p.client(None) as c:
        assert "/builder/docs" in (await c.get("/")).text


# ------------------------------------------------------------------------------------------ redirect to the platform login


async def test_an_anonymous_page_visit_goes_to_the_platform_login(
    make_platform: Any, static_dir: Path
) -> None:
    p = await make_platform(**PLATFORM)
    async with p.client(None) as c:
        r = await c.get("/runs/run_1?tab=steps", follow_redirects=False)
        assert (
            r.status_code == 303
            and r.headers["location"] == "/login?next=%2Fbuilder%2Fruns%2Frun_1%3Ftab%3Dsteps"
        )
        r = await c.get("/", follow_redirects=False)
        assert r.headers["location"] == "/login?next=%2Fbuilder%2F"
        r = await c.get(
            "/login?next=https://evil.com", follow_redirects=False
        )  # the console login page is the platform's
        assert r.status_code == 303 and r.headers["location"] == "/login?next=%2Fbuilder%2F"
        # assets and the API are not redirected
        assert (await c.get("/assets/index.js")).status_code == 200
        assert (await c.get("/v1/agents")).status_code == 401
    async with p.client(None, cookies={"atliq_session": cookie_for()}) as c:
        assert (await c.get("/runs", follow_redirects=False)).status_code == 200
    async with p.client(None, cookies={"atliq_session": cookie_for(key=OTHER_KEY)}) as c:
        assert (await c.get("/runs", follow_redirects=False)).status_code == 303


async def test_the_path_with_the_base_is_not_prefixed_twice(make_platform: Any, static_dir: Path) -> None:
    p = await make_platform(**PLATFORM)
    async with p.client(None) as c:
        r = await c.get(
            "/builder/runs", follow_redirects=False
        )  # a direct call that still carries the prefix
        assert r.headers["location"] == "/login?next=%2Fbuilder%2Fruns"


async def test_standalone_never_redirects_to_a_platform_login(platform: Any, static_dir: Path) -> None:
    async with platform.client(None) as c:
        assert (await c.get("/runs", follow_redirects=False)).status_code == 200


# ------------------------------------------------------------------------------------------ the shared cookie


async def test_a_platform_cookie_acts_with_the_roles_of_the_token(make_platform: Any) -> None:
    p = await make_platform(**PLATFORM, ui_roles=("never",))
    async with p.client(
        None, cookies={"atliq_session": cookie_for(user="maya", roles=("care", "finance_lead"))}
    ) as c:
        me = await c.get("/auth/me")
        assert me.status_code == 200 and me.json() == {"user": "maya", "roles": ["care", "finance_lead"]}
        assert (await c.get("/v1/agents")).status_code == 200
        assert (await c.get("/v1/models")).status_code == 200


async def test_platform_cookies_that_must_not_work(make_platform: Any) -> None:
    p = await make_platform(**PLATFORM)
    good = cookie_for()
    head, body, sig = good.split(".")
    forged_body = (
        base64.urlsafe_b64encode(
            json.dumps(
                {"sub": "root", "roles": ["ops"], "iss": "atliq-platform", "iat": 1, "exp": 9999999999}
            ).encode()
        )
        .rstrip(b"=")
        .decode()
    )
    none_header = base64.urlsafe_b64encode(b'{"alg":"none","typ":"JWT"}').rstrip(b"=").decode()
    bad = {
        "wrong key": cookie_for(key=OTHER_KEY),
        "wrong issuer": cookie_for(issuer="atliq"),
        "expired": cookie_for(ttl=60, now=lambda: 1_000_000.0),
        "payload swapped": f"{head}.{forged_body}.{sig}",
        "alg none": f"{none_header}.{body}.",
        "garbage": "not-a-token",
        "empty body": "a.b.c",
    }
    for name, token in bad.items():
        async with p.client(None, cookies={"atliq_session": token}) as c:
            assert (await c.get("/auth/me")).status_code == 401, name
            assert (await c.get("/v1/agents")).status_code == 401, name


async def test_without_a_platform_key_the_cookie_is_ignored(make_platform: Any) -> None:
    p = await make_platform()  # standalone
    async with p.client(None, cookies={"atliq_session": cookie_for()}) as c:
        assert (await c.get("/v1/agents")).status_code == 401


WITHOUT_LOGIN = {k: v for k, v in PLATFORM.items() if k != "platform_login_url"}


async def test_behind_the_platform_the_console_has_no_sign_in_of_its_own(make_platform: Any) -> None:
    p = await make_platform(**PLATFORM)
    async with p.client(None) as c:
        for _ in range(15):  # no credential check at all, so nothing to guess and nothing to throttle
            r = await c.post("/auth/login", json={"user": "admin", "password": "s3cret-pass"})
            assert r.status_code == 403 and "set-cookie" not in r.headers
    # a console session made before the platform was switched on is not honoured either
    standalone = await make_platform(**WITHOUT_LOGIN)
    async with standalone.client(None) as c:
        login = await c.post("/auth/login", json={"user": "admin", "password": "s3cret-pass"})
        name, _, rest = login.headers["set-cookie"].partition("=")
        own = {name: rest.split(";")[0]}
    async with p.client(None, cookies=own) as c:
        assert (await c.get("/auth/me")).status_code == 401


async def test_the_consoles_own_cookie_does_not_pass_as_a_platform_cookie(make_platform: Any) -> None:
    p = await make_platform(**WITHOUT_LOGIN)
    async with p.client(None) as c:
        login = await c.post("/auth/login", json={"user": "admin", "password": "s3cret-pass"})
        assert login.status_code == 200
        cookie = login.headers["set-cookie"]
        assert (
            cookie.startswith("atliq_builder_session=")
            and "Path=/builder" in cookie
            and "HttpOnly" in cookie
            and "SameSite=strict" in cookie
        )
        # the browser sends the cookie below /builder; the gateway strips the prefix, so the test client sends it by hand
        own = {cookie.split("=", 1)[0]: cookie.split("=", 1)[1].split(";")[0]}
    async with p.client(None, cookies=own) as c:
        assert (await c.get("/auth/me")).json()[
            "user"
        ] == "admin"  # the own session still works next to the platform
        out = await c.post("/auth/logout")
        assert out.status_code == 204 and "Path=/builder" in out.headers["set-cookie"]
    async with p.client(None, cookies={"atliq_session": "x.y.z"}) as c:
        assert (await c.get("/auth/me")).status_code == 401


async def test_standalone_cookie_keeps_its_name_and_path(platform: Any) -> None:
    async with platform.client(None) as c:
        login = await c.post("/auth/login", json={"user": "admin", "password": "s3cret-pass"})
        assert (
            login.headers["set-cookie"].startswith("atliq_session=")
            and "Path=/" in login.headers["set-cookie"]
        )
        assert "Path=/builder" not in login.headers["set-cookie"]


async def test_a_bearer_key_wins_over_a_cookie_and_needs_no_csrf_header(make_platform: Any) -> None:
    p = await make_platform(**PLATFORM)
    async with p.client(cookies={"atliq_session": cookie_for()}) as c:
        assert (await c.get("/auth/me")).json()["user"] == "dev"
        r = await c.put("/v1/secrets/k1", json={"value": "v"})
        assert r.status_code == 200


# ------------------------------------------------------------------------------------------ CSRF


SECRET = {"value": "v-1"}


async def test_a_state_changing_call_with_a_platform_cookie_needs_proof_of_origin(make_platform: Any) -> None:
    p = await make_platform(**PLATFORM)
    cookies = {"atliq_session": cookie_for()}
    async with p.client(None, cookies=cookies) as c:
        no_proof = await c.put("/v1/secrets/pipeline_key", json=SECRET)
        assert no_proof.status_code == 403 and no_proof.json()["error"]["code"] == "FORBIDDEN"
        cross = await c.put(
            "/v1/secrets/pipeline_key", json=SECRET, headers={"Origin": "https://evil.example"}
        )
        assert cross.status_code == 403
        assert (
            await c.put("/v1/secrets/pipeline_key", json=SECRET, headers={"X-Requested-By": "console"})
        ).status_code == 200
        same = await c.put("/v1/secrets/pipeline_key", json=SECRET, headers={"Origin": "http://test"})
        assert same.status_code == 200
        proxied = await c.put(
            "/v1/secrets/pipeline_key",
            json=SECRET,
            headers={"Origin": "http://localhost:8700", "X-Forwarded-Host": "localhost:8700"},
        )
        assert proxied.status_code == 200
        assert (await c.get("/v1/agents")).status_code == 200  # reads need nothing
        blank = await c.put("/v1/secrets/pipeline_key", json=SECRET, headers={"X-Requested-By": " "})
        assert blank.status_code == 403


async def test_the_consoles_own_cookie_keeps_its_rules(make_platform: Any) -> None:
    p = await make_platform(**WITHOUT_LOGIN)
    async with p.client(None) as c:
        login = await c.post("/auth/login", json={"user": "admin", "password": "s3cret-pass"})
        name, _, rest = login.headers["set-cookie"].partition("=")
    async with p.client(None, cookies={name: rest.split(";")[0]}) as c:
        assert (
            await c.put("/v1/secrets/pipeline_key", json=SECRET)
        ).status_code == 200  # same-site strict protects it today


async def test_the_api_reference_is_self_contained(
    make_platform: Any, platform: Any, static_dir: Path
) -> None:
    p = await make_platform(**PLATFORM)
    async with p.client(None) as c:
        page = (await c.get("/docs")).text
    assert 'fetch("/builder/openapi.json"' in page and 'href="/"' in page
    assert "jsdelivr" not in page and "https://" not in page and "unpkg" not in page
    async with platform.client(None) as c:
        alone = await c.get("/docs")
    assert alone.status_code == 200 and 'fetch("/openapi.json"' in alone.text
