"""A select entity to switch between stored routes."""
from __future__ import annotations

from homeassistant.components.select import SelectEntity
from homeassistant.config_entries import ConfigEntry
from homeassistant.core import HomeAssistant, callback
from homeassistant.helpers.entity_platform import AddEntitiesCallback

from . import route as route_builder
from .const import DOMAIN
from .coordinator import EchelonCoordinator
from .route import HOME_LOOP
from .sensor import _device_info


async def async_setup_entry(
    hass: HomeAssistant, entry: ConfigEntry, async_add_entities: AddEntitiesCallback
) -> None:
    coordinator: EchelonCoordinator = hass.data[DOMAIN][entry.entry_id]
    async_add_entities([EchelonRouteSelect(coordinator, entry)])


class EchelonRouteSelect(SelectEntity):
    _attr_has_entity_name = True
    _attr_name = "Route"
    _attr_icon = "mdi:map-marker-path"

    def __init__(self, coordinator: EchelonCoordinator, entry: ConfigEntry) -> None:
        self.coordinator = coordinator
        self.entry = entry
        self._attr_unique_id = f"{entry.unique_id}_route_select"
        self._attr_device_info = _device_info(coordinator, entry)

    @property
    def _store(self):
        return self.coordinator.route_store

    @property
    def options(self) -> list[str]:
        return [HOME_LOOP] + (self._store.names() if self._store else [])

    @property
    def current_option(self) -> str:
        active = self._store.active() if self._store else None
        return active["name"] if active else HOME_LOOP

    async def async_select_option(self, option: str) -> None:
        store = self._store
        if option == HOME_LOOP:
            store.set_active(None)
        else:
            record = store.by_name(option)
            if record:
                store.set_active(record["id"])
        await store.async_save()
        self.coordinator.route = await self.hass.async_add_executor_job(
            route_builder.build_active, self.hass, self.entry, store
        )
        self.coordinator._notify_listeners()  # refresh tracker + route sensor + card
        self.async_write_ha_state()

    async def async_added_to_hass(self) -> None:
        self.async_on_remove(self.coordinator.async_add_listener(self.async_write_ha_state))
