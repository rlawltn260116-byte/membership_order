"""12-30 새 이로움 간편 주문서: 상품 줄·신규 배송지·소스 고정·금액(묶음할인·우대할인) 시험."""
import copy
import json
from pathlib import Path
import subprocess
import sys
import unittest
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).parent / 'test_helpers'))

import eroum_order_form as form
from eroum_screen import (FakeQuotes, RECIPIENT, fake_render, group, option, order_page, product, ready_fields,
                          real_source, row, vip_response)
from http_amounts import quote_request, render, sales_discount_fields, verify_eroum, vip_amounts, display_amount
from http_cart import OrderDraft, one, replace, values
from http_login_draft import LoginError, ScreenChangedError
from http_queue import draft_amounts, prepare_eroum_group, run, safe_failure

PID, OPT_PID = 'PRO2022102700012', 'PRO2022042900001'


def objects(**changes):
    return {PID: product(**changes)}


class OrderFormTests(unittest.TestCase):
    def test_form_attributes_new_address_and_disabled_recipient_fields(self):
        source = order_page()
        form.new_address_marker(form.order_form(source))
        before, after = form.default_parts(form.order_form(source))
        names = [k for k, _ in before + after]
        self.assertNotIn('pen_id', names)
        self.assertNotIn('pen_nm', names)
        self.assertEqual(names[-1], 'typereceipt_manager_name')
        for page in (order_page(onsubmit='return form_submit(this);'), order_page(action='other.php'),
                     order_page().replace('name="forderform"', 'name="other"'), order_page().replace('method="post"', 'method="get"')):
            with self.subTest(page=page[60:120]), self.assertRaises(ScreenChangedError):
                form.order_form(page)
        with self.assertRaises(ScreenChangedError):
            form.new_address_marker(form.order_form(order_page(new_address=False)))
        with self.assertRaises(ScreenChangedError):
            form.new_address_marker(form.order_form(order_page().replace('>신규 배송지<', '>최근 배송지<')))
        for page in (order_page(items='<li>남은 상품</li>'), order_page(pen_disabled=True),
                     order_page().replace('name="pen_type" value="0"', 'name="pen_type" value="1"'),
                     order_page().replace('name="od_b_name"', 'name="od_b_nm"')):
            with self.subTest(page=page[:10]), self.assertRaises(ScreenChangedError):
                form.default_parts(form.order_form(page))

    def test_product_row_matches_select_item_order_and_values(self):
        obj = product(ca_id='10a0', ca_id2='70_0a', ca_id3=None, it_sc_price=0, io_price=None)
        fields = form.eroum_product_fields(obj, product_id=PID, quantity=3, memo='문 앞')
        self.assertEqual([k for k, _ in fields], list(form.ROW_FIELDS))
        row_ = dict(fields)
        self.assertEqual(row_['ca_id_delivery[]'], '70_0a')          # 부품 분류가 우선
        self.assertEqual(row_['ca_id3[]'], '')                      # null → ''
        self.assertEqual(row_['it_sc_price[]'], '0')                # 숫자 0은 '0'
        self.assertEqual(row_['io_price[]'], '')                    # 없으면 ''(예전 'undefined' 아님)
        self.assertEqual((row_['cp_price[]'], row_['ct_price[]'], row_['io_type[]']), ('', '', '0'))
        self.assertEqual((row_['io_id[]'], row_['prodMemo[]'], row_['ct_qty[]']), ('', '문 앞', '3'))
        self.assertEqual(dict(form.eroum_product_fields(product(ca_id2='', ca_id3=''), product_id=PID))['ca_id_delivery[]'], '10a0')

    def test_product_row_holds_on_stock_quantity_memo_and_option_problems(self):
        bad = [(product(stock_status='temp_soldout_reserve'), {}), (product(stock_status='soldout'), {}),
               (product(it_buy_inc_qty='2'), {}), (product(it_buy_min_qty='3'), {'quantity': 2}),
               (product(it_buy_max_qty='2'), {'quantity': 3}), (product(), {'quantity': 1000}), (product(), {'quantity': 0}),
               (product(), {'quantity': True}), (product(), {'memo': '가' * 41}), (product(), {'memo': '첫줄\n둘째'}),
               (product(it_price='1,000'), {}), (product(it_price=True), {}), (product(io_type='1'), {}),
               (product(options=[option()]), {}), (product(), {'option_id': '회색'}),
               (product(options=[option(), option()]), {'option_id': '회색'}),
               (product(options=[option(io_sold_out='1')]), {'option_id': '회색'}),
               (product(options=[option(io_type='1')]), {'option_id': '회색'}),
               (product(options=[option(io_price='1.5')]), {'option_id': '회색'}),
               ({k: v for k, v in product().items() if k != 'it_sc_price'}, {})]
        for obj, kwargs in bad:
            with self.subTest(kwargs=kwargs, obj=str(obj)[:60]), self.assertRaises(LoginError):
                form.eroum_product_fields(obj, product_id=PID, **kwargs)
        self.assertEqual(form.quantity_bounds(product(it_buy_min_qty='0', it_buy_max_qty='', it_buy_inc_qty='')), (1, 0, 1))
        form.eroum_product_fields(product(options=[option()]), product_id=PID, option_id='회색', memo='가' * 40)

    def test_bulk_discount_same_rule_as_screen(self):
        obj = product(it_sale_cnt='3', it_sale_percent='9000', it_sale_cnt_02='10', it_sale_percent_02='8000')
        self.assertEqual(form.line_amount(obj, None, 2, 2, 3), {'listed': 20000, 'total': 20000, 'bulk': 0, 'unit': 10000})
        self.assertEqual(form.line_amount(obj, None, 3, 3, 3)['total'], 27000)
        self.assertEqual(form.line_amount(obj, None, 10, 10, 3)['total'], 80000)
        # 같은 상품 다른 줄의 수량 합으로 단계를 고른다.
        self.assertEqual(form.line_amount(obj, None, 2, 4, 3)['total'], 18000)
        # 단계 단가가 판매가보다 비싸면 판매가.
        self.assertEqual(form.line_amount(product(it_sale_cnt='1', it_sale_percent='12000'), None, 2, 2, 3)['bulk'], 0)
        # 옵션 가격은 단계 단가에도 더한다.
        priced = option(io_price='500')
        self.assertEqual(form.line_amount(obj, priced, 3, 3, 3), {'listed': 31500, 'total': 28500, 'bulk': 3000, 'unit': 10500})
        # 우수사업소(4)는 첫 우수 단가가 있을 때만 우수 단가.
        great = product(it_sale_cnt='3', it_sale_percent='9000', it_sale_percent_great='8500')
        self.assertEqual(form.line_amount(great, None, 3, 3, 4)['total'], 25500)
        self.assertEqual(form.line_amount(great, None, 3, 3, 3)['total'], 27000)
        for broken in (product(it_sale_cnt='3', it_sale_percent=''), product(it_sale_cnt='3', it_sale_percent='9천'),
                       product(it_sale_cnt='3개', it_sale_percent='9000')):
            with self.subTest(broken=broken['it_sale_percent']), self.assertRaises(LoginError):
                form.line_amount(broken, None, 3, 3, 3)
        self.assertEqual(form.member_level(order_page()), 3)
        with self.assertRaises(ScreenChangedError):
            form.member_level(order_page(script='var mb_level = 4;'))

    def test_build_fields_replaces_only_recipient_and_clears_jibeon(self):
        rows = [row(memo='문 앞')]
        fields = form.build_fields(order_page(), rows, objects(), dict(RECIPIENT, memo='문 앞'))
        _, after = form.default_parts(form.order_form(order_page()))
        self.assertEqual(one(fields, 'od_b_name'), RECIPIENT['name'])
        self.assertEqual((one(fields, 'od_b_tel'), one(fields, 'od_b_hp')), (RECIPIENT['phone'], RECIPIENT['phone']))
        self.assertEqual((one(fields, 'od_b_zip'), one(fields, 'od_b_addr2')), (RECIPIENT['postcode'], RECIPIENT['detail']))
        self.assertEqual((one(fields, 'od_memo'), one(fields, 'od_b_addr_jibeon')), ('문 앞', ''))
        self.assertEqual(one(fields, 'od_name'), 'mock')
        self.assertIsNone(form.submit_button_problem(order_page(), fields))
        for change, reason in (({'od_b_hp': ' '}, '휴대폰'), ({'mb_order_approve': '0'}, '주문정지'), ({'dc_id': 'x'}, '계약서'),
                               ({'stock_status[]': 'soldout'}, '품절'), ({'prodMemo[]': '가' * 41}, '길이')):
            value = fields
            for k, v in change.items():
                value = replace(value, k, v)
            with self.subTest(change=change):
                self.assertIn(reason, form.submit_button_problem(order_page(), value))
        self.assertIn('일반주문', form.submit_button_problem(order_page(), fields + [('pen_id', 'x')]))

    def test_synthetic_source_is_never_accepted_as_learned_screen(self):
        with self.assertRaises(ScreenChangedError):
            form.validate_source(order_page())

    def test_submit_process_accepts_only_one_group(self):
        # 12-31 여러 상품: 제출 프로세스는 배송지 묶음 하나(상품 1~30행)만 받는다. 묶음 둘 이상은 로그인 전에 막는다.
        flags = {'ENABLE_B2B_HTTP_SUBMIT': 'true', 'B2B_HTTP_SUBMIT_VENDORS': 'eroum', 'EROUM_REFERENCE_PAYMENT_CONFIRMED': 'true',
                 'ENABLE_B2B_HTTP_CART': 'true', 'ENABLE_EROUM_HTTP_PREPARE': 'true', 'EROUM_LOGIN_ID': 'mock', 'EROUM_LOGIN_PASSWORD': 'mock'}
        factory = Mock()
        with self.assertRaisesRegex(LoginError, '배송지 한 곳'):
            run('eroum', [group(), group(rows=[row(line=2)])], flags, session_factory=factory, execution_mode='SUBMIT')
        factory.assert_not_called()
        factory = Mock()
        with patch('http_queue.emit'):
            run('eroum', [group(rows=[row(), row(line=2, product_id='PRO2', model='M')])], flags, session_factory=factory, execution_mode='SUBMIT')
        factory.assert_called_once()

    def test_queue_group_builds_rows_and_holds_duplicates_or_mixed_recipients(self):
        rows = [row(quantity=2, memo='문 앞'), row(line=2, quantity=3, memo='직접 전달', product_id=OPT_PID,
                                                     option_id='회색', model='DA-006')]
        objs = {PID: product(), OPT_PID: product(OPT_PID, options=[option()])}
        with patch('http_queue.verify_eroum'), patch('http_queue.check_mapping'):
            draft = prepare_eroum_group(None, group(rows), order_page(), objs)
        self.assertEqual(values(draft.fields, 'prodMemo[]'), ['문 앞', '직접 전달'])
        self.assertEqual(one(draft.fields, 'od_memo'), '')
        mixed = copy.deepcopy(rows); mixed[1]['recipient']['address'] = '다른 주소'
        duplicate = [row(), row(line=2)]
        for bad in (mixed, duplicate):
            with patch('http_queue.verify_eroum') as verify, patch('http_queue.check_mapping'), self.assertRaises(LoginError):
                prepare_eroum_group(None, group(bad), order_page(), objs)
            verify.assert_not_called()


class AmountTests(unittest.TestCase):
    def case(self, rows=None, objs=None, **quotes):
        rows = rows or [row()]
        objs = objs or objects()
        fields = form.build_fields(order_page(), rows, objs, dict(rows[0]['recipient']))
        draft = OrderDraft(fields, {'valid': True, 'address_mode': 'new', 'submission_ready': False})
        draft.expected_fields = list(fields)
        return FakeQuotes(**quotes), draft, group(rows), order_page(), objs

    def verify(self, session, draft, g, source, objs, renderer=fake_render):
        with patch('http_amounts.render', side_effect=renderer), patch('http_amounts.remote_script_path', return_value='/js/remote_area_quote.js?v=a'):
            verify_eroum(session, draft, g, source, objs)

    def test_ready_binds_discounted_payment_and_four_quote_requests(self):
        s, d, g, source, objs = self.case()
        self.verify(s, d, g, source, objs)
        self.assertTrue(d.report['submission_ready'])
        self.assertEqual(d.report['amounts'], {'settlePrice': 23300, 'listPrice': 20000, 'bulkDiscount': 0, 'vipDiscount': 0,
                                               'deliveryCharge': 3300, 'installationCharge': 0, 'remoteAreaCharge': 0})
        self.assertEqual(draft_amounts(d, 'eroum'), {'settlePrice': 23300, 'deliveryCharge': 3300, 'installationCharge': 0, 'remoteAreaCharge': 0})
        self.assertEqual([c[0] for c in s.calls], ['script', '/shop/ajax.od_send_cost.php', '/shop/ajax.installation_cost.php',
                                                   '/shop/ajax.remote_area_quote.php', '/shop/ajax.sales_discount.php'])
        self.assertEqual(s.calls[-1][1], sales_discount_fields({'r0': {'it_id': PID, 'qty': 2, 'amount': 20000, 'bulk': 0,
                                                                       'orderable': '1', 'selected': '1'}}))
        self.assertEqual((one(d.fields, 'od_price'), one(d.fields, 'remote_area_fee_seen'), one(d.fields, 'ct_price[]')),
                         ('20000', '0', '20000'))
        self.assertTrue(all(isinstance(p, tuple) for p in d.fields))

    def test_bulk_discount_is_in_line_total_and_settle_price(self):
        objs = objects(it_sale_cnt='2', it_sale_percent='9000')
        s, d, g, source, objs = self.case(objs=objs)
        self.verify(s, d, g, source, objs)
        self.assertEqual(d.report['amounts']['settlePrice'], 18000 + 3300)
        self.assertEqual(d.report['amounts']['bulkDiscount'], 2000)
        self.assertEqual(one(d.fields, 'ct_price[]'), '18000')

    def test_vip_discount_installation_and_remote_fee_hold_after_showing_amounts(self):
        for quotes, reason in (({'vips': [500]}, '우대할인'), ({'install': 5000}, '설치비'),
                               ({'remote': {'status': True, 'message': '', 'data': {'remote_area_fee': 7000, 'region_type': 'island'}}}, '도서산간')):
            s, d, g, source, objs = self.case(**quotes)
            with self.subTest(reason=reason), self.assertRaisesRegex(LoginError, reason):
                self.verify(s, d, g, source, objs)
            self.assertFalse(d.report['submission_ready'])
            self.assertIn('amounts', d.report)
            self.assertEqual(one(d.fields, 'remote_area_fee_seen'), '')
        s, d, g, source, objs = self.case(vips=[500])
        with self.assertRaises(LoginError):
            self.verify(s, d, g, source, objs)
        self.assertEqual(d.report['amounts']['settlePrice'], 20000 + 3300 - 500)

    def test_vip_lookup_failure_or_shape_change_holds(self):
        for response in ({'result': 'fail'}, {'result': 'success', 'data': {'lines': {}, 'sum': {'vip': 0}}},
                         {'result': 'success', 'data': {'lines': {'r0': {'vip': '0'}}, 'sum': {'vip': 0}}},
                         {'result': 'success', 'data': {'lines': {'r0': {'vip': -1}}, 'sum': {'vip': -1}}},
                         {'result': 'success', 'data': {'lines': {'r0': {'vip': 0}}, 'sum': {'vip': 5}}}, [], None):
            with self.subTest(response=str(response)[:50]), self.assertRaises(LoginError):
                vip_amounts(response, 1)
        self.assertEqual(vip_amounts(vip_response(2, [0, 3]), 2), [0, 3])
        s, d, g, source, objs = self.case(vips={'result': 'fail'})
        with self.assertRaisesRegex(LoginError, '우대할인 조회'):
            self.verify(s, d, g, source, objs)

    def test_request_mismatch_and_tampering_hold_before_or_after_quotes(self):
        for key, value in (('it_id[]', 'other'), ('ct_qty[]', '3'), ('io_id[]', '회색'), ('od_b_addr1', '다른 주소'),
                           ('od_settle_case', '신용카드'), ('od_delivery_type', 'delivery2'), ('od_cp_price', '1'),
                           ('cp_id[]', 'coupon'), ('dc_id', '1'), ('remote_area_fee_seen', '5'), ('prodMemo[]', '다른 비고')):
            s, d, g, source, objs = self.case()
            d.fields = replace(d.fields, key, value)
            with self.subTest(key=key), self.assertRaises(LoginError):
                self.verify(s, d, g, source, objs)
            self.assertEqual([c for c in s.calls if c[0] != 'script'], [])
        s, d, g, source, objs = self.case(); g['rows'][0]['expectedPrice'] = '9,999원'
        with self.assertRaisesRegex(LoginError, '예상 단가'):
            self.verify(s, d, g, source, objs)

    def test_renderer_differences_hold(self):
        def changed(mode):
            def renderer(*args, **kwargs):
                result = fake_render(*args, **kwargs)
                if mode == 'pay': result['display']['#ofPay'] = '1원'
                if mode == 'bulk': result['display']['#ofBulk'] = '-1원'
                if mode == 'status': result['display']['remoteStatus'] = 'loading'
                if mode == 'field': result['fields'] = [[k, '변조' if k == 'od_b_name' else v] for k, v in result['fields']]
                if mode == 'line': result['fields'] = [[k, '1' if k == 'ct_price[]' else v] for k, v in result['fields']]
                if mode == 'request': result['requests'][0]['data']['qty'] = [9]
                if mode == 'rowvip': result['rows'][0]['vip'] = 1
                if mode == 'delivery': result['fields'] = [[k, '1' if k == 'od_send_cost' else v] for k, v in result['fields']]
                return result
            return renderer
        for mode in ('pay', 'bulk', 'status', 'field', 'line', 'request', 'rowvip', 'delivery'):
            s, d, g, source, objs = self.case()
            with self.subTest(mode=mode), self.assertRaises(LoginError):
                self.verify(s, d, g, source, objs, changed(mode))
            self.assertFalse(d.report['submission_ready'])

    def test_display_money_formats(self):
        screen = {'a': '1,234원', 'b': '-1,000원', 'c': '0원', 'd': '-0원', 'e': '1234', 'f': '1,23원'}
        self.assertEqual(display_amount(screen, 'a'), 1234)
        self.assertEqual(display_amount(screen, 'b', minus=True), 1000)
        self.assertEqual(display_amount(screen, 'c', minus=True), 0)
        for key, minus in (('d', True), ('e', False), ('f', False), ('b', False), ('x', False)):
            with self.subTest(key=key), self.assertRaises(LoginError):
                display_amount(screen, key, minus=minus)

    def test_quote_allowlist_includes_sales_discount_exact_shape_only(self):
        class Session:
            vendor, authenticated, origin, trace = 'eroum', True, 'https://eroumcare.com', []
            class opener:
                @staticmethod
                def open(*args, **kwargs):
                    raise AssertionError('네트워크 금지')
        good = sales_discount_fields({'r0': {'it_id': PID, 'qty': 1, 'amount': 1, 'bulk': 0, 'orderable': '1', 'selected': '1'}})
        bad = [('/shop/ajax.sales_discount.php', good[:-1]), ('/shop/ajax.sales_discount.php', good + [('lines[r0][extra]', '1')]),
               ('/shop/ajax.sales_discount.php', [(k.replace('r0', 'r1'), v) for k, v in good]),
               ('/shop/ordersendcost_new.php', [('address', 'x'), ('it_ids[]', PID)]),
               ('/shop/ajax.simple_order.php', good), ('/shop/orderformupdate.php', good)]
        for path, fields in bad:
            with self.subTest(path=path, size=len(fields)), self.assertRaisesRegex(LoginError, '허용 목록'):
                quote_request(Session, path, fields)
        with self.assertRaisesRegex(AssertionError, '네트워크 금지'):
            quote_request(Session, '/shop/ajax.sales_discount.php', good)

    def test_screen_changed_reason_is_distinct_from_cart_reason(self):
        text = safe_failure(ScreenChangedError('주문서 함수 소스 변경'), 'PREPARE_GROUP')
        self.assertIn('[PREPARE_GROUP:SCREEN_CHANGED]', text)
        self.assertIn('이로움 화면이 바뀌어 확인이 필요합니다', text)
        self.assertNotIn('장바구니 확인', text)
        self.assertIn('장바구니 확인', safe_failure(LoginError('빈 장바구니 미확인: 변경 없이 중단'), 'INITIAL_CART'))

    def test_renderer_refuses_synthetic_source_with_screen_change_exit(self):
        fields = ready_fields()
        with self.assertRaises(ScreenChangedError):
            render(order_page(), fields, obj=[product()], remote_source='합성')
        module = Path(__file__).with_name('amount_renderer.mjs')
        r = subprocess.run(['node', str(module)], input=json.dumps({'source': order_page(), 'fields': fields}), text=True,
                           encoding='utf-8', capture_output=True)
        self.assertEqual((r.returncode, r.stdout), (2, ''))


REAL = real_source()
ASSET = real_source('remote_area_quote.js')


@unittest.skipUnless(REAL and ASSET, '로컬 12-30 저장본 없음(공개 저장소에는 업체 화면 원문을 두지 않는다)')
class SavedScreenTests(unittest.TestCase):
    """로컬 저장본으로 실제 원문 해시와 VM 계산을 확인한다."""

    def real_case(self, rows=None, objs=None, **quotes):
        rows = rows or [row()]
        objs = objs or objects()
        fields = form.build_fields(REAL, rows, objs, dict(rows[0]['recipient']))
        draft = OrderDraft(fields, {'valid': True, 'address_mode': 'new', 'submission_ready': False})
        draft.expected_fields = list(fields)
        return FakeQuotes(remote_source=ASSET, **quotes), draft, group(rows), REAL, objs

    def test_saved_source_matches_learned_hashes_and_entrypoints(self):
        form.validate_source(REAL)
        form.new_address_marker(form.order_form(REAL))
        before, after = form.default_parts(form.order_form(REAL))
        self.assertEqual([k for k, _ in before][-1], 'pen_type')
        self.assertEqual([k for k, _ in after][0], 'od_b_name')

    def test_saved_source_changes_are_screen_changes(self):
        changes = [REAL.replace('function form_submit(form) {', 'function form_submit(form) {\n    window.x = 1;', 1),
                   REAL.replace('</body>', "<script>$('#simple_order').on('submit', function(){});</script></body>", 1),
                   REAL.replace('</body>', '<script src="/js/new_handler.js"></script></body>', 1),
                   REAL.replace('HTMLFormElement.prototype.submit.call(form);', 'form.requestSubmit();', 1),
                   REAL.replace('<template id="ofRowTemplate">', '<template id="ofRowTemplate"><input name="extra[]">', 1)]
        for index, source in enumerate(changes):
            with self.subTest(index=index), self.assertRaises(ScreenChangedError):
                form.validate_source(source)

    def test_saved_source_vm_amounts_match_independent_calculation(self):
        s, d, g, source, objs = self.real_case()
        with patch('http_amounts.remote_script_path', wraps=__import__('http_amounts').remote_script_path):
            verify_eroum(s, d, g, source, objs)
        self.assertTrue(d.report['submission_ready'])
        self.assertEqual(d.report['amounts']['settlePrice'], 23300)

    def test_saved_source_bulk_option_and_multiple_rows(self):
        rows = [row(quantity=2), row(line=2, quantity=3, product_id=OPT_PID, option_id='회색', model='DA-006')]
        objs = {PID: product(it_sale_cnt='2', it_sale_percent='9500'),
                OPT_PID: product(OPT_PID, options=[option(io_price='500')], it_sale_cnt='3', it_sale_percent='9000', ca_id2='70_0b')}
        s, d, g, source, objs = self.real_case(rows, objs)
        verify_eroum(s, d, g, source, objs)
        self.assertEqual(values(d.fields, 'ct_price[]'), ['19000', '28500'])
        self.assertEqual(d.report['amounts']['bulkDiscount'], 1000 + 3000)
        self.assertEqual(d.report['amounts']['settlePrice'], 19000 + 28500 + 3300)
        send_cost = [c for c in s.calls if c[0] == '/shop/ajax.od_send_cost.php'][0][1]
        self.assertIn(('ca_id22[]', '70_0b'), send_cost)
        self.assertIn(('it_line_price[]', '28500'), send_cost)

    def test_saved_source_vip_and_failed_lookup(self):
        s, d, g, source, objs = self.real_case(vips=[700])
        with self.assertRaisesRegex(LoginError, '우대할인'):
            verify_eroum(s, d, g, source, objs)
        self.assertEqual(d.report['amounts']['settlePrice'], 23300 - 700)
        s, d, g, source, objs = self.real_case(vips={'result': 'fail'})
        with self.assertRaisesRegex(LoginError, '우대할인 조회'):
            verify_eroum(s, d, g, source, objs)

    def test_saved_source_with_changed_calculation_is_screen_change(self):
        changed = REAL.replace('ct_price = Math.min(', 'ct_price = Math.max(', 1)
        s, d, g, _, objs = self.real_case()
        with patch('eroum_order_form.validate_source'), self.assertRaises(ScreenChangedError):
            verify_eroum(s, d, g, changed, objs)


if __name__ == '__main__':
    unittest.main()
