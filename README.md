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
| **Print settings** | Bottom layers, exposure ratio, lift height and speed, layer height, very large layers, small plate contact, damaged layers. |

All of these limits can be changed under **Thresholds**. **Download report** saves the list as a CSV file.

## Peel force estimate

- **Measured profile (Saturn 4 Ultra, built in):** fitted from a real printer log of your MG996R lid. Per part, the pull is a little area plus mostly edge length along the screen's Y direction, since the film peels edge-first. The whole layer adds a constant baseline and an extra pull while the build plate is still close to the film. That extra pull fades with height, roughly halving every 0.45 mm, and is negligible above ~2 mm. In the test print it made the top of the raft and the support bases the most stressed layers. You can switch that term off under **Thresholds** if a print without a raft shows it's really sensor drift. On the log it came from, the model tracks the measured force with a rank correlation of 0.78 (0.72 once the build plate is clear of the film).
- **Units:** the printer's force sensor isn't calibrated, so forces are in the log's own units, and only relative values mean anything. The safety factor turns them into a margin using the support-strength calibration.
- **Other printers:** **tilt** (generic: widest cross-section along the peel line) and **lift** (generic: suction from resin flowing back into the gap, solved on a 0.4 mm grid). These are rough until fitted from a log of that printer.
- **Safety factor** = support strength ÷ peel pull. **Support strength calibration** under **Thresholds** is still a rough default: raise it if flagged supports keep printing fine, lower it if supports snap without being flagged.

**About the suggested points:** coordinates are the printer's screen X/Y in mm plus the print height Z, not Lychee's model coordinates, so use the markers in the 3D view as a visual guide when placing supports in Lychee. Defaults were tuned so that your Lychee-supported MG996R lid gives no suggestions and the version with supports removed gets suggestions where the lattice was taken out.

## Printer logs

If your printer writes a CSV log of each print (the Saturn 4 Ultra log with columns such as `layer`, `phase`, `g` and `dl_peak_g`), load it with **Load printer log** after opening the print's `.goo`, or drop the `.csv` onto the page. The app then:

- shows the measured peel force as dots on the chart, next to the estimate (orange line, log scale);
- checks that the log's layer count matches the file, and compares measured with estimated force and actual with estimated print time;
- adds **Printer log** notes to the problem list for unusual moments: a peel that came free unusually easily, an unusually strong peel, or a sudden jump in the force on the plate between layers (often a part or support breaking off). The plate-force check is reliable only once the plate is clear of the film: below ~10 mm the force swings too much while the resin settles. On the test log it caught a jump of 150 units but not one of 60;
- **Fit peel model to this log** and **Use this log's timing** refit your printer's profile and remember it in this browser (per printer name). **Back to the built-in profile** undoes it.

## Print time

The estimate adds up each layer's own exposure and wait times from the file (so it follows whatever resin profile the file was sliced with) plus the printer's own extra time per layer: start-up, burn-in, transition, the slow-peel first layers and normal layers. For the Saturn 4 Ultra these come from the test log. A normal layer takes 4.5 s on top of its exposure and wait, so 8 s in total at 2.5 s exposure and 1 s wait. The first 50 layers peel at half speed. On the test print the estimate was 1 h 56 min against 1 h 57 min actual (Lychee said 1 h 47 min). In Lychee's *Print Time Override*, about **120 s** per burn-in layer and **8 s** per normal layer reproduce that total.

## Limits of this prototype

- The `.goo` reader has been checked against real Lychee exports. The `.ctb` reader follows the open catibo specification and gives identical results to the `.goo` reader on the sample print, but hasn't been tried on a real Chitubox or Lychee `.ctb` export yet. If one fails to open or looks wrong, send me the file or the error message.
- The peel estimate for the Saturn 4 Ultra is fitted from a single printer log of one model, with an uncalibrated force sensor and no resin-temperature data. Support strength is still a rough default. Treat weak-support and overhang warnings as "worth a look", not as proof the print will fail. Each printer log you fit makes the estimate better.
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
