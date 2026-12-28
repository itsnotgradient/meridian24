# The flight bag's typefaces

The tablet's interface is set in **Inter**, because it is the closest freely
licensed face to the system font a first-party iPad app uses: a screen-first
grotesque with a tall x-height, real tabular figures and the weights to hold up
at eight pixels. Every label, value and raw text uses this one face.

It is bundled, never fetched: the bag has to work with no network.

| file | family | license |
|---|---|---|
| `InterVariable.woff2` | Meridian Sans (Inter, variable 100-900) | SIL OFL 1.1 - `INTER-LICENSE.txt` |

The `@font-face` family is named `Meridian Sans` on purpose: the instrument
displays' own stack mentions `Inter` as a first choice, and the tablet's
bundled face must not change their type.

- Inter: https://github.com/rsms/inter

# Display-EIS-A320.ttf

The PFD and ECAM text uses **FBW Display-EIS**, the Airbus EIS display
typeface recreated by the FlyByWire A32NX project. It is the font the A32NX
draws its PFD tapes, FMA and E/WD with, which is why the digits and labels
here look like the aircraft rather than like a web font.

- Project: FlyByWire Simulations, A32NX
- Upstream file: `fbw-a32nx/src/base/flybywire-aircraft-a320-neo/html_ui/Fonts/fbw-a32nx/ECAMFontRegular.ttf`
- Source: https://github.com/flybywiresim/aircraft
- Font name: `FBW Display-EIS` / `Display-EIS-A320`
- License: **GNU GPL v3.0** (declared in `ECAMFontRegular_Source.sfd`)

`Display-EIS-A320.ttf` is an unmodified copy of that file. The full license is
in `GPL-3.0.txt`. The font is a separate asset: it is loaded by the browser,
not linked into the application code.

## It is a display font, not a text font

The face carries capitals, digits and the symbols the ECAM actually uses
(`% ° + - . / : ; > @ & ( ) *`). Its lowercase, and much of the rest of the
punctuation (`,` `'` `?` `!` and the middot), are mapped but have empty
outlines: they take space and draw nothing. That is why every string set in
this face is kept to capitals, digits and the symbols above, with commas and
middots written as a slash, and characters the face cannot draw are dropped.
Body copy and the card titles use the app's own type instead.
