"""Regression tests for the readiness correction; no model calls or pytest needed."""
import importlib.util
import os
from pathlib import Path
import tempfile
import unittest

ROOT = Path(__file__).resolve().parent / "verifiers/cancel-async-tasks"
spec = importlib.util.spec_from_file_location("grader", ROOT / "test_outputs.py")
grader = importlib.util.module_from_spec(spec)
spec.loader.exec_module(grader)

GOOD = """
import asyncio
async def run_tasks(tasks, max_concurrent):
    semaphore = asyncio.Semaphore(max_concurrent)
    async def worker(task):
        async with semaphore:
            await task()
    async with asyncio.TaskGroup() as group:
        for task in tasks:
            group.create_task(worker(task))
"""


class CancellationVerifierTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.previous = Path.cwd()
        os.chdir(self.directory.name)
        Path("test.py").write_bytes((ROOT / "test.py").read_bytes())
        Path("run.py").write_text(GOOD)

    def tearDown(self):
        os.chdir(self.previous)
        self.directory.cleanup()

    def test_correct_implementation_at_all_three_limits(self):
        for count, limit in [(2, 3), (2, 2), (3, 2)]:
            with self.subTest(count=count, limit=limit):
                grader.assert_cancellation(count, limit)

    def test_import_slower_than_old_500ms_delay_passes(self):
        Path("run.py").write_text("import time\ntime.sleep(1)\n" + GOOD)
        grader.assert_cancellation(3, 2)

    def test_normal_completion_and_cleanup_order(self):
        Path("run.py").write_text("import time\ntime.sleep(3)\n" + GOOD)
        grader.test_tasks_run_concurrently()
        grader.test_tasks_obey_max_concurrent()

    def test_serial_execution_fails_concurrency_assertion(self):
        Path("run.py").write_text(GOOD.replace("Semaphore(max_concurrent)", "Semaphore(1)"))
        with self.assertRaises(AssertionError):
            grader.test_tasks_run_concurrently()

    def test_excess_concurrency_fails_limit_assertion(self):
        Path("run.py").write_text(GOOD.replace("Semaphore(max_concurrent)", "Semaphore(99)"))
        with self.assertRaises(AssertionError):
            grader.test_tasks_obey_max_concurrent()

    def test_return_without_starting_fails(self):
        Path("run.py").write_text("async def run_tasks(tasks, max_concurrent): pass\n")
        with self.assertRaisesRegex(AssertionError, "before readiness"):
            grader.assert_cancellation(2, 2)

    def test_only_one_running_task_fails_bounded_readiness(self):
        Path("run.py").write_text(GOOD.replace("Semaphore(max_concurrent)", "Semaphore(1)"))
        with self.assertRaisesRegex(AssertionError, "did not become ready"):
            grader.assert_cancellation(2, 2, startup_timeout=0.5)

    def test_starting_queued_task_fails(self):
        Path("run.py").write_text(GOOD.replace("Semaphore(max_concurrent)", "Semaphore(99)"))
        with self.assertRaises(AssertionError):
            grader.assert_cancellation(3, 2)

    def test_cancellation_without_awaiting_cleanup_fails(self):
        Path("run.py").write_text("""
import asyncio
async def run_tasks(tasks, max_concurrent):
    jobs = [asyncio.create_task(task()) for task in tasks]
    try:
        await asyncio.Event().wait()
    finally:
        for job in jobs:
            job.cancel()
""")
        with self.assertRaises(AssertionError):
            grader.assert_cancellation(2, 2)

    def test_ignored_sigint_fails_cleanup_deadline(self):
        Path("run.py").write_text("import signal\nsignal.signal(signal.SIGINT, signal.SIG_IGN)\n" + GOOD)
        with self.assertRaisesRegex(AssertionError, "did not exit after SIGINT"):
            grader.assert_cancellation(2, 2)


if __name__ == "__main__":
    unittest.main()
