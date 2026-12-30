"""Seller metrics for the Dey sales snapshot, using only submitted report rows."""
from collections import defaultdict
from processor_azar import normalize


def orders_for_sale(entry, amount, order):
    if amount > 0:
        if order:
            entry["orders"].add(order)
        else:
            entry["missing_order"] = True


def stats():
    return {"sales": 0.0, "orders": set(), "missing_order": False}


def rank_values(values):
    keys = sorted(values, key=lambda key: values[key], reverse=True)
    ranks = {}
    rank = 0
    for index, key in enumerate(keys):
        if index == 0 or values[key] != values[keys[index - 1]]:
            rank = index + 1
        ranks[key] = [rank, len(keys)]
    return ranks


def placement(group):
    rank, size = group["network"]
    return (rank - 1) / (size - 1)


class CoachSnapshot:
    def __init__(self):
        self.current = {}
        self.prior = defaultdict(dict)
        self.covered_days = set()
        self.group_names = {}
        self.groups = defaultdict(lambda: defaultdict(float))
        self.branch_groups = defaultdict(set)

    def add(self, item, seller, month, day, amount):
        if not 1 <= day <= 30 or month not in (9, 10):
            return
        order = str(item.get("order") or "").strip()
        if month == 9:
            self.covered_days.add(day)
            entry = self.prior[seller].setdefault(day, stats())
        else:
            entry = self.current.setdefault(seller, stats())
            label = str(item.get("group") or "").strip()
            if normalize(label) == normalize("پذیرایی و سرو") and normalize("چینی") in normalize(item.get("subgroup")):
                label = "ظروف چینی"
            group = normalize(label)
            if group:
                self.group_names.setdefault(group, label)
                self.groups[group][seller] += amount
                if amount > 0:
                    self.branch_groups[group].add(seller[0])
        entry["sales"] += amount
        orders_for_sale(entry, amount, order)

    def finish(self, sellers):
        current = {}
        by_branch = defaultdict(set)
        identity = {key: value["seller_key"] for key, value in sellers.items()}
        for key, entry in self.current.items():
            sales = round(sellers[key]["amounts"][3], 6)
            orders = None if entry["missing_order"] else len(entry["orders"])
            current[key] = {
                "sales": {"value": sales},
                "orders": {"value": orders},
                "basket": {"value": round(sales / orders, 6) if orders else None},
            }
            by_branch[key[0]].add(key)

        for metric in ("sales", "orders", "basket"):
            valid = {key: values[metric]["value"] for key, values in current.items()
                     if values[metric]["value"] is not None}
            for key, rank in rank_values(valid).items():
                current[key][metric]["network"] = rank
            for keys in by_branch.values():
                for key, rank in rank_values({key: valid[key] for key in keys if key in valid}).items():
                    current[key][metric]["branch"] = rank

        group_results = defaultdict(list)
        for group, group_sales in self.groups.items():
            active_branches = self.branch_groups[group]
            eligible = {key: round(group_sales.get(key, 0), 6) for key in current if key[0] in active_branches}
            if len(eligible) < 3:
                continue
            for key, rank in rank_values(eligible).items():
                group_results[key].append({
                    "name": self.group_names[group], "value": eligible[key], "network": rank,
                })
        for key, values in current.items():
            groups = sorted(group_results[key], key=lambda rec: (placement(rec), -rec["value"], rec["name"]))
            strong = next((group for group in groups if group["value"] > 0), None)
            improve = groups[-1] if strong and placement(groups[-1]) > placement(strong) else None
            values["groups"] = {"strong": strong, "improve": improve}

        through = next((day - 1 for day in range(1, 31) if day not in self.covered_days), 30)
        previous = {}
        for key, daily in self.prior.items():
            sales, orders, missing = 0.0, set(), False
            days = []
            for day in range(1, through + 1):
                if day in daily:
                    data = daily[day]
                    sales += data["sales"]
                    orders.update(data["orders"])
                    missing = missing or data["missing_order"]
                days.append([round(sales, 6), None if missing else len(orders)])
            if any(day <= through for day in daily):
                previous[identity[key]] = days
        return {"people": {identity[key]: record for key, record in current.items()},
                "previous": {"through": through, "people": previous}}
