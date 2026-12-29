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
from test_eroum_preparation import multi_case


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


def remote_multi_case(fee=0):
    """두 상품(옵션 없음 + DA-006 회색) 한 배송지 묶음의 새 도서산간 견적."""
    s,d,g,source,objects,renders=multi_case()
    source+='<script src="https://eroumcare.com/js/remote_area_quote.js?v=261218-shared-help"></script>remote_area_quote.refresh();'
    d.fields=replace(d.fields,'remote_area_fee_seen','')
    request=dict(path='./ajax.remote_area_quote.php',data={
        'it_id[]':list(objects),'io_id[]':['','회색'],'io_type[]':['0','0'],'ct_qty[]':['2','3'],
        'od_b_zip':g['rows'][0]['recipient']['postcode'],'od_b_addr1':g['rows'][0]['recipient']['address'],
        'od_delivery_type':'delivery1'})
    for index,r in enumerate(renders):
        r['requests']=copy.deepcopy(r['requests'])+[copy.deepcopy(request)]
        r['fields']=replace(r['fields'],'remote_area_fee_seen',str(fee if index else 0))
    renders[1]['display'].update({'#remote_area_fee':str(fee)+'원','#total_price':str(72+fee)})
    s.read_amount.side_effect=[7,3,dict(status=True,message='',data=dict(remote_area_fee=fee,region_type='normal'))]
    return s,d,g,source,objects,renders


def legacy_field(case, mode):
    """12-29 실제 주문서처럼 od_send_cost2 입력칸을 없애거나(absent) 값을 바꾼다. 렌더 결과도 같은 필드 구조로 맞춘다."""
    s,d,g,source,objects,renders=case
    def apply(fields):
        fields=[(k,v) for k,v in fields if k!='od_send_cost2']
        if mode=='absent':return fields
        if mode=='duplicate':return fields+[('od_send_cost2','0'),('od_send_cost2','0')]
        return fields+[('od_send_cost2',mode)]
    d.fields=apply(d.fields)
    for r in renders:r['fields']=apply(r['fields'])
    return s,d,g,source,objects,renders


class RemoteAmountTests(unittest.TestCase):
    def test_real_form_without_legacy_extra_field_is_accepted_single_and_multi(self):
        # 12-29 실제 simple_order에는 od_send_cost2가 없다. 없으면 통과, 빈 값·0 하나도 통과하며 필드를 새로 만들지 않는다.
        for name,maker,amounts in (('single',remote_case,dict(settlePrice=15,deliveryCharge=2,installationCharge=3,remoteAreaCharge=0)),
                                   ('multi',remote_multi_case,dict(settlePrice=72,deliveryCharge=7,installationCharge=3,remoteAreaCharge=0))):
            for mode in ('absent','','0'):
                s,d,g,source,objects,renders=legacy_field(maker(),mode)
                before=sorted(k for k,_ in d.fields)
                with self.subTest(case=name,mode=mode),patch('http_amounts.render',side_effect=renders) as render:
                    verify_eroum(s,d,g,source,objects)
                    self.assertTrue(d.report['submission_ready']);self.assertTrue(d.report['remote_quote_verified'])
                    self.assertEqual(d.report['amounts'],amounts)
                    self.assertEqual(sorted(k for k,_ in d.fields),before)
                    self.assertEqual([v for k,v in d.fields if k=='od_send_cost2'],[] if mode=='absent' else [mode])
                    self.assertEqual(render.call_count,2);self.assertEqual(s.read_amount.call_count,3)

    def test_nonzero_or_duplicate_legacy_extra_field_holds_before_quote_single_and_multi(self):
        for name,maker in (('single',remote_case),('multi',remote_multi_case)):
            for mode in ('3000','duplicate',' 0','00'):
                s,d,g,source,objects,renders=legacy_field(maker(),mode)
                with self.subTest(case=name,mode=mode),patch('http_amounts.render',side_effect=renders) as render:
                    with self.assertRaisesRegex(LoginError,'옛 추가배송비 필드 값 미확인'):verify_eroum(s,d,g,source,objects)
                    render.assert_not_called();s.read_amount.assert_not_called()
                    self.assertFalse(d.report['submission_ready']);self.assertNotIn('amounts',d.report)

    def test_absent_legacy_field_with_positive_remote_fee_shows_amounts_then_holds_single_and_multi(self):
        for name,maker,amounts in (('single',remote_case,dict(settlePrice=3515,deliveryCharge=3502,installationCharge=3,remoteAreaCharge=3500)),
                                   ('multi',remote_multi_case,dict(settlePrice=3572,deliveryCharge=3507,installationCharge=3,remoteAreaCharge=3500))):
            s,d,g,source,objects,renders=legacy_field(maker(3500),'absent')
            with self.subTest(case=name),patch('http_amounts.render',side_effect=renders):
                with self.assertRaisesRegex(LoginError,'사람 확인'):verify_eroum(s,d,g,source,objects)
                self.assertFalse(d.report['submission_ready']);self.assertTrue(d.report['totals_match'])
                self.assertTrue(d.report['additional_fee_hold']);self.assertEqual(d.report['amounts'],amounts)
                self.assertEqual(one(d.fields,'remote_area_fee_seen'),'')
                self.assertNotIn('od_send_cost2',[k for k,_ in d.fields])

    def test_run_shows_amounts_for_real_form_without_legacy_field(self):
        # 실행기 보고(화면 금액 표시) 경로: 필드가 없어도 0원 견적은 READY와 금액, 비영 견적은 금액과 HOLD 사유가 나온다.
        real=verify_eroum
        for fee,status in ((0,'READY'),(3500,'HOLD')):
            def verified(session,draft,group,source,objects,fee=fee):
                s,d,g,src,objs,renders=legacy_field(remote_case(fee),'absent')
                draft.fields=d.fields;session.read_amount.side_effect=s.read_amount.side_effect
                with patch('http_amounts.render',side_effect=renders):real(session,draft,g,src,objs)
            session=Mock(origin='https://eroumcare.com',created_row=None)
            session.cart_html='<form name="frmcartlist">장바구니가 비어 있습니다.</form>'
            session.read_preparation.return_value=eroum_source();session.catalog_object.return_value=product()
            session.get_cart.return_value=CartSnapshot('eroum',[],[],True)
            out=io.StringIO()
            env={'ENABLE_B2B_HTTP_CART':'true','ENABLE_EROUM_HTTP_PREPARE':'true','EROUM_LOGIN_ID':'mock','EROUM_LOGIN_PASSWORD':'mock'}
            with self.subTest(fee=fee),patch('sys.stdout',new=out),patch('http_queue.verify_eroum',side_effect=verified):
                run('eroum',[remote_case()[2]],env,session_factory=lambda vendor:session)
                result=json.loads(out.getvalue());detail=result['details'][0]
                self.assertEqual(detail['status'],status);self.assertFalse(result['submissionReady'])
                self.assertEqual((detail['settlePrice'],detail['deliveryCharge'],detail['remoteAreaCharge']),(15+fee,2+fee,fee))
                if fee:self.assertIn('추가 도서산간 배송비',detail['reason'])

    def test_legacy_formula_without_remote_quote_keeps_previous_extra_field_rule(self):
        # 옛 방식(새 견적 표식 없음)은 바꾸지 않는다: 추가 배송비 0이면 od_send_cost2를 0으로 기록하고 통과한다.
        s,d,g,source,objects,renders=eroum_case()
        with patch('http_amounts.render',side_effect=renders):verify_eroum(s,d,g,source,objects)
        self.assertTrue(d.report['submission_ready']);self.assertEqual(one(d.fields,'od_send_cost2'),'0')
        self.assertNotIn('remote_quote_verified',d.report)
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
            if mode=='other':source=source.replace(tag,'/js/remote_area_quote.js?v=270101&extra=x')
            if mode=='foreign':source=source.replace('https://eroumcare.com','https://example.invalid')
            if mode=='extra':source+='<script src="/js/remote_area_quote_v2.js"></script>'
            if mode=='legacy_fee':d.fields=replace(d.fields,'od_send_cost2','3000')
            with self.subTest(mode=mode),patch('http_amounts.render',side_effect=renders) as render,self.assertRaises(LoginError):
                verify_eroum(s,d,g,source,objects)
            render.assert_not_called();s.read_amount.assert_not_called()
            self.assertFalse(d.report['submission_ready'])


if __name__=='__main__':unittest.main()
