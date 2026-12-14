#!/bin/sh
set -eu

# Convert RawData to mn USD, build the target internal category from the Methodology weights and write the
# year-over-year growth rates of the category and of every raw category, in the layout of Market_Data_Format.xlsx.
python3 - <<'PY'
import re

from openpyxl import Workbook, load_workbook

workspace = "/workspace"
spec = open(f"{workspace}/task_specific.md").read()
target = re.search(r"\*\*Target Category:\*\* (.+)", spec).group(1).strip()
first, last = map(int, re.search(r"\*\*Time Range:\*\* (\d+) to (\d+)", spec).groups())

book = load_workbook(f"{workspace}/Market_Data.xlsx", data_only=True)
methodology = list(book["Methodology"].iter_rows(values_only=True))
weights = dict(zip(methodology[0][1:], next(r for r in methodology[1:] if r[0] == target)[1:]))

raw_rows = list(book["RawData"].iter_rows(values_only=True))
names, scales = [], []
for header in raw_rows[0][1:]:
    name, unit = re.fullmatch(r"(.+) \((mn|bn) USD\)", header).groups()
    names.append(name)
    scales.append(1000 if unit == "bn" else 1)

series = {row[0]: [value * scale for value, scale in zip(row[1:], scales)] for row in raw_rows[1:]}
category = {year: sum(weights[n] * v for n, v in zip(names, values)) for year, values in series.items()}


def growth(current, previous):
    return (current - previous) / previous * 100


output = Workbook()
sheet = output.active
sheet.title = "GrowthRate"
sheet.append(["Year"] + [f"{n} %" for n in names] + ["Growth Rate %"])
for year in range(first, last + 1):
    row = [year]
    row += [growth(series[year][i], series[year - 1][i]) for i in range(len(names))]
    row.append(growth(category[year], category[year - 1]))
    sheet.append(row)
output.save(f"{workspace}/growth_rate.xlsx")
PY
