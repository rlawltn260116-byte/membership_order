import io
import json
import unittest
from unittest.mock import Mock, patch

from http_cart import CartRow, CartSnapshot, OrderDraft, values
from http_login_draft import LoginError, StopSignalError
from http_queue import QueueSession, cleanup_bofeel, prepare_eroum_group, prepare_bofeel_group, run, workbook_problem
import sys
from pathlib import Path
sys.path.insert(0, str(Path(__file__).parent / 'test_helpers'))


def row(vendor='eroum', line=1, quantity=1, memo=''):
    eroum = vendor == 'eroum'
    return {'lineNo': line, 'sourceSheet': '발주', 'quantity': quantity, 'sourceKey': 'mock-source-' + str(line),
        'mapping': {'productId': 'PRO2022102700012' if eroum else '1000000025',
                    'model': 'DYJ-03' if eroum else 'BFSH10', 'optionName': '', 'optionId': '' if eroum else '31'},
        'recipient': {'name': '시험', 'phone': '01000000000', 'postcode': '04524', 'address': '시험로 1', 'detail': '', 'memo': memo}}


AMOUNT_FIELDS = [('settlePrice', '53000'), ('totalDeliveryCharge', '3000')]


def approved_group(rows=None, amount=None):
    value = group('bofeel', rows) if rows is not None else group('bofeel')
    value['approvedAmount'] = amount if amount is not None else {'settlePrice': 53000, 'deliveryCharge': 3000}
    return value

def group(vendor='eroum', rows=None):
    return {'vendor': vendor, 'addressMode': 'new' if vendor == 'eroum' else 'shippingNew', 'rows': rows or [row(vendor)],
            'filename': '모의 발주서.xlsx', 'selectedSheet': '발주',
            'sourceWorkbook': {'filename': '모의 발주서.xlsx', 'sheets': [{'name': '발주', 'state': 'visible'}]}}


def product():
    from eroum_screen import product as synthetic
    return synthetic()


def eroum_source():
    # 12-30 새 간편 주문서를 본뜬 합성 화면(제출·계산 함수 원문은 없다. 원문 검사는 따로 막거나 로컬 저장본으로 본다).
    from eroum_screen import order_page
    return order_page()



def eroum_cart():
    from eroum_screen import cart_page
    return cart_page()


class FakeBofeel:
    def __init__(self, stop=False):
        self.created_row = None
        self.order_path = None
        self.mutations = set()
        self.origin = 'https://bofeelmall.com'
        self.quantity = 0
        self.deleted = 0
        self.stop = stop
        self.cart_html = '<form id="frmCart">장바구니에 담겨있는 상품이 없습니다.</form>'
        self.login_count = 0

    def login(self, *args):
        self.login_count += 1

    def clear(self):
        pass

    def get_cart(self):
        rows = [CartRow('1000000025', 'BFSH10', '', self.quantity, 'cartSno[]', 'mock-row', 'mock-row')] if self.quantity else []
        return CartSnapshot('bofeel', rows, [('mode', ''), ('cartSno[]', 'mock-row')], not rows)

    def _operation(self, path, fields=None):
        if fields is None:
            return '<form id="frmView"><input name="goodsNo[]" value="1000000025"><input name="optionSno[]" value="31"><input name="optionFl" value="n"><input name="goodsCnt[]" value="1"></form>'
        if ('mode', 'cartIn') in fields:
            self.quantity = int(values(fields, 'goodsCnt[]')[0])
            return '{}'
        if ('mode', 'cartDelete') in fields:
            self.deleted += 1
            self.quantity = 0
            return '{}'
        raise AssertionError('모의 허용 범위 밖')

    def open_order(self):
        if self.stop:
            raise StopSignalError('캡차')
        source = '<form id="frmOrder" action="order_ps.php"><input name="cartSno[]" value="mock-row"><input id="shippingNew" name="shipping"><label for="shippingNew">직접 입력</label>'
        source += ''.join('<input name="'+k+'" value="default">' for k in ('receiverName', 'receiverZonecode', 'receiverAddress', 'receiverAddressSub', 'receiverPhone', 'receiverCellPhone', 'orderMemo'))
        return source + '</form>로그아웃'


class QueueTests(unittest.TestCase):
    def test_tier_mismatch_or_split_tiers_stop_before_cart_requests(self):
        def walker(line, quantity, name, option_id):
            value = row('bofeel', line=line, quantity=quantity)
            value['mapping'] = dict(productId='1000000084', model='장수(sk-120)', optionName=name, optionId=option_id)
            return value
        for members in ([walker(1, 1, '1개 ~ 2개', '792'), walker(2, 2, '1개 ~ 2개', '792')],
                        [walker(1, 1, '1개 ~ 2개', '792'), walker(2, 3, '3개 이상', '3843')]):
            session = Mock()
            with self.assertRaisesRegex(LoginError, '묶음 합산 수량'):
                prepare_bofeel_group(session, group('bofeel', members))
            session.get_cart.assert_not_called()
            session._operation.assert_not_called()

    def test_group_failure_marks_only_failed_group_and_skips_later_groups(self):
        session = FakeBofeel()
        ready = OrderDraft([], {'submission_ready': True})
        ready.expected_fields = []
        groups = [group('bofeel', [row('bofeel', line=n)]) for n in (1, 2, 3)]
        env = {'ENABLE_B2B_HTTP_CART': 'true', 'BOFEEL_LOGIN_ID': 'mock', 'BOFEEL_LOGIN_PASSWORD': 'mock'}
        with patch('http_queue.prepare_bofeel_group', side_effect=[ready, LoginError('모의 옵션 대조 실패')]) as prepare, patch('sys.stdout', io.StringIO()) as output:
            run('bofeel', groups, env, session_factory=lambda vendor: session)
        result = json.loads(output.getvalue())
        self.assertEqual(prepare.call_count, 2)
        self.assertEqual([d['status'] for d in result['details']], ['READY', 'HOLD', 'HOLD'])
        self.assertIn('모의 옵션 대조 실패', result['details'][1]['reason'])
        self.assertIn('앞 묶음 실패로 준비하지 않음', result['details'][2]['reason'])
        self.assertNotIn('옵션 대조', result['details'][2]['reason'])
        self.assertFalse(result['submissionReady'])

    def test_initial_cart_failure_reports_stage_without_exception_content(self):
        session = FakeBofeel()
        session.cart_html = '<form id="frmCart">수취인 전화번호 비밀 HTML</form>'
        env = {'ENABLE_B2B_HTTP_CART': 'true', 'BOFEEL_LOGIN_ID': 'mock', 'BOFEEL_LOGIN_PASSWORD': 'mock'}
        with patch('sys.stdout', new=io.StringIO()) as out:
            run('bofeel', [group('bofeel')], env, session_factory=lambda vendor: session)
        event = json.loads(out.getvalue())
        self.assertFalse(event['submissionReady'])
        self.assertIn('INITIAL_CART:EMPTY_CART_UNVERIFIED', event['reason'])
        self.assertEqual(event['details'][0]['reason'], event['reason'])
        self.assertNotIn('전화번호', out.getvalue())

    def test_multiple_bofeel_groups_prepare_clean_and_report_amounts(self):
        session = FakeBofeel()
        def verified(session, draft, *args):
            draft.report['submission_ready'] = True
            draft.fields += [('settlePrice', '12000'), ('totalDeliveryCharge', '3000')]
        env = {'ENABLE_B2B_HTTP_CART': 'true', 'BOFEEL_LOGIN_ID': 'mock', 'BOFEEL_LOGIN_PASSWORD': 'mock'}
        with patch('http_queue.time.sleep'), patch('http_queue.verify_bofeel', side_effect=verified), patch('sys.stdout', new=io.StringIO()) as out:
            run('bofeel', [group('bofeel'), group('bofeel', [row('bofeel', line=2)])], env, session_factory=lambda vendor: session)
        result = json.loads(out.getvalue())
        self.assertTrue(result['submissionReady'])
        self.assertTrue(result['finalEmpty'])
        self.assertEqual(session.deleted, 2)
        self.assertEqual([r['orderGroup'] for r in result['details']], [1, 2])
        for detail in result['details']:
            self.assertIn('12000원, 배송비 3000원', detail['reason'])

    def test_merged_center_rows_keep_each_selected_workbook_and_original_line(self):
        from copy import deepcopy
        ordinary = group('bofeel')
        center = row('bofeel', line=2)
        center.update(centerQueueId='mock-center', sourceFile='20261116_모의센터.xlsx', sourceDate='20261116',
                      sourceLineNo=1, sourceSheet='센터', selectedSheet='센터',
                      sourceWorkbook={'filename': '20261116_모의센터.xlsx', 'sheets': [{'name': '센터', 'state': 'visible'}]})
        ordinary['rows'].append(center)
        self.assertIsNone(workbook_problem(ordinary))
        for key, value in [('sourceFile', '다른파일.xlsx'), ('selectedSheet', '없는시트'), ('sourceLineNo', 0), ('sourceDate', '')]:
            changed = deepcopy(ordinary)
            changed['rows'][1][key] = value
            self.assertIsNotNone(workbook_problem(changed))
            factory = Mock(side_effect=AssertionError('원본 출처 불일치 외부 요청 금지'))
            with patch('sys.stdout', io.StringIO()) as output:
                run('bofeel', [changed], {'ENABLE_B2B_HTTP_CART': 'true'}, session_factory=factory)
            factory.assert_not_called()
            self.assertIn('HOLD', output.getvalue())
        center_only = dict(ordinary, rows=[center])
        self.assertIsNone(workbook_problem(center_only))

    def test_sheet_provenance_is_held_before_login_or_session_creation(self):
        from copy import deepcopy
        valid = group('bofeel')
        for change in ('missing-selection', 'wrong-name', 'hidden', 'other-row', 'missing-workbook', 'wrong-file'):
            value = deepcopy(valid)
            if change == 'missing-selection':
                value.pop('selectedSheet')
            elif change == 'wrong-name':
                value['selectedSheet'] = '없는시트'
            elif change == 'hidden':
                value['sourceWorkbook']['sheets'][0]['state'] = 'hidden'
            elif change == 'other-row':
                value['rows'][0]['sourceSheet'] = '다른시트'
            elif change == 'missing-workbook':
                value.pop('sourceWorkbook')
            else:
                value['filename'] = '다른파일.xlsx'
            factory = Mock(side_effect=AssertionError('사이트 접근 금지'))
            with self.subTest(change=change), patch('sys.stdout', new_callable=io.StringIO) as output:
                run('bofeel', [value], {'ENABLE_B2B_HTTP_CART': 'true'}, session_factory=factory)
                result = json.loads(output.getvalue())
                self.assertFalse(result['submissionReady'])
                self.assertEqual(result['details'][0]['status'], 'HOLD')
                factory.assert_not_called()

    def test_dynamic_rows_preserve_unit_price_quantities_and_only_source_memos(self):
        rows = [row(quantity=2, memo='문 앞'), row(line=2, quantity=3, memo='직접 전달')]
        rows[1]['mapping'] = dict(productId='PRO2022042900001', model='DA-006', optionName='회색', optionId='회색')
        option = dict(io_id='회색', io_type='0', io_use='1', io_price='0', io_sold_out='0', io_send_cost_type='0', io_send_cost='0', io_send_cost_free='0')
        objects = {'PRO2022102700012': product(), 'PRO2022042900001': dict(product(), it_id='PRO2022042900001', options=[option])}
        with patch('http_queue.verify_eroum'):
            draft = prepare_eroum_group(Mock(origin='https://eroumcare.com'), group(rows=rows), eroum_source(), objects)
        self.assertEqual(values(draft.fields, 'ct_qty[]'), ['2', '3'])
        self.assertEqual(values(draft.fields, 'it_price[]'), ['10000', '10000'])
        self.assertEqual(values(draft.fields, 'io_id[]'), ['', '회색'])
        self.assertEqual(values(draft.fields, 'prodMemo[]'), ['문 앞', '직접 전달'])
        self.assertEqual(values(draft.fields, 'od_memo'), [''])
        self.assertEqual(values(draft.fields, 'od_b_addr_jibeon'), [''])
        self.assertEqual(values(draft.fields, 'pen_id') + values(draft.fields, 'pen_nm'), [])
        self.assertFalse(draft.report['submission_ready'])
        self.assertEqual(set(draft.eroum_objects), {'PRO2022102700012', 'PRO2022042900001'})

    def test_unknown_mapping_stock_action_and_missing_mode_are_rejected(self):
        from http_login_draft import ScreenChangedError
        session = Mock(origin='https://eroumcare.com')
        for source, obj, kind in [(eroum_source().replace('orderformupdate.php', 'https://other.invalid/orderformupdate.php'), product(), ScreenChangedError),
            (eroum_source().replace('id="ofNewAddress"', 'id="ofRecentAddress"'), product(), ScreenChangedError),
            (eroum_source().replace('onsubmit="return false;"', 'onsubmit="return form_submit(this);"'), product(), ScreenChangedError),
            (eroum_source(), dict(product(), stock_status='unknown'), LoginError),
            (eroum_source(), dict(product(), stock_status='soldout'), LoginError),
            (eroum_source(), dict(product(), it_buy_max_qty='1'), LoginError)]:
            with self.subTest(kind=kind.__name__), patch('http_queue.verify_eroum') as verify, self.assertRaises(kind):
                prepare_eroum_group(session, group(rows=[row(quantity=2)]), source, {'PRO2022102700012': obj})
            verify.assert_not_called()

    def test_changed_order_screen_reports_screen_reason_for_every_row(self):
        session = Mock(origin='https://eroumcare.com', created_row=None)
        session.cart_html = eroum_cart()
        session.read_preparation.return_value = eroum_source()
        out = io.StringIO()
        env = {'ENABLE_B2B_HTTP_CART': 'true', 'ENABLE_EROUM_HTTP_PREPARE': 'true', 'EROUM_LOGIN_ID': 'mock', 'EROUM_LOGIN_PASSWORD': 'mock'}
        with patch('sys.stdout', new=out):
            run('eroum', [group(), group(rows=[row(line=2)])], env, session_factory=lambda vendor: session)
        result = json.loads(out.getvalue())
        self.assertEqual(len(result['details']), 2)
        for detail in result['details']:
            self.assertEqual(detail['status'], 'HOLD')
            self.assertIn('SCREEN_CHANGED', detail['reason'])
            self.assertIn('이로움 화면이 바뀌어 확인이 필요합니다', detail['reason'])
            self.assertNotIn('장바구니 확인', detail['reason'])
        session.catalog_object.assert_not_called()

    def test_changed_cart_screen_reports_screen_reason(self):
        session = Mock(origin='https://eroumcare.com', created_row=None)
        session.cart_html = '<form name="frmcartlist">장바구니가 비어 있습니다.</form>'
        out = io.StringIO()
        env = {'ENABLE_B2B_HTTP_CART': 'true', 'ENABLE_EROUM_HTTP_PREPARE': 'true', 'EROUM_LOGIN_ID': 'mock', 'EROUM_LOGIN_PASSWORD': 'mock'}
        with patch('sys.stdout', new=out):
            run('eroum', [group()], env, session_factory=lambda vendor: session)
        result = json.loads(out.getvalue())
        self.assertIn('[INITIAL_CART:SCREEN_CHANGED]', result['reason'])
        self.assertIn('이로움 화면이 바뀌어 확인이 필요합니다', result['details'][0]['reason'])
        session.read_preparation.assert_not_called()

    def test_bofeel_same_product_aggregates_and_cleans_own_cart_then_empty(self):
        session = FakeBofeel()
        draft = prepare_bofeel_group(session, group('bofeel', [row('bofeel', quantity=2), row('bofeel', line=2, quantity=3)]))
        self.assertTrue(draft.report['valid'])
        self.assertEqual(values(draft.fields, 'shipping'), ['shippingNew'])
        self.assertEqual(session.deleted, 1)
        self.assertEqual(session.quantity, 0)
        session.get_cart().require_empty()

    def test_bofeel_distinct_notes_hold_and_stop_signal_prevents_cleanup_requests(self):
        session = FakeBofeel()
        with self.assertRaises(LoginError):
            prepare_bofeel_group(session, group('bofeel', [row('bofeel', memo='가'), row('bofeel', line=2, memo='나')]))
        self.assertEqual(session.quantity, 0)
        session = FakeBofeel(stop=True)
        with self.assertRaises(StopSignalError):
            prepare_bofeel_group(session, group('bofeel'))
        self.assertEqual(session.deleted, 0)

    def test_run_logs_in_once_for_multiple_groups_and_never_outputs_customer_fields(self):
        session = Mock()
        session.cart_html = eroum_cart()
        session.origin = 'https://eroumcare.com'
        session.created_row = None
        session.read_preparation.return_value = eroum_source()
        session.catalog_object.return_value = product()
        session.get_cart.return_value = CartSnapshot('eroum', [], [], True)
        out = io.StringIO()
        def verified(session, draft, *args):
            draft.report['submission_ready'] = True
        with patch('sys.stdout', new=out), patch('http_queue.verify_eroum', side_effect=verified), patch('eroum_order_form.validate_source'):
            run('eroum', [group(), group(rows=[row(line=2)])], {'ENABLE_B2B_HTTP_CART': 'true', 'ENABLE_EROUM_HTTP_PREPARE': 'true', 'EROUM_LOGIN_ID': 'mock-user', 'EROUM_LOGIN_PASSWORD': 'mock-password'}, session_factory=lambda vendor: session)
        session.login.assert_called_once()
        session.catalog_object.assert_called_once()
        session.clear.assert_called_once()
        result = json.loads(out.getvalue())
        self.assertEqual(len(result['details']), 2)
        self.assertEqual([d['orderGroup'] for d in result['details']], [1, 2])
        self.assertFalse(result['submissionReady'])
        self.assertNotIn('mock-password', out.getvalue())
        self.assertNotIn('시험로 1', out.getvalue())
        self.assertNotIn('합성 수령인', out.getvalue())

    def test_prepare_mode_never_waits_for_submit_command_even_if_flag_is_set(self):
        session = Mock(origin='https://eroumcare.com', created_row=None)
        session.cart_html = eroum_cart()
        session.read_preparation.return_value = eroum_source()
        session.catalog_object.return_value = product()
        value = OrderDraft([], {'submission_ready': True})
        value.expected_fields = []
        env = {'ENABLE_B2B_HTTP_CART': 'true', 'ENABLE_EROUM_HTTP_PREPARE': 'true', 'ENABLE_B2B_HTTP_SUBMIT': 'true', 'EROUM_LOGIN_ID': 'mock', 'EROUM_LOGIN_PASSWORD': 'mock'}
        with patch('http_queue.prepare_eroum_group', return_value=value), patch('eroum_order_form.validate_source'), patch('sys.stdout', new=io.StringIO()), patch('sys.stdin') as stdin:
            run('eroum', [group()], env, session_factory=lambda vendor: session, execution_mode='PREPARE')
        stdin.readline.assert_not_called()

    def test_submit_intent_keeps_cart_until_parent_decision_then_cleans_if_not_sent(self):
        session = FakeBofeel()
        def verified(session, draft, *args):
            draft.report['submission_ready'] = True
        with patch('http_queue.verify_bofeel', side_effect=verified):
            value = prepare_bofeel_group(session, group('bofeel'), retain_for_submit=True)
        self.assertEqual(session.deleted, 0)
        self.assertEqual(session.quantity, 1)
        self.assertTrue(value.report['submission_ready'])
        cleanup_bofeel(session, row('bofeel')['mapping'], 1)
        self.assertEqual(session.deleted, 1)
        self.assertEqual(session.quantity, 0)

    def test_submit_protocol_uses_same_retained_cart_and_does_not_delete_after_attempt(self):
        session = FakeBofeel()
        def ready(session, group, **kwargs):
            session.quantity = 1
            session.created_row = session.get_cart().rows[0]
            session.retained_for_submit = True
            value = OrderDraft(list(AMOUNT_FIELDS), {'submission_ready': True})
            value.expected_fields = []
            return value
        def fake_submit(session, draft, **kwargs):
            self.assertEqual(session.quantity, 1)
            self.assertEqual(session.deleted, 0)
            session.submission_attempted = True
            return {'state': 'SUBMITTED', 'orderNumber': '20261111000001'}
        env = {'ENABLE_B2B_HTTP_CART': 'true', 'ENABLE_B2B_HTTP_SUBMIT': 'true', 'B2B_HTTP_SUBMIT_VENDORS': 'bofeel', 'BOFEEL_LOGIN_ID': 'mock', 'BOFEEL_LOGIN_PASSWORD': 'mock'}
        with patch('http_queue.prepare_bofeel_group', side_effect=ready), patch('http_queue.submit_prepared', side_effect=fake_submit), patch('sys.stdout', new=io.StringIO()) as out, patch('sys.stdin', new=io.StringIO('{"submit":true,"sourceKey":"mock-source-1"}\n')):
            run('bofeel', [approved_group()], env, session_factory=lambda vendor: session, execution_mode='SUBMIT')
        self.assertEqual(session.login_count, 1)
        self.assertEqual(session.deleted, 0)
        events = [json.loads(line) for line in out.getvalue().splitlines()]
        self.assertTrue(events[0]['cartVerified'])
        self.assertFalse(events[0]['finalEmpty'])
        self.assertEqual(events[1]['state'], 'SUBMITTED')

    def test_disabled_never_constructs_session(self):
        factory = Mock()
        with patch('sys.stdout', new=io.StringIO()):
            run('eroum', [group()], {}, session_factory=factory)
        factory.assert_not_called()

    def test_submit_protocol_refuses_disabled_wrong_source_nonboolean_and_multiple_orders_then_cleans(self):
        for mode in ('disabled','wrong-source','nonboolean','multiple-orders'):
            session=FakeBofeel()
            def ready(session, group, **kwargs):
                session.quantity=1;session.created_row=session.get_cart().rows[0];session.retained_for_submit=True
                value=OrderDraft(list(AMOUNT_FIELDS),{'submission_ready':True});value.expected_fields=[]
                return value
            env={'ENABLE_B2B_HTTP_CART':'true','B2B_HTTP_SUBMIT_VENDORS':'bofeel','BOFEEL_LOGIN_ID':'mock','BOFEEL_LOGIN_PASSWORD':'mock'}
            if mode!='disabled':env['ENABLE_B2B_HTTP_SUBMIT']='true'
            command={'submit':True,'sourceKey':'mock-source-1'}
            if mode=='wrong-source':command['sourceKey']='other'
            if mode=='nonboolean':command['submit']='true'
            groups=[approved_group()]
            if mode=='multiple-orders':groups.append(approved_group([row('bofeel',line=2)]))
            with self.subTest(mode=mode),patch('http_queue.prepare_bofeel_group',side_effect=ready), \
                    patch('http_queue.submit_prepared') as send,patch('sys.stdout',new=io.StringIO()) as out, \
                    patch('sys.stdin',new=io.StringIO(json.dumps(command)+'\n')):
                run('bofeel',groups,env,session_factory=lambda vendor:session,execution_mode='SUBMIT')
            send.assert_not_called()
            self.assertEqual(session.deleted,0 if mode=='disabled' else 1)
            self.assertEqual(session.quantity,0)
            self.assertEqual(len(out.getvalue().splitlines()),1)

    def test_submit_holds_when_order_form_amount_differs_from_approved_stage_one_amount(self):
        # 1단계에서 사람이 본 결제금액·배송비와 2단계 주문서 금액이 다르거나 승인 금액이 없으면 제출 명령을 받지 않는다.
        env = {'ENABLE_B2B_HTTP_CART': 'true', 'ENABLE_B2B_HTTP_SUBMIT': 'true', 'B2B_HTTP_SUBMIT_VENDORS': 'bofeel', 'BOFEEL_LOGIN_ID': 'mock', 'BOFEEL_LOGIN_PASSWORD': 'mock'}
        cases = {'settle': approved_group(amount={'settlePrice': 51000, 'deliveryCharge': 3000}),
                 'delivery': approved_group(amount={'settlePrice': 53000, 'deliveryCharge': 0}),
                 'missing': group('bofeel'), 'bool': approved_group(amount={'settlePrice': 53000, 'deliveryCharge': True}),
                 'string': approved_group(amount={'settlePrice': '53000', 'deliveryCharge': 3000})}
        for name, target in cases.items():
            session = FakeBofeel()
            def ready(session, group, **kwargs):
                session.quantity = 1; session.created_row = session.get_cart().rows[0]; session.retained_for_submit = True
                value = OrderDraft(list(AMOUNT_FIELDS), {'submission_ready': True}); value.expected_fields = []
                return value
            with self.subTest(name), patch('http_queue.prepare_bofeel_group', side_effect=ready),                     patch('http_queue.submit_prepared') as send, patch('sys.stdout', new=io.StringIO()) as out, patch('sys.stdin') as stdin:
                run('bofeel', [target], env, session_factory=lambda vendor: session, execution_mode='SUBMIT')
            send.assert_not_called(); stdin.readline.assert_not_called()
            self.assertEqual(session.deleted, 1); self.assertEqual(session.quantity, 0)
            event = json.loads(out.getvalue().splitlines()[0])
            self.assertFalse(event['submissionReady'])
            self.assertEqual(event['details'][0]['status'], 'HOLD')
            self.assertIn('승인 금액과 주문서 금액 불일치' if name in ('settle', 'delivery') else '승인된 첫 단계 금액 정보 없음', event['details'][0]['reason'])
            self.assertFalse(any(ch.isdigit() for ch in event['details'][0]['reason'].split(']')[-1]))

    def test_prepare_reports_structured_amounts_for_approval(self):
        session = FakeBofeel()
        def ready(session, group, **kwargs):
            value = OrderDraft(list(AMOUNT_FIELDS), {'submission_ready': True}); value.expected_fields = []
            return value
        env = {'ENABLE_B2B_HTTP_CART': 'true', 'BOFEEL_LOGIN_ID': 'mock', 'BOFEEL_LOGIN_PASSWORD': 'mock'}
        with patch('http_queue.prepare_bofeel_group', side_effect=ready), patch('sys.stdout', new=io.StringIO()) as out:
            run('bofeel', [group('bofeel')], env, session_factory=lambda vendor: session, execution_mode='PREPARE')
        detail = json.loads(out.getvalue().splitlines()[0])['details'][0]
        self.assertEqual((detail['settlePrice'], detail['deliveryCharge']), (53000, 3000))
        self.assertIn('결제금액 53000원, 배송비 3000원.', detail['reason'])

    def test_bofeel_amount_validation_failure_cleans_only_created_row(self):
        session=FakeBofeel()
        with patch('http_queue.verify_bofeel',side_effect=LoginError('모의 검증 실패')):
            draft=prepare_bofeel_group(session,group('bofeel'),retain_for_submit=True)
        self.assertFalse(draft.report['submission_ready'])
        self.assertEqual(session.deleted,1)
        session.get_cart().require_empty()

    def test_catalog_queries_are_once_bounded_and_one_second_apart(self):
        session = QueueSession('eroum')
        session.authenticated = True
        mapping = row()['mapping']
        with patch.object(session, 'read_catalog_response', return_value=json.dumps([product()])) as read, patch('http_queue.time.monotonic', return_value=10), patch('http_queue.time.sleep') as sleep:
            session.catalog_time = 9.5
            session.catalog_object(mapping)
            sleep.assert_called_once_with(0.5)
            with self.assertRaises(LoginError): session.catalog_object(mapping)
            session.read_once.clear()
            session.catalog_count = 30
            with self.assertRaises(LoginError): session.catalog_object(mapping)
            read.assert_called_once()

    def test_bofeel_same_option_in_other_group_reuses_first_lookup(self):
        session = QueueSession('bofeel')
        session.authenticated = True
        session.approved_bofeel_items = [('1000000576', '4677')]
        body = json.dumps({'nextOption': ['1개 ~ 2개'], 'optionSellFl': ['y']}).encode()
        response = Mock(code=200, headers=Mock(get=Mock(return_value=''), get_content_charset=Mock(return_value='utf-8')))
        response.read.return_value = body
        response.__enter__ = Mock(return_value=response); response.__exit__ = Mock(return_value=False)
        session.opener = Mock(open=Mock(return_value=response))
        with patch('http_queue.time.sleep'):
            first = session.bofeel_option('1000000576', ['파스텔블루'], 'n')
            first['nextOption'].append('변조')
            second = session.bofeel_option('1000000576', ['파스텔블루'], 'n')
        self.assertEqual(second['nextOption'], ['1개 ~ 2개'])
        self.assertEqual(session.opener.open.call_count, 1)
        self.assertEqual(session.catalog_count, 1)
        with self.assertRaises(LoginError): session.bofeel_option('1000000576', [], 'n')


if __name__ == '__main__':
    unittest.main()
