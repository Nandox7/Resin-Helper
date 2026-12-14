# Resin Helper

Checks a sliced Elegoo `.goo` or Chitubox `.ctb` file for support and print problems before you send it to the printer, and shows each problem on a layer-by-layer viewer.

## Use it

1. Double-click `index.html` to open it in Chrome, Edge or Firefox. Nothing needs installing, and your files never leave your computer.
2. Drag a `.goo` or `.ctb` file onto the page, or click **Open .goo / .ctb file**.
3. Click a problem in the list on the left to jump to its layer and zoom to it.

Try it first with `sample-test-print.goo` or `sample-test-print.ctb`. They're the same made-up print, containing one of each problem, in the two formats.

**Keys:** ← → change layer (hold Shift to move 10 layers) · `[` `]` previous/next problem · mouse wheel zooms · drag to pan.

**Supported files**

| File | Supported? |
|---|---|
| Elegoo `.goo` (Saturn 4 / Mars 5 series, exported from Lychee or Chitubox) | Yes |
| Chitubox `.ctb` versions 2–4, unencrypted | Yes |
| Encrypted `.ctb` (newer Chitubox versions), or `.ctb` with scrambled layer data | No. The app says so; open the file in the free [UVtools](https://github.com/sn4k3/UVtools) and use *File › Convert to › .goo* |
| `.cbddlp` / `.photon` | Not yet. Convert with UVtools the same way |

`.ctb` files don't carry a preview image the app can show, so the thumbnail stays empty. Everything else (all checks, the 2D and 3D views, and the report) works the same as for `.goo`.

## 3D view

Click **3D** in the toolbar, then **2D** to switch back. The model is rebuilt from the sliced layers, so what you see is what will actually print, supports included. Problem areas are coloured with the same colours as the 2D view.

- Drag to rotate, right-drag to pan, use the mouse wheel to zoom.
- The blue plane marks the current layer. To move it, use the vertical slider on the right (or its ▲ ▼ buttons, which step 10 layers with Shift), or grab the plane's blue outline (it brightens under the mouse) and drag it up or down.
- Tick **Show only up to this layer** to hide everything above the selected layer. The cut face then shows that layer's exact pixels, in the same colours as the 2D view.
- Double-click the model to centre the view on that spot and jump to its layer. Clicking a problem in the list moves the camera to it.
- **Close-up** (under the layer slider) rebuilds a 6 mm cube around the centre of the view at the print's full resolution: one cube per screen pixel (19 × 24 µm on a Saturn 4 Ultra 12K) and per 0.05 mm layer. Thin slivers, one-layer gaps and the layer steps show exactly as they will print. While a close-up is open, selecting another problem moves the close-up there. **Full model** goes back to the overview.
- The overview 3D model is built from small cubes (about 0.1–0.4 mm, depending on the model's size), so very fine detail is smoothed over: use **Close-up** for full resolution. The full model at full resolution would be over a billion cubes, too much for a browser. The checks themselves always use every pixel of every layer.

## What it checks

| Check | How it's found |
|---|---|
| **Unsupported island** | A piece of resin with nothing under it in the layer below, tracked until it connects to something attached to the plate. The warning says at which layer it joins the model. The first sliver of a bridge, such as a horizontal brace between two supports, is not reported: that means a piece no bigger than 0.5 mm² that joins the plate-connected model within 2 layers. Both limits are under **Thresholds**. |
| **Weak support** | Estimates the peel pull on each part and compares it with the narrowest support cross-section holding it to the plate. Parts with an estimated safety factor below 1× are flagged. |
| **Unsupported overhang** | New resin cured further than 1.5 mm (adjustable) from anything in the layer below. |
| **Suction cup** | A hollow that is closed on the build-plate side and open toward the FEP, so every lift pulls a vacuum on it. Openings in a raft, where the closed side is the build plate itself, are not counted, however thick the raft. |
| **Resin trap** | A hollow that ends up fully closed, with uncured resin sealed inside. |
| **Add supports here** | Finds the parts of the model's underside that are more than 2.5 mm from any support and too flat to hold themselves up (below 22°; on parts already flagged as weakly supported, below 60°). It suggests support points, lowest first and 2.5 mm apart, shown as green markers in both views. The points' coordinates are also listed and included in the CSV report. |
| **Sudden area increase** | The cured area at least doubles and grows by 150 mm² or more in one layer, as with a flat face parallel to the FEP. |
| **Lines on a wall (pixel grid)** | A straight wall a fraction of a degree off the printer's X or Y axis can't be drawn smoothly: its edge jumps one pixel at regular intervals, and the jumps line up from layer to layer into vertical lines on the wall. That was the cause of the lines on the MG996R lid, whose long walls were 0.19° off, giving lines every 5.9 mm. The app samples about 60 layers, finds long straight walls stepping by single pixels at a regular spacing (curved surfaces are ignored), and reports each angle with its line spacing and the rotation about the vertical axis that removes them. Walls at different angles need different rotations. Limits are under **Thresholds**. |
| **Print settings** | Bottom layers, exposure ratio, lift height and speed, layer height, very large layers, small plate contact, damaged layers. | Also flags **anti-aliasing that is off**, judged from the actual layer images, since the header can claim anti-aliasing that wasn't applied (your Lychee files say level 8 but contain no grey pixels). |

All of these limits can be changed under **Thresholds**. **Download report** saves the list as a CSV file.

## Peel force estimate

- **Measured profile (Saturn 4 Ultra, built in), in grams:** fitted jointly to the printer logs of the MG996R lid v3 and v4. v4 was recorded after calibrating the force sensor; v3's older readings convert with a factor of 0.25. Per part, the pull is about 4.0 g per mm² of area plus 3.4 g per mm of edge length along the screen's Y direction, plus a baseline of about 230 g for the whole layer. On top of that:
  - **Extra pull after the bottom layers:** about 35 kg right after the long bottom exposures, fading with time: it halves roughly every 2 minutes (τ ≈ 164 s), counted from the first layer printed at normal exposure. The app finds that layer itself from the file. It uses the bottom and transition layer counts and each layer's exposure, and takes the later of the two, because the printer recomputes the transition steps from the counts. In your files that's layer 9. Fitting by time matched the logs better than fitting by height. The top of the raft and the support bases above it are the most stressed layers (about 18–20 kg, against about 1–1.2 kg in steady printing). You can switch this term off under **Thresholds**.
  - **Tilt speed:** the printer peels the first 50 layers at 36°/s and the rest at 72°/s. At the slower speed the pull is about 0.52× as strong. At layer 50 the measured force jumps by about 50% in both logs.
  - **Accuracy:** typically within about 6.5% on both logs, in steady printing and in the first layers alike (rank correlation 0.80 and 0.87).
- **Safety factor** = support strength ÷ peel pull. Support strength defaults to 280 g per mm² of support cross-section (≈2.7 MPa). That's a lower bound from the v3 print, which came out perfect although its most thinly held part (around Z 9.4 mm) needed about 277 g/mm². v3 now sits at 1.02×, v4 at 1.07×, the original lid at 1.67× and the deliberately under-supported lid at 0.22×. Adjust **Support strength calibration** under **Thresholds** as you learn more: raise it if flagged supports keep printing fine, lower it if supports snap without being flagged.
- **Other printers:** **tilt** (generic: widest cross-section along the peel line) and **lift** (generic: suction from resin flowing back into the gap, solved on a 0.4 mm grid). These are rough, in their own units, until fitted from a log of that printer.

**About the suggested points:** coordinates are the printer's screen X/Y in mm plus the print height Z, not Lychee's model coordinates, so use the markers in the 3D view as a visual guide when placing supports in Lychee. Defaults were tuned so that your Lychee-supported MG996R lid gives no suggestions and the version with supports removed gets suggestions where the lattice was taken out.

## Printer logs

If your printer writes a CSV log of each print (the Saturn 4 Ultra log with columns such as `phase`, `g`, `dl_peak_g` and `z_ret_mm`), load it with **Load printer log** after opening the print's `.goo`, or drop the `.csv` onto the page.

The printer's own `layer` column isn't reliable. Each layer's peel summary is written on the next layer's row, and in long prints most rows end up labelled "layer 1". So the app works out the layers itself: each exposure logs its print height, which gives the layer, and each peel summary belongs to the exposure before it.

The app then:

- shows the measured peel force as dots on the chart, next to the estimate (orange line, log scale);
- checks that the log's layer count matches the file, and compares measured with estimated force and actual with estimated print time;
- adds **Printer log** notes to the problem list for unusual moments: a peel that came free unusually easily, an unusually strong peel, or a sudden jump in the force on the plate between layers (often a part or support breaking off). The plate-force check is reliable only once the plate is clear of the film: below ~10 mm the force swings too much while the resin settles. On the test log it caught a jump of 150 units but not one of 60;
- **Fit peel model to this log** and **Use this log's timing** refit your printer's profile and remember it in this browser (per printer name). **Back to the built-in profile** undoes it. Fit only from logs recorded after calibrating the force sensor, since the model works in grams. If a log reads far off the estimate (an uncalibrated v3-style log reads about 4×), the summary warns you. A single log fits that print closely, but the built-in profile, fitted to two prints, is likely to generalise better.

## Print time

The estimate adds up each layer's own exposure and wait times from the file (so it follows whatever resin profile the file was sliced with) plus the printer's own extra time per layer: start-up, burn-in, transition, the slow-peel first layers and normal layers. For the Saturn 4 Ultra these come from the printer logs. A normal layer takes 4.5 s on top of its exposure and wait, so 8 s in total at 2.5 s exposure and 1 s wait. The first 50 layers peel at half speed. On the v3 print the estimate was 1 h 56 min against 1 h 57 min actual, and on v4 1 h 56 min against 1 h 56 min (Lychee said 1 h 47 min for both). In Lychee's *Print Time Override*, about **120 s** per burn-in layer and **8 s** per normal layer reproduce that total.

## Limits of this prototype

- The `.goo` reader has been checked against real Lychee exports. The `.ctb` reader follows the open catibo specification and gives identical results to the `.goo` reader on the sample print, but hasn't been tried on a real Chitubox or Lychee `.ctb` export yet. If one fails to open or looks wrong, send me the file or the error message.
- The peel estimate for the Saturn 4 Ultra is fitted from two prints of one model, with no resin-temperature data (the vat heater was off). Support strength is still a rough default. Treat weak-support and overhang warnings as "worth a look", not as proof the print will fail. Each printer log you fit makes the estimate better.
- A hollow is only detected when its walls are fully closed in each layer, and only pixels at grey level 128 or above count as cured.

## Files

- `index.html` – the app (one self-contained file)
- `src/core.js` – file reader and all checks
- `src/app.html` – the user interface; `python tools/build.py` combines it, `core.js` and the 3D library into `index.html`
- `src/vendor/` – three.js r147 (MIT licence), built into the app so it works offline
- `tools/make_test_goo.py` – generates the sample `.goo` file
- `tools/make_test_ctb.py` – writes the same sample as an unencrypted `.ctb`
- `tools/test_core.js` – runs the checks from the command line: `node tools/test_core.js file.goo`
- `tools/diff_goo.js` – shows where two exports of the same model differ: `node tools/diff_goo.js a.goo b.goo`
- `tools/parse_log.py` – reads a Saturn 4 Ultra printer log into one row per layer (same layer matching as the app), for your own analysis in Python
