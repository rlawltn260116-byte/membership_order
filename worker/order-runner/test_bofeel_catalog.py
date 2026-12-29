"""12-08 보필 사이트 조회로 추가한 상품의 옵션 표기·장바구니 대조를 합성 자료로 검사한다. 사이트 요청 없음."""
import json
import subprocess
import unittest
from pathlib import Path
from unittest.mock import Mock

from bofeel_products import option_label, product_fields
from http_cart import parse_cart, values, one
from http_login_draft import LoginError
from http_queue import CATALOG, check_mapping
from test_http_queue import row

HERE = Path(__file__).parent


def single_select_source(goods_no, options):
    choices = ''.join(f'<option value="{sno}||0||||0^|^{label}">{text}</option>' for sno, label, text in options)
    return f'''<form id="frmView"><input name="optionFl" value="y"><input name="mode" value="">
    <input name="cartMode" value=""><input name="set_goods_price" value="10">
    <select name="optionSnoInput"><option value=""></option>{choices}</select></form>
    <script id="optionTemplate" type="text/html"><input name="goodsNo[]" value="{goods_no}">
    <input name="optionSno[]" value="<%=optionSno%>"><input name="displayOptionkey[]" value="<%=displayOptionkey%>">
    <input name="goodsPriceSum[]" value="0"><input name="optionPriceSum[]" value="0">
    <input name="goodsCnt[]" value="1"><input name="option_price_<%=displayOptionkey%>" value="<%=optionPrice%>"></script>'''


def cart_source(goods_no, name, option, quantity):
    return f'''<form id="frmCart"><table><tr><td><input name="cartSno[]" value="mock-row"
      data-goods-no="{goods_no}" data-goods-nm="{name}" data-option-nm="{option}" data-default-goods-cnt="{quantity}" checked></td>
      <td><div class="order_goods_num"><strong>{quantity}개</strong></div></td></tr></table></form>'''


def node_map(product_name, option, quantity):
    script = ('import { mapProduct } from "./b2b-orders.mjs";'
              f'console.log(JSON.stringify(mapProduct("bofeel", {json.dumps(dict(productName=product_name, option=option, quantity=quantity), ensure_ascii=False)})));')
    out = subprocess.run(['node', '--input-type=module', '-e', script], cwd=HERE, capture_output=True, text=True, encoding='utf-8', check=True)
    return json.loads(out.stdout)


class BofeelCatalogTests(unittest.TestCase):
    def test_option_label_removes_price_note_with_or_without_space_after_parenthesis(self):
        self.assertEqual(option_label('3개 이상 ( 개당 : 208,000원)'), '3개 이상')
        self.assertEqual(option_label('100개이상 (개당: 3,120원)'), '100개이상')
        self.assertEqual(option_label('1개-2개 (개당 : 131,500원)'), '1개-2개')
        self.assertEqual(option_label('파스텔블루'), '파스텔블루')

    def test_hyphen_tier_and_spaceless_minimum_are_checked_against_quantity(self):
        source = single_select_source('1000000013', [('4455', '1개-2개', '1개-2개 (개당 : 1원)'),
                                                     ('4456', '3개-4개', '3개-4개 (개당 : 1원)')])
        mapping = dict(productId='1000000013', model='BOFEEL10', optionName='1개-2개', optionId='4455')
        fields = product_fields(Mock(), source, mapping, 2)
        self.assertEqual(values(fields, 'optionSno[]'), ['4455'])
        self.assertEqual(one(fields, 'goodsCnt[]'), '2')
        with self.assertRaises(LoginError):
            product_fields(Mock(), source, mapping, 3)
        source = single_select_source('1000000497', [('2952', '100개이상', '100개이상 (개당: 1원)')])
        mapping = dict(productId='1000000497', model='KHP-107(남성용)', optionName='100개이상', optionId='2952')
        self.assertEqual(values(product_fields(Mock(), source, mapping, 100), 'optionSno[]'), ['2952'])
        with self.assertRaises(LoginError):
            product_fields(Mock(), source, mapping, 99)

    def test_price_note_after_spaced_parenthesis_matches_bfsc01_option(self):
        source = single_select_source('1000000658', [('5344', '1개 ~ 2개', '1개 ~ 2개'),
                                                     ('5345', '3개 이상', '3개 이상 ( 개당 : 1원)')])
        mapping = dict(productId='1000000658', model='BFSC-01', optionName='3개 이상', optionId='5345')
        self.assertEqual(values(product_fields(Mock(), source, mapping, 3), 'optionSno[]'), ['5345'])

    def test_cart_drops_any_trailing_shipping_notice_but_keeps_model_and_option_exact(self):
        for goods_no, site_name, model, option, expected_option in [
                ('1000000658', 'BFSC-01 [ 2일 출고지연 ]', 'BFSC-01', '3개 이상 ( 개당 : 1원)', '3개 이상'),
                ('1000000653', 'BFMB-109 [ 일정 미정 ]', 'BFMB-109', '', ''),
                ('1000000774', '올인원 논슬립 매트 [ 출고일정 미정 ]', '올인원 논슬립 매트', '10개 이상 (개당: 1원)', '10개 이상'),
                ('1000000605', '동행(sk-130) [ 입고 예정 안내)', '동행(sk-130)', '꽃무늬 / 3개 이상 (개당 : 10원)', '꽃무늬 / 3개 이상'),
                ('1000000017', 'BFMB8', 'BFMB8', '브라운', '브라운'),
                ('1000000012', 'BOFEEL8', 'BOFEEL8', '레드/3개 ~ 4개 (개당 : 1원)', '레드 / 3개 ~ 4개')]:
            snapshot = parse_cart('bofeel', cart_source(goods_no, site_name, option, 3))
            snapshot.require_items([(goods_no, model, expected_option, 3)])
            with self.assertRaises(LoginError):
                snapshot.require_items([(goods_no, site_name + ' 다른모델', expected_option, 3)])

    def test_node_mapping_results_pass_python_catalog_check(self):
        for product_name, option, quantity in [('이동변기 BFMB8 / 브라운', '', 1), ('이동변기 BFMB4', '브라운', 1),
                                               ('목욕의자 BOFEEL9 / 핑크', '', 3), ('목욕의자 BOFEEL10', '', 5),
                                               ('성인용보행기 BFSC-01', '', 3), ('안전손잡이 BFSH-202', '', 1),
                                               ('미끄럼방지양말 꿈치-2 (보라, 여성용)', '', 100),
                                               ('미끄럼방지양말 KH-101 (핑크, 여성용)', '', 60), ('미끄럼방지양말 KH-101 (보라, 여성용)', '', 60),
                                               ('미끄럼방지양말 KH-101 (회색, 여성용)', '', 120), ('미끄럼방지양말 KH-101 (베이지, 여성용)', '', 60)]:
            mapped = node_map(product_name, option, quantity)
            self.assertEqual(mapped['status'], 'READY', product_name)
            value = row('bofeel')
            value['quantity'] = quantity
            value['mapping'] = dict(productId=mapped['productId'], model=mapped['model'],
                                    optionName=mapped['optionName'], optionId=mapped['optionId'])
            check_mapping('bofeel', value)
            changed = dict(value, mapping=dict(value['mapping'], optionId='999999'))
            with self.assertRaises(LoginError):
                check_mapping('bofeel', changed)

    def test_kh101_quantity_first_then_color_selection_uses_site_option_numbers(self):
        """12-29 KH-101: 첫 선택이 수량 구간(값에 가격 안내가 붙음), 둘째가 색상이다. 사이트 응답 구조를 합성해 대조한다."""
        source = ('<form id="frmView"><input name="optionFl" value="y"><input name="mode" value="">'
                  '<input name="cartMode" value=""><input name="set_goods_price" value="10"><input name="mileageFl" value="c">'
                  '<select name="optionNo_0"><option value="">= 수량할인 선택 =</option>'
                  '<option value="1개 ~ 99개">1개 ~ 99개</option>'
                  '<option value="100개 이상 (개당 : 2,540원)">100개 이상 (개당 : 2,540원)</option></select>'
                  '<select name="optionNo_1"><option value="">= 수량할인을 먼저 선택해 주세요 =</option></select></form>'
                  '<script id="optionTemplate" type="text/html"><input name="goodsNo[]" value="1000000264">'
                  '<input name="optionSno[]" value="<%=optionSno%>"><input name="displayOptionkey[]" value="<%=displayOptionkey%>">'
                  '<input name="goodsPriceSum[]" value="0"><input name="optionPriceSum[]" value="0">'
                  '<input name="goodsCnt[]" value="1"></script>')
        colors = ['베이지색', '분홍색', '회색', '보라색']
        ids = {('1개 ~ 99개', c): 4630 + i for i, c in enumerate(colors)}
        ids.update({('100개 이상 (개당 : 2,540원)', c): 4634 + i for i, c in enumerate(colors)})

        def option(product_id, selected, mileage):
            self.assertEqual(product_id, '1000000264')
            if len(selected) == 1:
                return dict(nextOption=colors, optionSellFl=['y'] * 4, optionViewFl=['y'] * 4)
            return dict(optionSno=f'{ids[(selected[0], selected[1])]}||0||0||0')
        for name, sno, quantity, picked in [('1개 ~ 99개 / 분홍색', '4631', 60, ['1개 ~ 99개', '분홍색']),
                                            ('100개 이상 / 보라색', '4637', 100, ['100개 이상 (개당 : 2,540원)', '보라색'])]:
            session = Mock(bofeel_option=Mock(side_effect=option))
            mapping = dict(productId='1000000264', model='KH-101', optionName=name, optionId=sno)
            fields = product_fields(session, source, mapping, quantity)
            self.assertEqual(values(fields, 'goodsNo[]'), ['1000000264'])
            self.assertEqual(values(fields, 'optionSno[]'), [sno])
            self.assertEqual(one(fields, 'goodsCnt[]'), str(quantity))
            self.assertEqual(session.bofeel_option.call_args_list[-1].args[1], picked)
        mapping = dict(productId='1000000264', model='KH-101', optionName='1개 ~ 99개 / 분홍색', optionId='4631')
        with self.assertRaises(LoginError):  # 수량이 구간 밖
            product_fields(Mock(bofeel_option=Mock(side_effect=option)), source, mapping, 100)
        with self.assertRaises(LoginError):  # 옵션번호가 사이트 응답과 다름
            product_fields(Mock(bofeel_option=Mock(side_effect=option)), source, dict(mapping, optionId='4632'), 60)
        with self.assertRaises(LoginError):  # 사이트에 없는 색상
            product_fields(Mock(bofeel_option=Mock(side_effect=option)), source, dict(mapping, optionName='1개 ~ 99개 / 검정색'), 60)
        sold_out = lambda *a: dict(nextOption=colors, optionSellFl=['y', 'n', 'y', 'y'], optionViewFl=['y'] * 4)
        with self.assertRaises(LoginError):
            product_fields(Mock(bofeel_option=Mock(side_effect=sold_out)), source, mapping, 60)

    def test_catalog_keeps_existing_items_first_and_adds_only_site_verified_products(self):
        models = [item['model'] for item in CATALOG['bofeel']]
        self.assertEqual(models[:8], ['BFSH10', 'BFMB20', 'BFMB5', '보필 이동변기 버켓 (버켓, 손잡이, 뚜껑)',
                                      '동행(sk-130)', '장수(sk-120)', 'BOFEEL11', 'BFSC-112'])
        for absent in ('GHP-03', 'NEO-1'):
            self.assertFalse(any(absent in name for item in CATALOG['bofeel'] for name in item['names']), absent)
        self.assertFalse(any('부품' in name for item in CATALOG['bofeel'] for name in item['names'] if '변기통' not in name and '버켓' not in name))


if __name__ == '__main__':
    unittest.main()
