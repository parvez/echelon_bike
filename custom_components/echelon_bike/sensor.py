"""Sensors for the Echelon bike."""
from __future__ import annotations

from dataclasses import dataclass
from collections.abc import Callable

from homeassistant.components.sensor import (
    RestoreSensor,
    SensorDeviceClass,
    SensorEntity,
    SensorEntityDescription,
    SensorStateClass,
)
from homeassistant.config_entries import ConfigEntry
from homeassistant.const import (
    PERCENTAGE,
    REVOLUTIONS_PER_MINUTE,
    EntityCategory,
    UnitOfEnergy,
    UnitOfLength,
    UnitOfPower,
    UnitOfSpeed,
    UnitOfTime,
)
from homeassistant.core import HomeAssistant, callback
from homeassistant.helpers.entity_platform import AddEntitiesCallback

from .const import DOMAIN
from .coordinator import EchelonCoordinator


@dataclass(frozen=True, kw_only=True)
class EchelonSensor(SensorEntityDescription):
    """A sensor plus how to pull its value from the coordinator."""

    value: Callable[[EchelonCoordinator], float | int | str | None]


SENSORS: tuple[EchelonSensor, ...] = (
    EchelonSensor(
        key="cadence",
        name="Cadence",
        native_unit_of_measurement=REVOLUTIONS_PER_MINUTE,
        state_class=SensorStateClass.MEASUREMENT,
        icon="mdi:fan",
        value=lambda c: c.data.get("cadence"),
    ),
    EchelonSensor(
        key="resistance",
        name="Resistance",
        state_class=SensorStateClass.MEASUREMENT,
        icon="mdi:knob",
        value=lambda c: c.data.get("resistance"),
    ),
    EchelonSensor(
        key="peloton_resistance",
        name="Peloton resistance",
        native_unit_of_measurement=PERCENTAGE,
        state_class=SensorStateClass.MEASUREMENT,
        icon="mdi:bike",
        value=lambda c: c.data.get("peloton_resistance"),
    ),
    EchelonSensor(
        key="power",
        name="Power",
        device_class=SensorDeviceClass.POWER,
        native_unit_of_measurement=UnitOfPower.WATT,
        state_class=SensorStateClass.MEASUREMENT,
        value=lambda c: c.data.get("power"),
    ),
    EchelonSensor(
        key="speed",
        name="Speed",
        device_class=SensorDeviceClass.SPEED,
        native_unit_of_measurement=UnitOfSpeed.MILES_PER_HOUR,
        state_class=SensorStateClass.MEASUREMENT,
        value=lambda c: c.data.get("speed"),
    ),
    EchelonSensor(
        key="distance",
        name="Distance this ride",
        device_class=SensorDeviceClass.DISTANCE,
        native_unit_of_measurement=UnitOfLength.MILES,
        state_class=SensorStateClass.TOTAL_INCREASING,
        suggested_display_precision=2,
        icon="mdi:map-marker-distance",
        value=lambda c: c.data.get("distance_mi"),
    ),
    EchelonSensor(
        key="elapsed",
        name="Elapsed time",
        device_class=SensorDeviceClass.DURATION,
        native_unit_of_measurement=UnitOfTime.SECONDS,
        state_class=SensorStateClass.MEASUREMENT,
        value=lambda c: c.data.get("elapsed"),
    ),
    EchelonSensor(
        key="calories",
        name="Calories",
        device_class=SensorDeviceClass.ENERGY,
        native_unit_of_measurement=UnitOfEnergy.KILO_CALORIE,
        state_class=SensorStateClass.TOTAL_INCREASING,
        suggested_display_precision=0,
        icon="mdi:fire",
        value=lambda c: c.data.get("calories"),
    ),
    EchelonSensor(
        key="rssi",
        name="Signal strength",
        device_class=SensorDeviceClass.SIGNAL_STRENGTH,
        native_unit_of_measurement="dBm",
        state_class=SensorStateClass.MEASUREMENT,
        entity_category=EntityCategory.DIAGNOSTIC,
        entity_registry_enabled_default=False,
        value=lambda c: c.rssi,
    ),
)


async def async_setup_entry(
    hass: HomeAssistant, entry: ConfigEntry, async_add_entities: AddEntitiesCallback
) -> None:
    coordinator: EchelonCoordinator = hass.data[DOMAIN][entry.entry_id]
    entities: list = [EchelonSensorEntity(coordinator, entry, d) for d in SENSORS]
    entities.append(EchelonOdometer(coordinator, entry))
    entities.append(EchelonRouteSensor(coordinator, entry))
    async_add_entities(entities)


class EchelonSensorEntity(SensorEntity):
    """One reading from the bike."""

    _attr_has_entity_name = True
    entity_description: EchelonSensor

    def __init__(
        self, coordinator: EchelonCoordinator, entry: ConfigEntry, description: EchelonSensor
    ) -> None:
        self.coordinator = coordinator
        self.entity_description = description
        self._attr_unique_id = f"{entry.unique_id}_{description.key}"
        self._attr_device_info = _device_info(coordinator, entry)

    @property
    def native_value(self):
        if self.entity_description.key == "rssi":
            return self.coordinator.rssi
        if not self.coordinator.connected:
            return 0  # show 0 instead of "unavailable" when the bike is off
        value = self.entity_description.value(self.coordinator)
        return 0 if value is None else value

    @property
    def available(self) -> bool:
        if self.entity_description.key == "rssi":
            return self.coordinator.rssi is not None
        return True

    async def async_added_to_hass(self) -> None:
        self.async_on_remove(self.coordinator.async_add_listener(self.async_write_ha_state))


class EchelonOdometer(RestoreSensor):
    """Lifetime miles ridden, summed across every ride and kept over restarts."""

    _attr_has_entity_name = True
    _attr_name = "Total distance"
    _attr_device_class = SensorDeviceClass.DISTANCE
    _attr_native_unit_of_measurement = UnitOfLength.MILES
    _attr_state_class = SensorStateClass.TOTAL_INCREASING
    _attr_suggested_display_precision = 1
    _attr_icon = "mdi:counter"

    def __init__(self, coordinator: EchelonCoordinator, entry: ConfigEntry) -> None:
        self.coordinator = coordinator
        self._attr_unique_id = f"{entry.unique_id}_total_distance"
        self._attr_device_info = _device_info(coordinator, entry)
        self._total = 0.0
        self._last_ride: float | None = None

    @property
    def native_value(self) -> float:
        return round(self._total, 2)

    async def async_added_to_hass(self) -> None:
        await super().async_added_to_hass()
        try:
            last = await self.async_get_last_sensor_data()
            if last is not None and last.native_value is not None:
                self._total = float(last.native_value)
        except (TypeError, ValueError, AttributeError):
            self._total = 0.0
        self.async_on_remove(self.coordinator.async_add_listener(self._handle_update))

    @callback
    def _handle_update(self) -> None:
        ride = self.coordinator.data.get("distance_mi")
        if ride is None:
            return
        # The bike's per-ride counter climbs, then drops to ~0 on a new ride.
        # Add only the forward movement; a drop means a fresh ride started.
        if self._last_ride is not None and ride >= self._last_ride:
            self._total += ride - self._last_ride
        self._last_ride = ride
        self.async_write_ha_state()


class EchelonRouteSensor(SensorEntity):
    """Holds the route polyline for the card's map highlight. Static."""

    _attr_has_entity_name = True
    _attr_name = "Route"
    _attr_icon = "mdi:map-marker-path"
    _attr_entity_category = EntityCategory.DIAGNOSTIC

    def __init__(self, coordinator: EchelonCoordinator, entry: ConfigEntry) -> None:
        self.coordinator = coordinator
        self._attr_unique_id = f"{entry.unique_id}_route"
        self._attr_device_info = _device_info(coordinator, entry)

    @property
    def native_value(self):
        route = self.coordinator.route
        return route.get("source") if route else None

    @property
    def extra_state_attributes(self) -> dict:
        route = self.coordinator.route
        if not route:
            return {}
        points = route["points"]
        step = max(1, len(points) // 250)  # keep the attribute small
        thinned = [[round(lat, 6), round(lon, 6)] for lat, lon in points[::step]]
        finish = [round(points[-1][0], 6), round(points[-1][1], 6)]
        if thinned[-1] != finish:
            thinned.append(finish)  # thinning can skip the end of the route
        return {
            "points": thinned,
            # 4 decimals: the card divides by this to count laps.
            "total_miles": round(route["cumulative"][-1], 4),
            "out_and_back": route["out_and_back"],
            "route_name": route.get("name"),
        }

    async def async_added_to_hass(self) -> None:
        self.async_on_remove(self.coordinator.async_add_listener(self.async_write_ha_state))


def _device_info(coordinator: EchelonCoordinator, entry: ConfigEntry):
    from homeassistant.helpers.device_registry import DeviceInfo

    return DeviceInfo(
        connections={("bluetooth", coordinator.address)},
        identifiers={(DOMAIN, entry.unique_id)},
        name=coordinator.name,
        manufacturer="Echelon",
        model="Connect Bike",
        hw_version=coordinator.device_info.get("hw_version"),
        sw_version=coordinator.device_info.get("fw_version"),
    )
