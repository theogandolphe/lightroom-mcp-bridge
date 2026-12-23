import unittest
import numpy as np
from PIL import Image
from refinement import opening, inner_edges, correction, defects, donor, repairs, repetition


class RefinementTests(unittest.TestCase):
    def test_opposing_edges(self):
        y,x=np.ogrid[:900,:600]
        center=300+.025*y
        frame=Image.fromarray(np.where(abs(x-center)<130,25,210).astype('uint8'))
        fit=opening(frame)
        self.assertIsNotNone(fit)
        self.assertAlmostEqual(correction(fit)['angle'],1.43,delta=.12)
        for a in inner_edges(frame):self.assertAlmostEqual(a,1.43,delta=.12)
        self.assertIsNone(opening(Image.fromarray(np.where(x<center,25,210).astype('uint8'))))
        self.assertIsNone(inner_edges(Image.new('RGB',(600,900),'white')))

    def test_low_confidence(self):
        self.assertIsNone(correction(None))
        self.assertIsNone(correction(dict(angles=[-.2,.3])))
        self.assertIsNone(correction(dict(angles=[-5,2])))

    def test_protect_people(self):
        y,x=np.ogrid[:1200,:1800]
        g=(180-4*np.exp(-((x-900)**2+(y-540)**2)/160)).astype('float32')
        self.assertEqual(len(defects(g,[])),1)
        self.assertFalse(defects(g,[[.47,.4,.54,.5]]))

    def test_evidence_and_donor(self):
        g=np.full((1200,1800),190,dtype='float32')
        s=dict(x=.5,y=.55,size=.018)
        row=dict(spot=s,matches=[['same',.97]]*4)
        self.assertFalse(repairs(g,[row]))
        row['matches']=[['a',.96],['b',.98],['c',.92]]
        self.assertIn('from',repairs(g,[row])[0])
        g[::4,::4]=255
        self.assertIsNone(donor(g,s,[s]))

    def test_flat_context_is_not_evidence(self):
        g=np.full((1200,1800),185,dtype='float32')
        g[580:600,880:900]=178
        s=dict(x=.5,y=.5,size=.04)
        crop=dict(CropLeft=0,CropRight=1,CropTop=0,CropBottom=1)
        self.assertEqual(repetition(g,s,crop,[('other',np.zeros_like(g))]),[])
