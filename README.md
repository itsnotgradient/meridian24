<p align="center">
  <img src="docs/banner-dark.png" alt="Meridian 24 banner" width="820">
</p>

<p align="center">
  <b>The flight bag on its own.</b><br>
  Plan, charts, live navigation, weather, checklists, notes and flight records in one native Windows app for Pilot Training Flight Simulator.
</p>

## What is Meridian 24?

Meridian 24 is a standalone electronic flight bag (EFB) for Pilot Training Flight Simulator (PTFS). It gives you one tablet for the whole flight: plan the route, read the charts, follow the aircraft on the map, check the weather, work through the checklist, write notes and save the flight record.

It is the EFB only. It does not fly the aircraft. It gives no warnings, no stall alerts, no GPWS and no radio controls.

> **For flight simulation only.** Do not use Meridian 24 for real-world navigation or flight planning.

## Screenshots

| Plan | Navigation |
| --- | --- |
| ![Flight plan page](docs/screenshots/plan.png) | ![Navigation map with route and curved approach](docs/screenshots/navigation.png) |

| Charts | Weather |
| --- | --- |
| ![Charts page with airport plate](docs/screenshots/charts.png) | ![Weather page with METAR and ATIS](docs/screenshots/weather.png) |

| Checklist | Records |
| --- | --- |
| ![Checklist page](docs/screenshots/checklist.png) | ![Flight records page](docs/screenshots/records.png) |

## Features

- **Plan** — Build an IFR or VFR flight plan: departure and arrival, runways, wake category, flight level, SID, STAR, approach and route. Review the route and approach fixes, export or import plans, and keep a draft that survives a restart.
- **Charts** — Read PTFS ground charts, AeroNav plates (SID, STAR, approach, taxi and reference), and community enroute and VFR charts. Switch between the whole library and **PACK** for the charts your filed plan needs. Zoom, rotate and add notes to a plate.
- **Navigation** — Follow live 24data traffic and your own aircraft on a draggable, zoomable map. See your route, curved RNP approach paths, airport ground layers, distance scale and compass. Add your own **Skyart** image over the map.
- **Weather** — Check live METARs and ATIS for each airport. Listen to ATIS with the offline Piper voice.
- **Checklist** — Work through aircraft flows for exterior inspection, start, takeoff, after takeoff, approach, landing and shutdown.
- **Notes** — Keep one scratchpad that saves as you type, plus notes pinned to charts.
- **Records** — Keep an album of finished flights with airline tails, aircraft photographs, totals, search and filters. Export or import the log.
- **Tools** — Use the Zulu and local clock, flight timer, flight recorder and optional Discord voice bridge for changing frequencies from the tablet.
- **Themes** — Choose dark, light, Auto (light from 08:00 to 20:00, dark otherwise) or follow Windows.
- **Desktop rail** — The app parks as a small Meridian rail in the bottom-left corner. Click it to slide out the tablet. Move and resize it from the settings button.

## Download and run

1. Open the **Releases** page of this repository.
2. Download `Meridian24.exe` from the **rc-v1.0** release.
3. Put the file in any folder and double-click it.
4. Click the **Meridian** rail at the bottom-left corner to open the tablet. Click it again to close it.

The window has no title bar. Open the settings button (the half-filled circle) and choose **Move & resize** to move or resize it. The app remembers the size and snaps to screen corners.

**Requirements:** Windows 10 or 11 and the Microsoft Edge WebView2 Runtime. Windows 11 includes WebView2. Windows 10 can install it from Microsoft for free.

**About SmartScreen:** rc-v1.0 is not code-signed yet. Windows SmartScreen can show “Windows protected your PC” on the first download. If you downloaded the file from this repository’s Releases page, click **More info**, then **Run anyway**. Code signing with a trusted certificate will show the publisher name and help build SmartScreen reputation in future releases.

To close the app from a terminal, run:

```powershell
Meridian24.exe --stop
```

## Run from source

Meridian 24 needs Python 3.10 or newer and the WebView2 runtime. Run these commands in the repository folder.

```powershell
pip install -r requirements.txt
python meridian24.pyw
```

The window parks as the rail in the bottom-left corner. Click the rail to open the tablet. To close it from another terminal:

```powershell
python meridian24.pyw --stop
```

Meridian 24 has no browser or static-host version. The engine serves the page only to its own app window on loopback.

The recorder uses the bundled `ffmpeg` from `imageio-ffmpeg`. The offline ATIS voice uses the bundled Piper model in `assets/tts/`.

## Build the Windows `.exe`

The build uses `Meridian24.spec` and `Meridian24.version` from the release project folder (they sit next to the `src` folder). Install PyInstaller, then run this from that folder:

```powershell
pip install pyinstaller
python -m PyInstaller --clean --noconfirm --distpath bin --workpath "$TEMP/meridian24-build" Meridian24.spec
```

The spec bundles the app icon, version details, assets and offline voice. UPX is off to reduce false antivirus warnings. The result is `bin/Meridian24.exe`.

## Where it keeps files

| What | Where |
| --- | --- |
| App data: draft, Skyart, notes, plans, flights | `%LOCALAPPDATA%\Meridian24App\data\` in the `.exe`; `assets\data\` from source |
| Window profile | `%LOCALAPPDATA%\Meridian24App\webview\` |
| Recorder clips and evidence package | `%USERPROFILE%\Videos\clips\` |
| Discord voice bridge credentials | `%LOCALAPPDATA%\Meridian24\voice-bridge\` |

A new install starts with an empty bag: no draft, notes, plans, flights or Skyart image. The repository does not ship those files. In source mode, the app creates them in `assets/data/` when you first use them.

Notes, plans and flight records stay on your PC. Live traffic and weather come from the 24data feed and need an internet connection.

## Project layout

```text
README.md               this file
RELEASE_NOTES.md        rc-v1.0 release notes
LICENSE                 GNU GPL v3.0 license text
docs/                   README images and screenshots
meridian24.pyw          desktop entry point
requirements.txt        Python dependencies
engine/                 Python engine, desktop shell and local server
ui/                     tablet page, styles and scripts
assets/                 charts, data, photos, airlines, maps, sounds and TTS
  charts/aeronav/       AeroNav plates and documents (sweet_kid)
  charts/other/         hand-added enroute and VFR charts
  charts/airports/      PTFS ground charts
```

## Credits

Meridian 24 uses community charts, data and artwork:

- PTFS ground charts by **AutumnHTDG** and **MJ-Gaming**
- AeroNav plates and documents by **sweet_kid** at [aeronav.space](https://aeronav.space)
- Other charts, kept in `assets/charts/other/`: enroute charts by **formicacidgd** and **WilleK10**, and the VFR traffic pattern by the **FAA** (public domain)
- PTFS data from **ptfst-db** by **awdev** and **formicacid**
- Airline tail art, aircraft photographs and fonts from their contributors
- Offline voice with **Piper** and the `en_US-joe-medium` voice model (CC0)

The full credits are in the app under **Credits**. Meridian 24 is not affiliated with Roblox, Pilot Training Flight Simulator, or any airline.

## License

Copyright (c) 2027 Gradient (Meridian24).

Meridian 24 is free software under the **GNU General Public License v3.0 or later**. You can redistribute it and/or modify it under those terms. It comes with no warranty.

See [LICENSE](LICENSE) for the full text.
