"""12-31 이로움 한 배송지 여러 상품 주문의 합성 시험. 실제 네트워크·회원사·수취인 값은 쓰지 않는다.

상세 골격은 12-31 실제 여러 상품 주문(2상품·8상품) 관찰을 따른다: 주문번호 하나, 상품마다 카드 하나(줄 금액 묶음 + 상품 줄).
"""
import io
from email.message import Message
from pathlib import Path
import sys
from types import SimpleNamespace
import unittest
import urllib.parse
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).parent / 'test_helpers'))

from eroum_order_detail import confirm_detail, detail_snapshot, line_keys, safe_structure
from eroum_screen import (detail_lines_page, detail_page, group, history_page, line, option, order_page, product,
                          ready_fields, row)
from eroum_submission_contract import validate_draft
from http_amounts import mark_verified
from http_cart import OrderDraft, one, replace, values
from http_login_draft import LoginError
from http_queue import prepare_eroum_group
from http_submission import ENDPOINTS, submit_prepared, validate_request

ENV = {'ENABLE_B2B_HTTP_SUBMIT': 'true', 'B2B_HTTP_SUBMIT_VENDORS': 'eroum', 'EROUM_REFERENCE_PAYMENT_CONFIRMED': 'true'}
OLD, NUMBER = '2026101400000001', '2026123100000001'
PID, OPT_PID, THIRD = 'PRO2022102700012', 'PRO2022042900001', 'PRO2026081900001'
OBJECTS = {PID: product(), OPT_PID: product(OPT_PID, it_name='합성 휠체어', options=[option('회색'), option('검정')]),
           THIRD: product(THIRD, it_name='합성 보행기', it_price='5000')}
NAMES = {k: v['it_name'] for k, v in OBJECTS.items()}


def rows3():
    # 옵션 없는 상품, 같은 상품의 다른 옵션 두 줄(사이트에서 허용되는 형태), 행별 비고가 다른 경우.
    return [row(line=1, quantity=2, memo='문 앞'),
            row(line=2, quantity=1, product_id=OPT_PID, option_id='회색', model='DA-006', memo='직접 전달'),
            row(line=3, quantity=3, product_id=OPT_PID, option_id='검정', model='DA-006', memo='직접 전달')]


def rows2():
    return [row(line=1, quantity=2), row(line=2, quantity=3, product_id=THIRD, model='Handy')]


LINES3 = [line('합성 상품', '수량 2개', '10,000원', '18,182원', '1,818원', '20,000원'),
          line('합성 휠체어', '색상:회색 · 수량 1개', '10,000원', '9,091원', '909원', '10,000원'),
          line('합성 휠체어', '색상:검정 · 수량 3개', '10,000원', '27,273원', '2,727원', '30,000원')]
LINES2 = [line('합성 상품', '수량 2개', '10,000원', '18,182원', '1,818원', '20,000원'),
          line('합성 보행기', '수량 3개', '5,000원', '13,636원', '1,364원', '15,000원')]


def response(text, code=200):
    value = io.BytesIO(text.encode())
    value.code = code
    value.headers = Message()
    return value


def final():
    target = f'https://eroumcare.com/shop/orderinquiryview.php?result=Y&od_id={NUMBER}&uid='
    value = response(f'<script>location.replace("{target}");</script>', 302)
    value.headers['Location'] = target
    return value


def make_draft(rows):
    fields = ready_fields(rows, OBJECTS)
    value = OrderDraft(fields, {'submission_ready': True, 'address_mode': 'new', 'remote_quote_verified': True,
                                'amounts': {'settlePrice': 0, 'deliveryCharge': 0, 'installationCharge': 0, 'remoteAreaCharge': 0}})
    value.expected_fields = list(fields)
    value.eroum_source = order_page()
    value.eroum_product_names = {r['mapping']['productId']: NAMES[r['mapping']['productId']] for r in rows}
    value.eroum_objects = {r['mapping']['productId']: OBJECTS[r['mapping']['productId']] for r in rows}
    mark_verified('eroum', value)
    return value


def transport(view):
    return Mock(side_effect=[response(history_page(OLD)), response('{}'), final(),
                             response(history_page(NUMBER, OLD)), response(view)])


def session():
    return SimpleNamespace(vendor='eroum', authenticated=True, origin='https://eroumcare.com')


class MultiItemDetailTests(unittest.TestCase):
    def test_two_and_three_lines_match_in_any_order(self):
        f3, f2 = ready_fields(rows3(), OBJECTS), ready_fields(rows2(), OBJECTS)
        self.assertEqual(values(f3, 'ct_price[]'), ['20000', '10000', '30000'])
        self.assertEqual(confirm_detail(detail_lines_page(NUMBER, LINES3), NUMBER, f3, NAMES), {})
        self.assertEqual(confirm_detail(detail_lines_page(NUMBER, LINES3[::-1]), NUMBER, f3, NAMES), {})
        self.assertEqual(confirm_detail(detail_lines_page(NUMBER, LINES2), NUMBER, f2, NAMES), {})
        self.assertEqual(confirm_detail(detail_lines_page(NUMBER, LINES2, heading=False), NUMBER, f2, NAMES), {})
        snap = detail_snapshot(detail_lines_page(NUMBER, LINES3))
        self.assertEqual([(i['name'], i['option'], i['quantity'], i['total']) for i in snap['items']],
                         [('합성 상품', None, 2, 20000), ('합성 휠체어', '회색', 1, 10000), ('합성 휠체어', '검정', 3, 30000)])
        structure = safe_structure(detail_lines_page(NUMBER, LINES3))
        self.assertEqual((structure['state'], structure['lines'], structure['specKinds'], structure['specKind']),
                         ('CONFIRMED', 3, ['quantity', 'option', 'option'], None))
        self.assertNotIn(NUMBER, str(structure))

    def test_single_line_legacy_pages_still_confirm(self):
        fields = ready_fields()
        self.assertEqual(confirm_detail(detail_page(NUMBER, spec='수량 2개'), NUMBER, fields, {PID: '합성 상품'}), {})
        self.assertEqual(confirm_detail(detail_lines_page(NUMBER), NUMBER, fields, {PID: '합성 상품'}), {})

    def test_missing_extra_or_mismatched_lines_are_unknown(self):
        f3 = ready_fields(rows3(), OBJECTS)
        dup = dict(LINES3[1])
        cases = {
            '줄 누락': LINES3[:2],
            '줄 추가': LINES3 + [line('합성 보행기', '수량 1개', '5,000원', '4,545원', '455원', '5,000원')],
            '수량 불일치': [LINES3[0], line('합성 휠체어', '색상:회색 · 수량 2개', '5,000원', '9,091원', '909원', '10,000원'), LINES3[2]],
            '옵션 불일치': [LINES3[0], line('합성 휠체어', '색상:빨강 · 수량 1개', '10,000원', '9,091원', '909원', '10,000원'), LINES3[2]],
            '옵션 없음': [LINES3[0], line('합성 휠체어', '수량 1개', '10,000원', '9,091원', '909원', '10,000원'), LINES3[2]],
            '줄 금액 불일치': [LINES3[0], line('합성 휠체어', '색상:회색 · 수량 1개', '9,000원', '8,182원', '818원', '9,000원'), LINES3[2]],
            '단가×수량 불일치': [LINES3[0], LINES3[1], line('합성 휠체어', '색상:검정 · 수량 3개', '9,000원', '27,273원', '2,727원', '30,000원')],
            '공급가+부가세 불일치': [LINES3[0], line('합성 휠체어', '색상:회색 · 수량 1개', '10,000원', '9,000원', '909원', '10,000원'), LINES3[2]],
            '상품명 불일치': [line('다른 상품', '수량 2개', '10,000원', '18,182원', '1,818원', '20,000원'), LINES3[1], LINES3[2]],
            '구분 안 되는 중복 줄': [LINES3[0], LINES3[1], dup],
            '다른 주문번호 줄': [LINES3[0], dict(LINES3[1], data_od_id='2026123100000009'), LINES3[2]],
        }
        for label, lines in cases.items():
            with self.subTest(label=label):
                self.assertIsNone(confirm_detail(detail_lines_page(NUMBER, lines), NUMBER, f3, NAMES))
        page = detail_lines_page(NUMBER, LINES3)
        broken = {
            '상품 영역 밖 카드': detail_lines_page(NUMBER, LINES3, outside=True),
            '카드 하나에 상품 줄 둘': page.replace('</div></article><article', '</div>' + page[page.index('<div class="sd_od_item"'):page.index('</article>')] + '</article><article', 1),
            '결제방식 다름': detail_lines_page(NUMBER, LINES3, payment='신용카드'),
            '번호 다름': detail_lines_page('2026123100000002', LINES3),
            '빈 상품명': detail_lines_page(NUMBER, [dict(LINES3[0], name=''), LINES3[1], LINES3[2]]),
        }
        for label, value in broken.items():
            with self.subTest(label=label):
                self.assertIsNone(confirm_detail(value, NUMBER, f3, NAMES))
        # 주문한 상품명 기록이 없거나 서로 구분할 수 없으면 확인하지 않는다.
        self.assertIsNone(confirm_detail(page, NUMBER, f3, {PID: '합성 상품'}))
        self.assertIsNone(confirm_detail(page, NUMBER, f3, dict(NAMES, **{OPT_PID: ''})))
        self.assertIsNone(confirm_detail(page, NUMBER, replace(f3, 'od_settle_case', '신용카드'), NAMES))

    def test_thirty_line_limit(self):
        lines = [line(f'합성 {i}', '수량 1개', '1,000원', '909원', '91원', '1,000원') for i in range(31)]
        self.assertIsNone(detail_snapshot(detail_lines_page(NUMBER, lines)))
        self.assertEqual(len(detail_snapshot(detail_lines_page(NUMBER, lines[:30]))['items']), 30)

    def test_line_keys_require_distinguishable_names_and_single_level_options(self):
        f3 = ready_fields(rows3(), OBJECTS)
        self.assertEqual(line_keys(f3, NAMES), [('합성 상품', None), ('합성 휠체어', '회색'), ('합성 휠체어', '검정')])
        # 서로 다른 상품이 사이트에서 같은 이름이면 상세에서 구분할 수 없다.
        f2 = ready_fields(rows2(), OBJECTS)
        self.assertIsNone(line_keys(f2, dict(NAMES, **{THIRD: '합성 상품'})))
        self.assertIsNone(line_keys(replace(ready_fields(), 'io_id[]', '회색\x1e대형'), {PID: '합성 상품'}))


class MultiItemSubmissionCheckTests(unittest.TestCase):
    def test_two_and_three_rows_pass_request_and_contract_checks(self):
        for rows in (rows2(), rows3()):
            with self.subTest(rows=len(rows)):
                value = make_draft(rows)
                validate_request('eroum', ENDPOINTS['eroum'], 'POST', value.fields, value.expected_fields, totals_verified=True)
                with patch('eroum_order_form.validate_source'):
                    validate_draft(value)
        value = make_draft(rows3())
        # 행별 비고가 다르면 줄마다 원문, 배송 메모는 비운다(기존 규칙).
        self.assertEqual(values(value.fields, 'prodMemo[]'), ['문 앞', '직접 전달', '직접 전달'])
        self.assertEqual(one(value.fields, 'od_memo'), '')

    def test_every_row_field_is_checked(self):
        fields = make_draft(rows3()).fields
        def at(key, index, new):
            positions = [i for i, (k, _) in enumerate(fields) if k == key]
            changed = list(fields)
            changed[positions[index]] = (key, new)
            return changed
        bad = {'두 번째 줄 품절': at('stock_status[]', 1, 'soldout'), '세 번째 줄 상품 유형': at('io_type[]', 2, '1'),
               '두 번째 줄 쿠폰 금액': at('cp_price[]', 1, '100'), '세 번째 줄 수량 형식': at('ct_qty[]', 2, '03'),
               '두 번째 줄 금액 형식': at('ct_price[]', 1, '1.5'), '줄 금액 합계': at('ct_price[]', 2, '29000'),
               '세 번째 줄 비고 길이': at('prodMemo[]', 2, '가' * 41), '같은 상품·옵션': at('io_id[]', 2, '회색')}
        for label, value in bad.items():
            with self.subTest(label=label), self.assertRaises(LoginError):
                validate_request('eroum', ENDPOINTS['eroum'], 'POST', value, value, totals_verified=True)

    def test_contract_holds_rows_that_detail_cannot_distinguish(self):
        value = make_draft(rows2())
        value.eroum_product_names = dict(value.eroum_product_names, **{THIRD: '합성 상품'})
        with patch('eroum_order_form.validate_source'), self.assertRaisesRegex(LoginError, '구분할 수 없는'):
            validate_draft(value)
        value = make_draft(rows2())
        value.eroum_product_names = {PID: '합성 상품'}
        with patch('eroum_order_form.validate_source'), self.assertRaisesRegex(LoginError, '상품명 미확인'):
            validate_draft(value)

    def test_prepare_records_names_for_every_product(self):
        with patch('http_queue.verify_eroum'), patch('http_queue.check_mapping'):
            value = prepare_eroum_group(None, group(rows3()), order_page(), OBJECTS)
        self.assertEqual(value.eroum_product_names, {PID: '합성 상품', OPT_PID: '합성 휠체어'})
        duplicate = rows3()
        duplicate[2]['mapping'].update(optionId='회색', optionName='회색')
        with patch('http_queue.verify_eroum') as verify, patch('http_queue.check_mapping'), self.assertRaises(LoginError):
            prepare_eroum_group(None, group(duplicate), order_page(), OBJECTS)
        verify.assert_not_called()


class MultiItemSubmitFlowTests(unittest.TestCase):
    def run_flow(self, rows, view):
        send = transport(view)
        s = session()
        with patch('eroum_order_form.validate_source'):
            result = submit_prepared(s, make_draft(rows), authorized=True, environ=ENV, transport=send)
        paths = [urllib.parse.urlsplit(c.args[0].full_url).path for c in send.call_args_list]
        return result, paths, send

    def test_multi_row_bundle_is_sent_once_and_confirmed(self):
        for rows, lines in ((rows2(), LINES2), (rows3(), LINES3[::-1])):
            with self.subTest(rows=len(rows)):
                result, paths, send = self.run_flow(rows, detail_lines_page(NUMBER, lines))
                self.assertEqual(result, {'state': 'SUBMITTED', 'orderNumber': NUMBER})
                self.assertEqual(paths.count('/shop/ajax.simple_order.php'), 1)
                self.assertEqual(paths.count('/shop/orderformupdate.php'), 1)
                pre = urllib.parse.parse_qsl(send.call_args_list[1].args[0].data.decode(), keep_blank_values=True)
                end = urllib.parse.parse_qsl(send.call_args_list[2].args[0].data.decode(), keep_blank_values=True)
                # 여러 줄도 브라우저와 같은 직렬화 형식(줄마다 같은 순서의 [] 칸)이며 두 번째 요청은 checkUnload만 다르다.
                self.assertEqual(pre, ready_fields(rows, OBJECTS))
                self.assertEqual([(k, a, b) for (k, a), (_, b) in zip(pre, end) if a != b], [('checkUnload', '0', '1')])
                self.assertEqual([k for k, _ in pre].count('it_id[]'), len(rows))

    def test_detail_mismatch_after_send_is_unknown_without_resend(self):
        for label, lines in (('줄 누락', LINES3[:2]), ('수량 불일치', [LINES3[0], LINES3[1],
                             line('합성 휠체어', '색상:검정 · 수량 2개', '15,000원', '27,273원', '2,727원', '30,000원')])):
            with self.subTest(label=label):
                result, paths, _ = self.run_flow(rows3(), detail_lines_page(NUMBER, lines))
                self.assertEqual(result, {'state': 'UNKNOWN', 'diag': 'CONFIRM_DETAIL'})
                self.assertEqual(paths.count('/shop/orderformupdate.php'), 1)


if __name__ == '__main__':
    unittest.main()
