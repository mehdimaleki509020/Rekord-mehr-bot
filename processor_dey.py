#!/usr/bin/env python3
"""Dey snapshot, net of tax; only pre-Dey complete autumn can seed the baseline."""
import argparse, json, re, sys
from pathlib import Path
from processor_azar import CATEGORY, normalize, compact, name_signature, int_value, float_value, RIAL_PER_MILLION_TOMAN, REQUIRED_HEADERS

from myplus_coach import CoachSnapshot

def aggregate(rows):
    stores, sellers = {}, {}
    coach = CoachSnapshot()
    days = {m:set() for m in (7,8,9,10)}
    counts = {m:0 for m in days}
    for item in rows:
        year, month = int_value(item["year"]), int_value(item["month"])
        if year != 1405 or month not in days: continue
        store, seller = str(item["store"] or "").strip(), str(item["seller"] or "").strip()
        sk, nk = compact(store), name_signature(seller)
        if not sk: continue
        amount = float_value(item["amount_m"])
        day = int_value(item.get("day"))
        if 1 <= day <= 30: days[month].add(day)
        counts[month] += 1
        physical = (normalize(item.get("channel")) == normalize("ريتيل") or sk == compact("کوروش مال")) and sk not in {compact("هاب مرکزی تهران"),compact("ریتیل ستاد")}
        st = stores.setdefault(sk,{"store":store,"store_key":sk,"amounts":[0.0]*4,"physical":physical})
        st["physical"] = st["physical"] or physical
        st["amounts"][month-7] += amount
        if not physical or not nk: continue
        p = sellers.setdefault((sk,nk),{"store":store,"store_key":sk,"seller_name":seller,"amounts":[0.0]*4})
        p["amounts"][month-7] += amount
        coach.add(item, (sk, nk), month, day, amount)
    if not counts[10] or not days[10]: raise ValueError("اطلاعات فروش دی ۱۴۰۵ با روز معتبر در فایل یافت نشد.")
    for p in sellers.values(): p["seller_key"] = p["store_key"] + ":" + compact(p["seller_name"])
    history_complete = all(counts[m] and max(days[m],default=0)==30 for m in (7,8,9))
    return {"period_year":1405,"period_month":10,"days_elapsed":max(days[10]),"dey_rows":counts[10],
            "history_complete":history_complete,"history_days":{m:max(days[m],default=0) for m in (7,8,9)},
            "sellers":list(sellers.values()),"stores":list(stores.values()),"coach":coach.finish(sellers),
            "sales_m":sum(s["amounts"][3] for s in stores.values())}

NON_ELECTRIC = "خانه و آشپزخانه غیربرقی"
CATEGORY_POLICY = 2


def material_code(value):
    code = str(value if value is not None else "").strip()
    return re.sub(r"\.0+$", "", code)


def load_category_reference(path):
    config = json.loads(path.read_text(encoding="utf-8"))
    catalog = config["catalog"]
    if catalog.get("schema") != 1 or not config.get("version"):
        raise ValueError("مرجع دسته‌بندی چهارسطحی معتبر نیست.")
    paths = catalog["paths"]
    return config["version"], {material_code(code): paths[index] for code, index in catalog["items"]}


def process_file(path, reference):
    from pyxlsb import open_workbook
    version, categories = load_category_reference(reference)
    with open_workbook(str(path)) as book:
        with book.get_sheet(1) as sheet:
            index, header = {}, None
            for number,row in enumerate(sheet.rows(),1):
                names = [normalize(cell.v) for cell in row]
                if {normalize(x) for x in ((REQUIRED_HEADERS - {"PH11"}) | {"Material"})}.issubset(names):
                    index={v:i for i,v in enumerate(names) if v}; header=number; break
                if number>=30: break
            if header is None: raise ValueError("ستون‌های اصلی گزارش یافت نشد.")
            def col(name):
                i=index.get(normalize(name))
                if i is None: raise ValueError("Missing column: "+name)
                return i
            amount,year,month,day = map(col,("خالص+کارمزد صحیح","سال","شماره ماه","روز"))
            store,seller,material,channel = map(col,("نام فروشگاه","مشاور فروش","Material","Dis. Chl"))
            order = index.get(normalize("شماره سفارش"))
            sales_group, sales_type, sales_category = (
                index.get(normalize(field)) for field in ("PH11", "PH21", "PH31")
            )
            def records():
                with open_workbook(str(path)) as source:
                    with source.get_sheet(1) as raw:
                        for number,row in enumerate(raw.rows(),1):
                            if number<=header: continue
                            values=[c.v for c in row]
                            def get(i): return values[i] if i is not None and i<len(values) else None
                            sku = material_code(get(material))
                            if not sku:
                                continue
                            category = categories.get(sku)
                            origin = "catalog"
                            if category is None:
                                if normalize(get(sales_group)) != normalize(CATEGORY):
                                    continue
                                category = [str(get(i) or "").strip() for i in
                                            (sales_group, sales_type, sales_category)] + [""]
                                origin = "sales_file"
                            elif category[0] != NON_ELECTRIC:
                                continue
                            yield {"year":get(year),"month":get(month),"day":get(day),"store":get(store),"seller":get(seller),"channel":get(channel),"order":get(order),"category_path":category,"category_origin":origin,"amount_m":float_value(get(amount))/RIAL_PER_MILLION_TOMAN}
            result = aggregate(records())
            result["category_reference_version"] = version
            result["category_policy"] = CATEGORY_POLICY
            return result

if __name__=="__main__":
    p=argparse.ArgumentParser(); p.add_argument("input",type=Path); p.add_argument("--classification",type=Path,required=True); p.add_argument("--output",type=Path,required=True); a=p.parse_args()
    try:
        result=process_file(a.input, a.classification); a.output.write_text(json.dumps(result,ensure_ascii=False),encoding="utf-8")
        print("Dey snapshot:",result["days_elapsed"],"baseline complete:",result["history_complete"])
    except Exception as e:
        print("ERROR:",e,file=sys.stderr); sys.exit(1)
