from unittest import TestCase
from unittest.mock import patch
import numpy as np
from action import lead_crop,verify
from moments import texture_edge,propose
from test_moments import photo


class ActionTests(TestCase):
    def test_mirrored_direction(self):
        for side,x,place in [('right',.57,.41),('left',.43,.59)]:
            item=dict(travel=dict(direction=side,angle=-1.4),
                     targets=[dict(kind='Person',box=[x-.04,.42,x+.04,.68])])
            crop=lead_crop(item)
            self.assertEqual(crop['place']['x'],place)
            self.assertEqual(crop['angle'],1.4)
            item['targets'].append(dict(kind='Board',box=[.35,.4,.6,.9]))
            self.assertIsNone(lead_crop(item))

    def test_texture_transition(self):
        im=np.zeros((800,800),np.uint8)
        im[600:,::2]=100
        self.assertAlmostEqual(texture_edge(im),.75,delta=.02)
        self.assertIsNone(texture_edge(im.T))
        self.assertIsNone(texture_edge(np.zeros_like(im)))

    def test_no_promotion_from_reserve(self):
        a=photo(board=[.35,.56,.63,.62])
        b=photo(board=[.38,.33,.43,.55])
        tiles=[np.zeros(3)]*2
        self.assertEqual(propose([a,b],tiles,[.13,.22])['inspect'][0],1)
        b['status']='Reserve'
        self.assertEqual(propose([a,b],tiles,[.13,.22])['inspect'],[0])

    @patch('PIL.Image.open')
    @patch('composition.analyze')
    def test_reject_reversed_angle(self,analyze,opened):
        def result(l,angle):
            return dict(anchor=[l,.4,l+.1,.7],boundary=[dict(angle=angle)],boxes=[dict(label='Board')])
        analyze.side_effect=[result(.5,-1.4),result(.35,-3)]
        self.assertIn('Hold the crop',verify(['a','b'],'right',None)[1])
