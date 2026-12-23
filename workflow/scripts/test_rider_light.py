from unittest import TestCase
from unittest.mock import patch
import numpy as np
from rider_light import fill,audit


class FillTests(TestCase):
    def setUp(self):
        self.x=dict(idea=dict(role='Action'),warnings=[],targets=[dict(kind='Person')])
        self.p=dict(metrics=dict(people=1,subject=15),path='proof')
        self.y=np.full((100,100),140,dtype=float)
        self.y[30:70,30:70]=20
        self.y[:4]=230
        self.core=self.y==20
        self.water=self.y==140

    @patch('rider_light.regions')
    def test_limit_noisy_shadows_and_skip_ambiguous_targets(self,regions):
        regions.return_value=self.y,self.core,self.water
        self.x['warnings']=['Shadow noise risk']
        mask=fill(self.x,self.p)
        self.assertLessEqual(mask['set']['exposure'],.21)
        self.assertEqual(mask['intersect']['kind'],'luminance')
        self.assertIsNone(fill(dict(self.x,idea=dict(role='Silhouette')),self.p))
        self.assertIsNone(fill(self.x,dict(self.p,metrics=dict(people=2,subject=15))))
        self.y[self.core]=135
        self.assertIsNone(fill(self.x,self.p))

    @patch('rider_light.regions')
    def test_fixed_regions_reject_global_lift_and_no_effect(self,regions):
        def compare(z):
            regions.side_effect=[(y,self.core,self.water) for y in (self.y,z)]
            return audit(self.x,'a','b')
        self.assertIn('Hold',compare(self.y))
        self.assertIn('Hold',compare(self.y+6))
        self.assertNotIn('Hold',compare(self.y+6*self.core))
