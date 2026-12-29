"""이로움의 합성 옵션·다품목·신규 배송지·제출 금지 회귀 시험. 사이트 요청 없음."""
import copy
import io
import json
import unittest
import urllib.request
from unittest.mock import Mock, patch

from http_amounts import verify_eroum, validate_amount_snapshot
from http_cart import CartSnapshot, OrderDraft, one, replace, values
from http_login_draft import LoginError
from http_preparation import eroum_option, eroum_product_fields
from http_queue import QueueSession, draft_amounts, prepare_eroum_group, run
from http_submission import submit_prepared
from test_http_amounts import eroum_case
from test_http_queue import eroum_source, group, product, row


def multi_case():
    first = row(quantity=2, memo='문 앞')
    second = row(line=2, quantity=3, memo='')
    second['mapping'] = dict(productId='PRO2022042900001', model='DA-006', optionName='회색', optionId='회색')
    option = dict(io_id='회색', io_type='0', io_use='1', io_price='4', io_sold_out='0', io_send_cost_type='1', io_send_cost='2', io_send_cost_free='3')
    objects = {first['mapping']['productId']: product(), second['mapping']['productId']: dict(product(), it_id='PRO2022042900001', options=[option])}
    g = group(rows=[first, second]); source = eroum_source()
    with patch('http_queue.verify_eroum'):
        draft = prepare_eroum_group(Mock(origin='https://eroumcare.com'), g, source, objects)
    for key, value in dict(pen_type='0', od_delivery_type='delivery1', od_cp_price='0', od_price='0',
                           org_od_price='0', od_send_cost='0', od_send_cost2='0', od_installation_cost='0').items():
        draft.fields = replace(draft.fields, key, value)
    requests = [
        dict(path='./ajax.od_send_cost.php', data=dict(it_id=list(objects), qty=[2,3], it_price=[10,14],
             it_line_price=[20,42], io_id=['','회색'], ca_id22=['',''], ca_id_raw=['',''], ca_id2_raw=['',''], ca_id3_raw=['',''])),
        dict(path='./ajax.installation_cost.php', data=dict(it_ids=list(objects), ct_qtys=[2,3]))]
    calculated = [(k,v) for k,v in draft.fields if k != 'ct_price[]'] + [('ct_price[]','20'), ('ct_price[]','42')]
    first_render = dict(fields=calculated, requests=requests)
    for key, value in dict(od_price='62', org_od_price='62', od_send_cost='7', od_installation_cost='3').items():
        calculated = replace(calculated, key, value)
    last_render = dict(fields=calculated, requests=requests,
                       display={'#order_price':'62','#delivery_price':'7','#add_installation_price':'3','#total_price':'72'})
    return Mock(read_amount=Mock(side_effect=[7,3,0])), draft, g, source, objects, [first_render,last_render]


class EroumPreparationTests(unittest.TestCase):
    def test_option_selection_refuses_unknown_duplicate_soldout_and_ambiguous_amounts(self):
        _,_,_,_,objects,_ = multi_case()
        obj = objects['PRO2022042900001']
        self.assertEqual(eroum_option(obj,'회색')['io_price'], '4')
        for change in ('missing','duplicate','soldout','reserve','negative','bool','missing_price'):
            value = copy.deepcopy(obj); option = value['options'][0]
            if change == 'missing': option['io_id'] = '초록'
            if change == 'duplicate': value['options'].append(copy.deepcopy(option))
            if change == 'soldout': option['io_sold_out'] = '1'
            if change == 'reserve': option.pop('io_sold_out')
            if change == 'negative': option['io_price'] = '-1'
            if change == 'bool': option['io_send_cost'] = True
            if change == 'missing_price': option.pop('io_price')
            with self.subTest(change=change), self.assertRaises(LoginError): eroum_option(value, '회색')
        with self.assertRaises(LoginError): eroum_option(product(), '회색')
        # 추가옵션·사용 중지 옵션은 기본 상품 분기로 계산하지 않고 보류한다(12-28).
        for key, value_ in (('io_type', '1'), ('io_use', '0'), ('io_type', None), ('io_use', None)):
            value = copy.deepcopy(obj)
            if value_ is None: value['options'][0].pop(key)
            else: value['options'][0][key] = value_
            with self.subTest(key=key, value=value_), self.assertRaises(LoginError): eroum_option(value, '회색')

    def test_sporty_unspecified_color_is_prepared_only_when_site_has_orange_alone(self):
        """12-29: 색상 미기재 SPORTY는 사이트 옵션이 오렌지 하나일 때만 담고, 색 추가·품절된 다른 색·오렌지 품절·형식 변경은 보류한다."""
        from http_queue import check_mapping
        def sporty_row(defaulted=True):
            r = row()
            r['mapping'] = dict(productId='PRO2026012900001', model='SPORTY', optionName='오렌지', optionId='오렌지',
                                **({'optionDefaulted': True} if defaulted else {}))
            return r
        def site(*colors, sold=()):
            options = [dict(io_id=c, io_type='0', io_use='1', io_price='0', io_sold_out='1' if c in sold else '0',
                            io_send_cost_type='0', io_send_cost='0', io_send_cost_free='0') for c in colors]
            return dict(product(), it_id='PRO2026012900001', options=options)
        def prepare(r, obj):
            with patch('http_queue.verify_eroum'):
                return prepare_eroum_group(Mock(origin='https://eroumcare.com'), group(rows=[r]), eroum_source(), {'PRO2026012900001': obj})
        draft = prepare(sporty_row(), site('오렌지'))
        self.assertEqual(values(draft.fields, 'io_id[]'), ['오렌지'])
        for label, obj in (('색상 추가', site('오렌지', '블루')), ('품절된 다른 색', site('오렌지', '블루', sold=('블루',))),
                           ('오렌지 없음', site('블루')), ('옵션 없음', site()), ('형식 변경', dict(site('오렌지'), options={'io_id': '오렌지'})),
                           ('오렌지 품절', site('오렌지', sold=('오렌지',)))):
            with self.subTest(label=label), self.assertRaises(LoginError):
                prepare(sporty_row(), obj)
        # 발주서에 오렌지를 적은 행은 사이트 색이 늘어도 기존처럼 그 옵션을 담는다.
        self.assertEqual(values(prepare(sporty_row(False), site('오렌지', '블루')).fields, 'io_id[]'), ['오렌지'])
        # 보충 표시는 연결표에 유일 색상을 명시한 상품·같은 옵션에서만 받아들인다.
        bad = []
        r = sporty_row(); r['mapping']['optionDefaulted'] = 'true'; bad.append(r)
        r = row(); r['mapping'] = dict(productId='PRO2022042900001', model='DA-006', optionName='회색', optionId='회색', optionDefaulted=True); bad.append(r)
        r = row('bofeel'); r['mapping']['optionDefaulted'] = True; bad.append(r)
        for r in bad:
            with self.subTest(mapping=r['mapping']), self.assertRaises(LoginError):
                check_mapping(r.get('vendor', 'bofeel' if r['mapping']['productId'] == '1000000025' else 'eroum'), r)
        check_mapping('eroum', sporty_row())

    def test_catalog_entries_pass_mapping_check_and_field_builder_with_synthetic_objects(self):
        """12-28 연결표의 모든 이로움 상품·옵션이 운영 대조와 상품 필드 생성을 통과하고, 판매 제한은 보류한다."""
        from http_queue import CATALOG, check_mapping
        source = eroum_source()
        self.assertGreaterEqual(len(CATALOG['eroum']), 14)
        for item in CATALOG['eroum']:
            for option in item['options']:
                with self.subTest(model=item['model'], option=option['name']):
                    r = row(); r['mapping'] = dict(productId=item['it_id'], model=item['model'],
                                                   optionName=option['name'], optionId=option['io_id'])
                    check_mapping('eroum', r)
                    site_options = [dict(io_id=o['io_id'], io_type='0', io_use='1', io_price='0', io_sold_out='0',
                                         io_send_cost_type='0', io_send_cost='0', io_send_cost_free='0')
                                    for o in item['options'] if o['io_id']]
                    obj = dict(product(), it_id=item['it_id'], options=site_options)
                    fields = eroum_product_fields(source, obj, product_id=item['it_id'], option_id=option['io_id'])
                    self.assertEqual(values(fields, 'it_id[]'), [item['it_id']])
                    self.assertEqual(values(fields, 'io_id[]'), [option['io_id']])
                    for change in ('wrong_option', 'wrong_product', 'soldout_item', 'reserve_item', 'min_qty'):
                        bad, mapping = copy.deepcopy(obj), dict(r['mapping'])
                        if change == 'wrong_option': mapping['optionId'] = option['io_id'] + 'x'
                        if change == 'wrong_product': mapping['productId'] = 'PRO0000000000000'
                        if change == 'soldout_item': bad['stock_status'] = 'soldout'
                        if change == 'reserve_item': bad['stock_status'] = 'temp_soldout_reserve'
                        if change == 'min_qty': bad['it_buy_min_qty'] = '2'
                        with self.assertRaises(LoginError):
                            if change.startswith('wrong'):
                                check_mapping('eroum', dict(r, mapping=mapping))
                            else:
                                eroum_product_fields(source, bad, product_id=item['it_id'], option_id=option['io_id'])

    def test_user_answers_1229_ss_darkgray_slim_soldout_and_discontinued(self):
        """12-29 사용자 답변: SS 회색은 사이트 다크그레이 io_id로 담고, SL-0680 품절 색은 보류하며, 취급 중단 항목은 대조를 통과하지 못한다."""
        from http_queue import CATALOG, check_mapping
        def mapped(product_id, model, name):
            r = row(); r['mapping'] = dict(productId=product_id, model=model, optionName=name, optionId=name); return r
        def site(product_id, *colors, sold=()):
            options = [dict(io_id=c, io_type='0', io_use='1', io_price='0', io_sold_out='1' if c in sold else '0',
                            io_send_cost_type='0', io_send_cost='0', io_send_cost_free='0') for c in colors]
            return dict(product(), it_id=product_id, options=options)
        def prepare(r, obj):
            with patch('http_queue.verify_eroum'):
                return prepare_eroum_group(Mock(origin='https://eroumcare.com'), group(rows=[r]), eroum_source(), {r['mapping']['productId']: obj})
        ss = mapped('PRO2021022500268', 'SS', '다크그레이')
        check_mapping('eroum', ss)
        self.assertEqual(values(prepare(ss, site('PRO2021022500268', '와인', '다크그레이')).fields, 'io_id[]'), ['다크그레이'])
        # 연결표에 없는 `회색` io_id는 대조에서 보류한다(별칭은 Node 연결 단계에서만 적용).
        with self.assertRaises(LoginError): check_mapping('eroum', mapped('PRO2021022500268', 'SS', '회색'))
        slim = mapped('PRO2025042500004', 'SL-0680', '블랙')
        self.assertEqual(values(prepare(slim, site('PRO2025042500004', '블랙', '레드', sold=('레드',))).fields, 'io_id[]'), ['블랙'])
        with self.assertRaises(LoginError):
            prepare(mapped('PRO2025042500004', 'SL-0680', '레드'), site('PRO2025042500004', '블랙', '레드', sold=('레드',)))
        lc = row(); lc['mapping'] = dict(productId='PRO2024101600001', model='LC', optionName='', optionId='')
        check_mapping('eroum', lc)
        self.assertEqual(values(prepare(lc, site('PRO2024101600001')).fields, 'io_id[]'), [''])
        # 취급 중단 항목은 상품번호가 없고 어떤 대조도 통과하지 못한다.
        for item in [i for i in CATALOG['eroum'] if i.get('discontinued')]:
            with self.subTest(model=item['model']), self.assertRaises(LoginError):
                check_mapping('eroum', dict(row(), mapping=dict(productId=item.get('it_id', ''), model=item['model'], optionName='', optionId='')))

    def test_multi_option_group_matches_each_line_server_quotes_and_amount_report(self):
        s,d,g,source,objects,renders = multi_case()
        with patch('http_amounts.render', side_effect=renders): verify_eroum(s,d,g,source,objects)
        validate_amount_snapshot(d)
        self.assertTrue(d.report['totals_match'])
        self.assertEqual(draft_amounts(d,'eroum'), {'settlePrice':72,'deliveryCharge':7,'installationCharge':3,'remoteAreaCharge':0})
        extra_fields = s.read_amount.call_args_list[2].args[1]
        self.assertEqual(values(extra_fields,'it_ids[]'), ['PRO2022102700012']*2 + ['PRO2022042900001']*3)
        self.assertEqual(values(d.fields,'prodMemo[]'), ['문 앞',''])
        self.assertEqual(one(d.fields,'od_memo'), '')

    def test_multi_tamper_and_discount_mismatch_hold_before_quotes(self):
        for change in ('option','price','line','quantity','address','memo','request','option_name'):
            s,d,g,source,objects,renders = multi_case()
            if change == 'option': d.fields=replace(d.fields,'io_id[]','')
            if change == 'price': d.fields=replace(d.fields,'it_price[]','99')
            if change == 'line': renders[0]['fields']=replace(renders[0]['fields'],'ct_price[]','1')
            if change == 'quantity': g['rows'][1]['quantity']=4
            if change == 'address': g['rows'][1]['recipient']['address']='다른 시험로'
            if change == 'memo': d.fields=replace(d.fields,'prodMemo[]','설명 추가')
            if change == 'request': renders[0]['requests'][0]['data']['it_price'][1]=99
            if change == 'option_name': g['rows'][1]['mapping']['optionName']='다른 색'
            with self.subTest(change=change), patch('http_amounts.render',side_effect=renders), self.assertRaises(LoginError):
                verify_eroum(s,d,g,source,objects)
            s.read_amount.assert_not_called()

    def test_multi_changed_final_requests_and_extra_delivery_are_held(self):
        for change in ('request','total','area'):
            s,d,g,source,objects,renders = multi_case()
            renders[1]['requests']=copy.deepcopy(renders[0]['requests'])
            if change == 'request': renders[1]['requests'][0]['data']['qty'][0]=99
            if change == 'total': renders[1]['display']['#total_price']='71'
            if change == 'area': s.read_amount.side_effect=[7,3,1]
            with self.subTest(change=change), patch('http_amounts.render',side_effect=renders), self.assertRaises(LoginError):
                verify_eroum(s,d,g,source,objects)
            self.assertFalse(d.report['submission_ready'])

    def test_group_rejects_other_recipient_mode_and_duplicate_item_before_amount_requests(self):
        for change in ('address','name','phone','mode','duplicate'):
            s,_,g,source,objects,_=multi_case()
            if change in ('address','name','phone'): g['rows'][1]['recipient'][change]='다른 시험값'
            if change=='mode': g['addressMode']='recent'
            if change=='duplicate': g['rows'][1]['mapping']=g['rows'][0]['mapping'].copy()
            with self.subTest(change=change), self.assertRaises(LoginError): prepare_eroum_group(s,g,source,objects)
            s.read_amount.assert_not_called()

    def test_multiple_addresses_use_isolated_drafts_and_prepare_only_results(self):
        session=Mock(origin='https://eroumcare.com',created_row=None)
        session.cart_html='<form name="frmcartlist">장바구니가 비어 있습니다.</form>'
        session.read_preparation.return_value=eroum_source()
        session.catalog_object.return_value=product()
        session.get_cart.return_value=CartSnapshot('eroum',[],[],True)
        second=group(rows=[row(line=2,memo='')]); second['rows'][0]['recipient']['address']='시험로 2'
        def ready(s,d,g,*args):
            for key,value in dict(od_price='10',od_send_cost='3',od_installation_cost='0',od_send_cost2='0').items():
                d.fields=replace(d.fields,key,value)
            self.assertEqual(one(d.fields,'od_b_addr1'),g['rows'][0]['recipient']['address'])
            d.report['submission_ready']=True
        with patch('http_queue.verify_eroum',side_effect=ready), patch('sys.stdout',io.StringIO()) as output, patch('sys.stdin') as stdin:
            run('eroum',[group(),second],{'ENABLE_B2B_HTTP_CART':'true','ENABLE_EROUM_HTTP_PREPARE':'true','EROUM_LOGIN_ID':'mock','EROUM_LOGIN_PASSWORD':'mock'},session_factory=lambda _:session)
        report=json.loads(output.getvalue())
        self.assertTrue(report['preparationReady']); self.assertFalse(report['submissionReady'])
        self.assertEqual([r['settlePrice'] for r in report['details']],[13,13])
        self.assertTrue(all(not r['submissionReady'] for r in report['details']))
        session.login.assert_called_once(); stdin.readline.assert_not_called()

    def test_eroum_submit_without_reference_confirmation_is_blocked_before_login(self):
        factory=Mock()
        with patch('sys.stdout',io.StringIO()):
            run('eroum',[group()],{'ENABLE_B2B_HTTP_SUBMIT':'true','B2B_HTTP_SUBMIT_VENDORS':'eroum'},session_factory=factory,execution_mode='SUBMIT')
        factory.assert_not_called()
        sender=Mock()
        with self.assertRaises(LoginError):
            submit_prepared(Mock(vendor='eroum'),OrderDraft([],{}),authorized=True,
                            environ={'ENABLE_B2B_HTTP_SUBMIT':'true','B2B_HTTP_SUBMIT_VENDORS':'eroum'},transport=sender)
        sender.assert_not_called()

    def test_eroum_pacing_applies_to_every_transport_and_denies_submit_paths(self):
        with patch('urllib.request.OpenerDirector.open',return_value='mock') as opened, \
             patch('http_queue.time.monotonic',side_effect=[0,0.2,1]), patch('http_queue.time.sleep') as sleep:
            session=QueueSession('eroum')
            session.opener.open(urllib.request.Request(session.origin+'/bbs/login.php'))
            session.opener.open(urllib.request.Request(session.origin+'/shop/cart.php'))
            sleep.assert_called_once_with(0.8)
            for path in ('/shop/orderformupdate.php','/shop/ajax.simple_order.php','/shop/itemcart.php',
                         '/shop/cartupdate.php','/bbs/member_confirm.php','/shop/../shop/cart.php','/shop/%63art.php'):
                with self.assertRaises(LoginError): session.opener.open(urllib.request.Request(session.origin+path))
            self.assertEqual(opened.call_count,2)

    def test_python_disabled_eroum_prepare_never_creates_session(self):
        for flag in (None,'false','TRUE'):
            factory=Mock()
            env={'ENABLE_B2B_HTTP_CART':'true','EROUM_LOGIN_ID':'mock','EROUM_LOGIN_PASSWORD':'mock'}
            if flag is not None: env['ENABLE_EROUM_HTTP_PREPARE']=flag
            with patch('sys.stdout',io.StringIO()) as output:
                run('eroum',[group()],env,session_factory=factory)
            factory.assert_not_called(); self.assertIn('HOLD',output.getvalue())


if __name__=='__main__':
    unittest.main()
