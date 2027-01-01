"""Config flow: find the bike over Bluetooth and add it."""
from __future__ import annotations

from typing import Any

import aiohttp
import voluptuous as vol

from homeassistant.components.bluetooth import (
    BluetoothServiceInfoBleak,
    async_discovered_service_info,
)
from homeassistant.components.file_upload import process_uploaded_file
from homeassistant.config_entries import (
    ConfigEntry,
    ConfigFlow,
    ConfigFlowResult,
    OptionsFlow,
)
from homeassistant.core import callback
from homeassistant.helpers import selector
from homeassistant.helpers.aiohttp_client import async_get_clientsession

from . import route as route_builder
from .const import DOMAIN, NAME_PREFIX
from .routes_store import RouteStore

MAX_GPX_BYTES = 8_000_000


def _is_echelon(name: str | None) -> bool:
    return bool(name and name.upper().startswith(NAME_PREFIX))


class EchelonConfigFlow(ConfigFlow, domain=DOMAIN):
    """Handle discovery and manual add."""

    VERSION = 1

    def __init__(self) -> None:
        self._discovered: dict[str, str] = {}  # address -> name

    @staticmethod
    @callback
    def async_get_options_flow(config_entry: ConfigEntry) -> OptionsFlow:
        return EchelonOptionsFlow()

    async def async_step_bluetooth(
        self, discovery_info: BluetoothServiceInfoBleak
    ) -> ConfigFlowResult:
        if not _is_echelon(discovery_info.name):
            return self.async_abort(reason="not_supported")
        await self.async_set_unique_id(discovery_info.address)
        self._abort_if_unique_id_configured()
        self._discovered = {discovery_info.address: discovery_info.name}
        self.context["title_placeholders"] = {"name": discovery_info.name}
        return await self.async_step_confirm()

    async def async_step_confirm(
        self, user_input: dict[str, Any] | None = None
    ) -> ConfigFlowResult:
        address, name = next(iter(self._discovered.items()))
        if user_input is not None:
            return self.async_create_entry(title=name, data={"address": address, "name": name})
        return self.async_show_form(
            step_id="confirm", description_placeholders={"name": name}
        )

    async def async_step_user(
        self, user_input: dict[str, Any] | None = None
    ) -> ConfigFlowResult:
        if user_input is not None:
            address = user_input["address"]
            await self.async_set_unique_id(address, raise_on_progress=False)
            self._abort_if_unique_id_configured()
            name = self._discovered.get(address, address)
            return self.async_create_entry(title=name, data={"address": address, "name": name})

        current = self._async_current_ids()
        choices = {
            info.address: f"{info.name} ({info.address})"
            for info in async_discovered_service_info(self.hass)
            if _is_echelon(info.name) and info.address not in current
        }
        self._discovered = {
            info.address: info.name
            for info in async_discovered_service_info(self.hass)
            if _is_echelon(info.name)
        }
        if not choices:
            return self.async_abort(reason="no_devices_found")
        return self.async_show_form(
            step_id="user",
            data_schema=vol.Schema({vol.Required("address"): vol.In(choices)}),
        )


class EchelonOptionsFlow(OptionsFlow):
    """Manage routes: upload a GPX, add one by URL, switch, remove, set start."""

    async def _load_store(self) -> RouteStore:
        store = RouteStore(self.hass, self.config_entry.entry_id)
        await store.async_load()
        return store

    def _finish(self) -> ConfigFlowResult:
        # Bump a revision so the update listener rebuilds from the saved store.
        options = dict(self.config_entry.options)
        options["_rev"] = int(options.get("_rev", 0)) + 1
        return self.async_create_entry(title="", data=options)

    async def async_step_init(self, user_input=None) -> ConfigFlowResult:
        return self.async_show_menu(
            step_id="init",
            menu_options=["add_file", "add_url", "remove", "location"],
        )

    async def async_step_add_file(self, user_input=None) -> ConfigFlowResult:
        errors: dict[str, str] = {}
        if user_input is not None:
            try:
                def _read(file_id: str) -> str:
                    with process_uploaded_file(self.hass, file_id) as path:
                        return path.read_text(encoding="utf-8")

                text = await self.hass.async_add_executor_job(_read, user_input["file"])
                points = await self.hass.async_add_executor_job(
                    route_builder.points_from_gpx, text
                )
                store = await self._load_store()
                store.add(user_input.get("name", ""), points, "upload")
                await store.async_save()
                return self._finish()
            except Exception:  # noqa: BLE001
                errors["base"] = "invalid_gpx"
        schema = vol.Schema(
            {
                vol.Required("file"): selector.FileSelector(
                    selector.FileSelectorConfig(accept=".gpx")
                ),
                vol.Optional("name", default=""): selector.TextSelector(),
            }
        )
        return self.async_show_form(step_id="add_file", data_schema=schema, errors=errors)

    async def async_step_add_url(self, user_input=None) -> ConfigFlowResult:
        errors: dict[str, str] = {}
        if user_input is not None:
            url = user_input["url"].strip()
            try:
                session = async_get_clientsession(self.hass)
                async with session.get(
                    url, timeout=aiohttp.ClientTimeout(total=20)
                ) as resp:
                    resp.raise_for_status()
                    # Stop at the limit instead of downloading whatever is there.
                    raw = bytearray()
                    async for chunk in resp.content.iter_chunked(65536):
                        raw += chunk
                        if len(raw) > MAX_GPX_BYTES:
                            raise ValueError("file too large")
                text = raw.decode("utf-8")
                points = await self.hass.async_add_executor_job(
                    route_builder.points_from_gpx, text
                )
                name = user_input.get("name") or url.rsplit("/", 1)[-1].replace(".gpx", "")
                store = await self._load_store()
                store.add(name, points, "url")
                await store.async_save()
                return self._finish()
            except Exception:  # noqa: BLE001
                errors["base"] = "fetch_failed"
        schema = vol.Schema(
            {
                vol.Required("url"): selector.TextSelector(),
                vol.Optional("name", default=""): selector.TextSelector(),
            }
        )
        return self.async_show_form(step_id="add_url", data_schema=schema, errors=errors)

    async def async_step_remove(self, user_input=None) -> ConfigFlowResult:
        store = await self._load_store()
        if not store.routes:
            return self.async_abort(reason="no_routes")
        if user_input is not None:
            record = store.by_name(user_input["route"])
            if record:
                store.remove(record["id"])
                await store.async_save()
            return self._finish()
        schema = vol.Schema({vol.Required("route"): vol.In(store.names())})
        return self.async_show_form(step_id="remove", data_schema=schema)

    async def async_step_location(self, user_input=None) -> ConfigFlowResult:
        if user_input is not None:
            options = dict(self.config_entry.options)
            options["location"] = user_input["location"]
            options["loop_shape"] = user_input.get("loop_shape", "heart")
            options["_rev"] = int(options.get("_rev", 0)) + 1
            return self.async_create_entry(title="", data=options)
        current = self.config_entry.options.get("location") or {
            "latitude": self.hass.config.latitude,
            "longitude": self.hass.config.longitude,
            "radius": 400,
        }
        schema = vol.Schema(
            {
                vol.Required("location", default=current): selector.LocationSelector(
                    selector.LocationSelectorConfig(radius=True)
                ),
                vol.Optional(
                    "loop_shape",
                    default=self.config_entry.options.get("loop_shape", "heart"),
                ): selector.SelectSelector(
                    selector.SelectSelectorConfig(
                        options=["heart", "star", "figure8", "oval"],
                        translation_key="loop_shape",
                    )
                ),
            }
        )
        return self.async_show_form(step_id="location", data_schema=schema)
