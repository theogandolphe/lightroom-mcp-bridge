import unittest
from album_build import validate
from workflow import decisions


class WorkflowTests(unittest.TestCase):
    def test_holds_do_not_cover_people(self):
        plan=dict(rows=[dict(key='a',mark='Hold',decision='select',held=True),
                        dict(key='b',mark='Check focus',decision='select',held=False),
                        dict(key='c',mark='Keep',decision='pending',held=False)],
                  coverage=[dict(title='Team',keys=['a','b'],confirmed=True)])
        self.assertEqual(decisions(plan),({'c'},['Team']))

    def test_invalid_album(self):
        x=dict(source='A',copy=1,sha256='abc',chapter=0,story=1,grade='Hero',limits='')
        validate([x],set(),['Day'])
        for records,blocked in [([x],{'A'}),([x,x],set()),([dict(x,story=2)],set()),
                                ([dict(x,grade='Reserve')],set()),([dict(x,limits='F')],set())]:
            with self.assertRaises(ValueError):validate(records,blocked,['Day'])
