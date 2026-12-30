"""A virtual position that walks the route as you pedal, for the map.

A spin bike has no GPS. This follows the shared route (GPX or loop) by the
miles ridden this session, so the map draws a growing trail. It is a visual.
"""
from __future__ import annotations

import time

from homeassistant.components.device_tracker import SourceType, TrackerEntity
from homeassistant.config_entries import ConfigEntry
from homeassistant.core import HomeAssistant, callback
from homeassistant.helpers.entity_platform import AddEntitiesCallback

from . import gpx
from .const import DOMAIN
from .coordinator import EchelonCoordinator
from .sensor import _device_info


async def async_setup_entry(
    hass: HomeAssistant, entry: ConfigEntry, async_add_entities: AddEntitiesCallback
) -> None:
    coordinator: EchelonCoordinator = hass.data[DOMAIN][entry.entry_id]
    async_add_entities([EchelonTracker(coordinator, entry)])


class EchelonTracker(TrackerEntity):
    """A dot that moves along the route as the ride progresses."""

    _attr_has_entity_name = True
    _attr_name = "Virtual position"
    _attr_icon = "mdi:bike"
    _attr_entity_picture = "/echelon_bike/marker.png"

    def __init__(self, coordinator: EchelonCoordinator, entry: ConfigEntry) -> None:
        self.coordinator = coordinator
        self._attr_unique_id = f"{entry.unique_id}_position"
        self._attr_device_info = _device_info(coordinator, entry)
        route = coordinator.route or {}
        points = route.get("points") or [(0.0, 0.0)]
        self._lat, self._lon = points[0]
        self._last_write = 0.0

    @property
    def source_type(self) -> SourceType:
        return SourceType.GPS

    @property
    def latitude(self) -> float:
        return self._lat

    @property
    def longitude(self) -> float:
        return self._lon

    @property
    def location_accuracy(self) -> int:
        return 0  # no accuracy circle around the marker

    @property
    def extra_state_attributes(self) -> dict:
        route = self.coordinator.route or {}
        cumulative = route.get("cumulative") or [0.0]
        return {
            "route_source": route.get("source", "none"),
            "route_total_miles": round(cumulative[-1], 2),
            "ride_miles": round(self.coordinator.data.get("distance_mi") or 0.0, 2),
        }

    def _recompute(self) -> None:
        route = self.coordinator.route
        if not route:
            return
        miles = self.coordinator.data.get("distance_mi") or 0.0
        point = gpx.position_at(
            route["points"], route["cumulative"], miles, route["out_and_back"]
        )
        if point is not None:
            self._lat, self._lon = point

    async def async_added_to_hass(self) -> None:
        self._recompute()
        self.async_on_remove(self.coordinator.async_add_listener(self._handle_update))

    @callback
    def _handle_update(self) -> None:
        self._recompute()
        # Throttle map updates so the trail has fewer, cleaner points.
        now = time.monotonic()
        if now - self._last_write < 3.0:
            return
        self._last_write = now
        self.async_write_ha_state()
