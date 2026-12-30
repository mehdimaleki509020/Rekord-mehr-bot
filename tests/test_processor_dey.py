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

    def test_coach_counts_distinct_orders_and_same_day_history(self):
        def line(month, day, amount, seller, order, group="پخت و پز", subgroup="قابلمه"):
            return dict(self.row(month, day, amount, seller), order=order, group=group, subgroup=subgroup)
        rows = [
            line(9, 1, 25, "A", "prev"), line(9, 2, 15, "A", "prev"), line(9, 3, 70, "A", "later"),
            line(10, 1, 30, "A", "one"), line(10, 1, 40, "A", "one"), line(10, 2, -10, "A", "return"),
            line(10, 2, 20, "B", "two", "پذیرایی و سرو", "ست سرویس چینی"),
            line(10, 2, 10, "C", "three", "پذیرایی و سرو", "ست سرویس چینی"),
        ]
        result = aggregate(rows)["coach"]
        record = result["people"]["اراک:a"]
        self.assertEqual(record["orders"], {"value": 1, "network": [1, 3], "branch": [1, 3]})
        self.assertEqual(record["basket"]["value"], 60)
        self.assertEqual(record["groups"]["strong"]["name"], "پخت و پز")
        self.assertEqual(record["groups"]["improve"]["name"], "ظروف چینی")
        self.assertEqual(result["previous"]["people"]["اراک:a"][1], [40, 1])
        self.assertEqual(result["previous"]["people"]["اراک:a"][2], [110, 2])

    def test_coach_withholds_invoice_metrics_for_missing_order(self):
        result = aggregate([self.row(10, 5, 3)])["coach"]
        self.assertIsNone(result["people"]["اراک:a"]["orders"]["value"])
        self.assertIsNone(result["people"]["اراک:a"]["basket"]["value"])
        self.assertEqual(result["previous"]["through"], 0)
