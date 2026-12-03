import unittest

from checker_b import PACKAGE_NAME


class CheckerBSmokeTest(unittest.TestCase):
    def test_exposes_package_name(self):
        self.assertEqual(PACKAGE_NAME, "clms-checker-b")


if __name__ == "__main__":
    unittest.main()
