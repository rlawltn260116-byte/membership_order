"""12-29 관찰 자료의 견적·기본값·uid 상세 경계. 합성 HTML과 모의 HTTP만 사용한다."""
import io
import json
import unittest
import urllib.parse
import urllib.request
from unittest.mock import Mock, patch

from eroum_order_detail import confirm_detail, detail_snapshot, history_detail_path, detail_path_allowed, safe_structure
from eroum_submission_contract import validate_controls
from http_amounts import remote_script_path, verify_eroum
from http_cart import replace
from http_login_draft import LoginError
from http_queue import QueueSession
from http_submission import read_eroum_result, submit_prepared
from test_eroum_submission import ENV, OLD, NUMBER, draft, session, history, detail, transport, final
from test_http_submission import response
from test_remote_amounts import remote_case


class EroumFollowupTests(unittest.TestCase):
    def test_version_only_changes_follow_exact_form_url_and_keep_amount_checks(self):
        for version in ('261229-shared-help','A','a-_.09','x'*64):
            path='/js/remote_area_quote.js?v='+version
            for prefix in ('','https://eroumcare.com','//eroumcare.com'):
                source=f'<script src="{prefix}{path}"></script>'
                self.assertEqual(remote_script_path(source),path)
            s,d,g,source,objects,renders=remote_case()
            source=source.replace('261218-shared-help',version)
            with patch('http_amounts.render',side_effect=renders):verify_eroum(s,d,g,source,objects)
            s.read_remote_script.assert_called_once_with(path)
            self.assertTrue(d.report['submission_ready'])

    def test_help_script_seen_on_real_form_is_not_counted_as_quote_module(self):
        path='/js/remote_area_quote.js?v=261229-shared-help'
        source=f'<script src="https://eroumcare.com{path}"></script><script src="https://eroumcare.com/js/remote_area_fee_help.js?v=261229-esc"></script>'
        self.assertEqual(remote_script_path(source),path)

    def test_bad_module_count_host_path_and_queries_hold_before_fetch(self):
        paths=['/js/remote_area_quote.js','/js/remote_area_quote.js?v=',
            '/js/remote_area_quote.js?v='+'x'*65,'/js/remote_area_quote.js?v=한글',
            '/js/remote_area_quote.js?v=a+b','/js/remote_area_quote.js?v=a&v=b',
            '/js/remote_area_quote.js?v=a&x=b','/js/remote_area_quote.js?v=%61',
            '/js/remote_area_quote.js?v=a#part','/js/remote_area_quote_v2.js?v=a',
            'http://eroumcare.com/js/remote_area_quote.js?v=a',
            'https://example.org/js/remote_area_quote.js?v=a','https://eroumcare.com:443/js/remote_area_quote.js?v=a',
            '/shop/../js/remote_area_quote.js?v=a']
        for path in paths:
            with self.subTest(path=path),self.assertRaises(LoginError):remote_script_path(f'<script src="{path}"></script>')
        tag='<script src="/js/remote_area_quote.js?v=a"></script>'
        for source in ('',tag+tag):
            with self.assertRaises(LoginError):remote_script_path(source)

    def test_fetch_uses_selected_version_once_and_rejects_cache_address_drift(self):
        path='/js/remote_area_quote.js?v=261229-shared-help'
        send=Mock(return_value=response('모의 모듈'))
        with patch('urllib.request.OpenerDirector.open',send),patch('http_queue.time.sleep'):
            s=QueueSession('eroum');s.authenticated=True
            self.assertEqual(s.read_remote_script(path),'모의 모듈')
            self.assertEqual(s.read_remote_script(path),'모의 모듈')
            self.assertEqual(send.call_count,1);self.assertEqual(send.call_args.args[0].full_url,s.origin+path)
            with self.assertRaises(LoginError):s.read_remote_script('/js/remote_area_quote.js?v=other')
            for bad in ('/js/remote_area_quote.js?v=a&x=b','https://example.org/js/remote_area_quote.js?v=a'):
                with self.assertRaises(LoginError):s.read_remote_script(bad)
            s.clear()

    def test_maxlength_only_exempts_exact_unchanged_defaults_without_field_name_exception(self):
        for name in ('typereceipt_email','arbitrary_default'):
            source=f'<form id="simple_order"><input name="{name}" maxlength="3" value="기본값이김"></form>'
            validate_controls(source,[(name,'기본값이김')])
            validate_controls(source,[(name,'변경')])
            with self.assertRaises(LoginError):validate_controls(source,[(name,'바꾼값이김')])
            with self.assertRaises(LoginError):validate_controls(source,[(name,'기본값이김'),(name,'기본값이김')])
        with self.assertRaises(LoginError):validate_controls('<form id="simple_order"><input required name="x" value=""></form>',[('x','')])
        # 새 배송지는 기본값과 달라 길이 검사를 유지한다. 브라우저처럼 UTF-16 길이를 센다.
        with self.assertRaises(LoginError):validate_controls('<form id="simple_order"><input name="x" maxlength="1" value=""></form>',[('x','😀')])

    def test_new_number_uses_unique_history_link_uid_then_observed_detail(self):
        send=transport(view=detail(option=None))
        result=submit_prepared(session(),draft(),authorized=True,environ=ENV,transport=send)
        self.assertEqual(result,{'state':'SUBMITTED','orderNumber':NUMBER,'optionUnverified':True})
        requests=[c.args[0] for c in send.call_args_list]
        self.assertTrue(requests[3].full_url.endswith('/shop/orderinquiry.php'))
        self.assertTrue(requests[4].full_url.endswith('od_id='+NUMBER+'&uid='+'X'*32))
        self.assertNotIn('X'*32,json.dumps(result));self.assertNotIn('uid',json.dumps(result))
        # 최종 응답 uid를 신뢰하지 않고 언제나 주문내역에 있는 uid를 사용한다.
        target=f'https://eroumcare.com/shop/orderinquiryview.php?result=Y&od_id={NUMBER}&uid='+'Y'*32
        send=transport(end=final(target=target),view=detail(option=None))
        self.assertEqual(submit_prepared(session(),draft(),authorized=True,environ=ENV,transport=send)['state'],'SUBMITTED')
        self.assertTrue(send.call_args_list[-1].args[0].full_url.endswith('uid='+'X'*32))

    def test_identical_links_repeated_three_times_like_real_history_are_one(self):
        html=history(NUMBER)*3+history(OLD)*3
        self.assertEqual(history_detail_path(html,NUMBER),'/shop/orderinquiryview.php?od_id='+NUMBER+'&uid='+'X'*32)
        send=transport(after=html,view=detail())
        self.assertEqual(submit_prepared(session(),draft(),authorized=True,environ=ENV,transport=send)['state'],'SUBMITTED')

    def test_malformed_duplicate_or_foreign_history_links_stop_before_detail(self):
        good=history(NUMBER)
        bad=[history(NUMBER,uid=''),history(NUMBER,uid='x'*31),history(NUMBER,uid='x'*33),history(NUMBER,uid='_'*32),
             good+history(NUMBER,uid='Y'*32),good+history(NUMBER,uid=''),good.replace('eroumcare.com','example.org'),
             good.replace('/shop/orderinquiryview.php','https://example.org/shop/orderinquiryview.php'),
             good.replace('&uid=','&extra=x&uid='),good.replace('&uid=','&od_id='+NUMBER+'&uid='),
             good.replace('uid=','uid=a&uid='),good.replace('"', '#frag"',1)]
        # 상대 링크의 호스트 치환은 변화가 없으므로 별도로 뺀다.
        bad=[html for html in bad if html!=good]
        for html in bad:
            with self.subTest(html=html[:60]):
                self.assertIsNone(history_detail_path(html,NUMBER))
                send=transport(after=html)
                self.assertEqual(submit_prepared(session(),draft(),authorized=True,environ=ENV,transport=send)['state'],'UNKNOWN')
                self.assertEqual(send.call_count,4)

    def test_detail_uid_query_allowlist_never_allows_missing_or_extra_keys(self):
        good='/shop/orderinquiryview.php?od_id='+NUMBER+'&uid='+'X'*32
        self.assertTrue(detail_path_allowed(good))
        paths=[good.split('&')[0],good+'&x=y',good.replace('X'*32,'x'*31),good.replace('/shop/','/shop/../shop/'),
               good.replace('od_id=','extra='),good.replace('&uid=','&uid=x&uid=')]
        for path in paths:
            self.assertFalse(detail_path_allowed(path));send=Mock()
            with self.assertRaises(LoginError):read_eroum_result(session(),path,send)
            send.assert_not_called()
        with patch('urllib.request.OpenerDirector.open',return_value=response(detail())) as send,patch('http_queue.time.sleep'):
            s=QueueSession('eroum',submit_mode=True)
            for path in paths:
                with self.assertRaises(LoginError):s.opener.open(urllib.request.Request(s.origin+path))
            send.assert_not_called();s.clear()

    def test_observed_one_row_ignores_image_mobile_duplicates_and_parses_thousands(self):
        d=draft();d.fields=replace(d.fields,'ct_qty[]','1234')
        html=detail(qty='1,234',option=None)
        self.assertEqual(confirm_detail(html,NUMBER,d.fields,'합성 상품'),{'optionUnverified':True})
        self.assertEqual(len(detail_snapshot(html)['items']),1)
        self.assertNotIn(NUMBER,json.dumps(safe_structure(html)))
        for qty in ('1,23','0','-1','1.0','1 234','01','1,234,56'):
            self.assertIsNone(detail_snapshot(detail(qty=qty)))
        self.assertIsNone(detail_snapshot('<table><tr><th>주문번호</th><td>'+NUMBER+'</td></tr></table>'))

    def test_option_presence_mismatch_product_name_and_row_cardinality_are_closed(self):
        d=draft()
        self.assertEqual(confirm_detail(detail(option='회색'),NUMBER,d.fields,d.eroum_product_name),{})
        self.assertEqual(confirm_detail(detail(option=None),NUMBER,d.fields,d.eroum_product_name),{'optionUnverified':True})
        html=detail();row=html.split('<ul class="cb">')[1].split('</ul>')[0]
        variants=[detail(option='파랑'),detail(product='OTHER'),detail(qty='3'),detail(payment='카드'),detail(number=OLD),
                  html.replace('합성 상품</a>','다른 상품</a>'),html.replace('<div class="list-btm">','<ul class="cb">'+row+'</ul><div class="list-btm">'),
                  html.replace('<div class="list"><ul class="cb">','<div class="list">')]
        for value in variants:
            self.assertIsNone(confirm_detail(value,NUMBER,d.fields,d.eroum_product_name))
