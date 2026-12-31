import pathlib
import sys
import unittest
import io
from email.message import Message
from unittest.mock import patch
from http_cart import (CartSession, CartSnapshot, Document, LoginError, build_order_draft, deletion_fields, parse_cart, serialize)
from http_login_draft import ScreenChangedError
sys.path.insert(0, str(pathlib.Path(__file__).parent / 'test_helpers'))
from eroum_screen import cart_page, real_source


class CartTests(unittest.TestCase):
    def test_bofeel_ids_and_display_quantity(self):
        html = '''<form id="frmCart"><table><tr><td><input name="cartSno[]" value="mock-row"
        data-goods-no="1000000025" data-goods-nm="BFSH10" data-option-nm=""
        data-default-goods-cnt="1" type="checkbox" checked></td>
        <td><div class="order_goods_num"><strong>1개</strong></div></td></tr></table></form>'''
        snapshot = parse_cart('bofeel', html)
        row = snapshot.require_single('1000000025', 'BFSH10')
        self.assertIn(('cartSno[]', 'mock-row'), deletion_fields(snapshot, row))
        with self.assertRaises(LoginError): parse_cart('bofeel', html.replace('1개', '2개'))

    def test_bofeel_split_option_label_matches_catalog_notation(self):
        # 실제 장바구니 표기: 공백 없는 '/'와 개당 가격 안내. 연결표는 ' / ' 구분자다.
        html = '''<form id="frmCart"><table><tr><td><input name="cartSno[]" value="mock-a"
        data-goods-no="1000000605" data-goods-nm="동행(sk-130)" data-option-nm="블루/1개 ~ 2개"
        data-default-goods-cnt="1" type="checkbox"></td>
        <td><div class="order_goods_num"><strong>1개</strong></div></td></tr>
        <tr><td><input name="cartSno[]" value="mock-b"
        data-goods-no="1000000576" data-goods-nm="BOFEEL11" data-option-nm="파스텔블루/3개 ~ 4개 (개당 : 1원)"
        data-default-goods-cnt="3" type="checkbox"></td>
        <td><div class="order_goods_num"><strong>3개</strong></div></td></tr></table></form>'''
        snapshot = parse_cart('bofeel', html)
        snapshot.require_items([('1000000605', '동행(sk-130)', '블루 / 1개 ~ 2개', 1),
                                ('1000000576', 'BOFEEL11', '파스텔블루 / 3개 ~ 4개', 3)])
        with self.assertRaises(LoginError):
            snapshot.require_items([('1000000605', '동행(sk-130)', '꽃무늬 / 1개 ~ 2개', 1),
                                    ('1000000576', 'BOFEEL11', '파스텔블루 / 3개 ~ 4개', 3)])

    def test_submission_and_cross_site_requests_never_open_network(self):
        for vendor in ('eroum', 'bofeel'):
            s = CartSession(vendor)
            s.authenticated = True
            with patch.object(s.opener, 'open') as request:
                for path, fields in [('/shop/orderformupdate.php', [('x', 'y')]),
                                     ('/order/order_ps.php', [('mode', 'order')]),
                                     ('/order/cart_ps.php?mode=remove', None),
                                     ('https://other.invalid/', None),
                                     ('/shop/cartupdate.php', [('act', 'buy')]),
                                     ('/order/cart_ps.php', [('mode', 'orderSelect')])]:
                    with self.assertRaises(LoginError): s._operation(path, fields)
                request.assert_not_called()

    def test_form_serialization_preserves_defaults_and_duplicates(self):
        form = Document('''<form id="f"><input name="a" value="1"><input name="a" value="2">
        <input type="checkbox" name="off"><input type="checkbox" name="on" checked>
        <select name="s"><option value="x">X</option><option selected value="y">Y</option></select>
        <textarea name="memo">시험</textarea></form>''').form('f')
        self.assertEqual(serialize(form), [('a', '1'), ('a', '2'), ('on', 'on'), ('s', 'y'), ('memo', '시험')])

    def test_bofeel_draft_matches_cart_and_preserves_token_payment_consent(self):
        from http_cart import CartRow
        row = CartRow('1000000025', 'BFSH10', '', 1, 'cartSno[]', 'mock-row', 'mock-row')
        html = '''<form id="frmOrder" action="./order_ps.php">
        <input name="cartSno[]" value="mock-row"><input name="csrfToken" value="mock-token">
        <input type="radio" name="shipping" id="shippingNew"><label for="shippingNew">직접 입력</label>
        <input name="settleKind" value="mock-bank"><input type="checkbox" name="agree">
        <input type="checkbox" name="reflectApplyDelivery">'''
        html += ''.join(f'<input name="{k}">' for k in ('receiverName','receiverZonecode','receiverAddress',
                        'receiverAddressSub','receiverPhone','receiverCellPhone','orderMemo')) + '</form>'
        recipient = dict(name='mock', phone='mock', postcode='mock', address='mock', detail='mock', memo='mock')
        draft = build_order_draft('bofeel', html, row, recipient)
        self.assertTrue(draft.safe_summary()['valid'])
        self.assertIn(('shipping', 'shippingNew'), draft.fields)
        self.assertIn(('csrfToken', 'mock-token'), draft.fields)
        self.assertIn(('settleKind', 'mock-bank'), draft.fields)
        self.assertFalse(any(k in ('agree', 'reflectApplyDelivery') for k,v in draft.fields))
        self.assertFalse(build_order_draft('bofeel', html.replace('value="mock-row"', 'value="other"'), row, recipient).safe_summary()['valid'])



class EroumCartTests(unittest.TestCase):
    """12-30 새 이로움 장바구니. 빈 표시가 모두 맞고 줄이 없을 때만 비었다고 본다."""

    def test_new_empty_cart_requires_every_marker(self):
        snapshot = parse_cart('eroum', cart_page())
        snapshot.require_empty()
        self.assertEqual(snapshot.rows, [])

    def test_any_row_or_nonzero_count_is_not_empty_without_change(self):
        for page in (cart_page(rows='<li data-ct-id="1">합성</li>'), cart_page(rows='<li>합성</li>'),
                     cart_page(count='(0/1)'), cart_page(empty=False, rows='<li data-ct-id="1"></li>'),
                     cart_page(cart_fields='<input name="ct_chk[0]" data-ct-id="9" value="1">')):
            with self.subTest(page=page[:40]), self.assertRaisesRegex(LoginError, '빈 장바구니 미확인') as caught:
                parse_cart('eroum', page)
            self.assertNotIsInstance(caught.exception, ScreenChangedError)

    def test_partial_or_unknown_empty_markers_are_screen_changes(self):
        cases = [cart_page(empty=False), cart_page(message='다른 안내'), cart_page(count='0/0'), cart_page(records='1'),
                 cart_page(extra_input='<input type="hidden" name="other" value="">'),
                 cart_page(cart_fields='합성'), cart_page().replace('frmcartlist', 'frmother').replace('sod_bsk_list', 'other'),
                 cart_page().replace('<span id="sdCount">(0/0)</span>', ''),
                 cart_page() + '<div class="sd_cart is_empty"><ul class="sd_cart_list"></ul></div>',
                 '<form name="frmcartlist"><input name="act" value=""><table>장바구니가 비어 있습니다.</table></form>']
        for page in cases:
            with self.subTest(page=page[-60:]), self.assertRaises(ScreenChangedError):
                parse_cart('eroum', page)

    def test_eroum_cart_mutation_and_old_draft_paths_stop_before_network(self):
        s = CartSession('eroum')
        s.authenticated = True
        snapshot = CartSnapshot('eroum', [], [], True)
        with patch.object(s.opener, 'open') as request:
            for call in (lambda: s._operation('/shop/cartupdate.php', [('act', 'buy')]), lambda: s.add_one(snapshot),
                         lambda: s.open_order(), lambda: deletion_fields(snapshot, None),
                         lambda: build_order_draft('eroum', '<form id="simple_order"></form>', None, {})):
                with self.assertRaises(ScreenChangedError): call()
            request.assert_not_called()

    @unittest.skipUnless(real_source('cart.html'), '로컬 저장본 없음')
    def test_saved_real_empty_cart_is_recognized(self):
        parse_cart('eroum', real_source('cart.html')).require_empty()


if __name__ == '__main__': unittest.main()
