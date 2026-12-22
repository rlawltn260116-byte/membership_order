import json
import os
import tempfile
import io
from email.message import Message
import unittest
from unittest.mock import patch
from http_login_draft import (VendorHttpSession, LoginError, LoginRejectedError,
    LoginProtocolError, LoginVerificationError, LoginTransportError, StopSignalError)


class GuardTests(unittest.TestCase):
    def test_http_error_responses_stop_even_before_post(self):
        for status in (403, 429, 503):
            with self.subTest(status=status), tempfile.TemporaryDirectory() as folder:
                path = os.path.join(folder, 'stop.json')
                response = io.BytesIO('접근이 차단되었습니다'.encode())
                response.code = status
                response.headers = Message()
                session = VendorHttpSession('bofeel')
                with patch.dict(os.environ, {'LOCAL_LOGIN_GUARD_FILE': path}), patch.object(session.opener, 'open', return_value=response) as request:
                    with self.assertRaises(LoginProtocolError):
                        session.login('모의계정', '모의비밀번호')
                self.assertEqual(request.call_count, 1)
                self.assertTrue(os.path.exists(path))

    def test_post_login_stop_signal_is_persisted_and_emitted(self):
        from http_queue import run
        from test_http_queue import FakeBofeel, group
        for stage in ('initial_cart', 'prepare_group'):
            with self.subTest(stage=stage), tempfile.TemporaryDirectory() as folder:
                path = os.path.join(folder, 'stop.json')
                session = FakeBofeel()
                env = {'ENABLE_B2B_HTTP_CART': 'true', 'BOFEEL_LOGIN_ID': '모의계정', 'BOFEEL_LOGIN_PASSWORD': '모의비밀번호'}
                target = 'http_queue.parse_cart' if stage == 'initial_cart' else 'http_queue.prepare_bofeel_group'
                with patch.dict(os.environ, {'LOCAL_LOGIN_GUARD_FILE': path}), patch(target, side_effect=StopSignalError('모의 차단')), patch('sys.stdout', new_callable=io.StringIO) as output:
                    run('bofeel', [group('bofeel')], env, session_factory=lambda vendor: session)
                event = json.loads(output.getvalue().strip())
                self.assertTrue(event['loginStop'])
                self.assertEqual(event['loginStopReason'], 'stop_signal')
                self.assertTrue(os.path.exists(path))

    def test_error_matrix_and_restart(self):
        for error, stage, blocked in [
            (LoginTransportError(), 'login_form', False),
            (LoginTransportError(), 'authentication_post', True),
            (LoginRejectedError(), 'authentication_response', True),
            (LoginProtocolError(), 'login_form', True),
            (LoginVerificationError(), 'session_verification', True),
            (StopSignalError(), 'login_form', True),
            (LoginError(), 'authentication_post', True),
            (OSError(), 'authentication_post', True),
        ]:
            with self.subTest(error=type(error).__name__, stage=stage), tempfile.TemporaryDirectory() as folder:
                path = os.path.join(folder, 'stop.json')
                with patch.dict(os.environ, {'LOCAL_LOGIN_GUARD_FILE': path}):
                    session = VendorHttpSession('bofeel')
                    def fail(*args):
                        session.login_stage = stage
                        raise error
                    with patch.object(session, '_login_once', side_effect=fail), self.assertRaises(type(error)):
                        session.login('모의계정', '모의비밀번호')
                    self.assertEqual(os.path.exists(path), blocked)
                    if blocked:
                        with open(path, encoding='utf-8') as source:
                            record = json.load(source)
                        self.assertTrue(record['paused'])
                        self.assertNotIn('모의', json.dumps(record))
                        second = VendorHttpSession('bofeel')
                        with patch.object(second, '_login_once') as request, self.assertRaises(LoginError):
                            second.login('모의계정', '모의비밀번호')
                        request.assert_not_called()

    def test_success_removes_marker_and_storage_failure_sends_no_request(self):
        with tempfile.TemporaryDirectory() as folder:
            path = os.path.join(folder, 'stop.json')
            with patch.dict(os.environ, {'LOCAL_LOGIN_GUARD_FILE': path}):
                session = VendorHttpSession('bofeel')
                with patch.object(session, '_login_once', return_value={'authenticated': True}):
                    session.login('모의계정', '모의비밀번호')
                self.assertFalse(os.path.exists(path))
                with patch('builtins.open', side_effect=PermissionError()), patch.object(VendorHttpSession, '_login_once') as request:
                    with self.assertRaises(LoginError):
                        VendorHttpSession('bofeel').login('모의계정', '모의비밀번호')
                    request.assert_not_called()


if __name__ == '__main__':
    unittest.main()
