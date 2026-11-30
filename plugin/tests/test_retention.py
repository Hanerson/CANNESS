import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import unittest


SCRIPT = Path(__file__).parents[1] / 'remote' / 'retention.py'
GENERATION = 'gen-test'


class RetentionTests(unittest.TestCase):
    def invoke(self, *args):
        result = subprocess.run([sys.executable, str(SCRIPT), *map(str, args)], capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stderr)

    def write_result(self, path, timestamp, payload):
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps(payload), encoding='utf-8')
        os.utime(path, (timestamp, timestamp))

    def attempt_name(self, prefix, number):
        return f'{prefix}-00000000-0000-4000-8000-{number:012x}'

    def test_keeps_newest_completed_eval_pairs_and_current(self):
        with tempfile.TemporaryDirectory(prefix='gc-') as directory:
            base = Path(directory)
            inbox, outbox = base / 'in', base / 'out'
            report = {'status': 'pass', 'generationId': GENERATION}
            names = [self.attempt_name('attempt', number) for number in range(5)]
            for index, name in enumerate(names):
                (inbox / GENERATION / name).mkdir(parents=True)
                marker = outbox / GENERATION / name / GENERATION / 'results.json'
                if index < 3:
                    self.write_result(marker, index + 1, report)
                elif index == 4:
                    marker.parent.mkdir(parents=True)
                    marker.write_text('{', encoding='utf-8')
            unknown = inbox / GENERATION / 'attempt-user-data'
            unknown.mkdir()

            self.invoke('eval', '--inbox', inbox, '--outbox', outbox, '--generation', GENERATION,
                        '--current', names[0], '--keep', 1)
            self.assertFalse((inbox / GENERATION / names[1]).exists())
            self.assertTrue((outbox / GENERATION / names[1] / GENERATION / 'results.json').is_file())
            self.assertTrue((outbox / GENERATION / names[0]).is_dir())
            self.assertTrue((outbox / GENERATION / names[2]).is_dir())
            self.assertEqual({path.name for path in (inbox / GENERATION).iterdir()}, set(names) - {names[1]} | {unknown.name})

    def test_failed_or_probe_attempts_keep_diagnostics_and_discard_package(self):
        with tempfile.TemporaryDirectory(prefix='gc-') as directory:
            base = Path(directory)
            inbox, outbox = base / 'in', base / 'out'
            failed, reported_failure, probe = [self.attempt_name('attempt', number) for number in range(3)]
            for name in (failed, reported_failure, probe):
                (inbox / GENERATION / name / GENERATION).mkdir(parents=True)
            self.write_result(outbox / GENERATION / reported_failure / GENERATION / 'results.json', 1,
                              {'status': 'compile_fail', 'generationId': GENERATION, 'compile': {'log': 'details'}})
            self.write_result(outbox / GENERATION / probe / GENERATION / 'results.json', 2,
                              {'status': 'pass', 'generationId': GENERATION})
            args = ('eval', '--inbox', inbox, '--outbox', outbox, '--generation', GENERATION, '--keep', 8)
            self.invoke(*args, '--current', failed, '--discard-current', '--diagnostics', 'YnVpbGQgZmFpbGVk')
            self.assertEqual((outbox / GENERATION / failed / 'runner.log').read_text(), 'build failed')
            self.assertFalse((inbox / GENERATION / failed).exists())
            self.assertFalse((inbox / GENERATION / reported_failure).exists())
            self.invoke(*args, '--current', probe, '--discard-current')
            self.assertFalse((inbox / GENERATION / probe).exists())
            self.assertTrue((outbox / GENERATION / probe / GENERATION / 'results.json').is_file())

    @unittest.skipUnless(sys.platform == 'linux', 'the remote runner lease uses Linux directory locks')
    def test_expires_leased_orphans_across_generations_but_respects_active_and_unknown_attempts(self):
        import fcntl

        with tempfile.TemporaryDirectory(prefix='gc-') as directory:
            base = Path(directory)
            inbox, outbox = base / 'in', base / 'out'
            expired_gen = 'gen-interrupted-probe'
            expired, active, fresh, unknown, current = [self.attempt_name('attempt', number) for number in range(5)]
            for name in (expired, active, fresh, unknown):
                attempt = inbox / expired_gen / name
                attempt.mkdir(parents=True)
                if name != unknown:
                    marker = attempt / '.canness-retention-lease'
                    marker.write_text('probe\n', encoding='utf-8')
                    if name != fresh:
                        old = time.time() - 2 * 86400
                        os.utime(marker, (old, old))
            active_fd = os.open(inbox / expired_gen / active, os.O_RDONLY | os.O_DIRECTORY)
            try:
                fcntl.flock(active_fd, fcntl.LOCK_EX)
                self.invoke('eval', '--inbox', inbox, '--outbox', outbox, '--generation', GENERATION,
                            '--current', current, '--keep', 8)
                self.assertEqual({path.name for path in (inbox / expired_gen).iterdir()}, {active, fresh, unknown})
                self.assertTrue((outbox / expired_gen / expired / 'runner.log').is_file())
            finally:
                os.close(active_fd)

    def test_validation_cleanup_touches_only_completed_validation_attempts(self):
        with tempfile.TemporaryDirectory(prefix='gc-') as directory:
            inbox = Path(directory)
            names = [self.attempt_name('submission-validation', number) for number in range(3)]
            for index, name in enumerate(names[:2]):
                self.write_result(inbox / name / 'validation-result.json', index + 1, {'status': 'failed'})
            (inbox / names[2]).mkdir()
            unrelated = inbox / 'submission-validation-manual'
            self.write_result(unrelated / 'validation-result.json', 1, {'status': 'installed'})

            args = ('validation', '--inbox', inbox, '--current', names[1])
            self.invoke(*args, '--keep', 0)
            self.assertTrue((inbox / names[0]).is_dir())
            self.invoke(*args, '--keep', 1)
            self.invoke(*args, '--keep', 1)
            self.assertEqual({path.name for path in inbox.iterdir()}, {names[1], names[2], unrelated.name})

    def symlink(self, link, target, *, directory=False):
        try:
            link.symlink_to(target, target_is_directory=directory)
        except OSError as error:
            if sys.platform == 'win32' and error.winerror == 1314:
                self.skipTest('Windows requires symlink privilege')
            raise

    def test_does_not_traverse_linked_roots_attempts_or_completion_markers(self):
        with tempfile.TemporaryDirectory(prefix='gc-') as directory:
            root = Path(directory)
            inbox = root / 'real' / 'in'
            inbox.mkdir(parents=True)
            alias = root / 'alias'
            self.symlink(alias, inbox.parent, directory=True)
            names = [self.attempt_name('submission-validation', number) for number in range(4)]
            first, second, linked_dir, linked_marker = [inbox / name for name in names]
            self.write_result(first / 'validation-result.json', 1, {'status': 'validated'})
            self.write_result(second / 'validation-result.json', 2, {'status': 'validated'})
            self.symlink(linked_dir, first, directory=True)
            linked_marker.mkdir()
            self.symlink(linked_marker / 'validation-result.json', first / 'validation-result.json')

            self.invoke('validation', '--inbox', alias / 'in', '--current', names[1], '--keep', 1)
            self.assertTrue(first.is_dir())
            self.invoke('validation', '--inbox', inbox, '--current', names[1], '--keep', 1)
            self.assertFalse(first.exists())
            self.assertTrue(linked_dir.is_symlink())
            self.assertTrue((linked_marker / 'validation-result.json').is_symlink())


if __name__ == '__main__':
    unittest.main()
