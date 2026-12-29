"""Keeps a live connection to the bike: connect, unlock, read, reconnect."""
from __future__ import annotations

import asyncio
import contextlib
import logging
import time
from collections.abc import Callable

from bleak.backends.device import BLEDevice
from bleak_retry_connector import BleakClientWithServiceCache, establish_connection

from homeassistant.components import bluetooth
from homeassistant.core import HomeAssistant, callback

from . import codec
from .const import POLL_SECONDS, RECONNECT_SECONDS, STALE_SECONDS

_LOGGER = logging.getLogger(__name__)


class EchelonCoordinator:
    """Owns the BLE link and the latest readings; pushes updates to entities."""

    def __init__(self, hass: HomeAssistant, address: str, name: str) -> None:
        self.hass = hass
        self.address = address
        self.name = name
        self.data: dict = {}
        self.device_info: dict = {}
        self.route: dict | None = None  # {points, cumulative, source, name}
        self.route_store = None  # RouteStore, set at setup
        self.connected = False
        self.rssi: int | None = None
        self._listeners: list[Callable[[], None]] = []
        self._task: asyncio.Task | None = None
        self._running = False
        self._write_lock = asyncio.Lock()
        self._answered: set[bytes] = set()
        self._last_data = 0.0
        self._cal_time: float | None = None
        self._client = None
        self._write_response = True

    @callback
    def async_add_listener(self, update_callback: Callable[[], None]) -> Callable[[], None]:
        self._listeners.append(update_callback)

        def remove() -> None:
            self._listeners.remove(update_callback)

        return remove

    @callback
    def _notify_listeners(self) -> None:
        for update_callback in list(self._listeners):
            update_callback()

    @callback
    def _set_connected(self, state: bool) -> None:
        if self.connected != state:
            self.connected = state
            self._notify_listeners()

    @property
    def wanted(self) -> bool:
        """True when the user wants the bike connected (the switch is on)."""
        return self._running

    @callback
    def async_connect(self) -> None:
        """Start connecting and stay connected (reconnecting if dropped)."""
        if self._running:
            return
        self._running = True
        self._task = self.hass.async_create_background_task(
            self._run(), f"echelon_bike {self.address}"
        )
        self._notify_listeners()

    async def async_disconnect(self) -> None:
        """Disconnect and stay disconnected until asked again.

        Waits for the link to actually drop so the bike is freed for the
        Echelon app or QZ before this returns.
        """
        self._running = False
        task = self._task
        self._task = None
        if task:
            task.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await task
        self._set_connected(False)
        self._notify_listeners()

    async def async_start(self) -> None:
        self.async_connect()

    async def async_stop(self) -> None:
        await self.async_disconnect()

    async def _run(self) -> None:
        while self._running:
            try:
                await self._connect_and_listen()
            except asyncio.CancelledError:
                raise
            except Exception as err:  # noqa: BLE001 - keep the loop alive and retry
                _LOGGER.debug("Echelon connection ended: %s", err)
            self._set_connected(False)
            if self._running:
                await asyncio.sleep(RECONNECT_SECONDS)

    async def _connect_and_listen(self) -> None:
        ble_device: BLEDevice | None = bluetooth.async_ble_device_from_address(
            self.hass, self.address, connectable=True
        )
        if ble_device is None:
            _LOGGER.debug("Echelon bike %s not in range yet", self.address)
            return

        service_info = bluetooth.async_last_service_info(
            self.hass, self.address, connectable=True
        )
        self.rssi = service_info.rssi if service_info else None

        disconnected = asyncio.Event()

        def on_disconnect(_client) -> None:
            disconnected.set()

        client = await establish_connection(
            BleakClientWithServiceCache,
            ble_device,
            self.name,
            disconnected_callback=on_disconnect,
        )
        self._client = client
        try:
            self._answered.clear()
            write_char = client.services.get_characteristic(codec.WRITE_UUID)
            self._write_response = not (write_char and "write" not in write_char.properties)
            for uuid in codec.NOTIFY_UUIDS:
                if client.services.get_characteristic(uuid):
                    await client.start_notify(uuid, self._handle_notify)

            # Prompt the bike so it issues its lock challenge if it is locked.
            activation_before = len(self._answered)
            for message in (codec.HELLO, codec.STATUS, codec.HELLO):
                await self._write(client, message)
                await asyncio.sleep(0.3)
            await asyncio.sleep(2.0)
            if len(self._answered) == activation_before:  # not locked: start normally
                await self._write(client, codec.ACTIVATION)

            self._set_connected(True)
            self._last_data = time.monotonic()

            counter = 1
            while self._running and client.is_connected and not disconnected.is_set():
                await self._write(client, codec.poll(counter))
                counter = counter % 255 + 1
                await asyncio.sleep(POLL_SECONDS)
                if time.monotonic() - self._last_data > STALE_SECONDS:
                    _LOGGER.debug("Echelon bike went quiet; reconnecting")
                    break
        finally:
            self._client = None
            try:
                await client.disconnect()
            except Exception:  # noqa: BLE001
                pass

    async def _write(self, client, message: bytes) -> None:
        async with self._write_lock:
            await client.write_gatt_char(
                codec.WRITE_UUID, message, response=self._write_response
            )

    @callback
    def _handle_notify(self, _sender, raw: bytearray) -> None:
        data = bytes(raw)
        self._last_data = time.monotonic()

        if codec.is_challenge(data):
            if data not in self._answered:
                self._answered.add(data)
                self.hass.async_create_task(self._do_unlock(data))
            return

        info = codec.parse_device_info(data)
        if info:
            self.device_info.update(info)
            self._notify_listeners()
            return

        frame = codec.parse(data)
        if frame is None:
            return
        codec.update(self.data, frame)
        self._accumulate_calories()
        self._notify_listeners()

    async def _do_unlock(self, challenge: bytes) -> None:
        reply = codec.unlock_response(challenge)
        if reply is None:
            _LOGGER.warning("Echelon sent a lock challenge we can't answer: %s", challenge.hex())
            return
        client = self._client
        if client is None:
            return
        try:
            await self._write(client, reply)
            await asyncio.sleep(0.5)
            await self._write(client, codec.ACTIVATION)
            _LOGGER.debug("Echelon unlock sent for challenge %s", challenge.hex())
        except Exception as err:  # noqa: BLE001
            _LOGGER.debug("Unlock write failed: %s", err)

    def _accumulate_calories(self) -> None:
        now = time.monotonic()
        watts = self.data.get("power")
        self.data.setdefault("calories", 0.0)  # show 0, not "Unknown", before pedaling
        # Reset the running total when a new ride starts (elapsed goes back to 0).
        if self.data.get("elapsed", 0) <= 1 and self.data.get("calories"):
            self.data["calories"] = 0.0
            self._cal_time = now
        if self._cal_time is not None and watts:
            self.data["calories"] = round(
                self.data.get("calories", 0.0)
                + codec.calories_per_second(watts) * (now - self._cal_time),
                1,
            )
        self._cal_time = now
