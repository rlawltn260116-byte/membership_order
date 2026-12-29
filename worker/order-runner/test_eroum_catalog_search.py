"""12-29 연결표에 없는 이로움 상품 검색의 판정 규칙. 합성 검색 객체만 쓰며 사이트 요청은 없다."""
import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import eroum_catalog_search as search
import http_queue
from http_login_draft import LoginError, LoginRejectedError, LoginTransportError, StopSignalError

CASES = json.loads((Path(__file__).parent / 'test_helpers' / 'eroum-catalog-cases.json').read_text(encoding='utf-8'))
ENV = {'ENABLE_B2B_HTTP_CART': 'true', 'ENABLE_EROUM_HTTP_PREPARE': 'true', 'ENABLE_EROUM_CATALOG_SEARCH': 'true',
       'EROUM_LOGIN_ID': 'mock-id', 'EROUM_LOGIN_PASSWORD': 'mock-password'}


def item(name, it_id='PRO2099010100001', options=None, subject='', **changes):
    """저장한 실제 검색 응답과 같은 키 구조의 합성 객체(값은 모두 가짜)."""
    value = {'it_id': it_id, 'it_name': name, 'it_model': '', 'gubun': '판매', 'status_badge_text': '', 'stock_status': 'normal',
             'it_type3': '0', 'ca_name': '모의분류', 'it_buy_min_qty': '0', 'it_buy_max_qty': '0', 'it_buy_inc_qty': '1',
             'it_option_subject': subject, 'options': options or []}
    value.update(changes)
    return value


def option(io_id, **changes):
    value = {'io_id': io_id, 'io_type': '0', 'io_use': '1', 'io_sold_out': '0', 'io_price': '0',
             'io_send_cost_type': '0', 'io_send_cost': '0', 'io_send_cost_free': '0'}
    value.update(changes)
    return value


class Site:
    def __init__(self, results):
        self.results, self.log = results, []

    def search(self, keyword):
        self.log.append(keyword)
        return self.results.get(keyword, [])

    def find(self, name):
        return search.lookup_product(name, self.search)


class SharedCaseTests(unittest.TestCase):
    def test_model_tokens_and_pre_search_holds_match_node_cases(self):
        for case in CASES['names']:
            with self.subTest(name=case['name']):
                self.assertEqual(search.model_tokens(case['name']), case['tokens'])
                hold, token = search.pre_search_hold(case['name'])
                if case['hold'] is None:
                    self.assertIsNone(hold)
                    self.assertEqual(token, case['tokens'][0])
                else:
                    self.assertTrue(hold.startswith(case['hold']), hold)

    def test_saved_entry_validation_matches_node_cases(self):
        entries = [case['entry'] for case in CASES['entries']]
        usable = search.usable_entries(entries)
        self.assertEqual([entry['it_id'] for entry in usable], [case['entry']['it_id'] for case in CASES['entries'] if case['ok']])
        for case in CASES['entries']:
            if not case['ok']:
                with self.subTest(why=case['why']):
                    self.assertEqual(search.usable_entries([CASES['entries'][0]['entry'], case['entry']])[1:], [])


class LookupTests(unittest.TestCase):
    def test_exact_single_basic_product_links_with_category_alias(self):
        site = Site({'XQ-9002': [item('XQ-9002', 'PRO2099010100002'), item('XQ-9002 부품', 'PRO2099010100003', [option('바퀴')], '부품', gubun='비급여', ca_name='부품')]})
        result = site.find('모의분류 XQ-9002')
        self.assertEqual(result['entry'], {'model': 'XQ-9002', 'it_id': 'PRO2099010100002', 'siteName': 'XQ-9002',
                                           'names': ['XQ-9002', '모의분류 XQ-9002'], 'options': [{'name': '', 'io_id': ''}]})
        self.assertEqual(result['candidates'], ['XQ-9002(PRO2099010100002)', 'XQ-9002 부품(PRO2099010100003)'])
        self.assertEqual(site.log, ['XQ-9002'])
        self.assertEqual(search.usable_entries([result['entry']])[0]['it_id'], 'PRO2099010100002')

    def test_option_product_keeps_only_selectable_options_and_requires_exact_suffix(self):
        product = item('XQ-9001', options=[option('블루'), option('그린'), option('레드', io_sold_out='1'), option('흰색', io_use='0')], subject='색상')
        site = Site({'XQ-9001': [product]})
        entry = site.find('모의분류 XQ-9001 / 블루')['entry']
        self.assertEqual(entry['options'], [{'name': '블루', 'io_id': '블루'}, {'name': '그린', 'io_id': '그린'}])
        self.assertEqual(entry['optionLabel'], '색상')
        self.assertEqual(entry['names'], ['XQ-9001', '모의분류 XQ-9001'])
        self.assertEqual(site.find('모의분류 XQ-9001(그린)')['entry']['names'], ['XQ-9001', '모의분류 XQ-9001'])
        self.assertIn('entry', site.find('XQ-9001'), '색상 없는 품명은 연결표만 만들고 행 판정은 mapProduct가 한다')
        mismatch = site.find('모의분류 XQ-9001 / 파랑')
        self.assertNotIn('entry', mismatch)
        self.assertIn('"파랑"가 사이트 옵션(블루, 그린)과 글자 그대로 같지 않아', mismatch['hold'])
        self.assertIn('품명의 옵션 표기', site.find('모의분류 XQ-9001 / 레드')['hold'], '품절 옵션은 고를 수 없다')

    def test_holds_with_candidates_and_no_guessing(self):
        cases = {
            '이로움 검색 결과에 XQ-7000 상품이 없습니다': ('XQ-7000', []),
            '정확히 일치하는 상품이 0개': ('XQ-7001', [item('XQ-7001A', 'PRO2099020100001'), item('[보장구] XQ-7001A', 'PRO2099020100002', gubun='보장구')]),
            '정확히 일치하는 상품이 2개': ('XQ-7002', [item('XQ-7002', 'PRO2099020100003'), item('xq-7002', 'PRO2099020100004')]),
            '같은 모델의 보장구·설치 상품': ('XQ-7003', [item('XQ-7003', 'PRO2099020100005'), item('[보장구]XQ-7003', 'PRO2099020100006', gubun='보장구')]),
            '같은 모델의 보장구·설치 상품 ': ('XQ-7004', [item('XQ-7004(설치)', 'PRO2099020100007', it_type3='1'), item('XQ-7004', 'PRO2099020100008')]),
            '판매 구분이 아닙니다(대여)': ('XQ-7005', [item('XQ-7005', 'PRO2099020100009', gubun='대여')]),
            '설치 상품이라': ('XQ-7006', [item('XQ-7006', 'PRO2099020100010', it_type3='1')]),
            '품절·예약 등 판매 상태': ('XQ-7007', [item('XQ-7007', 'PRO2099020100011', stock_status='temp_soldout_reserve', status_badge_text=' [일시품절][예약가능]')]),
            '2단 옵션': ('XQ-7008', [item('XQ-7008', 'PRO2099020100012', [option('블랙\x1e기본'), option('체크\x1e기본')], '시트,링거꽂이')]),
            '추가옵션이 있는 상품': ('XQ-7009', [item('XQ-7009', 'PRO2099020100013', [option('블루'), option('가방', io_type='1')], '색상')]),
            '판매 중인 옵션이 없습니다': ('XQ-7010', [item('XQ-7010', 'PRO2099020100014', [option('블루', io_sold_out='1')], '색상')]),
            '옵션 형식을 확인하지 못했습니다': ('XQ-7011', [item('XQ-7011', 'PRO2099020100015', [option('블루')], '')]),
            '옵션 가격·배송비 형식': ('XQ-7012', [item('XQ-7012', 'PRO2099020100016', [option('블루', io_price='-1')], '색상')]),
            '기본 연결표에 있는 상품': ('XQ-7013', [item('XQ-7013', 'PRO2022102700012')]),
            '구매 수량 조건 형식': ('XQ-7014', [item('XQ-7014', 'PRO2099020100017', it_buy_inc_qty='2')]),
            '세트·부품·보장구·설치 상품': ('XQ-7015', [item('XQ-7015', 'PRO2099020100018', ca_name='수동휠체어(보조기기)')]),
        }
        for expected, (token, objects) in cases.items():
            with self.subTest(expected=expected):
                result = Site({token: objects}).find(f'모의분류 {token}')
                self.assertNotIn('entry', result)
                self.assertIn(expected.strip(), result['hold'])
                if objects:
                    self.assertTrue(result['candidates'])

    def test_name_shape_and_suffix_on_product_without_options(self):
        site = Site({'XQ-7020': [item('XQ-7020', 'PRO2099020100020')]})
        self.assertIn('분류명·모델 외 표기', site.find('모의분류 XQ-7020 여성용')['hold'])
        self.assertIn('분류명·모델 외 표기', site.find('XQ-7020 Pro')['hold'])
        self.assertIn('사이트 옵션(옵션 없음)', site.find('모의분류 XQ-7020(여성/겨울용)')['hold'])
        # 품명에 모델이 없거나 보장구 표기면 사이트에 묻지 않는다.
        quiet = Site({})
        for name in ('미끄럼방지양말 위풋 자석 덧신 양면(검정,M)', '[보장구] CD-07', 'SLT10 [블랙]', '자세변환용구 DYJ03'):
            self.assertNotIn('entry', quiet.find(name))
        self.assertEqual(quiet.log, [])


class Session:
    def __init__(self, responses, login_error=None, search_error=None):
        self.responses, self.login_error, self.search_error = responses, login_error, search_error
        self.logins, self.requests, self.cleared, self.login_stage = 0, [], False, 'not_started'

    def login(self, username, password):
        self.logins += 1
        if self.login_error:
            self.login_stage = 'login_form' if isinstance(self.login_error, LoginTransportError) else 'authentication_response'
            raise self.login_error
        self.login_stage = 'authenticated'

    def read_catalog_response(self, fields):
        self.requests.append(fields)
        if self.search_error:
            raise self.search_error
        return json.dumps(self.responses.get(fields[0][1], []), ensure_ascii=False)

    def clear(self):
        self.cleared = True


class RunTests(unittest.TestCase):
    def test_disabled_or_missing_login_sends_nothing(self):
        for key in ('ENABLE_B2B_HTTP_CART', 'ENABLE_EROUM_HTTP_PREPARE', 'ENABLE_EROUM_CATALOG_SEARCH'):
            env = dict(ENV, **{key: 'false'})
            self.assertEqual(search.run(['모의분류 XQ-9002'], env, session_factory=lambda _: self.fail('꺼져 있으면 세션 금지')), {'enabled': False, 'results': []})
        with self.assertRaisesRegex(LoginError, '업체 로그인 설정 누락: EROUM_LOGIN_PASSWORD$'):
            search.run(['모의분류 XQ-9002'], dict(ENV, EROUM_LOGIN_PASSWORD=''), session_factory=lambda _: self.fail('세션 금지'))
        with self.assertRaises(LoginError):
            search.run(['a', 'a'], ENV, session_factory=lambda _: self.fail('세션 금지'))
        # 모두 검색 전 보류면 로그인하지 않는다.
        result = search.run(['[보장구] CD-07', '미끄럼방지양말 위풋 자석 덧신 양면(검정,M)'], ENV, session_factory=lambda _: self.fail('로그인 금지'))
        self.assertEqual(result['requests'], 0)
        self.assertTrue(all('hold' in r for r in result['results']))

    def test_one_login_same_search_fields_and_model_limit(self):
        session = Session({'XQ-9002': [item('XQ-9002', 'PRO2099010100002')]})
        names = ['모의분류 XQ-9002', 'XQ-9002', '[보장구] XQ-9002'] + [f'모의분류 XQ-{8000 + i}' for i in range(9)]
        result = search.run(names, ENV, session_factory=lambda vendor: session if vendor == 'eroum' else self.fail('업체'))
        self.assertEqual(session.logins, 1)
        self.assertTrue(session.cleared)
        self.assertEqual(session.requests[0], [('keyword', 'XQ-9002'), ('contain', 'true'), ('searchIn[]', 'it_name'),
                                               ('searchIn[]', 'it_model'), ('searchIn[]', 'id'), ('searchIn[]', 'it_name_no_space')])
        self.assertEqual(len(session.requests), search.MAX_MODELS, '같은 모델은 한 번, 모델 8개까지만 묻는다')
        self.assertEqual(result['requests'], search.MAX_MODELS)
        self.assertIn('entry', result['results'][0])
        self.assertIn('entry', result['results'][1])
        self.assertIn('보장구', result['results'][2]['hold'])
        self.assertIn('모델 수를 넘어', result['results'][-1]['hold'])
        self.assertEqual([r['query'] for r in result['results']], names)

    def test_reader_request_limit(self):
        reader = search.Reader(Session({}))
        for i in range(search.MAX_REQUESTS):
            reader.search(f'XQ-{i}')
        reader.search('XQ-0')  # 같은 모델은 다시 묻지 않는다.
        with self.assertRaisesRegex(LoginError, '한도 초과'):
            reader.search('XQ-99')

    def test_login_stop_rules_follow_queue(self):
        cases = [(LoginRejectedError('거절'), True, 'server_rejected'), (LoginTransportError('연결'), False, 'transport_failed')]
        for error, stop, reason in cases:
            with self.subTest(kind=error.kind):
                session = Session({}, login_error=error)
                with self.assertRaises(LoginError) as raised:
                    search.run(['모의분류 XQ-9002'], ENV, session_factory=lambda _: session)
                self.assertEqual(raised.exception.login_stop, stop)
                self.assertEqual(raised.exception.login_stop_reason, reason)
                self.assertEqual(session.logins, 1, '재시도하지 않는다')
                self.assertEqual(session.requests, [])
        with tempfile.TemporaryDirectory() as folder:
            guard = os.path.join(folder, 'login-stop.json')
            session = Session({}, search_error=StopSignalError('잠금'))
            with mock.patch.dict(os.environ, {'LOCAL_LOGIN_GUARD_FILE': guard}):
                with self.assertRaises(StopSignalError) as raised:
                    search.run(['모의분류 XQ-9002'], ENV, session_factory=lambda _: session)
            self.assertTrue(raised.exception.login_stop)
            self.assertTrue(os.path.exists(guard))
        session = Session({}, search_error=LoginError('상품 조회 실패: 재시도 없음'))
        with self.assertRaises(LoginError) as raised:
            search.run(['모의분류 XQ-9002'], ENV, session_factory=lambda _: session)
        self.assertFalse(raised.exception.login_stop, '로그인 뒤 일반 조회 실패는 정지하지 않는다')


class DiscoveredFileTests(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.TemporaryDirectory()
        self.path = os.path.join(self.folder.name, 'found.json')
        entry = CASES['entries'][0]['entry']
        with open(self.path, 'w', encoding='utf-8') as target:
            json.dump({'bofeel': [{'model': 'NEO-1', 'goodsNo': '1000009999', 'names': ['NEO-1'], 'options': [{'name': '', 'optionSno': '90001'}]}],
                       'eroum': [entry]}, target, ensure_ascii=False)
        self.env = dict(ENV, B2B_DISCOVERED_CATALOG=self.path)

    def tearDown(self):
        self.folder.cleanup()

    def test_reads_only_eroum_key_and_only_when_switch_is_on(self):
        self.assertEqual([e['it_id'] for e in search.discovered_entries(self.env)], ['PRO2099010100001'])
        self.assertEqual(search.discovered_entries(dict(self.env, ENABLE_EROUM_CATALOG_SEARCH='false')), [])
        self.assertEqual(search.discovered_entries(dict(self.env, B2B_DISCOVERED_CATALOG='')), [])
        with open(self.path, 'w', encoding='utf-8') as target:
            target.write('{깨진')
        self.assertEqual(search.discovered_entries(self.env), [])

    def test_check_mapping_uses_eroum_extension_only_with_switch(self):
        row = {'quantity': 2, 'mapping': {'model': 'XQ-9001', 'productId': 'PRO2099010100001', 'optionName': '블루', 'optionId': '블루'}}
        with mock.patch.dict(os.environ, self.env, clear=False):
            http_queue.check_mapping('eroum', row)
            with self.assertRaisesRegex(LoginError, '상품 연결표 대조 실패'):
                http_queue.check_mapping('eroum', dict(row, mapping=dict(row['mapping'], optionId='레드', optionName='레드')))
            # 검색 확장은 색상 보충 표시를 받을 수 없다.
            with self.assertRaisesRegex(LoginError, '색상 미기재 보충'):
                http_queue.check_mapping('eroum', dict(row, mapping=dict(row['mapping'], optionDefaulted=True)))
            # 보필 연결표 대조에는 이로움 확장이 섞이지 않는다.
            with self.assertRaisesRegex(LoginError, '상품 연결표 대조 실패'):
                http_queue.check_mapping('bofeel', row)
        with mock.patch.dict(os.environ, dict(self.env, ENABLE_EROUM_CATALOG_SEARCH='false'), clear=False):
            with self.assertRaisesRegex(LoginError, '상품 연결표 대조 실패'):
                http_queue.check_mapping('eroum', row)


if __name__ == '__main__':
    unittest.main()
