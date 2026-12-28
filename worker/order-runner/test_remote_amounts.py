"""현재 도서산간 견적의 독립 산술·변조·실패·금액 표시 시험. 사이트 요청 없음."""
import copy
import io
import json
import unittest
import urllib.error
from types import SimpleNamespace
from unittest.mock import Mock, patch
from http_amounts import quote_request, remote_fee, verify_eroum
from http_cart import CartSnapshot, one, replace
from http_login_draft import LoginError
from http_queue import run
from test_http_amounts import eroum_case
from test_http_queue import eroum_source, product


def remote_case(fee=0):
    s,d,g,source,objects,renders=eroum_case()
    source+='<script src="https://eroumcare.com/js/remote_area_quote.js?v=261218-shared-help"></script>remote_area_quote.refresh();'
    d.fields=replace(d.fields,'remote_area_fee_seen','')
    request=dict(path='./ajax.remote_area_quote.php',data={
        'it_id[]':['PRO2022102700012'],'io_id[]':[''],'io_type[]':['0'],'ct_qty[]':['1'],
        'od_b_zip':g['rows'][0]['recipient']['postcode'],'od_b_addr1':g['rows'][0]['recipient']['address'],
        'od_delivery_type':'delivery1'})
    for index,r in enumerate(renders):
        r['requests']=copy.deepcopy(r['requests'])+[copy.deepcopy(request)]
        r['fields']=replace(r['fields'],'remote_area_fee_seen',str(fee if index else 0))
    renders[1]['display'].update({'#remote_area_fee':str(fee)+'원','#total_price':str(15+fee)})
    s.read_amount.side_effect=[2,3,dict(status=True,message='',data=dict(remote_area_fee=fee,region_type='normal'))]
    return s,d,g,source,objects,renders


class RemoteAmountTests(unittest.TestCase):
    def test_zero_fee_matches_server_arithmetic_screen_and_seen_value(self):
        s,d,g,source,objects,renders=remote_case()
        with patch('http_amounts.render',side_effect=renders):verify_eroum(s,d,g,source,objects)
        self.assertTrue(d.report['submission_ready']);self.assertTrue(d.report['remote_quote_verified'])
        self.assertEqual(d.report['amounts'],dict(settlePrice=15,deliveryCharge=2,installationCharge=3,remoteAreaCharge=0))
        self.assertEqual(one(d.fields,'remote_area_fee_seen'),'0')
        self.assertEqual(s.read_amount.call_args.args[0],'/shop/ajax.remote_area_quote.php')

    def test_positive_fee_displays_totals_then_holds_without_seen_value(self):
        s,d,g,source,objects,renders=remote_case(3500)
        with patch('http_amounts.render',side_effect=renders),self.assertRaisesRegex(LoginError,'사람 확인'):
            verify_eroum(s,d,g,source,objects)
        self.assertFalse(d.report['submission_ready']);self.assertTrue(d.report['totals_match'])
        self.assertEqual(d.report['amounts'],dict(settlePrice=3515,deliveryCharge=3502,installationCharge=3,remoteAreaCharge=3500))
        self.assertEqual(one(d.fields,'remote_area_fee_seen'),'')

    def test_failed_or_changed_quote_never_becomes_ready(self):
        valid=dict(status=True,message='',data=dict(remote_area_fee=0,region_type='normal'))
        cases=[{},dict(valid,status=False),dict(valid,unknown=True),dict(valid,data={}),
               dict(valid,data=dict(remote_area_fee=0,region_type='normal',unknown=True))]
        for value in (True,-1,1.5,'0',None):cases.append(dict(valid,data=dict(remote_area_fee=value,region_type='normal')))
        for data in cases:
            s,d,g,source,objects,renders=remote_case();s.read_amount.side_effect=[2,3,data]
            with self.subTest(data=data),patch('http_amounts.render',side_effect=renders),self.assertRaises(LoginError):
                verify_eroum(s,d,g,source,objects)
            self.assertFalse(d.report['submission_ready'])

    def test_remote_payload_hidden_fee_and_total_tampering_hold(self):
        for mode in ('payload','hidden','display','total'):
            s,d,g,source,objects,renders=remote_case()
            if mode=='payload':renders[0]['requests'][2]['data']['ct_qty[]']=['99']
            if mode=='hidden':renders[1]['fields']=replace(renders[1]['fields'],'remote_area_fee_seen','99')
            if mode=='display':renders[1]['display']['#remote_area_fee']='99원'
            if mode=='total':renders[1]['display']['#total_price']='99'
            with self.subTest(mode=mode),patch('http_amounts.render',side_effect=renders),self.assertRaises(LoginError):
                verify_eroum(s,d,g,source,objects)
            self.assertFalse(d.report['submission_ready'])

    def test_http_error_quote_holds_with_fixed_reason_and_no_body(self):
        error=urllib.error.HTTPError('https://eroumcare.com/shop/ajax.remote_area_quote.php',400,'Bad Request',{},
                                     io.BytesIO('{"message":"고객 주소 원문"}'.encode()))
        session=SimpleNamespace(vendor='eroum',authenticated=True,origin='https://eroumcare.com',trace=[],
                                opener=Mock(open=Mock(side_effect=error)))
        fields=[('it_id[]','PRO2022102700012'),('io_id[]',''),('io_type[]','0'),('ct_qty[]','1'),
                ('od_b_zip','04524'),('od_b_addr1','시험 주소'),('od_delivery_type','delivery1')]
        with self.assertRaises(LoginError) as raised:quote_request(session,'/shop/ajax.remote_area_quote.php',fields)
        self.assertEqual(str(raised.exception),'금액 조회 응답 실패')
        self.assertEqual(session.trace,[dict(method='POST',path='/shop/ajax.remote_area_quote.php',status=400)])
        s,d,g,source,objects,renders=remote_case();s.read_amount.side_effect=[2,3,LoginError('금액 조회 응답 실패')]
        with patch('http_amounts.render',side_effect=renders),self.assertRaises(LoginError):verify_eroum(s,d,g,source,objects)
        self.assertFalse(d.report['submission_ready']);self.assertNotIn('amounts',d.report)

    def test_run_reports_positive_fee_amounts_installation_and_reason_as_hold(self):
        real=verify_eroum
        def verified(session,draft,group,source,objects):
            s,d,g,src,objs,renders=remote_case(3500)
            draft.fields=d.fields;session.read_amount.side_effect=s.read_amount.side_effect
            with patch('http_amounts.render',side_effect=renders):real(session,draft,g,src,objs)
        session=Mock(origin='https://eroumcare.com',created_row=None)
        session.cart_html='<form name="frmcartlist">장바구니가 비어 있습니다.</form>'
        session.read_preparation.return_value=eroum_source();session.catalog_object.return_value=product()
        session.get_cart.return_value=CartSnapshot('eroum',[],[],True)
        out=io.StringIO()
        env={'ENABLE_B2B_HTTP_CART':'true','ENABLE_EROUM_HTTP_PREPARE':'true','EROUM_LOGIN_ID':'mock','EROUM_LOGIN_PASSWORD':'mock'}
        with patch('sys.stdout',new=out),patch('http_queue.verify_eroum',side_effect=verified):
            run('eroum',[remote_case()[2]],env,session_factory=lambda vendor:session)
        result=json.loads(out.getvalue());detail=result['details'][0]
        self.assertEqual(detail['status'],'HOLD');self.assertFalse(result['submissionReady']);self.assertFalse(result['preparationReady'])
        self.assertEqual((detail['settlePrice'],detail['deliveryCharge'],detail['installationCharge'],detail['remoteAreaCharge']),(3515,3502,3,3500))
        self.assertIn('추가 도서산간 배송비',detail['reason'])

    def test_changed_quote_module_address_or_legacy_extra_field_holds_before_quote(self):
        for mode in ('missing','other','foreign','extra','legacy_fee'):
            s,d,g,source,objects,renders=remote_case()
            tag='https://eroumcare.com/js/remote_area_quote.js?v=261218-shared-help'
            if mode=='missing':source=source.replace('<script src="'+tag+'"></script>','')
            if mode=='other':source=source.replace(tag,'/js/remote_area_quote.js?v=270101')
            if mode=='foreign':source=source.replace('https://eroumcare.com','https://example.invalid')
            if mode=='extra':source+='<script src="/js/remote_area_quote_v2.js"></script>'
            if mode=='legacy_fee':d.fields=replace(d.fields,'od_send_cost2','3000')
            with self.subTest(mode=mode),patch('http_amounts.render',side_effect=renders) as render,self.assertRaises(LoginError):
                verify_eroum(s,d,g,source,objects)
            render.assert_not_called();s.read_amount.assert_not_called()
            self.assertFalse(d.report['submission_ready'])


if __name__=='__main__':unittest.main()
