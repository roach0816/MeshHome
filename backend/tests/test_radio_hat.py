"""Radio HAT option (native Raspberry Pi installs): availability, requests to the root helper,
and the "hat" radio mode. The test machine is not a Pi, so Pi-specific facts are patched."""

import json
import time

import pytest

from app.config import get_settings
from app.services import radio_hat
from tests.conftest import csrf, do_setup, wait_for


@pytest.fixture
def native(monkeypatch, tmp_path):
    s = get_settings()
    monkeypatch.setattr(s, "install_kind", "native")
    monkeypatch.setattr(s, "state_dir", str(tmp_path))
    return tmp_path


@pytest.fixture
def pi5(monkeypatch):
    monkeypatch.setattr(radio_hat, "pi_model", lambda: "Raspberry Pi 5 Model B Rev 1.0")
    monkeypatch.setattr(radio_hat, "hat_product", lambda: "WisMesh Pi HAT (RAKwireless)")
    monkeypatch.setattr(radio_hat, "glibc_version", lambda: "2.41")

    async def absent(*_):
        return {"installed": False}

    monkeypatch.setattr(radio_hat, "service_state", absent)


def test_pinned_release_and_glibc_check(monkeypatch):
    lock = radio_hat.pinned()
    assert lock["ZEPHCORE_VERSION"] and len(lock["ZEPHCORE_PI4_SHA256"]) == 64
    assert (
        radio_hat._version("2.36")
        < radio_hat._version(lock["ZEPHCORE_MIN_GLIBC"])
        <= radio_hat._version("2.41")
    )


async def test_old_os_is_explained(client, native, pi5, monkeypatch):
    monkeypatch.setattr(radio_hat, "glibc_version", lambda: "2.36")
    await do_setup(client)
    info = (await client.get("/api/system/radio-hat")).json()
    assert (
        info["available"] is False
        and "Trixie" in info["unavailable_reason"]
        and "2.36" in info["unavailable_reason"]
    )
    r = await client.post("/api/system/radio-hat", headers=csrf(client), json={"action": "install"})
    assert r.status_code == 409


def test_board_detection():
    assert radio_hat.board("Raspberry Pi 5 Model B Rev 1.0") == "pi5"
    assert radio_hat.board("Raspberry Pi 4 Model B Rev 1.5") == "pi4"
    assert radio_hat.board("Raspberry Pi 400 Rev 1.0") == "pi4"
    assert radio_hat.board("Raspberry Pi 3 Model B Plus Rev 1.3") is None
    assert radio_hat.board(None) is None


async def test_container_install_has_no_radio_hat(client):
    await do_setup(client)
    info = (await client.get("/api/system/radio-hat")).json()
    assert info["available"] is False and "install.sh" in info["unavailable_reason"]
    r = await client.post("/api/system/radio-hat", headers=csrf(client), json={"action": "install"})
    assert r.status_code == 409
    r = await client.put("/api/settings/radio", headers=csrf(client), json={"mode": "hat"})
    assert r.status_code == 422


async def test_radio_hat_setup_request_and_mode(client, native, pi5, monkeypatch):
    await do_setup(client)
    info = (await client.get("/api/system/radio-hat")).json()
    assert info["available"] is True and info["board"] == "pi5" and info["phase"] == "absent"
    assert info["host"] == "127.0.0.1" and info["port"] == 5000

    # Remove/restart need an installed service; install goes to the root helper.
    r = await client.post("/api/system/radio-hat", headers=csrf(client), json={"action": "restart"})
    assert r.status_code == 409
    r = await client.post("/api/system/radio-hat", headers=csrf(client), json={"action": "install"})
    assert r.status_code == 202
    req = json.loads((native / "config-request.json").read_text())
    assert req["action"] == "hat-install"
    # One privileged change at a time.
    r = await client.post("/api/system/radio-hat", headers=csrf(client), json={"action": "reboot"})
    assert r.status_code == 409
    (native / "config-request.json").unlink()

    # The helper's progress is reported back.
    (native / "radio-hat.json").write_text(
        json.dumps({"state": "installing", "message": "Downloading ZephCore", "updated_at": time.time()})
    )
    info = (await client.get("/api/system/radio-hat")).json()
    assert info["phase"] == "installing" and info["last_message"] == "Downloading ZephCore"

    # "rebooting" lasts until the Pi has started again; nothing rewrites the file after that.
    restart_at = time.time()
    (native / "radio-hat.json").write_text(
        json.dumps({"state": "rebooting", "message": "Restarting the Pi", "updated_at": restart_at})
    )
    monkeypatch.setattr(radio_hat, "boot_time", lambda: restart_at - 3600)
    assert (await client.get("/api/system/radio-hat")).json()["phase"] == "rebooting"
    monkeypatch.setattr(radio_hat, "boot_time", lambda: restart_at + 30)
    assert (await client.get("/api/system/radio-hat")).json()["phase"] == "absent"

    # An unsupported system is explained, and setup is refused.
    (native / "radio-hat.json").write_text(
        json.dumps({"state": "unsupported", "message": "needs Raspberry Pi OS 13", "updated_at": time.time()})
    )
    info = (await client.get("/api/system/radio-hat")).json()
    assert info["available"] is False and "Raspberry Pi OS 13" in info["unavailable_reason"]

    # Mode "hat" is accepted on a native install (the radio is then 127.0.0.1:5000).
    r = await client.put("/api/settings/radio", headers=csrf(client), json={"mode": "hat"})
    assert r.status_code == 200 and r.json()["mode"] == "hat"


async def test_api_keys_cannot_manage_the_radio_hat(client, native, pi5):
    await do_setup(client)
    key = (
        await client.post("/api/api-keys", headers=csrf(client), json={"name": "x", "scope": "write"})
    ).json()["key"]
    from httpx import ASGITransport, AsyncClient

    from app.main import app

    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as svc:
        h = {"Authorization": f"Bearer {key}"}
        assert (await svc.get("/api/system/radio-hat", headers=h)).status_code == 200
        r = await svc.post("/api/system/radio-hat", headers=h, json={"action": "reboot"})
        assert r.status_code == 403


async def test_running_radio_is_ready_inside_the_app_sandbox(client, native, pi5, monkeypatch):
    # The app has a private /dev (PrivateDevices=true): the SPI device only shows in sysfs.
    sysfs = native / "spidev0.0"
    monkeypatch.setattr(radio_hat, "DEV_DIR", str(native / "no-such-dir"))
    monkeypatch.setattr(radio_hat, "SPIDEV_SYSFS_DIR", str(native))
    svc = {"installed": True, "active": False, "state": "inactive (dead)", "condition_met": True}

    async def service(*_):
        return svc

    monkeypatch.setattr(radio_hat, "service_state", service)
    monkeypatch.setattr(radio_hat, "boot_time", lambda: time.time())
    (native / "radio-hat.json").write_text(
        json.dumps({"state": "rebooting", "message": "Restarting the Pi", "updated_at": time.time() - 120})
    )
    await do_setup(client)
    assert (await client.get("/api/system/radio-hat")).json()["phase"] == "needs_reboot"

    sysfs.mkdir()
    info = (await client.get("/api/system/radio-hat")).json()
    assert info["phase"] == "stopped" and info["spi_device"] is True

    # A running service is ready, whatever an older status file says.
    svc.update(active=True, state="active (running)")
    (native / "radio-hat.json").write_text(json.dumps({"state": "needs_reboot", "updated_at": time.time()}))
    assert (await client.get("/api/system/radio-hat")).json()["phase"] == "ready"


async def test_switching_the_hat_to_meshtastic_and_back(client, native, pi5):
    await do_setup(client)
    assert (
        await client.put("/api/settings/radio", headers=csrf(client), json={"mode": "hat"})
    ).status_code == 200
    info = (await client.get("/api/system/radio-hat")).json()
    assert info["firmware"] == "meshcore" and info["available_firmware"] == {
        "meshcore": True,
        "meshtastic": True,
    }

    r = await client.post(
        "/api/system/radio-hat",
        headers=csrf(client),
        json={"action": "install", "firmware": "meshtastic", "slot": 2, "module": "13302"},
    )
    assert r.status_code == 202, r.text
    req = json.loads((native / "config-request.json").read_text())
    assert req["action"] == "hat-install" and req["firmware"] == "meshtastic"
    assert req["slot"] == "2" and req["module"] == "13302"
    # The HAT stays MeshHome's radio, and MeshHome runs what it runs (once it's set up).
    radio = (await client.get("/api/settings/radio")).json()
    assert radio["mode"] == "hat" and radio["tech"] == "meshcore"  # not switched yet
    (native / "config-request.json").unlink()

    (native / "radio-hat.json").write_text(
        json.dumps(
            {
                "state": "ready",
                "firmware": "meshtastic",
                "meshtastic_version": "2.7.26.61~obs54e0d8d~beta",
                "meshtastic_slot": 2,
                "meshtastic_module": "13302",
                "updated_at": time.time(),
            }
        )
    )
    info = (await client.get("/api/system/radio-hat")).json()
    assert info["firmware"] == "meshtastic" and info["port"] == 4403 and info["meshtastic_slot"] == 2
    radio = (await client.get("/api/settings/radio")).json()
    assert radio["mode"] == "hat" and radio["tech"] == "meshtastic"

    async def meshtastic_radio():
        st = (await client.get("/api/status")).json()["radio"]
        return st["tech"] == "meshtastic"

    await wait_for(meshtastic_radio)
    # The HAT can't be chosen for the other technology without switching it.
    r = await client.put(
        "/api/settings/radio", headers=csrf(client), json={"tech": "meshcore", "mode": "hat"}
    )
    assert r.status_code == 409 and "Switch it to MeshCore" in r.json()["detail"]
    r = await client.put(
        "/api/settings/radio", headers=csrf(client), json={"tech": "meshtastic", "mode": "hat"}
    )
    assert r.status_code == 200

    # Back to MeshCore: MeshHome runs MeshCore on the HAT again.
    r = await client.post(
        "/api/system/radio-hat", headers=csrf(client), json={"action": "install", "firmware": "meshcore"}
    )
    assert r.status_code == 202
    assert json.loads((native / "config-request.json").read_text())["firmware"] == "meshcore"
    (native / "radio-hat.json").write_text(
        json.dumps({"state": "ready", "firmware": "meshcore", "updated_at": time.time()})
    )
    radio = (await client.get("/api/settings/radio")).json()
    assert radio["mode"] == "hat" and radio["tech"] == "meshcore"

    # From another radio, switching the HAT with "use" makes it MeshHome's radio too.
    (native / "config-request.json").unlink()
    assert (
        await client.put("/api/settings/radio", headers=csrf(client), json={"mode": "simulated"})
    ).status_code == 200
    r = await client.post(
        "/api/system/radio-hat",
        headers=csrf(client),
        json={"action": "install", "firmware": "meshtastic", "use": True},
    )
    assert r.status_code == 202
    radio = (await client.get("/api/settings/radio")).json()
    assert radio["mode"] == "hat"
    (native / "config-request.json").unlink()

    # None: no radio by choice, so nothing is missed (no collection gap stays open).
    r = await client.put("/api/settings/radio", headers=csrf(client), json={"mode": "none"})
    assert r.status_code == 200

    async def quiet():
        st = (await client.get("/api/status")).json()
        return st["radio"]["state"] == "not_configured" and not any(g["open"] for g in st["gaps"])

    await wait_for(quiet)
    r = await client.post(
        "/api/system/radio-hat", headers=csrf(client), json={"action": "install", "firmware": "other"}
    )
    assert r.status_code == 422


def test_hat_model_detection():
    assert radio_hat.detected_model("WisMesh Pi HAT (RAKwireless)") == "rak6421"
    assert radio_hat.detected_model("RPi-AIO (HackerGadgets)") == "hackergadgets-aio"
    assert radio_hat.detected_model(None) is None
    # The HAT set up wins over the EEPROM; without either, the RAK6421 (as before there were two).
    assert radio_hat.hat_model({"hat_model": "hackergadgets-aio"}, "WisMesh Pi HAT") == "hackergadgets-aio"
    assert radio_hat.hat_model({}, None) == "rak6421"
    assert radio_hat.hat_model({"hat_model": "other"}, None) == "rak6421"


async def test_hackergadgets_hat(client, native, pi5, monkeypatch):
    lock = dict(radio_hat.pinned(), ZEPHCORE_HGAIO_SHA256="")
    monkeypatch.setattr(radio_hat, "pinned", lambda: lock)
    monkeypatch.setattr(radio_hat, "hat_product", lambda: None)  # the RPi-AIO may not identify itself
    await do_setup(client)
    info = (await client.get("/api/system/radio-hat")).json()
    assert info["hat_model"] == "rak6421" and info["detected_model"] is None
    models = {m["id"]: m for m in info["hat_models"]}
    assert set(models) == {"rak6421", "hackergadgets-aio"}
    # Until MeshHome's ZephCore build for it is published, only Meshtastic can run on it.
    aio = models["hackergadgets-aio"]
    assert aio["available_firmware"] == {"meshcore": False, "meshtastic": True}
    assert "not published" in aio["unavailable_reasons"]["meshcore"]
    r = await client.post(
        "/api/system/radio-hat",
        headers=csrf(client),
        json={"action": "install", "firmware": "meshcore", "hat_model": "hackergadgets-aio"},
    )
    assert r.status_code == 409 and "not published" in r.json()["detail"]

    r = await client.post(
        "/api/system/radio-hat",
        headers=csrf(client),
        json={"action": "install", "firmware": "meshtastic", "hat_model": "hackergadgets-aio"},
    )
    assert r.status_code == 202, r.text
    req = json.loads((native / "config-request.json").read_text())
    assert req["hat_model"] == "hackergadgets-aio" and req["firmware"] == "meshtastic"
    (native / "config-request.json").unlink()

    # Once published, MeshCore can run on it too; omitted, hat_model is the HAT set up.
    lock["ZEPHCORE_HGAIO_SHA256"] = "a" * 64
    (native / "radio-hat.json").write_text(
        json.dumps(
            {
                "state": "needs_reboot",
                "firmware": "meshtastic",
                "hat_model": "hackergadgets-aio",
                "updated_at": time.time(),
            }
        )
    )
    info = (await client.get("/api/system/radio-hat")).json()
    assert info["hat_model"] == "hackergadgets-aio" and info["hat_model_name"] == "HackerGadgets RPi-AIO HAT"
    assert info["available_firmware"]["meshcore"] is True
    r = await client.post(
        "/api/system/radio-hat", headers=csrf(client), json={"action": "install", "firmware": "meshcore"}
    )
    assert r.status_code == 202
    assert json.loads((native / "config-request.json").read_text())["hat_model"] == "hackergadgets-aio"
    (native / "config-request.json").unlink()

    r = await client.post(
        "/api/system/radio-hat", headers=csrf(client), json={"action": "install", "hat_model": "other"}
    )
    assert r.status_code == 422


def test_spi_device_follows_the_hat(native, monkeypatch):
    monkeypatch.setattr(radio_hat, "DEV_DIR", str(native / "no-such-dir"))
    monkeypatch.setattr(radio_hat, "SPIDEV_SYSFS_DIR", str(native))
    (native / "spidev0.0").mkdir()
    assert radio_hat.spi_present("rak6421") and not radio_hat.spi_present("hackergadgets-aio")
    (native / "spidev1.0").mkdir()
    assert radio_hat.spi_present("hackergadgets-aio")


def test_hat_clock_present(monkeypatch, tmp_path):
    monkeypatch.setattr(radio_hat, "RTC_SYSFS_DIR", str(tmp_path / "missing"))
    assert radio_hat.hat_clock_present() is False
    monkeypatch.setattr(radio_hat, "RTC_SYSFS_DIR", str(tmp_path))
    (tmp_path / "rtc0").mkdir()
    (tmp_path / "rtc0" / "name").write_text("rpi-rtc soc:rpi_rtc\n")  # the Pi 5's own
    assert radio_hat.hat_clock_present() is False
    (tmp_path / "rtc1").mkdir()
    (tmp_path / "rtc1" / "name").write_text("rtc-pcf85063 1-0051\n")
    assert radio_hat.hat_clock_present() is True
