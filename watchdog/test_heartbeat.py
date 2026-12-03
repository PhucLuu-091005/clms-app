import unittest

from heartbeat import PACKAGE_NAME


class WatchdogSmokeTest(unittest.TestCase):
    def test_exposes_package_name(self):
        self.assertEqual(PACKAGE_NAME, "clms-watchdog")


if __name__ == "__main__":
    unittest.main()
