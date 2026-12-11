import sqlite3
import tempfile
import unittest
from contextlib import closing
from pathlib import Path
from unittest.mock import patch
from urllib.error import URLError

import sync


class QueueTests(unittest.TestCase):
    def test_upload_failure_keeps_queued_payload_for_retry(self) -> None:
        payload = {
            "event_id": "test-event",
            "event_type": "routine_report",
            "devices": [],
        }
        with tempfile.TemporaryDirectory() as directory:
            queue_path = Path(directory) / "queue.db"
            with patch.object(sync, "QUEUE_PATH", queue_path):
                sync.queue_payload(payload)
                with patch.object(sync, "_post_payload", side_effect=URLError("offline")):
                    self.assertFalse(sync.flush_pending())

                with closing(sqlite3.connect(queue_path)) as connection:
                    self.assertEqual(
                        connection.execute("SELECT COUNT(*) FROM pending_payloads").fetchone()[0],
                        1,
                    )

                with patch.object(sync, "_post_payload"):
                    self.assertTrue(sync.flush_pending())

                with closing(sqlite3.connect(queue_path)) as connection:
                    self.assertEqual(
                        connection.execute("SELECT COUNT(*) FROM pending_payloads").fetchone()[0],
                        0,
                    )


if __name__ == "__main__":
    unittest.main()
