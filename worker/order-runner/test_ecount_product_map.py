"""이카운트 상품 연결표 해석 시험. 시험용 연결표는 지어낸 값이며, 저장소 연결표는 형식만 검사한다."""
import json
import re
import unittest

import ecount_order_plan as P
import ecount_product_map as M

FAKE_MAP = {'vendors': {
    P.MYEONGSEONG: [
        {'model': 'MOCK-0001', 'sourceProducts': ['모의분류 MOCK-0001'], 'status': 'LINKED', 'prodCd': 'mock-0001',
         'prodDes': '모의분류 mock-0001'},
        {'model': 'MOCK-0002', 'sourceProducts': ['모의분류 MOCK-0002'], 'status': 'CANDIDATE', 'prodCd': 'mock0002',
         'prodDes': '모의분류(mock-0002)'},
        {'model': 'MOCK-0003', 'sourceProducts': ['모의분류 MOCK-0003'], 'status': 'NOT_FOUND', 'prodCd': '', 'prodDes': ''},
        {'model': 'MOCK-0004', 'sourceProducts': ['모의분류 MOCK-0001'], 'status': 'LINKED', 'prodCd': 'mock-0004',
         'prodDes': '모의분류 mock-0004'},
        {'model': 'MOCK-0005', 'sourceProducts': [], 'status': 'LINKED', 'prodCd': '', 'prodDes': ''},
    ],
    P.SEBIAN: [],
}}


class ResolveTest(unittest.TestCase):
    def resolve(self, model, product='', vendor=P.MYEONGSEONG):
        return M.resolve_product(vendor, model, product, FAKE_MAP)

    def test_linked_model_resolves(self):
        result = self.resolve('MOCK-0001')
        self.assertEqual((result['status'], result['entry']['prodCd']), ('LINKED', 'mock-0001'))
        self.assertEqual(self.resolve(' MOCK-0001 ')['status'], 'LINKED')

    def test_candidate_not_found_and_unmapped_are_not_linked(self):
        self.assertEqual(self.resolve('MOCK-0002')['status'], 'CANDIDATE')
        self.assertEqual(self.resolve('MOCK-0003')['status'], 'NOT_FOUND')
        self.assertEqual(self.resolve('MOCK-9999')['status'], 'UNMAPPED')
        self.assertEqual(self.resolve('mock-0001')['status'], 'UNMAPPED')  # 발주서 표기는 정확히 같아야 한다.
        self.assertEqual(self.resolve('MOCK-000')['status'], 'UNMAPPED')   # 부분 일치는 연결하지 않는다.
        self.assertEqual(self.resolve('MOCK-0005')['status'], 'NOT_FOUND')  # 품목코드 없는 LINKED는 쓰지 않는다.
        self.assertEqual(self.resolve('MOCK-0001', vendor=P.SEBIAN)['status'], 'UNMAPPED')
        self.assertEqual(self.resolve('MOCK-0001', vendor=P.AME)['status'], 'UNMAPPED')

    def test_conflicting_entries_are_ambiguous(self):
        self.assertEqual(self.resolve('MOCK-0004', '모의분류 MOCK-0001')['status'], 'AMBIGUOUS')
        self.assertEqual(self.resolve('', '모의분류 MOCK-0001')['status'], 'AMBIGUOUS')

    def test_rows_all_linked_only_when_every_row_links(self):
        rows = [{'row_no': 1, 'model': 'MOCK-0001'}, {'row_no': 2, 'model': 'MOCK-0002'}]
        self.assertFalse(M.resolve_rows(P.MYEONGSEONG, rows, FAKE_MAP)['all_linked'])
        self.assertTrue(M.resolve_rows(P.MYEONGSEONG, rows[:1], FAKE_MAP)['all_linked'])
        self.assertFalse(M.resolve_rows(P.MYEONGSEONG, [], FAKE_MAP)['all_linked'])


class RepositoryMapTest(unittest.TestCase):
    """저장소 연결표에는 공개 가능한 칸만 있다."""
    ALLOWED = {'model', 'sourceProducts', 'status', 'prodCd', 'prodDes', 'checkedAt', 'checkMethod', 'matchedBy', 'question'}

    def test_shape_and_no_price_or_customer_fields(self):
        data = M.load_product_map()
        for vendor, entries in data['vendors'].items():
            self.assertIn(vendor, P.VENDORS)
            for entry in entries:
                self.assertLessEqual(set(entry), self.ALLOWED, entry['model'])
                self.assertIn(entry['status'], ('LINKED', 'CANDIDATE', 'NOT_FOUND'))
                self.assertRegex(entry['checkedAt'], r'^\d{4}-\d{2}-\d{2}$')
                if entry['status'] == 'LINKED':
                    self.assertTrue(entry['prodCd'] and entry['matchedBy'])
                else:
                    self.assertTrue(entry['question'])
        text = json.dumps(data, ensure_ascii=False)
        self.assertNotRegex(text, r'PRICE|VAT|CUST|01[016789]-?\d{3,4}-?\d{4}|https?://')

    def test_myeongseong_models_from_order_sheets(self):
        data = M.load_product_map()
        status = {e['model']: e['status'] for e in data['vendors'][P.MYEONGSEONG]}
        self.assertEqual(status['MSP-0002'], 'LINKED')
        for n in range(2, 8):
            self.assertEqual(status[f'DGP-000{n}'], 'LINKED')  # 표기 차이: 2026-12-29 사용자가 같은 상품으로 확인.
        self.assertEqual(status['MSH-505'], 'NOT_FOUND')


if __name__ == '__main__':
    unittest.main()
