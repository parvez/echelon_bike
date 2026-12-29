"""A switch to connect to / disconnect from the bike on demand."""
from __future__ import annotations

from typing import Any

from homeassistant.components.switch import SwitchEntity, SwitchDeviceClass
from homeassistant.config_entries import ConfigEntry
from homeassistant.core import HomeAssistant
from homeassistant.helpers.entity_platform import AddEntitiesCallback

from .const import DOMAIN
from .coordinator import EchelonCoordinator
from .sensor import _device_info


async def async_setup_entry(
    hass: HomeAssistant, entry: ConfigEntry, async_add_entities: AddEntitiesCallback
) -> None:
    coordinator: EchelonCoordinator = hass.data[DOMAIN][entry.entry_id]
    async_add_entities([EchelonConnectionSwitch(coordinator, entry)])


class EchelonConnectionSwitch(SwitchEntity):
    """On keeps the bike connected (and streaming); off frees it for other apps."""

    _attr_has_entity_name = True
    _attr_name = "Connection"
    _attr_device_class = SwitchDeviceClass.SWITCH
    _attr_icon = "mdi:bluetooth-connect"

    def __init__(self, coordinator: EchelonCoordinator, entry: ConfigEntry) -> None:
        self.coordinator = coordinator
        self._attr_unique_id = f"{entry.unique_id}_connection"
        self._attr_device_info = _device_info(coordinator, entry)

    @property
    def is_on(self) -> bool:
        return self.coordinator.wanted

    @property
    def available(self) -> bool:
        return True

    async def async_turn_on(self, **kwargs: Any) -> None:
        self.coordinator.async_connect()

    async def async_turn_off(self, **kwargs: Any) -> None:
        await self.coordinator.async_disconnect()

    async def async_added_to_hass(self) -> None:
        self.async_on_remove(self.coordinator.async_add_listener(self.async_write_ha_state))
