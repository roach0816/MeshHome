"""Reply matching in the TCP adapter, with events shaped like meshcore 2.3.14's reader."""

from meshcore import EventType
from meshcore.events import Event

from app.radio.base import RemoteTicket
from app.radio.meshcore_tcp import MeshCoreTcpRadio

KEY = "ab" * 32


def _ticket(kind: str) -> RemoteTicket:
    return RemoteTicket(kind=kind, public_key=KEY, tag="0a0b0c0d")


def test_status_reply_tag_is_read_from_attributes():
    radio = MeshCoreTcpRadio("localhost", 5000)
    status = {"pubkey_pre": KEY[:12], "bat": 4100, "uptime": 60}
    # Binary response path: tag only in the attributes, not in the payload.
    ok = Event(EventType.STATUS_RESPONSE, status, {"pubkey_prefix": KEY[:12], "tag": "0a0b0c0d"})
    assert radio._match(_ticket("status"), ok) == {"bat": 4100, "uptime": 60}
    other = Event(EventType.STATUS_RESPONSE, status, {"pubkey_prefix": KEY[:12], "tag": "ffffffff"})
    assert radio._match(_ticket("status"), other) is None
    # Push path (older firmware): no tag, matched by key prefix.
    push = Event(EventType.STATUS_RESPONSE, status, {"pubkey_prefix": KEY[:12]})
    assert radio._match(_ticket("status"), push) == {"bat": 4100, "uptime": 60}
    stranger = Event(
        EventType.STATUS_RESPONSE, {**status, "pubkey_pre": "cd" * 6}, {"pubkey_prefix": "cd" * 6}
    )
    assert radio._match(_ticket("status"), stranger) is None


def test_other_replies_match_by_tag():
    radio = MeshCoreTcpRadio("localhost", 5000)
    acl = {"tag": "0a0b0c0d", "acl_data": [{"key": "112233445566", "perm": 3}], "pubkey_prefix": KEY[:12]}
    ev = Event(EventType.ACL_RESPONSE, acl, {"tag": "0a0b0c0d", "pubkey_prefix": KEY[:12]})
    assert radio._match(_ticket("acl"), ev) == {"acl": acl["acl_data"]}
    owner = Event(
        EventType.BINARY_RESPONSE,
        {"tag": "0a0b0c0d", "data": (b"\0" * 4 + b"Roof\nMe").hex()},
        {"tag": "0a0b0c0d"},
    )
    assert radio._match(_ticket("owner"), owner) == {"text": "Roof\nMe"}
    untagged = Event(EventType.BINARY_RESPONSE, {"data": "00"}, {})
    assert radio._match(_ticket("owner"), untagged) is None


async def test_contact_add_builds_a_record_the_library_can_send():
    """contact_add goes through meshcore's own update_contact packing (CMD_ADD_UPDATE_CONTACT)."""
    from meshcore.commands import CommandHandler

    sent: list[bytes] = []

    class Commands:
        async def send(self, data, expected):
            sent.append(data)
            return Event(EventType.OK, {})

        async def add_contact(self, contact):
            return await CommandHandler.update_contact(self, contact)

    class MC:
        is_connected = True
        commands = Commands()

    radio = MeshCoreTcpRadio("radio.invalid", 5000)
    radio._mc = MC()
    await radio.configure("contact_add", {"public_key": KEY, "name": "Trail Buddy", "kind": 2})
    (data,) = sent
    assert data[0] == 0x09 and data[1:33] == bytes.fromhex(KEY)
    assert data[33] == 2 and data[34] == 0  # type, flags
    assert data[35] == 255  # no path yet: flood
    assert data[100:132].rstrip(b"\0") == b"Trail Buddy"


async def test_overwrite_oldest_keeps_the_other_auto_add_bits():
    """The setting is bit 0 of the auto-add config; bits 1-4 (contact types) are left alone, and
    only the config byte is sent, so the firmware keeps its max-hops value too."""
    from meshcore.commands import CommandHandler

    sent: list[bytes] = []
    config = {"value": 0b0001_0100}  # repeaters and sensors auto-added in manual mode

    class Commands:
        async def send(self, data, expected):
            sent.append(data)
            if data[0] == 0x3B:
                return Event(EventType.AUTOADD_CONFIG, {"config": config["value"], "max_hops": 3})
            if data[0] == 0x3A:
                config["value"] = data[1]
            return Event(EventType.OK, {})

        async def send_appstart(self):
            return Event(EventType.SELF_INFO, {"name": "Home", "manual_add_contacts": True})

        async def set_other_params_from_infos(self, infos):
            return Event(EventType.OK, {})

        get_autoadd_config = CommandHandler.get_autoadd_config
        set_autoadd_config = CommandHandler.set_autoadd_config

    class MC:
        is_connected = True
        commands = Commands()

    radio = MeshCoreTcpRadio("radio.invalid", 5000)
    radio._mc = MC()
    params = {"auto_add_contacts": False, "multi_acks": 0, "overwrite_oldest": True}
    await radio.configure("behavior", params)
    assert config["value"] == 0b0001_0101
    assert sent[-1] == bytes([0x3A, 0b0001_0101])  # no max-hops byte

    await radio.configure("behavior", {**params, "overwrite_oldest": False})
    assert config["value"] == 0b0001_0100

    sent.clear()
    await radio.configure("behavior", {**params, "overwrite_oldest": None})  # unchanged
    assert not any(d[0] in (0x3A, 0x3B) for d in sent)


class ScopeFirmware:
    """The companion firmware's side of the flood scope commands (MyMesh.cpp, handleCmdFrame)."""

    def __init__(self, name: bytes = b"", key: bytes = bytes(16)):
        from meshcore.commands import CommandHandler

        self.name, self.key = name, key
        self.writes: list[bytes] = []
        self.autoadd = 0
        for f in (
            "get_default_flood_scope",
            "set_default_flood_scope",
            "get_autoadd_config",
            "set_autoadd_config",
        ):
            setattr(self, f, getattr(CommandHandler, f).__get__(self))

    async def send(self, data, expected):
        data = bytes(data)
        if data[0] == 64:
            return Event(
                EventType.DEFAULT_FLOOD_SCOPE, {"scope_name": self.name.decode()} if self.name else {}
            )
        if data[0] == 63:
            self.writes.append(data)
            if len(data) >= 1 + 31 + 16:
                name = data[1:32].split(b"\0")[0]
                if not 0 < len(name) < 31:
                    return Event(EventType.ERROR, {"error_code": 6})
                self.name, self.key = name, data[32:48]
            else:
                self.name, self.key = b"", bytes(16)
        elif data[0] == 0x3B:
            return Event(EventType.AUTOADD_CONFIG, {"config": self.autoadd})
        elif data[0] == 0x3A:
            self.autoadd = data[1]
        return Event(EventType.OK, {})

    async def send_appstart(self):
        return Event(EventType.SELF_INFO, {"name": "Home"})

    async def set_other_params_from_infos(self, infos):
        return Event(EventType.OK, {})


def _scope_radio(fw: ScopeFirmware) -> MeshCoreTcpRadio:
    class MC:
        is_connected = True
        commands = fw

    radio = MeshCoreTcpRadio("radio.invalid", 5000)
    radio._mc = MC()
    return radio


BEHAVIOR = {"auto_add_contacts": True, "multi_acks": 0}


async def test_default_flood_scope_is_set_and_cleared():
    from hashlib import sha256

    fw = ScopeFirmware()
    radio = _scope_radio(fw)
    await radio.configure("behavior", {**BEHAVIOR, "default_flood_scope": "local"})
    assert fw.name == b"#local" and fw.key == sha256(b"#local").digest()[:16]
    # Only the bare command clears it: a full frame with no name is an illegal argument.
    await radio.configure("behavior", {**BEHAVIOR, "default_flood_scope": ""})
    assert fw.name == b"" and fw.key == bytes(16) and fw.writes[-1] == b"\x3f"


async def test_unchanged_flood_scope_is_not_written():
    """The other settings in the section are saved without touching the scope."""
    fw = ScopeFirmware()
    radio = _scope_radio(fw)
    for none in ("", "*"):
        await radio.configure("behavior", {**BEHAVIOR, "default_flood_scope": none, "overwrite_oldest": True})
    assert fw.writes == [] and fw.autoadd == 1

    for stored in (b"#local", b"local"):  # with the library's "#", or the firmware's own without
        fw = ScopeFirmware(stored, b"not-from-the-name"[:16])
        await _scope_radio(fw).configure("behavior", {**BEHAVIOR, "default_flood_scope": "local"})
        assert fw.writes == [] and fw.key == b"not-from-the-name"[:16]


async def test_library_fault_is_reported_as_a_radio_error():
    from app.radio.base import RadioError

    async def broken(_scope):
        raise TypeError("boom")

    fw = ScopeFirmware()
    fw.set_default_flood_scope = broken
    try:
        await _scope_radio(fw).configure("behavior", {**BEHAVIOR, "default_flood_scope": "local"})
        raise AssertionError("expected RadioError")
    except RadioError as exc:
        assert "setting flood scope" in str(exc) and "TypeError" in str(exc)
