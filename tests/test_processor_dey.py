import unittest
from processor_dey import aggregate
class TestProcessorDey(unittest.TestCase):
    def row(self,m,day,amount,seller="A",channel="ريتيل"):
        return dict(year=1405,month=m,day=day,store="اراک",seller=seller,channel=channel,amount_m=amount)
    def test_autumn_and_dey(self):
        r=aggregate([self.row(7,30,1),self.row(8,30,2),self.row(9,30,3),self.row(10,4,4),self.row(10,4,5,"")])
        self.assertTrue(r["history_complete"])
        self.assertEqual(r["stores"][0]["amounts"],[1,2,3,9])
        self.assertEqual(r["sellers"][0]["amounts"],[1,2,3,4])
    def test_dey_only(self):
        self.assertFalse(aggregate([self.row(10,5,3)])["history_complete"])
    def test_missing_dey_is_rejected(self):
        with self.assertRaises(ValueError): aggregate([self.row(9,30,5)])
