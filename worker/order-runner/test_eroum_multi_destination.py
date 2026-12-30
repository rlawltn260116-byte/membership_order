"""이로움 배송지 여러 곳 순차 제출과 주소 칸 형식의 합성 시험(12-29). 실제 소켓·고객정보 없음."""
import io
import json
import unittest
from unittest.mock import Mock, patch

from eroum_submission_contract import validate_controls
from http_cart import CartSnapshot, one, replace
from http_login_draft import LoginError
from http_queue import run
from http_submission import submit_prepared
from test_eroum_submission import ENV, OLD, draft, detail, final, history, session
from test_http_queue import eroum_source, group, product, row
from test_http_submission import response

A, B = '2026122900000001', '2026122900000002'


def process_transport(before, number, after):
    """한 묶음 프로세스의 요청 순서: 이전 주문내역 → 선행 AJAX → 최종 POST → 주문내역 → 상세."""
    target = f'https://eroumcare.com/shop/orderinquiryview.php?result=Y&od_id={number}&uid='
    return Mock(side_effect=[response(history(*before)), response('{}'), final(302, target),
                             response(history(*after)), response(detail(number=number))])


class EroumMultiDestinationTests(unittest.TestCase):
    def test_each_group_process_reads_fresh_history_and_never_takes_previous_group_number(self):
        # 1번째 묶음 프로세스: 이전 집합 {OLD}, 새 번호 A.
        first = process_transport([OLD], A, [A, OLD])
        self.assertEqual(submit_prepared(session(), draft(), authorized=True, environ=ENV, transport=first)['orderNumber'], A)
        # 2번째 묶음은 새 프로세스·새 세션이며 주문내역을 새로 읽어 A를 이전 번호로 둔다. 새 번호 B만 접수로 본다.
        second = process_transport([A, OLD], B, [B, A, OLD])
        result = submit_prepared(session(), draft(), authorized=True, environ=ENV, transport=second)
        self.assertEqual((result['state'], result['orderNumber']), ('SUBMITTED', B))
        self.assertTrue(second.call_args_list[0].args[0].full_url.endswith('/shop/orderinquiry.php'))
        # 최종 응답이 앞 묶음 번호 A를 가리키면(사이트가 이전 주문으로 보냄) 새 주문으로 오인하지 않고 UNKNOWN이다.
        stale = process_transport([A, OLD], A, [A, OLD])
        self.assertEqual(submit_prepared(session(), draft(), authorized=True, environ=ENV, transport=stale),
                         {'state': 'UNKNOWN', 'diag': 'CONFIRM_LIST'})
        self.assertEqual(stale.call_count, 4)

    def test_submit_process_accepts_only_one_group_with_one_row(self):
        flags = {**ENV, 'ENABLE_B2B_HTTP_CART': 'true', 'ENABLE_EROUM_HTTP_PREPARE': 'true', 'EROUM_LOGIN_ID': 'mock', 'EROUM_LOGIN_PASSWORD': 'mock'}
        for groups in ([group(), group(rows=[row(line=2)])], [group(rows=[row(), row(line=2)])]):
            factory = Mock()
            with self.assertRaises(LoginError):
                run('eroum', groups, flags, session_factory=factory, execution_mode='SUBMIT')
            factory.assert_not_called()

    def test_prepare_five_destinations_with_one_login_and_eroum_address_fields(self):
        session_mock = Mock(origin='https://eroumcare.com', created_row=None)
        session_mock.cart_html = '<form name="frmcartlist">장바구니가 비어 있습니다.</form>'
        session_mock.read_preparation.return_value = eroum_source()
        session_mock.catalog_object.return_value = product()
        session_mock.get_cart.return_value = CartSnapshot('eroum', [], [], True)
        groups = []
        for line in range(1, 6):
            value = row(line=line, quantity=2 if line == 4 else 1)
            value['recipient'].update(postcode=f'0000{line}', address=f'광주광역시 모의구 가상로 {line} (가상동)', detail='' if line % 2 else f'{line}층')
            groups.append(group(rows=[value]))
        seen = []

        def ready(_, d, g, *args):
            for key, value in dict(od_price='10', od_send_cost='0', od_installation_cost='0', od_send_cost2='0').items():
                d.fields = replace(d.fields, key, value)
            seen.append((one(d.fields, 'od_b_zip'), one(d.fields, 'od_b_addr1'), one(d.fields, 'od_b_addr2'), one(d.fields, 'od_b_addr_jibeon')))
            d.report['submission_ready'] = True
        env = {'ENABLE_B2B_HTTP_CART': 'true', 'ENABLE_EROUM_HTTP_PREPARE': 'true', 'EROUM_LOGIN_ID': 'mock', 'EROUM_LOGIN_PASSWORD': 'mock'}
        with patch('http_queue.verify_eroum', side_effect=ready), patch('sys.stdout', io.StringIO()) as output, patch('sys.stdin') as stdin:
            run('eroum', groups, env, session_factory=lambda _: session_mock)
        report = json.loads(output.getvalue())
        session_mock.login.assert_called_once(); stdin.readline.assert_not_called()
        self.assertTrue(report['preparationReady']); self.assertFalse(report['submissionReady'])
        self.assertEqual([d['orderGroup'] for d in report['details']], [1, 2, 3, 4, 5])
        self.assertEqual(seen, [(f'0000{n}', f'광주광역시 모의구 가상로 {n} (가상동)', '' if n % 2 else f'{n}층', '') for n in range(1, 6)])
        self.assertNotIn('가상로', output.getvalue())

    def test_observed_form_requires_zip_and_addr1_but_not_rest_address(self):
        # 12-28 저장본 관찰: od_b_zip·od_b_addr1은 required readonly, od_b_addr2는 required 없음(공개 win_zip도 비운다).
        form = ('<form id="simple_order"><input name="od_b_zip" required readonly maxlength="5">'
                '<input name="od_b_addr1" required readonly><input name="od_b_addr2"></form>')
        validate_controls(form, [('od_b_zip', '00001'), ('od_b_addr1', '광주광역시 모의구 가상로 1 (가상동)'), ('od_b_addr2', '')])
        with self.assertRaises(LoginError):
            validate_controls(form.replace('<input name="od_b_addr2">', '<input name="od_b_addr2" required>'),
                              [('od_b_zip', '00001'), ('od_b_addr1', '주소'), ('od_b_addr2', '')])
        with self.assertRaises(LoginError):
            validate_controls(form, [('od_b_zip', '000012'), ('od_b_addr1', '주소'), ('od_b_addr2', '')])


if __name__ == '__main__':
    unittest.main()
