# Echelon Bike for Home Assistant

**Your Echelon bike's live data on your own dashboard — no phone, no Echelon app, no cloud.**

![Echelon Ride Card](images/hero.png)

Echelon's smart bikes stopped talking to third‑party apps after a firmware update that makes
the bike check in with Echelon's servers before it will stream data. This Home Assistant
integration connects to the bike over your existing Bluetooth, performs that unlock locally,
and surfaces everything the bike reports as native Home Assistant entities — all on your
network, nothing sent anywhere.

> Unofficial and not affiliated with, endorsed by, or supported by Echelon. "Echelon" is a
> trademark of its owner; this project uses only a generic bike icon.

---

## What you get

- **Live ride data** — cadence, resistance, Peloton‑equivalent resistance, estimated power,
  speed, distance this ride, lifetime miles, elapsed time, and estimated calories.
- **A Connection switch** — connect on demand and free the bike for other apps when you're done.
- **A virtual route on the map** — pick a GPX and a bike‑shaped marker rides along it by your
  exact miles, with the covered portion highlighted. No real GPS is involved; it's a visual.
- **Four drop‑in Lovelace cards**, all auto‑detecting your bike (no entity IDs to type).

### The cards

| | |
|---|---|
| **Echelon Ride Card** — map + live stats, full‑screen friendly | ![Ride](images/hero.png) |
| **Echelon Stats** — the numbers at a glance | ![Stats](images/stats.png) |
| **Echelon Controls** — connect + switch routes | ![Controls](images/controls.png) |
| **Echelon Graphs** — cadence/power history and miles per day | *(built‑in graphs, auto‑wired)* |

---

## Routes

Open **Settings → Devices & Services → Echelon Bike → Configure**:

- **Upload a GPX file** right in the browser.
- **Add a route by URL** — paste a link to a `.gpx` (share routes with friends).
- **Switch** between stored routes with the Route selector (on the Controls card or as an entity).
- **Remove** routes you no longer want.
- **Home loop** — a generated fallback shape centred on a point you choose, in **heart** (default),
  **star**, **figure‑8**, or **oval**.

The marker advances by your true miles and loops seamlessly at the end.

---

## Install

Copy the `custom_components/echelon_bike` folder into your Home Assistant `config/custom_components`
directory and restart Home Assistant. Then **Settings → Devices & Services → Add Integration →
Echelon Bike** (pedal first so the bike is awake and advertising).

The dashboard cards register themselves — just **Add Card** and pick *Echelon Ride Card*,
*Echelon Stats*, *Echelon Controls*, or *Echelon Graphs*.

**Requirements**

- A Bluetooth adapter reachable by Home Assistant (built‑in, USB, or an ESPHome Bluetooth proxy).
- An Echelon bike in range. Tested with the Connect series; others may work.

---

## Privacy

Everything runs locally on your Home Assistant. The bike has no GPS, so no real location is
collected. The optional map shows a route you provide and centres the Home loop on a coordinate
you set — keep that in mind before sharing a screenshot, the same as any map card.

---

## How it works & credits

- The firmware lock is a challenge/response the bike sends on connect. The unlock algorithm is
  open source, discovered and documented by **Christian Emerson**, and shipped in the
  [QZ (qdomyos‑zwift)](https://github.com/cagnulein/qdomyos-zwift) project.
- The power estimate uses the formula from [snowzach/echbt](https://github.com/snowzach/echbt).
- Road‑following routes come from GPX you export (for example from BRouter / bikerouter.de).

## Disclaimer

Provided as‑is, with no warranty. You are responsible for how you use it with your own
equipment. Reconnecting after an Echelon firmware update is not guaranteed; a future update
could change the protocol again.
