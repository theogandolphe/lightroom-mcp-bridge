import unittest
from copy import deepcopy
from directions import directions,develop_look


class DirectionTests(unittest.TestCase):
    def setUp(self):
        self.m=dict(tone=[12,51,85],warm=72,cool=4,black=.72,white=0)
        self.frame=dict(edit=dict(set=dict(Saturation=-6,Temperature=5200),masks=[dict(name='Earlier')],crop=dict(scale=.9)))

    def test_choices_follow_role_and_palette(self):
        self.assertEqual(directions(self.m,'Graphic'),['Fine art','Monochrome'])
        self.assertEqual(directions(self.m,'Portrait')[0],'Cinematic warmth')
        self.assertEqual(directions(self.m,'Group')[0],'Natural editorial')
        self.assertEqual(directions(dict(self.m,cool=69,warm=10,tone=[22,59,89]),'Landscape'),['Dramatic contrast','Fine art'])

    def test_alternatives_preserve_original_and_do_not_gray_skin(self):
        ev=dict(genre='Graphic',version=2,looks=directions(self.m,'Graphic'))
        original=deepcopy(self.frame)
        a,b=[develop_look(self.frame,ev,k) for k in ('light','contrast')]
        self.assertEqual(self.frame,original)
        self.assertEqual(a['edit']['masks'],self.frame['edit']['masks'])
        self.assertEqual(a['edit']['crop'],b['edit']['crop'])
        self.assertGreater(a['edit']['set']['SaturationAdjustmentOrange'],-40)
        self.assertEqual(b['edit']['set']['Saturation'],-100)
