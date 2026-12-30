# Echelon Bike for Home Assistant

**Your Echelon bike's live data on your own dashboard — no phone, no Echelon app, no cloud.**

<picture>
  <source media="(prefers-color-scheme: light)" srcset="images/hero-light.png">
  <img alt="Echelon Ride Card" src="images/hero.png">
</picture>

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
- **The map follows you** — once you connect, the map keeps the bike in view. Drag it to look around,
  then tap **Follow bike** to go back, or tap **Whole route** to see it all. Zooming in or out keeps
  following. To start with the whole route instead, add `follow: false` to the Ride card.
- **Loop length and lap progress** — the Ride card shows which lap you're on, the miles done in
  that lap, and the total miles of the loop (for example, *Lap 3 · 0.85 of 1.41 mi*).
- **Light and dark** — the cards and the map follow your Home Assistant theme automatically.
- **Four drop‑in Lovelace cards**, all auto‑detecting your bike (no entity IDs to type).

### The cards

| | Dark | Light |
|---|---|---|
| **Echelon Ride Card** — map, live stats and lap progress, full‑screen friendly | ![Ride, dark](images/hero.png) | ![Ride, light](images/hero-light.png) |
| **Echelon Stats** — the numbers at a glance | ![Stats, dark](images/stats.png) | ![Stats, light](images/stats-light.png) |
| **Echelon Controls** — connect + switch routes | ![Controls, dark](images/controls.png) | ![Controls, light](images/controls-light.png) |
| **Echelon Graphs** — cadence/power history and miles per day | *(built‑in graphs, auto‑wired)* | *(built‑in graphs, auto‑wired)* |

There is nothing to set for light or dark: the cards switch when your Home Assistant theme does.

---

## Routes

Open **Settings → Devices & Services → Echelon Bike → Configure**:

- **Upload a GPX file** right in the browser.
- **Add a route by URL** — paste a link to a `.gpx` (share routes with friends).
- **Switch** between stored routes with the Route selector (on the Controls card or as an entity).
- **Remove** routes you no longer want.
- **Home loop** — a generated fallback shape centred on a point you choose, in **heart** (default),
  **star**, **figure‑8**, or **oval**.

The marker advances by your true miles. At the end, a loop goes round again. A route that finishes
somewhere else is ridden back to the start, then out again.

### Make your own route

You can draw a route for free at [bikerouter.de](https://bikerouter.de/), a separate website with no
ties to this project:

1. Open the site and move the map to where you want to ride.
2. Choose a bike profile at the top, such as a road bike one.
3. Select the pencil (draw) tool, then click your start, a few places along the way, and your finish.
   The route follows real roads and paths between them.
4. For a loop, click your start point again at the end. If the way back uses the same roads, add a
   point on the road you'd rather take.
5. Select **Download**, set the format to **GPX** and the target device to **Generic**, then select
   **Start Download**.
6. In Home Assistant, go to **Settings → Devices & Services → Echelon Bike → Configure → Upload a GPX
   file** and pick the file. It becomes the active route.

A GPX from another app works too, as long as it contains a track or route.

### Laps

One full pass of the route is one lap. The Ride card's lap miles go back to 0 at the start of each
lap, while **Ride** keeps counting the whole ride. Two things to know:

- On a route that doesn't finish where it starts, riding there is one lap and riding back is the next.
- Switching routes mid‑ride works the lap out again from your total ride miles.

---

## Install

### With HACS (recommended)

1. Open **HACS** in Home Assistant and search for **Echelon Bike**
   ([open it directly](https://my.home-assistant.io/redirect/hacs_repository/?owner=parvez&repository=echelon_bike&category=integration)).
2. Select **Download**, then restart Home Assistant.

HACS also tells you when an update is available.

### Manual copy

Copy the `custom_components/echelon_bike` folder into your Home Assistant `config/custom_components`
directory and restart Home Assistant.

### Add your bike

Go to **Settings → Devices & Services → Add Integration → Echelon Bike** (pedal first so the bike
is awake and advertising).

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
