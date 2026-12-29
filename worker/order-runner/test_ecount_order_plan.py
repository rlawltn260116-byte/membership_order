"""이카운트 3개 업체 주문서 계획의 오프라인 시험. 모든 값은 모의값이다(가짜 번호 포함)."""
import copy
import json
import os
import unittest

import ecount_http as E
import ecount_order_plan as P
from test_ecount_http import SCREEN_DATA

FAKE_CONTACT = '010-0000-0000'


def row(no, qty=1, *, name='모의고객A', phone='모의연락처A', address='모의주소A',
        model='MODEL-1', product='모의품목', note=''):
    return dict(row_no=no, recipient=name, phone=phone, address=address, model=model,
                product=product, quantity=qty, note=note)


def total(rows):
    return sum(r['quantity'] for r in rows)


class SebianTest(unittest.TestCase):
    def plan(self, rows, contact=FAKE_CONTACT):
        return P.plan_ecount_orders(P.SEBIAN, rows, install_contact=contact)

    def test_courier_order_header_fields(self):
        plan = self.plan([row(1, 2, note='모의비고\n둘째 줄')])
        self.assertEqual(plan['status'], 'PLANNED')
        order = plan['orders'][0]
        self.assertEqual(order['header'], {
            'recipient': '모의고객A', 'phone': '모의연락처A', 'address': '모의주소A',
            'delivery_type': '택배', 'memo': '모의비고\n둘째 줄'})
        self.assertNotIn('install_contact', order['header'])
        self.assertEqual(order['lines'][0]['quantity'], 2)
        self.assertEqual(order['lines'][0]['source_rows'], [1])

    def test_install_order_gets_contact_and_empty_note_stays_empty(self):
        plan = self.plan([row(1, 1, product='직배설치 모의품목')])
        header = plan['orders'][0]['header']
        self.assertEqual((header['delivery_type'], header['install_contact'], header['memo']),
                         ('설치', FAKE_CONTACT, ''))

    def test_install_without_or_bad_contact_is_hold(self):
        for contact in (None, '', '12345', '010-12', 'abc'):
            with self.subTest(contact=contact):
                plan = self.plan([row(1, product='직배설치 모의품목')], contact)
                self.assertEqual(plan['status'], 'HOLD')
                self.assertEqual(plan['orders'][0]['status'], 'HOLD')
        # 택배 주문은 번호 없이도 계획된다.
        self.assertEqual(self.plan([row(1)], None)['status'], 'PLANNED')

    def test_mixed_customer_splits_into_courier_and_install_orders(self):
        rows = [row(1, 2, product='모의품목'), row(2, 3, product='직배설치 모의품목')]
        plan = self.plan(rows)
        self.assertEqual([o['header']['delivery_type'] for o in plan['orders']], ['택배', '설치'])
        self.assertEqual(plan['totals']['planned_quantity'], total(rows))
        self.assertNotIn('install_contact', plan['orders'][0]['header'])
        self.assertEqual(plan['orders'][1]['header']['install_contact'], FAKE_CONTACT)

    def test_same_customer_rows_merge_and_notes_preserved_in_order(self):
        rows = [row(1, note='먼저'), row(2, note='먼저'), row(3, note='나중')]
        order = self.plan(rows)['orders'][0]
        self.assertEqual(len(self.plan(rows)['orders']), 1)
        self.assertEqual(order['header']['memo'], '먼저\n나중')
        self.assertEqual([f['code'] for f in order['review_flags']], ['NOTE_DIFFERS'])
        same = self.plan([row(1, note='동일'), row(2, note='동일')])['orders'][0]
        self.assertEqual(same['header']['memo'], '동일')
        self.assertEqual(same['review_flags'], [])

    def test_partial_customer_match_is_not_merged_and_flagged(self):
        rows = [row(1), row(2, name='모의고객B')]  # 연락처·주소만 같음
        plan = self.plan(rows)
        self.assertEqual(len(plan['orders']), 2)
        self.assertEqual([f['code'] for f in plan['review_flags']], ['PARTIAL_CUSTOMER_MATCH'])
        distinct = self.plan([row(1), row(2, name='B', phone='X', address='Y')])
        self.assertEqual(distinct['review_flags'], [])

    def test_postcode_and_limit_fields_are_never_mapped(self):
        self.assertNotIn('postcode', E.SEBIAN_DELIVERY_FIELDS)
        self.assertEqual({'ADD_TXT_01', 'ADD_TXT_02'} & set(E.SEBIAN_DELIVERY_FIELDS.values()), set())


class MyeongseongTest(unittest.TestCase):
    def plan(self, rows):
        return P.plan_ecount_orders(P.MYEONGSEONG, rows)

    def test_all_customers_in_one_sheet_split_into_unit_lines(self):
        rows = [row(1, 3, note='모의요청'), row(2, 1, name='모의고객B', phone='B', address='B2'),
                row(3, 2, model='MODEL-2')]
        plan = self.plan(rows)
        self.assertEqual(plan['status'], 'PLANNED')
        self.assertEqual(len(plan['orders']), 1)
        lines = plan['orders'][0]['lines']
        self.assertEqual([l['quantity'] for l in lines], [1] * 6)
        self.assertEqual(lines[0]['memo'], '모의요청')
        self.assertEqual(lines[3]['recipient'], '모의고객B')
        self.assertTrue(all(l['phone'] and l['address'] for l in lines))
        self.assertEqual(plan['totals']['planned_quantity'], 6)

    def test_large_quantity_without_mark_is_split(self):
        lines = self.plan([row(1, 35)])['orders'][0]['lines']
        self.assertEqual(len(lines), 35)
        self.assertEqual({l['quantity'] for l in lines}, {1})

    def test_truck_request_keeps_single_line_with_total_quantity(self):
        for note in ('*용차출고요청', '*용차발송*', '용차발송 요청건', '화물배송 요청 (배송일자 공유요청)'):
            with self.subTest(note=note):
                plan = self.plan([row(1, 30, note=note)])
                self.assertEqual(plan['status'], 'PLANNED')
                lines = plan['orders'][0]['lines']
                self.assertEqual(len(lines), 1)
                self.assertEqual(lines[0]['quantity'], 30)
                self.assertEqual(lines[0]['memo'], note)

    def test_unclear_truck_notes_are_hold(self):
        for note in ('용차 말고 택배로', '화물배송 아님', '용차발송 취소', '용차 가능한가요?',
                     '용차 주의', '화물'):
            with self.subTest(note=note):
                plan = self.plan([row(1, 3, note=note)])
                self.assertEqual(plan['status'], 'HOLD')
                self.assertEqual(plan['orders'][0]['status'], 'HOLD')
                self.assertEqual(plan['totals']['planned_quantity'], 3)  # 수량은 누락 없이 추적

    def test_truck_row_does_not_change_other_rows(self):
        plan = self.plan([row(1, 30, note='*용차발송*'), row(2, 4)])
        self.assertEqual([l['quantity'] for l in plan['orders'][0]['lines']], [30, 1, 1, 1, 1])

    def test_same_customer_different_products_stay_in_one_sheet(self):
        plan = self.plan([row(1, 2, model='A'), row(2, 1, model='B')])
        self.assertEqual([l['model'] for l in plan['orders'][0]['lines']], ['A', 'A', 'B'])


class AmeTest(unittest.TestCase):
    def memo(self, rows):
        plan = P.plan_ecount_orders(P.AME, rows)
        self.assertEqual(len(plan['orders']), 1)
        return plan['orders'][0]['header']['memo'], plan

    def test_ash201_alone(self):
        self.assertEqual(self.memo([row(1, model='ASH-201')])[0], '낱개')
        self.assertEqual(self.memo([row(1, model='ash-201 ')])[0], '낱개')

    def test_ash201_mixed(self):
        memo, plan = self.memo([row(1, model='ASH-201'), row(2, model='APT-101')])
        self.assertEqual(memo, 'ASH-201은 낱개')
        self.assertEqual(plan['orders'][0]['lines'][0]['quantity'], 1)

    def test_existing_note_is_appended(self):
        self.assertEqual(self.memo([row(1, model='ASH-201', note='문앞 배송')])[0], '낱개 / 문앞 배송')
        self.assertEqual(self.memo([row(1, model='ASH-201'), row(2, model='A', note='문앞')])[0],
                         'ASH-201은 낱개 / 문앞')

    def test_no_ash201_keeps_only_original_note(self):
        self.assertEqual(self.memo([row(1, model='APT-101', note='문앞 배송')])[0], '문앞 배송')
        self.assertEqual(self.memo([row(1, model='APT-101')])[0], '')

    def test_duplicate_natgae_phrase_is_not_repeated(self):
        memo, plan = self.memo([row(1, model='ASH-201', note='낱개로 보내주세요')])
        self.assertEqual(memo, '낱개로 보내주세요')
        self.assertEqual(plan['status'], 'PLANNED')
        memo, _ = self.memo([row(1, model='ASH-201'), row(2, model='A', note='ASH-201은 낱개')])
        self.assertEqual(memo, 'ASH-201은 낱개')

    def test_natgae_without_specifying_item_in_mixed_order_is_prefixed_and_flagged(self):
        memo, plan = self.memo([row(1, model='ASH-201'), row(2, model='A', note='낱개')])
        self.assertEqual(memo, 'ASH-201은 낱개 / 낱개')
        self.assertIn('NATGAE_IN_NOTE_MIXED', [f['code'] for f in plan['orders'][0]['review_flags']])

    def test_negated_natgae_is_flagged_and_not_duplicated(self):
        memo, plan = self.memo([row(1, model='ASH-201', note='낱개 아님')])
        self.assertEqual(memo, '낱개 아님')
        self.assertIn('NATGAE_UNCLEAR', [f['code'] for f in plan['orders'][0]['review_flags']])

    def test_similar_model_is_not_ash201(self):
        for model in ('ASH-2010', 'ASH-2011', 'XASH-201', 'ASH-20'):
            with self.subTest(model=model):
                memo, plan = self.memo([row(1, model=model, product=model)])
                self.assertEqual(memo, '')
                self.assertEqual(plan['status'], 'PLANNED')

    def test_ash201_parts_are_hold(self):
        for model, product in (('ASH-201', 'ASH-201 부품'), ('ASH-201 부품', '모의'), ('A', 'ASH-201 부품')):
            with self.subTest(model=model, product=product):
                plan = P.plan_ecount_orders(P.AME, [row(1, model=model, product=product)])
                self.assertEqual(plan['status'], 'HOLD')

    def test_ash201_embedded_in_other_model_name_is_hold(self):
        plan = P.plan_ecount_orders(P.AME, [row(1, model='ASH-201 블랙', product='모의')])
        self.assertEqual(plan['status'], 'HOLD')

    def test_one_order_per_customer_and_differing_notes(self):
        rows = [row(1, note='가'), row(2, note='나'), row(3, name='모의고객B', phone='B', address='B2')]
        plan = P.plan_ecount_orders(P.AME, rows)
        self.assertEqual(len(plan['orders']), 2)
        first = plan['orders'][0]
        self.assertEqual(first['header']['memo'], '가 / 나')
        self.assertIn('NOTE_DIFFERS', [f['code'] for f in first['review_flags']])


class CommonTest(unittest.TestCase):
    def test_invalid_quantity_is_hold_and_unplaced(self):
        for qty in (0, -1, 1.5, '1.5', 'abc', None, True, float('nan'), ''):
            for vendor in P.VENDORS:
                with self.subTest(vendor=vendor, qty=qty):
                    plan = P.plan_ecount_orders(vendor, [row(1, qty), row(2, 2)],
                                                install_contact=FAKE_CONTACT)
                    self.assertEqual(plan['status'], 'HOLD')
                    self.assertEqual(plan['unplaced_rows'], [1])

    def test_integral_float_and_string_quantities_are_accepted(self):
        self.assertEqual([P.parse_quantity(v) for v in (2, 2.0, '2', ' 3 ')], [2, 2, 2, 3])

    def test_quantity_text_rules_match_the_screen_version(self):
        # 화면(JavaScript) 판과 같은 규칙: 숫자와 소수점만, 지수·밑줄·전각 숫자·불리언은 받지 않는다.
        for bad in ('1e1', '1_0', '٣', '１２', '1.5', '', '-1', '0', '0.0', True, False, None, [2], {}):
            with self.subTest(bad=bad):
                self.assertIsNone(P.parse_quantity(bad))
        self.assertEqual([P.parse_quantity(v) for v in ('00012', '0012.00', 5.0)], [12, 12, 5])

    def test_quantity_above_the_limit_is_hold_without_exploding_into_lines(self):
        plan = P.plan_ecount_orders(P.MYEONGSEONG, [row(1, P.MAX_ROW_QUANTITY), row(2, P.MAX_ROW_QUANTITY + 1)])
        self.assertEqual(plan['status'], 'HOLD')
        self.assertEqual(plan['unplaced_rows'], [2])
        self.assertIn(P.QUANTITY_LIMIT_REASON, plan['row_issues'][0]['reasons'])
        self.assertEqual(len(plan['orders'][0]['lines']), P.MAX_ROW_QUANTITY)
        huge = P.plan_ecount_orders(P.MYEONGSEONG, [row(1, '99999999999999999999')])
        self.assertEqual(huge['orders'], [])
        self.assertEqual(huge['status'], 'HOLD')

    def test_missing_required_values_are_hold(self):
        for field in ('recipient', 'phone', 'address'):
            for blank in ('', '  ', None):
                for vendor in P.VENDORS:
                    with self.subTest(vendor=vendor, field=field, blank=blank):
                        bad = row(1)
                        bad[field] = blank
                        plan = P.plan_ecount_orders(vendor, [bad])
                        self.assertEqual(plan['status'], 'HOLD')
                        self.assertEqual(plan['unplaced_rows'], [1])
        for vendor in P.VENDORS:
            plan = P.plan_ecount_orders(vendor, [row(1, model='', product='')])
            self.assertEqual(plan['status'], 'HOLD')

    def test_empty_rows_unknown_vendor_and_duplicate_row_numbers_are_hold(self):
        self.assertEqual(P.plan_ecount_orders(P.AME, [])['status'], 'HOLD')
        self.assertEqual(P.plan_ecount_orders('다른업체', [row(1)])['status'], 'HOLD')
        plan = P.plan_ecount_orders(P.MYEONGSEONG, [row(1, 2), row(1, 3)])
        self.assertEqual(plan['status'], 'HOLD')

    def test_total_quantity_is_invariant(self):
        rows = [row(1, 3, product='직배설치 모의'), row(2, 4), row(3, 2, name='B', phone='B', address='B')]
        for vendor in P.VENDORS:
            plan = P.plan_ecount_orders(vendor, rows, install_contact=FAKE_CONTACT)
            self.assertEqual(plan['totals']['planned_quantity'], 9, vendor)
            self.assertEqual(plan['totals']['source_quantity'], 9, vendor)
            by_row = {}
            for order in plan['orders']:
                for line in order['lines']:
                    by_row[line['source_rows'][0]] = by_row.get(line['source_rows'][0], 0) + line['quantity']
            self.assertEqual(by_row, {1: 3, 2: 4, 3: 2}, vendor)

    def test_quantity_mismatch_is_detected(self):
        rows, _, _ = P._normalize_rows([row(1, 3)])
        order = P.plan_ecount_orders(P.AME, [row(1, 3)])['orders'][0]
        order['lines'][0]['quantity'] = 2  # 누락
        self.assertTrue(P._quantity_check(rows, [order]))
        order['lines'][0]['quantity'] = 3
        self.assertEqual(P._quantity_check(rows, [order]), [])
        order['lines'].append(copy.deepcopy(order['lines'][0]))  # 중복
        self.assertTrue(P._quantity_check(rows, [order]))

    def test_input_is_not_mutated_and_plan_is_not_submittable(self):
        rows = [row(1, 2, note='비고')]
        before = copy.deepcopy(rows)
        plan = P.plan_ecount_orders(P.AME, rows)
        self.assertEqual(rows, before)
        self.assertFalse(plan['submission_ready'])

    def test_contact_comes_only_from_environment_helper(self):
        self.assertEqual(P.install_contact_from_env({}), '')
        self.assertEqual(P.install_contact_from_env({P.INSTALL_CONTACT_ENV: f' {FAKE_CONTACT} '}), FAKE_CONTACT)
        self.assertTrue(P.valid_install_contact(FAKE_CONTACT))
        self.assertFalse(P.valid_install_contact('02-000-0000'))


class DraftTest(unittest.TestCase):
    PRODUCTS = {'MODEL-1': {'PROD_CD': 'P1', 'PROD_DES': '모의'}, 'MODEL-2': {'PROD_CD': 'P2'},
                'ASH-201': {'PROD_CD': 'P3'}}
    DATES = dict(order_date='20261229', due_date='20261230')

    def draft(self, vendor, rows):
        plan = P.plan_ecount_orders(vendor, rows, install_contact=FAKE_CONTACT)
        return plan, [P.draft_from_order(SCREEN_DATA, o, self.PRODUCTS, **self.DATES)
                      for o in plan['orders']]

    def test_sebian_install_draft_has_all_header_fields_and_stays_unsubmittable(self):
        _, drafts = self.draft(P.SEBIAN, [row(1, 2, product='직배설치 모의', note='모의비고')])
        draft = drafts[0]
        self.assertFalse(draft['submission_ready'])
        self.assertFalse(draft['save_field_mapping_verified'])
        projection = E.draft_save_projection(draft)
        master = projection['Master']
        self.assertEqual((master['P_DES1'], master['P_DES3'], master['P_DES4'], master['P_DES5'],
                          master['P_DES6']), ('설치', '모의고객A', '모의연락처A', '모의주소A', '모의비고'))
        text = {k: v for e in projection['AddDto']['AddTxt'] for k, v in e.items() if k.startswith('ADD_TXT')}
        self.assertEqual(text, {'ADD_TXT_03': FAKE_CONTACT})
        self.assertFalse(projection['complete'])

    def test_sebian_courier_draft_has_no_contact_and_bad_pairs_are_rejected(self):
        _, drafts = self.draft(P.SEBIAN, [row(1)])
        projection = E.draft_save_projection(drafts[0])
        self.assertEqual(projection['Master']['P_DES1'], '택배')
        self.assertEqual(projection['AddDto']['AddTxt'], [])
        args = dict(order_date='20261229', due_date='20261230', recipient='a', phone='b', address='c',
                    delivery_fields=E.SEBIAN_DELIVERY_FIELDS)
        for extra in ({'delivery_type': '택배', 'install_contact': FAKE_CONTACT},
                      {'delivery_type': '설치'}, {'delivery_type': '기타'},
                      {'postcode': '00000'}, {'delivery_type': 3}):
            with self.subTest(extra=extra), self.assertRaises(E.EcountError):
                E.create_order_draft(SCREEN_DATA, {'PROD_CD': 'P'}, 1, extra_fields=extra, **args)

    def test_ame_draft_uses_its_own_mapping(self):
        plan, drafts = self.draft(P.AME, [row(1, model='ASH-201', note='문앞')])
        self.assertEqual(plan['orders'][0]['lines'][0]['model'], 'ASH-201')
        self.assertIsNotNone(drafts)

    def test_ame_mapping_differs_from_sebian(self):
        self.assertNotEqual(E.AME_DELIVERY_FIELDS, E.SEBIAN_DELIVERY_FIELDS)
        plan = P.plan_ecount_orders(P.AME, [row(1, note='문앞')])
        draft = P.draft_from_order(SCREEN_DATA, plan['orders'][0], self.PRODUCTS, **self.DATES)
        master = E.draft_save_projection(draft)['Master']
        self.assertEqual((master['P_DES2'], master['P_DES3'], master['P_DES6'], master['P_DES1']),
                         ('모의고객A', '모의연락처A', '모의주소A', '문앞'))

    def test_myeongseong_multi_line_draft_has_per_line_delivery(self):
        rows = [row(1, 2, note='가'), row(2, 1, name='모의고객B', phone='B', address='B2', note='나')]
        _, drafts = self.draft(P.MYEONGSEONG, rows)
        projection = E.draft_save_projection(drafts[0])
        self.assertEqual(len(projection['Details']), 3)
        self.assertEqual([d['REMARKS'] for d in projection['Details']], ['모의고객A', '모의고객A', '모의고객B'])
        self.assertEqual([d['Key']['SER_NO'] for d in projection['Details']], ['1', '2', '3'])
        self.assertEqual([e['ADD_TXT_01'] for e in projection['AddDto']['AddTxt']], ['가', '가', '나'])

    def test_hold_order_cannot_become_draft(self):
        plan = P.plan_ecount_orders(P.MYEONGSEONG, [row(1, 2, note='용차 말고')])
        with self.assertRaises(E.EcountError):
            P.draft_from_order(SCREEN_DATA, plan['orders'][0], self.PRODUCTS, **self.DATES)

    def test_missing_product_lookup_and_bad_lines_are_rejected(self):
        plan = P.plan_ecount_orders(P.AME, [row(1, model='UNKNOWN')])
        with self.assertRaises(E.EcountError):
            P.draft_from_order(SCREEN_DATA, plan['orders'][0], self.PRODUCTS, **self.DATES)
        for lines in ([], None, [{'product': {'PROD_CD': 'P'}, 'quantity': 0}], ['x']):
            with self.subTest(lines=lines), self.assertRaises(E.EcountError):
                E.create_order_draft(SCREEN_DATA, None, None, lines=lines, order_date='20261229',
                    due_date='20261230', recipient='a', phone='b', address='c',
                    delivery_fields=E.AME_DELIVERY_FIELDS)


class ReviewRegressionTest(unittest.TestCase):
    """지휘자 검토에서 재현한 문제의 재발 방지 시험."""
    def test_ash201_spellings_get_phrase(self):
        for model, product in (('', '안전손잡이 ASH-201'), ('안전손잡이 ASH-201', '안전손잡이(10개/년)'),
                               ('ASH201', '안전손잡이 ASH201'), ('', '안전손잡이 ASH 201')):
            with self.subTest(model=model, product=product):
                order = P.plan_ecount_orders(P.AME, [row(1, model=model, product=product)])['orders'][0]
                self.assertEqual((order['status'], order['header']['memo']), ('PLANNED', '낱개'))

    def test_similar_models_and_parts(self):
        for name in ('ASH-2010', 'ASH-201-1', 'ASH-211'):
            order = P.plan_ecount_orders(P.AME, [row(1, model='', product=f'안전손잡이 {name}')])['orders'][0]
            self.assertEqual((order['status'], order['header']['memo']), ('PLANNED', ''))
        order = P.plan_ecount_orders(P.AME, [row(1, model='', product='안전손잡이 ASH201 부품')])['orders'][0]
        self.assertEqual(order['status'], 'HOLD')

    def test_install_mark_in_model_or_spaced(self):
        for model, product in (('안전손잡이 CV-100(직배설치)', '안전손잡이(10개/년)'),
                               ('CV-100', '안전손잡이 CV-100(직배 설치)')):
            with self.subTest(model=model):
                order = P.plan_ecount_orders(P.SEBIAN, [row(1, model=model, product=product)],
                                             install_contact=FAKE_CONTACT)['orders'][0]
                self.assertEqual(order['header']['delivery_type'], '설치')

    def test_dropped_row_holds_the_order_it_belongs_to(self):
        other = dict(name='모의고객B', phone='모의연락처B', address='모의주소B')
        order = P.plan_ecount_orders(P.MYEONGSEONG, [row(1), row(2, 0, **other)])['orders'][0]
        self.assertEqual(order['status'], 'HOLD')
        for vendor in (P.SEBIAN, P.AME):
            with self.subTest(vendor=vendor):
                plan = P.plan_ecount_orders(vendor, [row(1), row(2, name=''), row(3, **other)])
                self.assertEqual([o['status'] for o in plan['orders']], ['HOLD', 'PLANNED'])
                unknown = P.plan_ecount_orders(vendor, [row(1), row(2, name='', phone='', address='')])
                self.assertEqual(unknown['orders'][0]['status'], 'HOLD')


class UnspecifiedProductTest(unittest.TestCase):
    """'품목 미지정'은 상품이 아니므로 세 업체 모두 불완전 행으로 보류한다."""

    def test_unspecified_product_is_hold_for_every_vendor(self):
        for vendor in P.VENDORS:
            for model, product in (('품목 미지정', '품목 미지정'), ('', '품목미지정'), ('품목  미지정', '모의품목')):
                with self.subTest(vendor=vendor, model=model, product=product):
                    plan = P.plan_ecount_orders(vendor, [row(1, model=model, product=product)],
                                                install_contact=FAKE_CONTACT)
                    self.assertEqual(plan['status'], 'HOLD')
                    self.assertEqual(plan['orders'], [])
                    self.assertEqual(plan['unplaced_rows'], [1])
                    self.assertIn(P.UNSPECIFIED_PRODUCT_REASON, plan['row_issues'][0]['reasons'])

    def test_sebian_install_request_note_adds_reason_and_is_not_courier(self):
        plan = P.plan_ecount_orders(P.SEBIAN, [row(1, model='품목 미지정', product='품목 미지정',
                                                   note='현장 상황에 맞춰 설치 요청')], install_contact=FAKE_CONTACT)
        reasons = plan['row_issues'][0]['reasons']
        self.assertEqual(reasons, [P.UNSPECIFIED_PRODUCT_REASON, P.UNSPECIFIED_INSTALL_REASON])
        self.assertFalse([o for o in plan['orders'] if o['header'].get('delivery_type') == '택배'])

    def test_same_customer_other_order_is_held_with_it(self):
        other = dict(name='모의고객B', phone='모의연락처B', address='모의주소B')
        for vendor in (P.SEBIAN, P.AME):
            with self.subTest(vendor=vendor):
                plan = P.plan_ecount_orders(vendor, [row(1, model='품목 미지정', product='품목 미지정'), row(2),
                                                     row(3, **other)], install_contact=FAKE_CONTACT)
                self.assertEqual([o['status'] for o in plan['orders']], ['HOLD', 'PLANNED'])
                self.assertEqual(plan['orders'][0]['source_rows'], [2])
        plan = P.plan_ecount_orders(P.MYEONGSEONG, [row(1, model='품목 미지정'), row(2, **other)])
        self.assertEqual(plan['orders'][0]['status'], 'HOLD')

    def test_similar_text_is_not_unspecified(self):
        for product in ('미지정 색상 모의품목', '품목 지정 모의품목'):
            plan = P.plan_ecount_orders(P.AME, [row(1, product=product)])
            self.assertEqual(plan['status'], 'PLANNED', product)


class HistoricalCountsTest(unittest.TestCase):
    """과거 행으로 건수만 집계한다. 개인정보는 출력하지 않는다. 파일이 없으면 건너뛴다."""
    PATH = os.path.join(os.path.dirname(__file__), '..', '..', '.local-analysis', 'direct', 'records.json')

    @unittest.skipUnless(os.path.exists(PATH), '로컬 과거 기록 없음')
    def test_counts_only(self):
        with open(self.PATH, encoding='utf-8') as f:
            records = json.load(f)
        summary = {}
        for vendor in P.VENDORS:
            src = [r for r in records if r.get('vendor') == vendor]
            rows = [dict(row_no=i, recipient=r.get('recipient'), phone=r.get('phone'),
                         address=r.get('address'), model=r.get('model'), product=r.get('product'),
                         quantity=r.get('quantity'), note=r.get('note'))
                    for i, r in enumerate(src)]
            plan = P.plan_ecount_orders(vendor, rows, install_contact=FAKE_CONTACT)
            planned_rows = {i for o in plan['orders'] for i in o['source_rows']}
            # 불변식: 계획에 들어간 행의 수량은 줄 합계와 같고 누락·중복이 없다.
            self.assertFalse([h for h in plan['hold_reasons'] if '계획 수량' in h or '합계 수량' in h])
            self.assertEqual(plan['totals']['planned_quantity'], plan['totals']['source_quantity'])
            self.assertEqual(len(planned_rows) + len(plan['unplaced_rows']), len(rows))
            summary[vendor] = (len(rows), len(plan['orders']), sum(o['status'] == 'HOLD' for o in plan['orders']),
                               len(plan['unplaced_rows']), len(plan['review_flags']))
        print('\n과거 행 집계(업체: 행, 주문서, HOLD 주문서, 미배치 행, 검토 표시):', summary)


if __name__ == '__main__':
    unittest.main()
