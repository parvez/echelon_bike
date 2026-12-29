"""Echelon bike protocol: build commands, answer the lock, parse telemetry.

Pure functions, no Home Assistant imports, so this file can be unit-tested on
its own. The lock-answer algorithm is the open-source one from the QZ project
(qdomyos-zwift), credited to Christian Emerson.
"""
from __future__ import annotations

WRITE_UUID = "0bf669f2-45f2-11e7-9598-0800200c9a66"
NOTIFY_UUIDS = (
    "0bf669f3-45f2-11e7-9598-0800200c9a66",
    "0bf669f4-45f2-11e7-9598-0800200c9a66",
)
UNLOCK_CONFIRMED = bytes.fromhex("f0a5010ea4")

KM_PER_MILE = 1.609344


def packet(command: int, *payload: int) -> bytes:
    """Build a message: F0, command, length, payload, checksum."""
    body = [0xF0, command, len(payload), *payload]
    return bytes(body + [sum(body) & 0xFF])


HELLO = packet(0xA1)
STATUS = packet(0xA3)
ACTIVATION = packet(0xB0, 0x01)  # also the normal "start" command


def poll(counter: int) -> bytes:
    """Keep-alive the bike expects roughly every 2 seconds."""
    return packet(0xA0, counter & 0xFF)


def _decimal_prefix(*byte_values: int) -> int | None:
    text = "".join(f"{value:02x}" for value in byte_values)
    digits = ""
    for char in text:
        if char.isdigit():
            digits += char
        else:
            break
    return int(digits) if digits else None


def unlock_response(challenge: bytes) -> bytes | None:
    """Answer a lock challenge (8 bytes starting F0 E0). None if not handled."""
    if len(challenge) != 8 or challenge[0] != 0xF0 or challenge[1] != 0xE0:
        return None
    a = _decimal_prefix(challenge[4], challenge[2])
    b = _decimal_prefix(challenge[3], challenge[5])
    c = _decimal_prefix(challenge[6])
    if a is None or b is None or c is None or c == 0:
        return None
    auth = (a * b) % c
    if not 0 <= auth <= 99:
        return None
    bcd = ((auth // 10) << 4) | (auth % 10)
    reply = bytearray([0xF0, 0xE0, 0x00, 0x00, bcd, 0x00, 0x00])
    reply.append(sum(reply) & 0xFF)
    return bytes(reply)


def is_challenge(data: bytes) -> bool:
    return len(data) == 8 and data[0] == 0xF0 and data[1] == 0xE0


def estimate_watts(cadence: int | None, resistance: int | None) -> int:
    """Rough estimate, formula from github.com/snowzach/echbt. Not meter-grade."""
    if not cadence or not resistance:
        return 0
    return int(1.090112**resistance * 1.015343**cadence * 7.228958)


def peloton_resistance(resistance: int | None) -> int | None:
    """Map Echelon resistance (0-32) to the Peloton 0-100 scale (echbt formula)."""
    if resistance is None:
        return None
    value = int(
        0.0116058 * resistance**3
        - 0.568462 * resistance**2
        + 10.4126 * resistance
        - 31.4807
    )
    return max(0, value)


def calories_per_second(watts: int | None) -> float:
    """Metabolic kcal/s from mechanical watts (work / ~22% efficiency)."""
    if not watts:
        return 0.0
    return watts * 0.001086


def parse(data: bytes) -> dict | None:
    """Turn one notification into a dict of readings, or None if not telemetry.

    Keys that may appear: cadence (rpm), resistance (level), elapsed (s),
    distance (km). Speed and power are derived in update().
    """
    if len(data) < 2 or data[0] != 0xF0:
        return None
    if data[1] == 0xD1 and len(data) == 13:  # main telemetry frame
        return {
            "elapsed": int.from_bytes(data[3:5], "big"),
            "distance": int.from_bytes(data[7:9], "big") / 100.0,
            "cadence": int.from_bytes(data[9:11], "big"),
        }
    if data[1] == 0xD2 and len(data) == 5:  # resistance-changed frame
        return {"resistance": data[3]}
    return None


def update(readings: dict, frame: dict) -> dict:
    """Merge a parsed frame into the running readings and derive speed/power."""
    readings.update(frame)
    cadence = readings.get("cadence")
    if cadence is not None:
        readings["speed"] = round(0.37497622 * cadence / KM_PER_MILE, 1)  # mph
    distance_km = readings.get("distance")
    if distance_km is not None:
        readings["distance_mi"] = round(distance_km / KM_PER_MILE, 2)
    readings["power"] = estimate_watts(cadence, readings.get("resistance"))
    readings["peloton_resistance"] = peloton_resistance(readings.get("resistance"))
    return readings


def parse_device_info(data: bytes) -> dict | None:
    """Decode the bike's reply to HELLO (F0 A1 ...) into firmware/hardware bytes."""
    if len(data) < 4 or data[0] != 0xF0 or data[1] != 0xA1:
        return None
    payload = data[3 : 3 + data[2]]
    if len(payload) < 6:
        return None
    return {
        "hw_version": f"{payload[1]}.{payload[2]}",
        "fw_version": f"{payload[3]}.{payload[4]}.{payload[5]}",
    }
