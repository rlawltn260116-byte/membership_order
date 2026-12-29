"""이카운트 업체별 상품 연결표(data/ecount-product-map.json) 읽기와 발주서 모델 → 품목코드 해석.

순수 함수다(연결표 파일 읽기 도우미만 파일을 연다). 네트워크 요청이 없고 운영 대기열에 연결돼 있지 않다.
status가 LINKED인 항목만 연결하고 CANDIDATE·NOT_FOUND·표에 없음은 사유와 함께 미해결로 돌려준다.
"""
import json
import os

MAP_PATH = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'data', 'ecount-product-map.json')
LINKED = 'LINKED'


def load_product_map(path=MAP_PATH):
    with open(path, encoding='utf-8') as f:
        return json.load(f)


def _text(value):
    return ' '.join(value.split()) if isinstance(value, str) else ''


def resolve_product(vendor, model, product, product_map):
    """반환: {'status': 'LINKED'|'CANDIDATE'|'NOT_FOUND'|'UNMAPPED'|'AMBIGUOUS', 'entry', 'reason'}.

    발주서 모델이 연결표 모델과 같거나 원본 품목 표기가 연결표 sourceProducts에 있을 때 그 항목을 쓴다.
    둘 이상 맞으면 추측하지 않고 AMBIGUOUS다.
    """
    entries = (product_map.get('vendors') or {}).get(vendor)
    if not isinstance(entries, list):
        return {'status': 'UNMAPPED', 'entry': None, 'reason': '이 업체의 상품 연결표가 없음'}
    model, product = _text(model), _text(product)
    hits = [e for e in entries if (model and _text(e.get('model')) == model)
            or (product and product in [_text(p) for p in e.get('sourceProducts') or []])]
    unique = {id(e): e for e in hits}
    if not unique:
        return {'status': 'UNMAPPED', 'entry': None, 'reason': '상품 연결표에 없는 모델'}
    if len(unique) > 1:
        return {'status': 'AMBIGUOUS', 'entry': None, 'reason': '상품 연결표 항목이 둘 이상 맞음'}
    entry = next(iter(unique.values()))
    status = entry.get('status')
    if status == LINKED and entry.get('prodCd'):
        return {'status': LINKED, 'entry': entry, 'reason': ''}
    if status == 'CANDIDATE':
        return {'status': 'CANDIDATE', 'entry': entry, 'reason': '품목코드 후보만 있음: 사용자 확인 전 보류'}
    return {'status': 'NOT_FOUND', 'entry': entry, 'reason': '이카운트 품목에서 찾지 못함'}


def resolve_rows(vendor, rows, product_map):
    """발주서 행 목록의 모델을 모두 해석한다. 반환: {'all_linked': bool, 'rows': [...]}."""
    results = []
    for row in rows:
        result = resolve_product(vendor, row.get('model'), row.get('product'), product_map)
        results.append({'row_no': row.get('row_no'), 'model': _text(row.get('model')), **result})
    return {'all_linked': bool(results) and all(r['status'] == LINKED for r in results), 'rows': results}
