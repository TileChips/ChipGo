import sys
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from config_probe import classify_memories, memory_preflight


class MemoryPreflightTests(unittest.TestCase):
    def test_per_memory_limit_and_suggestion(self):
        memories = ['top/first\t50176\t16', 'top/second\t4096\t16']
        blocked = classify_memories(['4096', *memories])
        self.assertEqual(blocked['count'], 2)
        self.assertEqual(blocked['largest']['instance'], 'top/first')
        self.assertEqual(blocked['suggested_changes'], {'SYNTH_MEMORY_MAX_BITS': 802816})
        self.assertEqual(classify_memories(['802816', *memories])['status'], 'within_limit')
        self.assertNotIn('suggested_changes', classify_memories(['4096', 'top/large\t20000000\t8']))
        self.assertEqual(classify_memories(['4096'])['count'], 0)

    def test_missing_measurement_is_unverified(self):
        with patch('config_probe.check_image', side_effect=RuntimeError('image unavailable')):
            result = memory_preflight({}, None, None)
        self.assertEqual(result['status'], 'unverified')
        self.assertNotIn('required_bits', result)
        with self.assertRaises(ValueError):
            classify_memories(['4096', 'top/incomplete\t0\t16'])
