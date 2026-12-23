import json,tempfile,unittest
from pathlib import Path
import numpy as np
from distractions import distractions,publish


class BackgroundTests(unittest.TestCase):
    def test_patch_on_person_and_recurring_sparkle(self):
        g=np.full((1200,1800),80,np.float32)
        g[200:250,300:350]=250
        self.assertIn('Bright patch',[f['kind'] for f in distractions(g,[])])
        self.assertFalse(distractions(g,[('Person',[.1,.1,.3,.4])]))
        g[200:250,365:415]=250
        self.assertNotIn('Bright patch',[f['kind'] for f in distractions(g,[])])

    def test_overhead_line_needs_face(self):
        g=np.full((1200,1800),160,np.float32)
        g[60:340,896:905]=80
        self.assertFalse(distractions(g,[]))
        flags=distractions(g,[('Face',[.46,.30,.54,.47])])
        self.assertIn('Line at head',[f['kind'] for f in flags])

    def test_stale_reference(self):
        with tempfile.TemporaryDirectory() as directory:
            out=Path(directory)
            (out/'audit.json').write_text(json.dumps(dict(previews=False,rows=[dict(label='a',sha256='new')])))
            spec=out/'spec.json'
            spec.write_text(json.dumps([dict(label='a',before='old',file='missing')]))
            with self.assertRaisesRegex(ValueError,'Changed comparison'):publish(out,spec)
