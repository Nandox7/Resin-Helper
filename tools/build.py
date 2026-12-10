"""Inlines src/core.js into src/app.html and writes index.html (one self-contained file)."""
from pathlib import Path

root = Path(__file__).resolve().parent.parent
core = (root / 'src' / 'core.js').read_text(encoding='utf-8')
app = (root / 'src' / 'app.html').read_text(encoding='utf-8')
assert '/*CORE*/' in app
three = (root / 'src' / 'vendor' / 'three.min.js').read_text(encoding='utf-8')
orbit = (root / 'src' / 'vendor' / 'OrbitControls.js').read_text(encoding='utf-8')
for name, code in (('three.min.js', three), ('OrbitControls.js', orbit), ('core.js', core)):
    assert '</script' not in code.lower(), name + ' contains a closing script tag'
out = app.replace('/*CORE*/', core).replace('/*THREE*/', three).replace('/*ORBIT*/', orbit)
(root / 'index.html').write_text(out, encoding='utf-8')
print('built index.html')
