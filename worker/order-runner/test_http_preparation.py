import io
import unittest
from unittest.mock import Mock, patch

from http_preparation import PreparationSession, main, prepare_bofeel
from http_login_draft import LoginError, StopSignalError
from http_cart import CartRow, CartSnapshot, OrderDraft


class PreparationTests(unittest.TestCase):
    def bofeel_session(self):
        row = CartRow('1000000025', 'BFSH10', '', 1, 'cartSno[]', 'mock-row', 'mock-row')
        session = Mock()
        session.cart_html = '<form id="frmCart">장바구니에 담겨있는 상품이 없습니다.</form>'
        session.created_row = row
        session.add_one.return_value = CartSnapshot('bofeel', [row], [], False)
        session.get_cart.side_effect = [session.add_one.return_value, CartSnapshot('bofeel', [], [], True)]
        return session

    def test_bofeel_preparation_clears_draft_deletes_only_created_row_and_checks_empty(self):
        session = self.bofeel_session()
        draft = OrderDraft([('mock-token', 'sensitive')], {'valid': True, 'submission_allowed': False})
        session.order_draft.return_value = draft
        result = prepare_bofeel(session, {})
        self.assertTrue(result['final_empty'])
        session.delete_row.assert_called_once_with(session.add_one.return_value, session.created_row)
        self.assertEqual(session.get_cart.call_count, 2)
        self.assertEqual(draft.fields, [])

    def test_bofeel_invalid_draft_cleans_up_but_never_reports_success(self):
        session = self.bofeel_session()
        session.order_draft.return_value = OrderDraft([], {'valid': False})
        with self.assertRaises(LoginError):
            prepare_bofeel(session, {})
        session.delete_row.assert_called_once()
        self.assertEqual(session.get_cart.call_count, 2)

    def test_bofeel_stop_signal_does_not_even_request_cleanup(self):
        session = self.bofeel_session()
        session.order_draft.side_effect = StopSignalError('중단 신호')
        with self.assertRaises(StopSignalError):
            prepare_bofeel(session, {})
        session.get_cart.assert_not_called()
        session.delete_row.assert_not_called()

    def test_bofeel_changed_row_is_not_deleted(self):
        session = self.bofeel_session()
        session.order_draft.return_value = OrderDraft([], {'valid': True})
        other = CartRow('1000000025', 'BFSH10', '', 1, 'cartSno[]', 'other', 'other')
        session.get_cart.side_effect = [CartSnapshot('bofeel', [other], [], False)]
        with self.assertRaises(LoginError):
            prepare_bofeel(session, {})
        session.delete_row.assert_not_called()

    def test_disabled_has_no_session_or_site_request_even_with_credentials(self):
        for flag in (None, '', 'false', '1', 'TRUE'):
            env = {'EROUM_LOGIN_ID': 'mock', 'EROUM_LOGIN_PASSWORD': 'mock'}
            if flag is not None:
                env['ENABLE_B2B_HTTP_CART'] = flag
            with patch('http_preparation.PreparationSession') as session, patch('sys.stdout', new=io.StringIO()):
                self.assertEqual(main([], env), 0)
                session.assert_not_called()

    def test_enabled_without_credentials_does_not_construct_session(self):
        with patch('http_preparation.PreparationSession') as session, patch('sys.stdout', new=io.StringIO()):
            self.assertEqual(main(['--vendor', 'bofeel'], {'ENABLE_B2B_HTTP_CART': 'true'}), 1)
            session.assert_not_called()

    def test_catalog_requests_and_forbidden_endpoints_are_bounded(self):
        session = PreparationSession('eroum')
        session.authenticated = True
        fields = [('it_id', 'PRO2022102700012')]
        with patch.object(session.opener, 'open', side_effect=TimeoutError) as request:
            with self.assertRaises(TimeoutError):
                session.read_preparation('/shop/ajax.get_item.php', fields)
            with self.assertRaises(LoginError):
                session.read_preparation('/shop/ajax.get_item.php', fields)
            for path in ('/shop/ajax.simple_order.php', '/shop/orderformupdate.php',
                         'https://other.invalid/shop/orderinquiry.php'):
                with self.assertRaises(LoginError):
                    session.read_preparation(path)
            with self.assertRaises(LoginError):
                session.read_preparation('/shop/ajax.get_item.php', [('it_id', 'OTHER')])
            self.assertEqual(request.call_count, 1)

    def test_search_cannot_be_resent_or_changed(self):
        session = PreparationSession('eroum')
        session.authenticated = True
        fields = [('keyword', 'DYJ-03'), ('contain', 'true'), ('searchIn[]', 'it_name'),
                  ('searchIn[]', 'it_model'), ('searchIn[]', 'id'), ('searchIn[]', 'it_name_no_space')]
        with patch.object(session.opener, 'open', side_effect=TimeoutError) as request:
            with self.assertRaises(TimeoutError): session.read_preparation('/shop/ajax.get_item.php', fields)
            with self.assertRaises(LoginError): session.read_preparation('/shop/ajax.get_item.php', fields)
            with self.assertRaises(LoginError): session.read_preparation('/shop/ajax.get_item.php', [('keyword', 'OTHER')])
            self.assertEqual(request.call_count, 1)

    def test_old_eroum_fixed_trial_is_refused_without_session_or_request(self):
        from http_login_draft import ScreenChangedError
        from http_preparation import prepare_eroum
        env = {'ENABLE_B2B_HTTP_CART': 'true', 'EROUM_LOGIN_ID': 'mock', 'EROUM_LOGIN_PASSWORD': 'mock'}
        with patch('http_preparation.PreparationSession') as session, patch('sys.stdout', new=io.StringIO()):
            self.assertEqual(main(['--vendor', 'eroum'], env), 1)
            session.assert_not_called()
        fake = Mock()
        with self.assertRaises(ScreenChangedError):
            prepare_eroum(fake, {})
        self.assertEqual(fake.mock_calls, [])


if __name__ == '__main__':
    unittest.main()
