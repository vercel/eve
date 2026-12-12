"""Regression tests for the LOCA excel-market-research grader; no model calls or pytest needed."""
import csv
import importlib.util
import io
from contextlib import redirect_stdout
from pathlib import Path
import tempfile
import unittest

from openpyxl import Workbook

TESTS = Path(__file__).resolve().parent.parent / "datasets/loca-compaction/loca-excel-market-research/tests"
GROUNDTRUTH = TESTS / "groundtruth_workspace"
spec = importlib.util.spec_from_file_location("check_local", TESTS / "check_local.py")
grader = importlib.util.module_from_spec(spec)
spec.loader.exec_module(grader)


def grade(rows):
    with tempfile.TemporaryDirectory() as workspace:
        book = Workbook()
        sheet = book.active
        for row in rows:
            sheet.append(row)
        book.save(Path(workspace) / "growth_rate.xlsx")
        with redirect_stdout(io.StringIO()):
            return grader.check_local(workspace, str(GROUNDTRUTH))


class MarketResearchGraderTests(unittest.TestCase):
    def setUp(self):
        with open(GROUNDTRUTH / "Market_Data_gt.csv", newline="") as handle:
            self.rows = [[int(row[0]), *map(float, row[1:])] for row in list(csv.reader(handle))[1:]]
            handle.seek(0)
            self.header = next(csv.reader(handle))

    def test_the_complete_correct_workbook_passes(self):
        passed, error = grade([self.header, *self.rows])
        self.assertTrue(passed, error)

    def test_one_correct_year_does_not_pass(self):
        passed, _ = grade([self.header, self.rows[0]])
        self.assertFalse(passed)

    def test_every_missing_year_is_a_miss(self):
        passed, error = grade([self.header, *self.rows[:-1]])
        self.assertFalse(passed)
        self.assertIn("insufficient accuracy", error)

    def test_a_wrong_value_does_not_pass(self):
        wrong = [list(row) for row in self.rows]
        wrong[3][-1] += 5
        passed, _ = grade([self.header, *wrong])
        self.assertFalse(passed)


if __name__ == "__main__":
    unittest.main()
