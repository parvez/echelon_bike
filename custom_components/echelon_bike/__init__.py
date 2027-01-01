"""Echelon Bike integration: read live ride data over Bluetooth."""
from __future__ import annotations

import os

from homeassistant.components.frontend import add_extra_js_url
from homeassistant.components.http import StaticPathConfig
from homeassistant.config_entries import ConfigEntry
from homeassistant.const import Platform
from homeassistant.core import HomeAssistant

from . import route as route_builder
from .const import DOMAIN
from .coordinator import EchelonCoordinator
from .routes_store import RouteStore

CARD_VERSION = "25"
CARD_URL = "/echelon_bike/echelon-ride-card.js"

PLATFORMS = [
    Platform.SENSOR,
    Platform.BINARY_SENSOR,
    Platform.SWITCH,
    Platform.SELECT,
    Platform.DEVICE_TRACKER,
]


def _migrate_gpx_path(hass: HomeAssistant, entry: ConfigEntry, store: RouteStore) -> None:
    """Import a legacy gpx_path file into the store the first time (executor)."""
    if store.routes:
        return
    gpx_path = (entry.options.get("gpx_path") or "").strip()
    if not gpx_path:
        return
    path = gpx_path if os.path.isabs(gpx_path) else hass.config.path(gpx_path)
    if not os.path.isfile(path):
        return
    try:
        with open(path, encoding="utf-8") as handle:
            points = route_builder.points_from_gpx(handle.read())
    except (OSError, ValueError):
        return
    name = os.path.splitext(os.path.basename(path))[0] or "Route"
    store.add(name, points, "upload")


async def _register_card(hass: HomeAssistant) -> None:
    """Serve the custom card from the integration and load it on the frontend."""
    if hass.data.get(f"{DOMAIN}_card_registered"):
        return
    hass.data[f"{DOMAIN}_card_registered"] = True
    # Serve the whole frontend folder so both the card and the map marker load.
    frontend_dir = os.path.join(os.path.dirname(__file__), "frontend")
    await hass.http.async_register_static_paths(
        [StaticPathConfig("/echelon_bike", frontend_dir, False)]
    )
    add_extra_js_url(hass, f"{CARD_URL}?v={CARD_VERSION}")


async def async_setup_entry(hass: HomeAssistant, entry: ConfigEntry) -> bool:
    await _register_card(hass)
    coordinator = EchelonCoordinator(
        hass, entry.data["address"], entry.data.get("name", entry.title)
    )
    store = RouteStore(hass, entry.entry_id)
    await store.async_load()
    await hass.async_add_executor_job(_migrate_gpx_path, hass, entry, store)
    if store.routes and store.active_id is None:
        store.active_id = store.routes[0]["id"]
    await store.async_save()
    coordinator.route_store = store
    # A long GPX has many points to measure, so keep it off the event loop.
    coordinator.route = await hass.async_add_executor_job(
        route_builder.build_active, hass, entry, store
    )
    # Do not connect on load. The bike stays free until the Connection switch
    # is turned on.
    hass.data.setdefault(DOMAIN, {})[entry.entry_id] = coordinator
    await hass.config_entries.async_forward_entry_setups(entry, PLATFORMS)
    entry.async_on_unload(entry.add_update_listener(_apply_options))
    return True


async def _apply_options(hass: HomeAssistant, entry: ConfigEntry) -> None:
    """Swap in the new route or start position without dropping the bike.

    A reload would disconnect Bluetooth and turn the Connection switch off.
    """
    coordinator: EchelonCoordinator = hass.data[DOMAIN][entry.entry_id]
    store = RouteStore(hass, entry.entry_id)
    await store.async_load()
    coordinator.route_store = store
    # A long GPX has many points to measure, so keep it off the event loop.
    coordinator.route = await hass.async_add_executor_job(
        route_builder.build_active, hass, entry, store
    )
    coordinator._notify_listeners()


async def async_unload_entry(hass: HomeAssistant, entry: ConfigEntry) -> bool:
    unloaded = await hass.config_entries.async_unload_platforms(entry, PLATFORMS)
    if unloaded:
        coordinator: EchelonCoordinator = hass.data[DOMAIN].pop(entry.entry_id)
        await coordinator.async_stop()
    return unloaded
