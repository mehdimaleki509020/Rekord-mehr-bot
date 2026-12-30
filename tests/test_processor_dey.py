import unittest
import json
import sys
from contextlib import nullcontext
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from unittest.mock import patch
from processor_dey import aggregate, process_file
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
            return dict(self.row(month, day, amount, seller), order=order,
                        category_path=["خانه و آشپزخانه غیربرقی", group,
                                       "ظروف چینی" if subgroup == "ست سرویس چینی" else group, ""])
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

    def test_sales_categories_use_sap_reference_instead_of_sales_columns(self):
        header = "Material,خالص+کارمزد صحیح,سال,شماره ماه,روز,نام فروشگاه,مشاور فروش,Dis. Chl,شماره سفارش,PH11,PH21,PH31".split(",")
        rows = [header,
                [100.0, 30_000_000, 1405, 10, 4, "اراک", "A", "ریتيل", "1", "برقی", "اشتباه"],
                [101.0, 90_000_000, 1405, 10, 4, "اراک", "A", "ریتيل", "2", "خانگی غیر برقی", "اشتباه"],
                [102.0, 70_000_000, 1405, 10, 4, "اراک", "A", "ریتيل", "3", "خانگی غیر برقی", "اشتباه"],
                [103.0, 80_000_000, 1405, 10, 4, "اراک", "A", "ریتيل", "4", "خانگی غیر برقی", "گروه فروش", "نوع فروش"],
                [104.0, 60_000_000, 1405, 10, 4, "اراک", "A", "ریتيل", "5", "برقی", "اشتباه"],
                [105.0, 10_000_000, 1405, 10, 4, "اراک", "B", "ریتيل", "6", "خانگی غیر برقی", "گروه فروش", "نوع فروش"],
                [106.0, 20_000_000, 1405, 10, 4, "اراک", "C", "ریتيل", "7", "خانگی غیر برقی", "گروه فروش", "نوع فروش"],
                [107.0, 10_000_000, 1405, 10, 4, "اراک", "B", "ریتيل", "8", "برقی", "اشتباه"],
                [108.0, 10_000_000, 1405, 10, 4, "اراک", "C", "ریتيل", "9", "برقی", "اشتباه"]]
        sheet = SimpleNamespace(rows=lambda: ([SimpleNamespace(v=value) for value in row] for row in rows))
        book = SimpleNamespace(get_sheet=lambda _: nullcontext(sheet))
        with TemporaryDirectory() as temp, patch.dict(sys.modules, {"pyxlsb": SimpleNamespace(open_workbook=lambda _: nullcontext(book))}):
            ref = Path(temp, "master.json")
            ref.write_text(json.dumps({"version": "fixture", "catalog": {
                "schema": 1, "paths": [["خانه و آشپزخانه غیربرقی","گروه","نوع",""], ["دکوراتیو","گروه","نوع",""], ["","","",""]],
                "items": [["100",0],["101",1],["102",2],["107",0],["108",0]],
            }}), encoding="utf-8")
            result = process_file(Path(temp, "sales.xlsb"), ref)
        self.assertEqual(result["category_reference_version"], "fixture")
        self.assertEqual(result["category_policy"], 2)
        self.assertEqual(result["sales_m"], 16)
        seller = result["coach"]["people"]["اراک:a"]
        self.assertEqual(seller["orders"]["value"], 2)
        self.assertEqual(seller["groups"]["strong"]["origin"], "sales_file")
        self.assertEqual(seller["groups"]["strong"]["path"][1:], ["گروه فروش", "نوع فروش"])
