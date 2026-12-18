"""The optional radio HAT on a native Raspberry Pi install, run by ZephCore (MeshCore) or meshtasticd.

Two HATs: the RAKwireless RAK6421 WisMesh Pi HAT (a RAK13300/RAK13302 on SPI0) and the
HackerGadgets RPi-AIO (an SX1262 on SPI1, with a GPS on the serial port and a PCF85063A clock on
I2C, which the installer sets up with it).

The root helper (`install.sh`) installs ZephCore as the `meshhome-radio` service and
reports what it did in <state dir>/radio-hat.json. This module combines that file with what any
user can read live: the Pi model, the HAT's EEPROM identity, the SPI device and the service
state. The app itself never changes system configuration; setup, removal, restart and the Pi
restart go through the same request file as network settings (see system_config).

ZephCore serves the MeshCore companion protocol on 127.0.0.1:5000, so radio mode "hat" is the
TCP adapter with a fixed local address.
"""

from __future__ import annotations

import asyncio
import json
import os
import time
from pathlib import Path
from typing import Any

from app.config import get_settings

HOST = "127.0.0.1"
PORT = 5000
# The HAT can run Meshtastic instead (meshtasticd, from Meshtastic's apt repository), for Meshtastic
# trackers: its API on 127.0.0.1:4403 (services/meshtastic.py).
MESHTASTIC_SERVICE = "meshtasticd"
MESHTASTIC_PORT = 4403
FIRMWARES = ("meshcore", "meshtastic")
# The radio service's name: meshhome-radio, or meshcore-home-radio on an install from before the
# rename to MeshHome that hasn't been migrated yet (its state directory still has the old name).
SERVICE = (
    "meshcore-home-radio"
    if get_settings().state_dir.rstrip("/").endswith("meshcore-home")
    else "meshhome-radio"
)
STATUS_FILE = "radio-hat.json"
# The HATs MeshHome sets up, and their radio's SPI device (the RAK6421's IO slot 1).
HAT_MODELS = {"rak6421": "RAK6421 WisMesh Pi HAT", "hackergadgets-aio": "HackerGadgets RPi-AIO HAT"}
SPIDEVS = {"rak6421": "spidev0.0", "hackergadgets-aio": "spidev1.0"}
# The app runs with PrivateDevices=true, so its /dev never has the SPI device; sysfs still shows it.
SPIDEV_SYSFS_DIR = "/sys/class/spidev"
DEV_DIR = "/dev"
RTC_SYSFS_DIR = "/sys/class/rtc"
ACTIVE_STATES = {"checking", "installing", "rebooting"}
STALE_AFTER = 15 * 60


def native() -> bool:
    s = get_settings()
    return s.install_kind == "native" and bool(s.state_dir)


def _read(path: str) -> str | None:
    try:
        return Path(path).read_text().replace("\0", "").strip() or None
    except OSError:
        return None


def _test_mode() -> bool:
    # Container tests only (same knob as install.sh): no SPI device or HAT EEPROM exists there.
    return bool(os.environ.get("MESHHOME_HAT_TEST") or os.environ.get("MESHCORE_HOME_HAT_TEST"))


def pi_model() -> str | None:
    return (
        os.environ.get("MESHHOME_PI_MODEL")
        or os.environ.get("MESHCORE_HOME_PI_MODEL")
        or _read("/proc/device-tree/model")
    )


def board(model: str | None) -> str | None:
    if not model:
        return None
    if "Raspberry Pi 5" in model or "Compute Module 5" in model:
        return "pi5"
    if "Raspberry Pi 4" in model or "Compute Module 4" in model:
        return "pi4"
    return None


def hat_product() -> str | None:
    product, vendor = _read("/proc/device-tree/hat/product"), _read("/proc/device-tree/hat/vendor")
    return f"{product} ({vendor})" if product and vendor else product


def detected_model(product: str | None) -> str | None:
    """The HAT its EEPROM names (the RPi-AIO may not report one)."""
    p = (product or "").lower()
    if "hackergadgets" in p or "rpi-aio" in p:
        return "hackergadgets-aio"
    if "rak" in p or "wismesh" in p:
        return "rak6421"
    return None


def hat_clock_present() -> bool:
    """The RPi-AIO's clock chip (a PCF85063A) answers. That HAT has no ID the Pi can read, so this is
    the evidence that it is there: Linux registers the clock only after talking to the chip. Other
    boards use the same chip, so it supports the HAT chosen at setup and never picks one."""
    try:
        clocks = list(Path(RTC_SYSFS_DIR).iterdir())
    except OSError:
        return False
    return any((_read(str(c / "name")) or "").startswith("rtc-pcf85063") for c in clocks)


def spi_present(model: str) -> bool:
    """The HAT's SPI device exists (SPI is on, after the restart that turns it on)."""
    dev = SPIDEVS.get(model, SPIDEVS["rak6421"])
    return (
        os.path.exists(os.path.join(SPIDEV_SYSFS_DIR, dev))
        or os.path.exists(os.path.join(DEV_DIR, dev))
        or _test_mode()
    )


# Release layout: <release>/app and <release>/deploy; repository layout: <repo>/backend/app.
_HERE = Path(__file__).resolve()
LOCK_CANDIDATES = (
    _HERE.parents[2] / "deploy" / "native" / "zephcore.lock",
    _HERE.parents[3] / "deploy" / "native" / "zephcore.lock",
)


def pinned() -> dict[str, str]:
    """The ZephCore release this MeshHome release installs (deploy/native/zephcore.lock)."""
    out: dict[str, str] = {}
    lock = next((p for p in LOCK_CANDIDATES if p.is_file()), None)
    if lock is None:
        return out
    try:
        for line in lock.read_text().splitlines():
            key, sep, value = line.strip().partition("=")
            if sep and not key.startswith("#"):
                out[key] = value
    except OSError:
        pass
    return out


def _version(v: str) -> tuple[int, ...]:
    return tuple(int(x) for x in v.split(".") if x.isdigit())


def glibc_version() -> str | None:
    try:
        return os.confstr("CS_GNU_LIBC_VERSION").split()[-1]  # "glibc 2.41"
    except (ValueError, OSError, AttributeError, IndexError):
        return None


def boot_time() -> float | None:
    """When this machine last started (seconds since the epoch), from /proc/stat."""
    try:
        for line in Path("/proc/stat").read_text().splitlines():
            if line.startswith("btime "):
                return float(line.split()[1])
    except (OSError, ValueError, IndexError):
        pass
    return None


def status_file() -> dict[str, Any] | None:
    d = get_settings().state_dir
    if not d:
        return None
    try:
        data = json.loads((Path(d) / STATUS_FILE).read_text())
        return data if isinstance(data, dict) else None
    except (OSError, ValueError):
        return None


async def service_state(name: str = SERVICE) -> dict[str, Any]:
    """systemd's view of the radio service (readable without root)."""
    try:
        proc = await asyncio.create_subprocess_exec(
            "systemctl",
            "show",
            name,
            "--property=LoadState,ActiveState,SubState,NRestarts,ConditionResult",
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.DEVNULL,
        )
        out, _ = await asyncio.wait_for(proc.communicate(), 5)
    except (OSError, TimeoutError):
        return {}
    props = dict(line.split("=", 1) for line in out.decode().splitlines() if "=" in line)
    if props.get("LoadState") in (None, "not-found", "masked"):
        return {"installed": False}
    return {
        "installed": True,
        "active": props.get("ActiveState") == "active",
        "state": f"{props.get('ActiveState', '?')} ({props.get('SubState', '?')})",
        "restarts": int(props["NRestarts"]) if props.get("NRestarts", "").isdigit() else None,
        # "no" when systemd skipped the start because the SPI device does not exist yet.
        "condition_met": props.get("ConditionResult") != "no",
    }


def firmware(st: dict[str, Any] | None = None) -> str:
    """What the HAT runs (or was last set up to run): "meshcore" (ZephCore) or "meshtastic"."""
    fw = (st if st is not None else status_file() or {}).get("firmware")
    return fw if fw in FIRMWARES else "meshcore"


def _reasons(
    model: str | None, glibc: str | None, lock: dict[str, str], hat: str = "rak6421"
) -> dict[str, str | None]:
    """Why each firmware can't be set up on this HAT here (None: it can)."""
    min_glibc = lock.get("ZEPHCORE_MIN_GLIBC")
    if not native():
        common = "The radio HAT is available on Raspberry Pi installs made with install.sh."
    elif not board(model):
        common = "The radio HAT works on a Raspberry Pi 4 or 5."
    else:
        common = None
    meshcore = common
    if meshcore is None and hat == "hackergadgets-aio" and not lock.get("ZEPHCORE_HGAIO_SHA256"):
        meshcore = (
            "ZephCore (MeshCore) for the HackerGadgets RPi-AIO HAT is not published for this release "
            "yet. Choose Meshtastic for now."
        )
    if meshcore is None and glibc and min_glibc and _version(glibc) < _version(min_glibc):
        meshcore = (
            "The radio software (ZephCore) needs Raspberry Pi OS 13 “Trixie” or Debian 13 "
            f"(glibc {min_glibc} or newer); this Pi has glibc {glibc}. Re-image the SD card with the "
            "current 64-bit Raspberry Pi OS, then install MeshHome again."
        )
    meshtastic = common
    if meshtastic is None and glibc and _version(glibc) < _version("2.36"):
        meshtastic = (
            "Meshtastic for Linux (meshtasticd) is packaged for Debian 12 and 13 (64-bit Raspberry Pi OS)."
        )
    return {"meshcore": meshcore, "meshtastic": meshtastic}


def hat_model(st: dict[str, Any], product: str | None) -> str:
    """The HAT set up (or last being set up), else the one its EEPROM names, else the RAK6421."""
    m = st.get("hat_model")
    return m if m in HAT_MODELS else detected_model(product) or "rak6421"


async def info() -> dict[str, Any]:
    model = pi_model()
    st = status_file() or {}
    fw = firmware(st)
    product = hat_product()
    hat = hat_model(st, product)
    svc = await service_state(MESHTASTIC_SERVICE if fw == "meshtastic" else SERVICE) if native() else {}
    spi = spi_present(hat)
    lock = pinned()
    glibc = glibc_version()
    by_model = {m: _reasons(model, glibc, lock, m) for m in HAT_MODELS}
    reasons = dict(by_model[hat])
    if st.get("state") == "unsupported" and st.get("message"):
        reasons[fw] = st.get("message")
    reason = reasons[fw] if fw == "meshtastic" else reasons["meshcore"]
    updated = float(st.get("updated_at") or 0)
    busy = st.get("state") in ACTIVE_STATES and time.time() - updated < STALE_AFTER
    if busy and st.get("state") == "rebooting":
        # Nothing rewrites the file after the restart: once the Pi has booted since, it is done.
        booted = boot_time()
        busy = booted is None or booted < updated
    installed = bool(svc.get("installed"))
    if busy:
        phase = st.get("state")
    elif not installed:
        phase = "absent"
    elif svc.get("active"):
        phase = "ready"
    elif not spi or svc.get("condition_met") is False or st.get("state") == "needs_reboot":
        phase = "needs_reboot"
    else:
        phase = "stopped"
    return {
        "available": reason is None,
        "unavailable_reason": reason,
        # What it runs (or is being set up to run): "meshcore" (ZephCore, MeshHome's radio) or
        # "meshtastic" (meshtasticd, for Meshtastic trackers). Either can be chosen when available.
        "firmware": fw,
        "available_firmware": {k: v is None for k, v in reasons.items()},
        "unavailable_reasons": reasons,
        "meshtastic_version": st.get("meshtastic_version"),
        "meshtastic_module": st.get("meshtastic_module"),
        "meshtastic_slot": st.get("meshtastic_slot"),
        # Which HAT: the one set up, else the one its EEPROM names (detected_model), else the
        # RAK6421. Each can be chosen for a new setup, with its own firmware availability.
        "hat_model": hat,
        "hat_model_name": HAT_MODELS[hat],
        "detected_model": detected_model(product),
        "hat_models": [
            {
                "id": m,
                "name": name,
                "available_firmware": {k: v is None for k, v in by_model[m].items()},
                "unavailable_reasons": by_model[m],
            }
            for m, name in HAT_MODELS.items()
        ],
        # What the Pi's boot configuration still lacks for the HAT, as the installer last saw it.
        "boot_missing": st.get("boot_missing"),
        "phase": phase,  # absent | checking | installing | rebooting | needs_reboot | ready | stopped
        "model": model,
        "board": board(model),
        "hat_product": product,
        # The HAT's own clock chip answers (the RPi-AIO only; null for a HAT without one).
        "hat_clock": hat_clock_present() if hat == "hackergadgets-aio" else None,
        "spi_device": spi,
        "service": svc,
        "installed_version": st.get("installed_version"),
        "pinned_version": st.get("pinned_version") or lock.get("ZEPHCORE_VERSION"),
        "last_message": st.get("message"),
        "last_state": st.get("state"),
        "updated_at": st.get("updated_at"),
        "host": HOST,
        "port": MESHTASTIC_PORT if fw == "meshtastic" else PORT,
    }
