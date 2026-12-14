"""Rebuild per-layer data from a Saturn 4 Ultra print log without trusting its `layer` column.
Each exposure run's first row carries the print height (z_ret_mm) -> layer = round(z / layer_height) - 1.
A release summary (dl_peak_g) belongs to the most recent exposure before it; wait rows belong to the next exposure."""
import pandas as pd, numpy as np

def parse(path, layer_height=0.05):
    df = pd.read_csv(path, skiprows=[1])
    rows = df.to_dict('records')
    layers = {}            # layer -> dict
    seq = -1               # running exposure count (fallback when z is missing)
    cur = None             # layer of the most recent exposure
    pending_wait = []      # wait rows waiting for the next exposure
    cycle_start = None
    prev_phase = None
    for r in rows:
        ph, t = r['phase'], r['t_s']
        if ph == 'wait':
            if prev_phase != 'wait' and cycle_start is None: cycle_start = t
            pending_wait.append(r['g'])
        if ph == 'exposure' and prev_phase != 'exposure':
            seq += 1
            z = r.get('z_ret_mm')
            L = int(round(z / layer_height)) - 1 if pd.notna(z) else seq
            seq = L
            cur = L
            d = layers.setdefault(L, {})
            d['expo_start'] = t
            d['cycle_start'] = cycle_start if cycle_start is not None else t
            d['wait_g'] = list(pending_wait)
            d['z'] = z
            pending_wait, cycle_start = [], None
        if pd.notna(r.get('dl_peak_g')) and cur is not None:
            d = layers[cur]
            d['peak'] = r['dl_peak_g']; d['sep_deg'] = r['sep_deg']; d['kind'] = r['sep_kind']
            d['speed'] = r['rel_v1']
        # the measured exposure time is on the first row after the exposure
        if prev_phase == 'exposure' and ph != 'exposure' and cur is not None and pd.notna(r.get('expo_used')):
            layers[cur].setdefault('expo_meas', r['expo_used'])
        prev_phase = ph
    out = pd.DataFrame.from_dict(layers, orient='index').sort_index()
    out.index.name = 'layer'
    out['wait_med'] = out.wait_g.apply(lambda a: np.median(a) if len(a) else np.nan)
    out['wait_spread'] = out.wait_g.apply(lambda a: (max(a) - min(a)) if len(a) else np.nan)
    return out.drop(columns=['wait_g']), df.t_s.min()
