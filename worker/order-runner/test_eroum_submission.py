"""12-30 새 이로움 화면의 제출 잠금·선행 AJAX·최종 POST·주문 상세 확인 시험. 실제 네트워크는 쓰지 않는다."""
import copy
import io
import json
from email.message import Message
from pathlib import Path
import sys
from types import SimpleNamespace
import unittest
import urllib.parse
import urllib.request
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).parent / 'test_helpers'))

import eroum_order_form as form
from eroum_order_detail import confirm_detail, detail_path_allowed, detail_snapshot, history_detail_path, safe_structure
from eroum_screen import detail_page, history_page, order_page, product, ready_fields, real_source
from eroum_submission_contract import check_rebuilt, validate_controls, validate_draft
from http_amounts import mark_verified, remote_script_path
from http_cart import OrderDraft, replace, values
from http_login_draft import LoginError, ScreenChangedError
from http_queue import QueueSession
from http_submission import EROUM_FIELDS, ENDPOINTS, eroum_candidate, read_eroum_result, submit_prepared, validate_request

ENV = {'ENABLE_B2B_HTTP_SUBMIT': 'true', 'B2B_HTTP_SUBMIT_VENDORS': 'eroum', 'EROUM_REFERENCE_PAYMENT_CONFIRMED': 'true'}
OLD, NUMBER = '2026101400000001', '2026123000000001'
PID = 'PRO2022102700012'
NAMES = {PID: '합성 상품'}


def response(text, code=200):
    value = io.BytesIO(text.encode())
    value.code = code
    value.headers = Message()
    return value


def draft(fields=None, objects=None):
    fields = fields or ready_fields()
    value = OrderDraft(fields, {'submission_ready': True, 'address_mode': 'new', 'remote_quote_verified': True,
                                'amounts': {'settlePrice': 23300, 'deliveryCharge': 3300, 'installationCharge': 0, 'remoteAreaCharge': 0}})
    value.expected_fields = list(fields)
    value.eroum_source = order_page()
    value.eroum_product_names = {PID: '합성 상품'}
    value.eroum_objects = objects or {PID: product()}
    mark_verified('eroum', value)
    return value


def session():
    return SimpleNamespace(vendor='eroum', authenticated=True, origin='https://eroumcare.com')


def final(code=302, target=None):
    target = target or f'https://eroumcare.com/shop/orderinquiryview.php?result=Y&od_id={NUMBER}&uid='
    value = response(f'<script>location.replace("{target}");</script>', code)
    value.headers['Location'] = target
    return value


def transport(pre=None, end=None, view=None, after=None):
    return Mock(side_effect=[response(history_page(OLD)), pre if pre is not None else response('{}'),
        end if end is not None else final(), response(after if after is not None else history_page(NUMBER, OLD)),
        response(view if view is not None else detail_page(NUMBER, spec='수량 2개', unit='10,000원', total='20,000원'))])


def learned():
    # 합성 화면에는 업체 함수 원문이 없다. 원문 해시 검사는 SavedScreen 시험에서 따로 확인한다.
    return patch('eroum_order_form.validate_source')


class SubmissionTests(unittest.TestCase):
    def test_precheck_then_native_submit_with_only_check_unload_changed(self):
        send = transport()
        with learned():
            result = submit_prepared(session(), draft(), authorized=True, environ=ENV, transport=send)
        self.assertEqual(result, {'state': 'SUBMITTED', 'orderNumber': NUMBER})
        requests = [c.args[0] for c in send.call_args_list]
        self.assertEqual([urllib.parse.urlsplit(r.full_url).path for r in requests],
                         ['/shop/orderinquiry.php', '/shop/ajax.simple_order.php', '/shop/orderformupdate.php',
                          '/shop/orderinquiry.php', '/shop/orderinquiryview.php'])
        pre = urllib.parse.parse_qsl(requests[1].data.decode(), keep_blank_values=True)
        end = urllib.parse.parse_qsl(requests[2].data.decode(), keep_blank_values=True)
        self.assertEqual(pre, ready_fields())
        self.assertEqual([k for k, _ in end], [k for k, _ in pre])
        self.assertEqual([(k, a, b) for (k, a), (_, b) in zip(pre, end) if a != b], [('checkUnload', '0', '1')])
        self.assertEqual(requests[1].headers.get('X-requested-with'), 'XMLHttpRequest')
        self.assertNotIn('X-requested-with', requests[2].headers)
        self.assertNotIn('pen_id', dict(pre))

    def test_every_failure_after_precheck_is_unknown_without_resend(self):
        cases = [dict(pre=response('{}', 500)), dict(pre=response('<html>')), dict(pre=response('{"status": false}')),
                 dict(pre=response('{"data": {"remote_area_requote": true}}')), dict(end=response('', 500)),
                 dict(end=final(target='https://eroumcare.com/shop/orderinquiryview.php?result=N&od_id=' + NUMBER + '&uid=')),
                 dict(end=response('<script>alert("x");location.href="/shop/orderinquiryview.php?result=Y&od_id=' + NUMBER + '&uid=";</script>')),
                 dict(after=history_page(OLD)), dict(view=detail_page('2026123000000002', spec='수량 2개')),
                 dict(view=detail_page(NUMBER, spec='수량 3개')), dict(view=detail_page(NUMBER, name='다른 상품', spec='수량 2개')),
                 dict(view=detail_page(NUMBER, spec='수량 2개', payment='신용카드')),
                 dict(view=detail_page(NUMBER, spec='수량 2개', items=2)), dict(view=detail_page(NUMBER, spec='수량 2개', cards=2)),
                 dict(view=detail_page(NUMBER, spec='색상:회색 · 수량 2개')), dict(view=detail_page(NUMBER, spec='수량 2개', total='19,000원')),
                 dict(view='상세 없음')]
        for case in cases:
            send = transport(**case)
            with self.subTest(case=str(case)[:60]), learned():
                value = draft()
                s = session()
                result = submit_prepared(s, value, authorized=True, environ=ENV, transport=send)
                self.assertEqual(result['state'], 'UNKNOWN')
                self.assertTrue(s.submission_attempted)
                self.assertLessEqual([urllib.parse.urlsplit(c.args[0].full_url).path for c in send.call_args_list].count('/shop/ajax.simple_order.php'), 1)
                self.assertLessEqual([urllib.parse.urlsplit(c.args[0].full_url).path for c in send.call_args_list].count('/shop/orderformupdate.php'), 1)
                with self.assertRaises(LoginError):
                    submit_prepared(s, value, authorized=True, environ=ENV, transport=Mock())
                self.assertNotRegex(json.dumps(result, ensure_ascii=False), r'\d{6,}')

    def test_switches_snapshot_and_contract_failures_stop_before_any_request(self):
        for env in ({}, dict(ENV, B2B_HTTP_SUBMIT_VENDORS='bofeel'), dict(ENV, EROUM_REFERENCE_PAYMENT_CONFIRMED='')):
            send = Mock()
            with self.subTest(env=env), self.assertRaises(LoginError):
                submit_prepared(session(), draft(), authorized=True, environ=env, transport=send)
            send.assert_not_called()
        mutations = [lambda d: setattr(d, 'fields', replace(d.fields, 'od_b_addr1', '다른 주소')),
                     lambda d: setattr(d, 'amount_verified_at', d.amount_verified_at - 301),
                     lambda d: setattr(d, 'eroum_source', order_page(onsubmit='return form_submit(this);')),
                     lambda d: setattr(d, 'eroum_source', order_page(new_address=False)),
                     lambda d: setattr(d, 'eroum_objects', {}), lambda d: setattr(d, 'eroum_product_names', {PID: ' '}),
                     lambda d: setattr(d, 'eroum_product_names', {})]
        for index, mutate in enumerate(mutations):
            value = draft(); mutate(value); send = Mock()
            with self.subTest(index=index), learned(), self.assertRaises(LoginError):
                submit_prepared(session(), value, authorized=True, environ=ENV, transport=send)
            send.assert_not_called()
        # 소스 고정 검사(실제)는 합성 화면을 학습본으로 받지 않는다.
        send = Mock()
        with self.assertRaises(ScreenChangedError):
            submit_prepared(session(), draft(), authorized=True, environ=ENV, transport=send)
        send.assert_not_called()

    def test_exact_field_set_counts_order_and_single_row(self):
        fields = ready_fields()
        validate_request('eroum', ENDPOINTS['eroum'], 'POST', fields, fields, totals_verified=True)
        self.assertEqual({k for k, _ in fields}, EROUM_FIELDS)
        two = ready_fields([__import__('eroum_screen').row(), __import__('eroum_screen').row(line=2, product_id='PRO2', model='M')],
                           {PID: product(), 'PRO2': product('PRO2')})
        validate_request('eroum', ENDPOINTS['eroum'], 'POST', two, two, totals_verified=True, submission=False)
        bad = [fields + [('pen_id', '')], [p for p in fields if p[0] != 'od_email'], fields + [('cp_id[]', '')],
               fields + [('od_send_cost2', '0')], replace(fields, 'mb_order_approve', '2'),
               replace(fields, 'od_installation_cost', '1'), replace(fields, 'remote_area_fee_seen', ''),
               replace(fields, 'checkUnload', '1'), replace(fields, 'od_b_addr_jibeon', 'R'),
               replace(fields, 'prodMemo[]', '가' * 41), replace(fields, 'od_settle_case', '신용카드'),
               fields[:17] + fields[18:19] + fields[17:18] + fields[19:]]
        for index, value in enumerate(bad):
            with self.subTest(index=index), self.assertRaises(LoginError):
                validate_request('eroum', ENDPOINTS['eroum'], 'POST', value, value, totals_verified=True)
        # 12-31 여러 상품: 배송지 한 곳의 여러 상품 줄도 제출 검사를 통과한다. 같은 상품·옵션 두 줄은 막는다.
        validate_request('eroum', ENDPOINTS['eroum'], 'POST', two, two, totals_verified=True)
        same = ready_fields([__import__('eroum_screen').row(), __import__('eroum_screen').row(line=2)], {PID: product()})
        with self.assertRaisesRegex(LoginError, '같은 상품·옵션'):
            validate_request('eroum', ENDPOINTS['eroum'], 'POST', same, same, totals_verified=True)

    def test_rebuilt_fields_must_match_source_defaults_and_product_object(self):
        value = draft()
        check_rebuilt(value.eroum_source, value.fields, value.eroum_objects)
        for key, changed in (('od_name', '변조'), ('form_mb_id', '다른 회원'), ('it_price[]', '1'), ('ca_id[]', '99'),
                             ('od_b_addr_jibeon', 'R'), ('stock_status[]', 'temp_soldout_reserve')):
            with self.subTest(key=key), self.assertRaises(LoginError):
                check_rebuilt(value.eroum_source, replace(value.fields, key, changed), value.eroum_objects)
        with self.assertRaises(LoginError):
            check_rebuilt(value.eroum_source, value.fields, {PID: product(it_price='9000')})
        with self.assertRaises(LoginError):
            check_rebuilt(value.eroum_source, value.fields + [('od_temp_point', '0')], value.eroum_objects)

    def test_controls_required_and_maxlength_follow_browser_rules(self):
        fields = ready_fields()
        validate_controls(order_page(), fields)
        for key, value in (('od_b_name', ' '), ('od_b_hp', ''), ('od_memo', '가' * 41), ('od_memo', '😀' * 21)):
            with self.subTest(key=key), self.assertRaises(LoginError):
                validate_controls(order_page(), replace(fields, key, value))
        # 기본값을 바꾸지 않은 칸은 길이 검사에서 뺀다(브라우저도 기본값 그대로 보낸다).
        long_default = order_page().replace('name="typereceipt_email" value=""', 'name="typereceipt_email" value="' + 'a' * 30 + '"')
        validate_controls(long_default, replace(fields, 'typereceipt_email', 'a' * 30))

    def test_unknown_input_type_pattern_or_minlength_is_screen_change(self):
        fields = ready_fields()
        zip_input = 'id="ofZip" name="od_b_zip"'
        self.assertIn(zip_input, order_page())
        for changed in (order_page().replace('name="od_b_tel"', 'name="od_b_tel" pattern="[0-9]{3}"'),
                        order_page().replace('pattern="[0-9]{5}"', 'pattern="[0-9]{6}"'),
                        order_page().replace('name="od_b_tel"', 'name="od_b_tel" minlength="x"'),
                        order_page().replace('type="text" name="od_b_tel"', 'type="email" name="od_b_tel"')):
            with self.subTest(case=len(changed)), self.assertRaises(ScreenChangedError):
                validate_controls(changed, fields)
        for key, value in (('od_b_zip', '1234'), ('od_b_zip', '12a45')):
            with self.subTest(value=value), self.assertRaises(LoginError):
                validate_controls(order_page(), replace(fields, key, value))
        short = order_page().replace('name="od_b_tel"', 'name="od_b_tel" minlength="20"')
        with self.assertRaises(LoginError):
            validate_controls(short, fields)

    def test_bypass_handlers_and_reassignment_are_screen_changes(self):
        for script in ("$('#simple_order').on('submit', function(){});", "document.forderform.onsubmit = null;",
                       "form_submit = function(){ return true; };", "HTMLFormElement.prototype.submit = function(){};",
                       "$('#x').requestSubmit();", "$('#simple_order').submit(function(){});",
                       "$(document).delegate('#simple_order', 'submit', function(){});"):
            with self.subTest(script=script), self.assertRaises(ScreenChangedError):
                form.validate_source(order_page(script=script))

    def test_each_group_process_reads_fresh_history_and_never_takes_previous_number(self):
        first, second = NUMBER, '2026123000000002'

        def process(before, number, after):
            target = f'https://eroumcare.com/shop/orderinquiryview.php?result=Y&od_id={number}&uid='
            return Mock(side_effect=[response(history_page(*before)), response('{}'), final(target=target),
                                     response(history_page(*after)),
                                     response(detail_page(number, spec='수량 2개', unit='10,000원', total='20,000원'))])
        with learned():
            self.assertEqual(submit_prepared(session(), draft(), authorized=True, environ=ENV,
                                             transport=process([OLD], first, [first, OLD]))['orderNumber'], first)
            # 다음 묶음은 새 세션에서 주문내역을 다시 읽어 앞 묶음 번호를 이전 번호로 둔다.
            send = process([first, OLD], second, [second, first, OLD])
            self.assertEqual(submit_prepared(session(), draft(), authorized=True, environ=ENV, transport=send),
                             {'state': 'SUBMITTED', 'orderNumber': second})
            self.assertTrue(send.call_args_list[0].args[0].full_url.endswith('/shop/orderinquiry.php'))
            # 최종 응답이 앞 묶음 번호를 가리키면 새 주문으로 오인하지 않는다.
            stale = process([first, OLD], first, [first, OLD])
            result = submit_prepared(session(), draft(), authorized=True, environ=ENV, transport=stale)
        self.assertEqual(result['state'], 'UNKNOWN')
        self.assertEqual([urllib.parse.urlsplit(c.args[0].full_url).path for c in stale.call_args_list].count('/shop/orderinquiryview.php'), 0)

    def test_final_response_candidate_requires_exact_detail_redirect(self):
        good = f'/shop/orderinquiryview.php?result=Y&od_id={NUMBER}&uid='
        self.assertEqual(eroum_candidate(good), NUMBER)
        for bad in (good.replace('result=Y', 'result=N'), good + '&x=1', good.replace(NUMBER, NUMBER[:-1]),
                    'https://other.invalid' + good, good.replace('orderinquiryview', 'orderinquiry')):
            self.assertIsNone(eroum_candidate(bad))


class DetailTests(unittest.TestCase):
    def fields(self, option='', qty='2', total='20000'):
        value = ready_fields()
        return replace(replace(replace(value, 'io_id[]', option), 'ct_qty[]', qty), 'ct_price[]', total)

    def test_new_detail_skeleton_with_and_without_option(self):
        self.assertEqual(confirm_detail(detail_page(NUMBER, spec='수량 2개'), NUMBER, self.fields(), NAMES), {})
        self.assertEqual(confirm_detail(detail_page(NUMBER, spec='색상:회색 · 수량 2개'), NUMBER, self.fields('회색'), NAMES), {})
        big = detail_page(NUMBER, spec='수량 1,200개', unit='10원', supply='10,910원', vat='1,090원', total='12,000원')
        self.assertEqual(detail_snapshot(big)['items'][0]['quantity'], 1200)
        self.assertEqual(safe_structure(detail_page(NUMBER))['state'], 'CONFIRMED')
        self.assertNotIn(NUMBER, json.dumps(safe_structure(detail_page(NUMBER)), ensure_ascii=False))

    def test_ambiguous_detail_is_unknown(self):
        cases = [(detail_page(NUMBER, spec='수량 2개'), self.fields('회색')),
                 (detail_page(NUMBER, spec='색상:검정 · 수량 2개'), self.fields('회색')),
                 (detail_page(NUMBER, spec='색상:회색 · 수량 2개'), self.fields('회색\x1e대형')),
                 (detail_page(NUMBER, spec='수량 2 개'), self.fields()), (detail_page(NUMBER, spec='수량 02개'), self.fields()),
                 (detail_page(NUMBER, spec='색상:회색 - 수량 2개'), self.fields('회색')),
                 (detail_page(NUMBER, spec='수량 2개', unit='9,000원'), self.fields()),
                 (detail_page(NUMBER, spec='수량 2개', vat='1,000원'), self.fields()),
                 (detail_page(NUMBER, spec='수량 2개', total='20000'), self.fields()),
                 (detail_page(NUMBER, spec='수량 2개', data_od_id='2026123000000009'), self.fields()),
                 (detail_page(NUMBER, spec='수량 2개').replace('<p class="name">합성 상품</p>', '<p class="name"><a>합성 상품</a></p>'), self.fields()),
                 (detail_page(NUMBER, spec='수량 2개').replace('<dt>단가</dt>', '<dt>판매가</dt>'), self.fields()),
                 (detail_page(NUMBER, spec='수량 2개').replace('결제방식', '결제 방법'), self.fields()),
                 (detail_page(NUMBER, spec='수량 2개').replace('<span>주문번호</span>', '<span>주문 번호</span>'), self.fields())]
        for index, (page, fields) in enumerate(cases):
            with self.subTest(index=index):
                self.assertIsNone(confirm_detail(page, NUMBER, fields, NAMES))
        self.assertIsNone(confirm_detail(detail_page(NUMBER, spec='수량 2개'), NUMBER, self.fields(), {PID: ''}))
        self.assertIsNone(confirm_detail(detail_page(NUMBER, spec='수량 2개'), NUMBER, self.fields(), '합성 상품'))
        self.assertEqual(safe_structure('상세 없음'), {'state': 'UNKNOWN', 'monthlySettlement': False, 'specKind': None, 'lines': 0, 'specKinds': [], 'positions': []})

    def test_history_links_and_detail_path_allowlist(self):
        html = history_page(NUMBER) * 3 + history_page(OLD)
        self.assertEqual(history_detail_path(html, NUMBER), '/shop/orderinquiryview.php?od_id=' + NUMBER + '&uid=' + 'X' * 32)
        good = history_page(NUMBER)
        for bad in (history_page(NUMBER, uid=''), history_page(NUMBER, uid='x' * 31), good + history_page(NUMBER, uid='Y' * 32),
                    good.replace('/shop/orderinquiryview.php', 'https://example.org/shop/orderinquiryview.php'),
                    good.replace('&uid=', '&extra=x&uid='), good.replace('uid=', 'uid=a&uid=')):
            with self.subTest(bad=bad[-50:]):
                self.assertIsNone(history_detail_path(bad, NUMBER))
        path = '/shop/orderinquiryview.php?od_id=' + NUMBER + '&uid=' + 'X' * 32
        self.assertTrue(detail_path_allowed(path))
        for bad in (path.split('&')[0], path + '&x=y', path.replace('/shop/', '/shop/../shop/')):
            self.assertFalse(detail_path_allowed(bad))
            send = Mock()
            with self.assertRaises(LoginError):
                read_eroum_result(session(), bad, send)
            send.assert_not_called()


class SessionTests(unittest.TestCase):
    def test_prepare_session_never_allows_submit_or_cart_change_paths(self):
        with patch('urllib.request.OpenerDirector.open', return_value=response('{}')) as send, patch('http_queue.time.sleep'):
            s = QueueSession('eroum')
            for method, path in (('POST', '/shop/ajax.simple_order.php'), ('POST', '/shop/orderformupdate.php'),
                                 ('POST', '/shop/cartupdate.php'), ('POST', '/shop/itemcart.php'),
                                 ('POST', '/shop/ordersendcost_new.php'), ('POST', '/shop/orderaddressupdate.php'),
                                 ('POST', '/shop/ajax.sd_order_items.php'), ('POST', '/shop/ajax.sd_order_address.php'),
                                 ('POST', '/shop/ajax.sd_order_recipient.php'), ('GET', '/shop/orderinquiryview.php?od_id=1&uid=x')):
                request = urllib.request.Request(s.origin + path, data=b'x' if method == 'POST' else None, method=method)
                with self.subTest(path=path), self.assertRaises(LoginError):
                    s.opener.open(request)
            s.opener.open(urllib.request.Request(s.origin + '/shop/ajax.sales_discount.php', data=b'x', method='POST'))
            self.assertEqual(send.call_count, 1)
            s.clear()
        with patch('urllib.request.OpenerDirector.open', return_value=response('{}')) as send, patch('http_queue.time.sleep'):
            s = QueueSession('eroum', submit_mode=True)
            for path in ('/shop/ajax.simple_order.php', '/shop/orderformupdate.php'):
                with self.assertRaises(LoginError):
                    s.opener.open(urllib.request.Request(s.origin + path, data=b'x', method='POST'))
            send.assert_not_called()
            s.clear()

    def test_remote_module_path_is_exact_and_fetched_once(self):
        path = '/js/remote_area_quote.js?v=261229-shared-help'
        self.assertEqual(remote_script_path(f'<script src="https://eroumcare.com{path}"></script>'), path)
        self.assertEqual(remote_script_path(order_page()), '/js/remote_area_quote.js?v=261229-shared-help')
        for version in ('A', 'a-_.09', 'x' * 64):
            for prefix in ('', 'https://eroumcare.com', '//eroumcare.com'):
                good = '/js/remote_area_quote.js?v=' + version
                self.assertEqual(remote_script_path(f'<script src="{prefix}{good}"></script>'), good)
        # 안내용 remote_area_fee_help.js는 계산 모듈로 세지 않는다.
        self.assertEqual(remote_script_path(f'<script src="{path}"></script><script src="/js/remote_area_fee_help.js?v=a"></script>'), path)
        for bad in ('/js/remote_area_quote.js', '/js/remote_area_quote.js?v=', '/js/remote_area_quote.js?v=' + 'x' * 65,
                    '/js/remote_area_quote.js?v=한글', '/js/remote_area_quote.js?v=a+b', '/js/remote_area_quote.js?v=a&v=b',
                    '/js/remote_area_quote.js?v=a&x=b', '/js/remote_area_quote.js?v=%61', '/js/remote_area_quote.js?v=a#part',
                    '/js/remote_area_quote_v2.js?v=a', 'http://eroumcare.com/js/remote_area_quote.js?v=a',
                    'https://example.org/js/remote_area_quote.js?v=a', 'https://eroumcare.com:443/js/remote_area_quote.js?v=a',
                    '/shop/../js/remote_area_quote.js?v=a'):
            with self.subTest(bad=bad), self.assertRaises(LoginError):
                remote_script_path(f'<script src="{bad}"></script>')
        tag = '<script src="/js/remote_area_quote.js?v=a"></script>'
        for source in ('', tag + tag):
            with self.assertRaises(LoginError):
                remote_script_path(source)
        send = Mock(return_value=response('모의 모듈'))
        with patch('urllib.request.OpenerDirector.open', send), patch('http_queue.time.sleep'):
            s = QueueSession('eroum'); s.authenticated = True
            self.assertEqual(s.read_remote_script(path), '모의 모듈')
            self.assertEqual(s.read_remote_script(path), '모의 모듈')
            self.assertEqual(send.call_count, 1)
            with self.assertRaises(LoginError):
                s.read_remote_script('/js/remote_area_quote.js?v=other')
            s.clear()


REAL = real_source()


@unittest.skipUnless(REAL and real_source('detail-skeleton.html'), '로컬 12-30 저장본 없음')
class SavedScreenSubmissionTests(unittest.TestCase):
    def test_saved_source_passes_contract_for_built_fields(self):
        fields = ready_fields(source=REAL)
        value = draft(fields)
        value.eroum_source = REAL
        validate_draft(value)
        self.assertEqual({k for k, _ in fields}, EROUM_FIELDS)

    def test_saved_detail_skeleton_is_recognized_structure(self):
        # 저장한 골격은 글자를 지운 형태다. 위치(클래스)만 같고 값은 없으므로 UNKNOWN이어야 한다.
        self.assertEqual(safe_structure(real_source('detail-skeleton.html'))['state'], 'UNKNOWN')


if __name__ == '__main__':
    unittest.main()
