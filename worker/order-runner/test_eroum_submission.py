"""이로움 일회 제출의 합성 HTTP 시험. 실제 소켓은 사용하지 않는다."""
import copy
import io
import json
from pathlib import Path
from types import SimpleNamespace
import unittest
import urllib.error
import urllib.parse
from unittest.mock import Mock, patch

from eroum_order_detail import detail_snapshot, safe_structure
from eroum_submission_contract import validate_source, validate_controls
from http_amounts import mark_verified
from http_cart import OrderDraft, replace
from http_login_draft import LoginError
from http_queue import QueueSession, check_approved_amount, run
from http_submission import submit_prepared, eroum_candidate
from test_http_submission import response

ENV = {'ENABLE_B2B_HTTP_SUBMIT': 'true', 'B2B_HTTP_SUBMIT_VENDORS': 'eroum', 'EROUM_REFERENCE_PAYMENT_CONFIRMED':'true'}
OLD, NUMBER = '2026101400000001', '2026122900000001'
SOURCE = (Path(__file__).parent / 'test_helpers/eroum_submission_source.js').read_text(encoding='utf-8')
SOURCE += '<form id="simple_order" method="post" onsubmit="return form_submit(this);"><input name="od_b_name" required maxlength="20"></form>'
AMOUNT = dict(settlePrice=120, deliveryCharge=20, installationCharge=0, remoteAreaCharge=0, paymentMethod='월 마감 정산')


def draft():
    fields = list(dict(od_settle_case='월 마감 정산', pen_type='0', od_delivery_type='delivery1',
        remote_area_fee_seen='0', checkUnload='0', dc_id='', mb_order_approve='1', od_installation_cost='0',
        od_b_name='합성', od_b_tel='합성', od_b_hp='합성', od_b_zip='합성', od_b_addr1='합성', od_b_addr_jibeon='',
        od_price='100', od_send_cost='20', od_memo='합성 비고').items())
    fields += [('it_id[]','MOCK'),('io_id[]','회색'),('ct_qty[]','2'),('stock_status[]','normal'),('prodMemo[]','합성 비고')]
    d = OrderDraft(fields, {'submission_ready':True, 'address_mode':'new', 'amounts':{k:v for k,v in AMOUNT.items() if k!='paymentMethod'}})
    d.eroum_source = SOURCE
    d.eroum_product_name = '합성 상품'
    mark_verified('eroum', d)
    return d


def session():
    return SimpleNamespace(vendor='eroum', authenticated=True, origin='https://eroumcare.com')


def history(*numbers, uid='X'*32):
    return '로그아웃'+''.join(f'<a href="/shop/orderinquiryview.php?od_id={n}&uid={uid}">상세</a>' for n in numbers)


def detail(number=NUMBER, product='MOCK', option='회색', qty='2', payment='월 마감 정산'):
    option_html = '<span>'+option+'</span>' if option is not None else ''
    return f'''로그아웃<div class="all-info all-info2"><ul><li><div><b>주문번호</b><span>{number}</span></div></li>
    <li><div><b>결제방식</b><span>{payment}</span></div></li></ul></div>
    <div class="table-list2"><ul class="head"><li class="pro">상품(옵션)</li><li class="num">수량</li></ul>
    <div class="list"><ul class="cb"><li class="pro"><div class="img"><a href="/shop/item.php?it_id={product}&ca_id=10"><img></a></div>
    <div class="pro-info"><div class="name"><a href="/shop/item.php?it_id={product}&ca_id=10">합성 상품</a>{option_html}</div>
    <div class="info_pc_none"><div>주문상태: 상품준비</div></div></div></li><li class="num m_none"><p>{qty}개</p></li></ul>
    <div class="list-btm"></div></div></div>'''


def final(code=302, target=None):
    target = target or f'https://eroumcare.com/shop/orderinquiryview.php?result=Y&od_id={NUMBER}&uid='
    r = response(f'<script>location.replace("{target}");</script>', code)
    r.headers['Location'] = target
    return r


def transport(pre=None, end=None, view=None, after=None):
    return Mock(side_effect=[response(history(OLD)), pre if pre is not None else response('{}'),
        end if end is not None else final(), response(after if after is not None else history(NUMBER, OLD)),
        response(view if view is not None else detail())])


class EroumSubmissionTests(unittest.TestCase):
    def test_normal_single_submission_order_and_identical_bodies_except_unload(self):
        for code in (200,302,303):
            with self.subTest(code=code):
                s=session(); send=transport(end=final(code))
                self.assertEqual(submit_prepared(s,draft(),authorized=True,environ=ENV,transport=send), {'state':'SUBMITTED','orderNumber':NUMBER})
                req=[c.args[0] for c in send.call_args_list]
                self.assertEqual([r.get_method() for r in req],['GET','POST','POST','GET','GET'])
                self.assertTrue(req[1].full_url.endswith('/shop/ajax.simple_order.php'))
                self.assertTrue(req[2].full_url.endswith('/shop/orderformupdate.php'))
                self.assertTrue(req[3].full_url.endswith('/shop/orderinquiry.php'))
                self.assertTrue(req[4].full_url.endswith('&uid='+'X'*32))
                a,b=[urllib.parse.parse_qsl(r.data.decode(),keep_blank_values=True) for r in req[1:3]]
                self.assertEqual(replace(a,'checkUnload','1'), b)
                self.assertNotIn('clean',dict(a)); self.assertEqual(dict(a)['checkUnload'],'0')
                self.assertEqual(req[1].get_header('X-requested-with'),'XMLHttpRequest')
                with self.assertRaises(LoginError): submit_prepared(s,draft(),authorized=True,environ=ENV,transport=send)
                self.assertEqual(send.call_count,5)

    def test_no_redirect_opener_http_error_is_handled_as_candidate_without_following(self):
        r=final()
        error=urllib.error.HTTPError('https://eroumcare.com/shop/orderformupdate.php',302,'이동',r.headers,io.BytesIO(b''))
        send=transport(end=error)
        self.assertEqual(submit_prepared(session(),draft(),authorized=True,environ=ENV,transport=send)['state'],'SUBMITTED')
        self.assertEqual(send.call_count,5)

    def test_switch_vendor_authorization_and_snapshot_fail_before_any_request(self):
        for env, authorized in [({},True),({**ENV,'ENABLE_B2B_HTTP_SUBMIT':'false'},True),({**ENV,'B2B_HTTP_SUBMIT_VENDORS':'bofeel'},True),(ENV,False)]:
            send=Mock()
            with self.assertRaises(LoginError):submit_prepared(session(),draft(),authorized=authorized,environ=env,transport=send)
            send.assert_not_called()
        for key in ('od_price','od_b_addr1','it_id[]','io_id[]','ct_qty[]'):
            d=draft();d.fields=replace(d.fields,key,'변경');send=Mock()
            with self.assertRaises(LoginError):submit_prepared(session(),d,authorized=True,environ=ENV,transport=send)
            send.assert_not_called()
        d=draft();d.amount_verified_at-=301
        with self.assertRaises(LoginError):submit_prepared(session(),d,authorized=True,environ=ENV,transport=Mock())

    def test_all_precheck_failures_are_unknown_without_final_post_or_retry(self):
        outcomes=[response(''),response('<html>오류</html>'),response('{}',204),response('{}',302),response('{}',500),
            response('{"data":{"remote_area_requote":true}}',400),response('{"data":{"remote_area_requote":true}}'),
            response('{"status":false}'),TimeoutError()]
        for pre in outcomes:
            with self.subTest(pre=type(pre).__name__):
                send=transport(pre=pre);s=session()
                self.assertEqual(submit_prepared(s,draft(),authorized=True,environ=ENV,transport=send)['state'],'UNKNOWN')
                self.assertEqual(send.call_count,2);self.assertTrue(s.submission_attempted)
                with self.assertRaises(LoginError):submit_prepared(s,draft(),authorized=True,environ=ENV,transport=send)

    def test_final_ambiguous_responses_and_confirmation_mismatch_are_unknown(self):
        target=f'https://eroumcare.com/shop/orderinquiryview.php?result=Y&od_id={NUMBER}&uid='
        targets=[target.replace('result=Y','result=N'),target+'&extra=x',target.replace('eroumcare.com','example.org'),
            target.replace('orderinquiryview','simple_order'),target.replace('&uid=',''),target+'&od_id='+NUMBER,target+'other']
        ends=[final(target=t) for t in targets]+[response('주문 완료'),response('오류',500),TimeoutError(),
            response('<script>alert("오류");location.replace("'+target+'");</script>'),
            response('<script>location.replace("'+target+'");location.replace("'+target+'");</script>')]
        for end in ends:
            with self.subTest(kind=type(end).__name__):
                send=transport(end=end)
                self.assertEqual(submit_prepared(session(),draft(),authorized=True,environ=ENV,transport=send)['state'],'UNKNOWN')
                self.assertEqual(send.call_count,3)
        for view in (detail(product='OTHER'),detail(qty='3'),detail(option='파랑'),detail(payment='카드'),detail(number=OLD),'<p>구조 미확인</p>'):
            send=transport(view=view)
            self.assertEqual(submit_prepared(session(),draft(),authorized=True,environ=ENV,transport=send)['state'],'UNKNOWN')
        for after in (history(OLD),history(NUMBER,OLD)):
            send=transport(after=after)
            if NUMBER in after:
                send.side_effect=[response(history(NUMBER,OLD)),response('{}'),final(),response(after),response(detail())]
            self.assertEqual(submit_prepared(session(),draft(),authorized=True,environ=ENV,transport=send)['state'],'UNKNOWN')
        send=transport(after=history(NUMBER,OLD,'2026122900000002'))
        self.assertEqual(submit_prepared(session(),draft(),authorized=True,environ=ENV,transport=send)['state'],'SUBMITTED')

    def test_strict_fields_and_required_controls_reject_before_history(self):
        changes=[('remote_area_fee_seen',None),('remote_area_fee_seen','3'),('checkUnload','1'),('dc_id','0'),('mb_order_approve','0'),
            ('stock_status[]','available'),('stock_status[]','temp_soldout_reserve'),('od_settle_case','카드'),('od_installation_cost','1'),
            ('od_b_name',''),('od_b_name','가'*21),('od_memo','줄\n바꿈'),('unexpected','x')]
        for key,value in changes:
            d=draft();d.fields=[(k,v) for k,v in d.fields if k!=key]
            if value is not None:d.fields.append((key,value))
            d.expected_fields=copy.deepcopy(d.fields);d.amount_snapshot=tuple(d.fields);send=Mock()
            with self.subTest(key=key,value=value),self.assertRaises(LoginError):submit_prepared(session(),d,authorized=True,environ=ENV,transport=send)
            send.assert_not_called()
        d=draft();d.fields.append(('remote_area_fee_seen','0'));d.expected_fields=list(d.fields);d.amount_snapshot=tuple(d.fields)
        with self.assertRaises(LoginError):submit_prepared(session(),d,authorized=True,environ=ENV,transport=Mock())

    def test_source_hashes_payment_and_installation_are_bound(self):
        validate_source(SOURCE)
        for name in ('form_submit','chkOrderMatchEform','call_unload'):
            with self.assertRaises(LoginError):validate_source(SOURCE.replace('function '+name,'function changed_'+name))
        check_approved_amount(draft(),AMOUNT,'eroum')
        for key,value in [('settlePrice',121),('deliveryCharge',21),('installationCharge',1),('remoteAreaCharge',1),('paymentMethod','카드')]:
            with self.assertRaises(LoginError):check_approved_amount(draft(),dict(AMOUNT,**{key:value}),'eroum')

    def test_form_entry_and_additional_submit_handlers_hold_before_any_request(self):
        sources=[SOURCE.replace('method="post"','method="get"'),SOURCE.replace(' method="post"',''),
                 SOURCE.replace('return form_submit(this);','return form_submit_v2(this);'),
                 SOURCE.replace(' onsubmit="return form_submit(this);"','')]
        sources += [SOURCE+'<script>'+script+'</script>' for script in (
            'form_submit = function() {};', 'window.form_submit = function() {};',
            "$('#simple_order').on('submit', function(){});", "$(document).on('submit', '#simple_order', function(){});",
            "$('#simple_order').submit(function(){});", "$('#simple_order').submit();",
            "document.forms.forderform.addEventListener('submit', function(){});",
            'document.forms.forderform.onsubmit = function() {};')]
        for source in sources:
            d=draft();d.eroum_source=source;send=Mock()
            with self.subTest(source=source[-100:]),self.assertRaises(LoginError):submit_prepared(session(),d,authorized=True,environ=ENV,transport=send)
            send.assert_not_called()

    def test_detail_unknown_is_closed_and_diagnostics_contain_no_customer_values(self):
        self.assertIsNone(detail_snapshot('<p>주문 완료</p>'))
        result=safe_structure(detail())
        self.assertEqual(result['state'],'CONFIRMED');self.assertTrue(result['monthlySettlement'])
        self.assertNotIn(NUMBER,json.dumps(result));self.assertNotIn('MOCK',json.dumps(result))

    def test_prepare_and_trial_do_not_allow_submit_endpoints_and_clean_is_always_blocked(self):
        for options in ({},{'trial_cart':True},{'trial_cart':True,'submit_mode':True}):
            s=QueueSession('eroum',**options)
            for path in ('ajax.simple_order.php','orderformupdate.php'):
                import urllib.request
                with self.assertRaises(LoginError):s.opener.open(urllib.request.Request(s.origin+'/shop/'+path,data=b'checkUnload=0'))
            s.clear()
        s=QueueSession('eroum',submit_mode=True);s.submission_attempted=True
        import urllib.request
        with self.assertRaises(LoginError):s.opener.open(urllib.request.Request(s.origin+'/shop/ajax.simple_order.php',data=b'clean=ok'))
        s.clear()

    def test_product_purchase_check_requires_explicit_zero_flags_once(self):
        for data in ({'is_buy':'0','soldout_ck':'0'}, {'is_buy':1,'soldout_ck':0}, {}, {'is_buy':False,'soldout_ck':0}):
            s=QueueSession('eroum');s.read_catalog_response=Mock(return_value=json.dumps(data))
            if data == {'is_buy':'0','soldout_ck':'0'}:
                s.check_purchase({'productId':'MOCK'})
            else:
                with self.assertRaises(LoginError):s.check_purchase({'productId':'MOCK'})
            with self.assertRaises(LoginError):s.check_purchase({'productId':'MOCK'})
            s.read_catalog_response.assert_called_once_with([('it_id','MOCK')]);s.clear()

    def test_queue_prepared_command_and_same_session_submit_end_to_end(self):
        from test_http_queue import group, product
        from http_cart import CartSnapshot
        d=draft();g=group();g['approvedAmount']=AMOUNT.copy()
        fields={'it_id[]':g['rows'][0]['mapping']['productId'],'io_id[]':'','ct_qty[]':'1'}
        for k,v in fields.items():d.fields=replace(d.fields,k,v)
        mark_verified('eroum',d)
        send=transport(view=detail(product=fields['it_id[]'],option='',qty='1'))
        s=SimpleNamespace(vendor='eroum',authenticated=True,origin='https://eroumcare.com',created_row=None,
            cart_html='<form name="frmcartlist">장바구니가 비어 있습니다.</form>',login=Mock(),
            get_cart=Mock(return_value=CartSnapshot('eroum',[],[],True)),read_preparation=Mock(return_value=SOURCE+'로그아웃'),
            check_purchase=Mock(),catalog_object=Mock(return_value=product()),opener=SimpleNamespace(open=send),clear=Mock())
        flags={**ENV,'ENABLE_B2B_HTTP_CART':'true','ENABLE_EROUM_HTTP_PREPARE':'true','EROUM_LOGIN_ID':'mock','EROUM_LOGIN_PASSWORD':'mock'}
        command=json.dumps({'submit':True,'sourceKeys':[g['rows'][0]['sourceKey']]})+'\n'
        with patch('http_queue.prepare_eroum_group',return_value=d),patch('sys.stdin',io.StringIO(command)),patch('sys.stdout',io.StringIO()) as output:
            run('eroum',[g],flags,session_factory=lambda _:s,execution_mode='SUBMIT')
        events=[json.loads(line) for line in output.getvalue().splitlines()]
        self.assertTrue(events[0]['submissionReady']);self.assertEqual(events[0]['details'][0]['paymentMethod'],'월 마감 정산')
        self.assertEqual(events[1]['state'],'SUBMITTED');s.login.assert_called_once();s.check_purchase.assert_called_once()
        self.assertEqual(send.call_count,5)

    def test_multiple_groups_or_rows_hold_before_login(self):
        from test_http_queue import group, row
        flags={**ENV,'ENABLE_B2B_HTTP_CART':'true','ENABLE_EROUM_HTTP_PREPARE':'true','EROUM_LOGIN_ID':'mock','EROUM_LOGIN_PASSWORD':'mock'}
        for groups in ([group(),group()], [group(rows=[row(),row(line=2)])]):
            factory=Mock()
            with self.assertRaises(LoginError):run('eroum',groups,flags,session_factory=factory,execution_mode='SUBMIT')
            factory.assert_not_called()
