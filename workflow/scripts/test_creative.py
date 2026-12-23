import unittest
from creative import Image,measure,strategy,np

class CreativeTests(unittest.TestCase):
    def test_flat_and_neutral(self):
        for value in (0,127,255):
            m=measure(Image.new('RGB',(150,90),(value,)*3),[])
            self.assertIsNone(m['subject'])
            self.assertEqual(m['colorful'],0)
            self.assertIn('monochrome',strategy(m)['color'])
            self.assertTrue(m['palette'])

    def test_backlight_and_intent(self):
        person=np.array([.43,.38,.57,.62])
        board=np.array([.4,.58,.57,.64])
        rows=[('Person',.9,person,None),('Board',.8,board,None)]
        for bg,role in [((247,203,158),'Silhouette'),((151,173,191),'Action')]:
            im=Image.new('RGB',(400,300),bg)
            im.paste((18,20,22),(172,114,228,186))
            m=measure(im,rows)
            self.assertEqual(strategy(m)['role'],role)
            self.assertEqual(strategy(m,'Portrait')['role'],'Portrait')
            self.assertIn('Reserve',strategy(m,grade='Reserve')['trial'])

    def test_group_and_portrait(self):
        a=('Face',.9,np.array([.2,.2,.4,.4]),None)
        im=Image.new('RGB',(400,300),(128,120,90))
        self.assertEqual(strategy(measure(im,[a]))['role'],'Portrait')
        self.assertEqual(strategy(measure(im,[a,a,a]))['role'],'Group')
