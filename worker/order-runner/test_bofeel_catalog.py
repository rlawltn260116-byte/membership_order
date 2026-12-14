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
                                               ('미끄럼방지양말 꿈치-2 (보라, 여성용)', '', 100)]:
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

    def test_catalog_keeps_existing_items_first_and_adds_only_site_verified_products(self):
        models = [item['model'] for item in CATALOG['bofeel']]
        self.assertEqual(models[:8], ['BFSH10', 'BFMB20', 'BFMB5', '보필 이동변기 버켓 (버켓, 손잡이, 뚜껑)',
                                      '동행(sk-130)', '장수(sk-120)', 'BOFEEL11', 'BFSC-112'])
        for absent in ('KH-101', 'GHP-03', 'NEO-1'):
            self.assertFalse(any(absent in name for item in CATALOG['bofeel'] for name in item['names']), absent)
        self.assertFalse(any('부품' in name for item in CATALOG['bofeel'] for name in item['names'] if '변기통' not in name and '버켓' not in name))


if __name__ == '__main__':
    unittest.main()
