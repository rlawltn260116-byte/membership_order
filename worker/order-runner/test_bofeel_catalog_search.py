"""12-29 연결표에 없는 보필 상품 검색의 판정 규칙. 합성 화면·응답만 쓰며 사이트 요청은 없다."""
import json
import os
import tempfile
import unittest
from unittest.mock import Mock

import bofeel_catalog_search as search
from http_login_draft import LoginError


def search_page(*items):
    anchors = ''.join(f'<a href="../goods/goods_view.php?goodsNo={no}">{text}</a>' for no, text in items)
    return f'<html><body><div class="goods_list">{anchors}</div></body></html>'


def detail_page(title, option_fl='y', selects='', extra=''):
    return (f'<html><body><h2>장바구니 담기</h2><h3>{title}</h3><form id="frmView"><input name="optionFl" value="{option_fl}">'
            f'<input name="mileageFl" value="c">{selects}{extra}</form><h3>상품상세정보</h3></body></html>')


def single_select(*options):
    body = ''.join(f'<option value="{no}||0||||0^|^{label}">{label}</option>' for no, label in options)
    return f'<select name="optionSnoInput"><option value="">= 옵션 : 가격 =</option>{body}</select>'


def split_select(first_values):
    body = ''.join(f'<option value="{v}">{v}</option>' for v in first_values)
    return (f'<select name="optionNo_0"><option value="">= 선택 =</option>{body}</select>'
            '<select name="optionNo_1"><option value="">= 먼저 선택 =</option></select>')


class Site:
    """검색·상세·옵션 응답을 고정한 가짜 사이트."""
    def __init__(self, results, details, options=None):
        self.results, self.details, self.options, self.log = results, details, options or {}, []

    def search(self, keyword):
        self.log.append(('search', keyword))
        return self.results.get(keyword, search_page())

    def detail(self, number):
        self.log.append(('detail', number))
        return self.details[number]

    def option(self, goods_no, mileage, selected):
        self.log.append(('option', tuple(selected)))
        return self.options[tuple(selected)]

    def find(self, name):
        return search.lookup_product(name, self.search, self.detail, self.option)


class ModelTokenTests(unittest.TestCase):
    def test_exactly_one_model_token_is_required(self):
        self.assertEqual(search.model_tokens('미끄럼방지양말 KH-101 (핑크, 여성용)'), ['KH-101'])
        self.assertEqual(search.model_tokens('이동변기 BFMB8 / 브라운'), ['BFMB8'])
        self.assertEqual(search.model_tokens('요실금팬티 GHP-03 / 살구 (95)'), ['GHP-03'])
        self.assertEqual(search.model_tokens('안전손잡이'), [])
        self.assertEqual(len(search.model_tokens('KH-101 / KH-102')), 2)
        self.assertEqual(search.model_tokens('KH101 kh-101'), ['KH101'])

    def test_no_or_ambiguous_model_never_searches(self):
        site = Site({}, {})
        for name in ('안전손잡이', 'KH-101 / KH-102'):
            result = site.find(name)
            self.assertIn('hold', result)
            self.assertEqual(site.log, [])


class LookupTests(unittest.TestCase):
    def test_single_exact_match_becomes_catalog_entry_with_all_sellable_options(self):
        site = Site({'NEO-1': search_page(('11', 'NEO-1'), ('12', '추천 상품'))},
                    {'11': detail_page('NEO-1', selects=single_select(('101', '회색'), ('102', '곤색'), ('103', '품절 베이지 (품절)')))})
        result = site.find('미끄럼방지양말 NEO-1 (회색)')
        entry = result['entry']
        self.assertEqual((entry['model'], entry['goodsNo']), ('NEO-1', '11'))
        self.assertEqual(entry['options'], [{'name': '회색', 'optionSno': '101'}, {'name': '곤색', 'optionSno': '102'}])
        self.assertEqual(entry['names'], ['NEO-1', '미끄럼방지양말 NEO-1 (회색)'])
        self.assertEqual(entry['aliasOptions'], {'미끄럼방지양말 NEO-1 (회색)': '회색'})
        self.assertEqual([c for c in site.log if c[0] == 'detail'], [('detail', '11')], '추천 상품은 상세를 읽지 않는다')

    def test_alias_option_only_when_exactly_one_parenthesized_value_matches_a_site_option(self):
        entry = {'options': [{'name': '회색', 'optionSno': '1'}, {'name': '핑크', 'optionSno': '2'}]}
        self.assertEqual(search.alias_options(entry, '양말 X-1 (핑크, 여성용)'), {'양말 X-1 (핑크, 여성용)': '핑크'})
        self.assertEqual(search.alias_options(entry, '양말 X-1 (회색/핑크)'), {})
        self.assertEqual(search.alias_options(entry, '양말 X-1 (검정)'), {})
        self.assertEqual(search.alias_options(entry, '양말 X-1'), {})

    def test_zero_or_many_exact_matches_hold_with_candidates(self):
        site = Site({'AB-1': search_page(('21', 'AB-1 세트'), ('22', 'AB-1 부품'))},
                    {'21': detail_page('AB-1 세트', selects=single_select(('1', '기본'))), '22': detail_page('AB-1 부품', selects=single_select(('2', '기본')))})
        result = site.find('양말 AB-1')
        self.assertIn('0개', result['hold'])
        self.assertEqual(result['candidates'], ['AB-1 세트(21)', 'AB-1 부품(22)'])
        site = Site({'AB-1': search_page(('21', 'AB-1'), ('22', 'AB-1'))},
                    {'21': detail_page('AB-1', selects=single_select(('1', 'a'))), '22': detail_page('AB-1', selects=single_select(('2', 'b')))})
        result = site.find('양말 AB-1')
        self.assertIn('2개', result['hold'])
        self.assertNotIn('entry', result)
        self.assertEqual(search.Document, search.Document)  # 파서 가져오기 확인
        self.assertIn('hold', Site({}, {}).find('양말 AB-1'))

    def test_qualifier_in_site_name_is_not_an_exact_match(self):
        site = Site({'AB-2': search_page(('31', 'AB-2 (여성용)'))}, {'31': detail_page('AB-2 (여성용)', selects=single_select(('1', 'a')))})
        result = site.find('양말 AB-2')
        self.assertIn('hold', result)
        self.assertEqual(result['candidates'], ['AB-2 (여성용)(31)'])

    def test_shipping_delay_is_allowed_but_undecided_or_sold_out_notices_hold(self):
        for title, expected in (('AB-3 [ 2일 출고지연 ]', True), ('AB-3 [ 출고일정 미정 ]', False), ('AB-3 [ 12월 중순 이후 출고예정 ]', False), ('AB-3 [ 품절 ]', False)):
            site = Site({'AB-3': search_page(('41', title))}, {'41': detail_page(title, selects=single_select(('1', 'a')))})
            result = site.find('양말 AB-3')
            self.assertEqual('entry' in result, expected, title)
            if expected:
                self.assertEqual(result['entry']['model'], 'AB-3')

    def test_blocked_or_sold_out_default_option_products_hold(self):
        for extra in ('<input name="orderPossible" value="n">', '<span>구매불가</span>'):
            site = Site({'AB-4': search_page(('51', 'AB-4'))}, {'51': detail_page('AB-4', selects=single_select(('1', 'a')), extra=extra)})
            self.assertIn('구매 불가', site.find('양말 AB-4')['hold'])
        site = Site({'AB-4': search_page(('51', 'AB-4'))}, {'51': detail_page('AB-4', option_fl='n', extra='<span>품절</span>')})
        self.assertIn('품절', site.find('양말 AB-4')['hold'])

    def test_default_option_product_uses_form_identifiers(self):
        extra = '<input name="goodsNo[]" value="61"><input name="optionSno[]" value="7001">'
        site = Site({'AB-5': search_page(('61', 'AB-5'))}, {'61': detail_page('AB-5', option_fl='n', extra=extra)})
        self.assertEqual(site.find('이동변기 AB-5')['entry']['options'], [{'name': '', 'optionSno': '7001'}])
        bad = detail_page('AB-5', option_fl='n', extra='<input name="goodsNo[]" value="999"><input name="optionSno[]" value="7001">')
        self.assertIn('hold', Site({'AB-5': search_page(('61', 'AB-5'))}, {'61': bad}).find('이동변기 AB-5'))

    def test_split_options_read_server_responses_quantity_first_and_skip_unsellable(self):
        site = Site({'KH-9': search_page(('71', 'KH-9'))},
                    {'71': detail_page('KH-9', selects=split_select(['1개 ~ 99개', '100개 이상 (개당 : 2,540원)']))},
                    {('1개 ~ 99개',): dict(nextOption=['베이지색', '분홍색'], optionSellFl=['y', 'n'], optionViewFl=['y', 'y']),
                     ('100개 이상 (개당 : 2,540원)',): dict(nextOption=['베이지색', '분홍색'], optionSellFl=['y', 'y'], optionViewFl=['y', 'y']),
                     ('1개 ~ 99개', '베이지색'): dict(optionSno='4630||0||0||0'),
                     ('100개 이상 (개당 : 2,540원)', '베이지색'): dict(optionSno='4634||0||0||0'),
                     ('100개 이상 (개당 : 2,540원)', '분홍색'): dict(optionSno='4635||0||0||0')})
        entry = site.find('양말 KH-9 (분홍색, 여성용)')['entry']
        self.assertEqual([(o['name'], o['optionSno']) for o in entry['options']],
                         [('1개 ~ 99개 / 베이지색', '4630'), ('100개 이상 / 베이지색', '4634'), ('100개 이상 / 분홍색', '4635')])
        self.assertEqual(entry['aliasOptions'], {'양말 KH-9 (분홍색, 여성용)': '분홍색'})

    def test_unknown_option_structure_or_bad_response_holds(self):
        three = split_select(['a']) + '<select name="optionNo_2"><option value="x">x</option></select>'
        site = Site({'AB-6': search_page(('81', 'AB-6'))}, {'81': detail_page('AB-6', selects=three)})
        self.assertIn('옵션 구조', site.find('양말 AB-6')['hold'])
        site = Site({'AB-6': search_page(('81', 'AB-6'))}, {'81': detail_page('AB-6', selects=split_select(['a']))},
                    {('a',): dict(nextOption=['x'], optionSellFl=['y'], optionViewFl=['y']), ('a', 'x'): dict(optionSno='nope')})
        self.assertIn('식별자', site.find('양말 AB-6')['hold'])
        site = Site({'AB-6': search_page(('81', 'AB-6'))}, {'81': detail_page('AB-6', option_fl='y')})
        self.assertIn('hold', site.find('양말 AB-6'))

    def test_many_candidates_are_not_guessed(self):
        items = [(str(100 + i), 'AB-7') for i in range(7)]
        site = Site({'AB-7': search_page(*items)}, {no: detail_page('AB-7', selects=single_select((no, 'a'))) for no, _ in items})
        result = site.find('양말 AB-7')
        self.assertIn('후보가 7개', result['hold'])
        self.assertEqual(len([c for c in site.log if c[0] == 'detail']), search.MAX_CANDIDATES)


class StoredEntriesTests(unittest.TestCase):
    base = [{'model': 'K', 'goodsNo': '1000000264', 'names': ['KH-101'], 'options': [{'name': 'a', 'optionSno': '4630'}]}]
    good = {'model': 'N', 'goodsNo': '1000009999', 'names': ['N-1'], 'options': [{'name': 'a', 'optionSno': '90001'}]}

    def test_usable_entries_reject_conflicts_and_bad_shapes(self):
        self.assertEqual(search.usable_entries([self.good], self.base), [self.good])
        for bad in (dict(self.good, goodsNo='1000000264'), dict(self.good, names=['KH-101']), dict(self.good, goodsNo='x'),
                    dict(self.good, options=[{'name': 'a', 'optionSno': '4630'}]), dict(self.good, holdReason='보류'), {}, None, 'x',
                    dict(self.good, aliasOptions={'다른 이름': 'a'})):
            self.assertEqual(search.usable_entries([bad], self.base), [], bad)
        self.assertEqual(search.usable_entries('not-a-list', self.base), [])

    def test_discovered_entries_read_only_the_configured_file(self):
        self.assertEqual(search.discovered_entries({}, self.base), [])
        with tempfile.TemporaryDirectory() as folder:
            path = os.path.join(folder, 'found.json')
            self.assertEqual(search.discovered_entries({'B2B_DISCOVERED_CATALOG': path}, self.base), [])
            with open(path, 'w', encoding='utf-8') as target:
                json.dump({'bofeel': [self.good]}, target)
            self.assertEqual(search.discovered_entries({'B2B_DISCOVERED_CATALOG': path}, self.base), [self.good])
            with open(path, 'w', encoding='utf-8') as target:
                target.write('{깨짐')
            self.assertEqual(search.discovered_entries({'B2B_DISCOVERED_CATALOG': path}, self.base), [])

    def test_queue_catalog_check_accepts_discovered_entry_but_not_changed_option(self):
        from http_queue import check_mapping
        with tempfile.TemporaryDirectory() as folder:
            path = os.path.join(folder, 'found.json')
            with open(path, 'w', encoding='utf-8') as target:
                json.dump({'bofeel': [self.good]}, target)
            row = {'quantity': 3, 'mapping': dict(model='N', productId='1000009999', optionName='a', optionId='90001')}
            with self.assertRaises(LoginError):  # 확장 파일이 없으면 기본 연결표만 쓴다
                check_mapping('bofeel', row)
            os.environ['B2B_DISCOVERED_CATALOG'] = path
            try:
                check_mapping('bofeel', row)
                with self.assertRaises(LoginError):
                    check_mapping('bofeel', dict(row, mapping=dict(row['mapping'], optionId='90002')))
            finally:
                del os.environ['B2B_DISCOVERED_CATALOG']


class ReaderTests(unittest.TestCase):
    def reader(self, responses=None):
        opened = []

        def open_(request, timeout=30):
            opened.append(request)
            body = (responses or {}).get(request.full_url.split('/goods/')[1].split('?')[0], '<html></html>')
            response = Mock(code=200)
            response.read.return_value = body.encode('utf-8')
            response.headers.get.return_value = ''
            response.headers.get_content_charset.return_value = 'utf-8'
            response.__enter__ = lambda self_: response
            response.__exit__ = lambda *a: False
            return response
        session = Mock(origin='https://example.invalid', opener=Mock(open=open_))
        sleeps = []
        return search.Reader(session, pause=sleeps.append, clock=lambda: 0.0), opened, sleeps

    def test_only_search_detail_and_option_select_are_allowed_and_paced(self):
        reader, opened, sleeps = self.reader()
        for bad in ('/order/cart_ps.php', '/goods/goods_view.php?goodsNo=1&x=2', '/goods/goods_ps.php', '/goods/goods_view.php?goodsNo=abc'):
            with self.assertRaises(LoginError):
                reader.get(bad)
        reader.search('KH-101')
        reader.detail('1000000264')
        self.assertEqual(len(opened), 2)
        self.assertEqual(sleeps, [1.0])
        reader.detail('1000000264')
        self.assertEqual(len(opened), 2, '같은 요청은 다시 보내지 않는다')
        with self.assertRaises(LoginError):
            reader.option('abc', 'c', ['x'])

    def test_request_limit_stops_the_run(self):
        reader, opened, _ = self.reader()
        reader.count = search.MAX_REQUESTS
        with self.assertRaises(LoginError):
            reader.detail('1000000264')
        self.assertEqual(opened, [])


class RunTests(unittest.TestCase):
    env = {'ENABLE_B2B_HTTP_CART': 'true', 'ENABLE_BOFEEL_CATALOG_SEARCH': 'true', 'BOFEEL_LOGIN_ID': 'id', 'BOFEEL_LOGIN_PASSWORD': 'pw'}

    def test_disabled_flags_do_not_log_in(self):
        factory = Mock()
        for off in ({'ENABLE_B2B_HTTP_CART': ''}, {'ENABLE_BOFEEL_CATALOG_SEARCH': ''}):
            self.assertEqual(search.run(['KH-101'], dict(self.env, **off), factory), {'enabled': False, 'results': []})
        factory.assert_not_called()

    def test_bad_input_or_missing_credentials_stop_before_login(self):
        factory = Mock()
        for names in ([], ['a', 'a'], ['  '], 'x', ['x'] * 31):
            with self.assertRaises(LoginError):
                search.run(names, self.env, factory)
        with self.assertRaises(LoginError):
            search.run(['KH-101'], dict(self.env, BOFEEL_LOGIN_PASSWORD=''), factory)
        factory.assert_not_called()

    def test_logs_in_once_and_clears_the_session(self):
        session = Mock()
        session.opener.open.side_effect = AssertionError('모의 조회 응답이 필요하지 않은 품명')
        out = search.run(['안전손잡이'], self.env, lambda vendor: session)
        session.login.assert_called_once_with('id', 'pw')
        session.clear.assert_called_once()
        self.assertIn('hold', out['results'][0])
        self.assertEqual(out['results'][0]['query'], '안전손잡이')


if __name__ == '__main__':
    unittest.main()
