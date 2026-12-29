"""주문 상세의 의미가 확인된 표만 읽는다. 알 수 없는 구조는 UNKNOWN이다.

개인정보가 포함되는 원문·상품·번호는 메모리에서만 대조한다.
"""
import re
import urllib.parse
from http_cart import Document


def detail_snapshot(source):
    doc = Document(source)
    pairs = {}
    for row in doc.root.all('tr'):
        cells = [n for n in row.children if getattr(n, 'tag', '') in ('th', 'td')]
        if len(cells) == 2 and cells[0].tag == 'th':
            label = cells[0].text().replace(' ', '').rstrip(':：')
            if label in ('주문번호', '결제방법', '결제수단'):
                if label in pairs:
                    return None
                pairs[label] = cells[1].text()
    number = pairs.get('주문번호', '')
    payments = [pairs[k] for k in ('결제방법', '결제수단') if k in pairs]
    if not re.fullmatch(r'\d{16}', number) or len(payments) != 1:
        return None
    items = []
    for table in doc.root.all('table'):
        rows = list(table.all('tr'))
        if not rows:
            continue
        headers = [n.text().replace(' ', '') for n in rows[0].all('th')]
        if not {'상품명', '옵션', '수량'} <= set(headers) or len(headers) != len(set(headers)):
            continue
        for row in rows[1:]:
            cells = [n for n in row.children if getattr(n, 'tag', '') == 'td']
            if len(cells) != len(headers):
                return None
            product, option, qty = [cells[headers.index(key)] for key in ('상품명', '옵션', '수량')]
            links = list(product.all('a'))
            ids = []
            for link in links:
                url = urllib.parse.urlsplit(urllib.parse.urljoin('https://eroumcare.com/shop/', link.attrs.get('href', '')))
                if url.scheme == 'https' and url.netloc == 'eroumcare.com' and url.path == '/shop/item.php':
                    ids += urllib.parse.parse_qs(url.query).get('it_id', [])
            if len(ids) != 1 or not re.fullmatch(r'[1-9]\d*', qty.text()):
                return None
            items.append((ids[0], option.text(), int(qty.text())))
    return {'number': number, 'payment': payments[0], 'items': items} if items else None


def matches_detail(source, number, fields):
    from http_cart import one
    result = detail_snapshot(source)
    expected = [(one(fields, 'it_id[]'), one(fields, 'io_id[]').replace('\x1e', ' > '), int(one(fields, 'ct_qty[]')))]
    return bool(result and result['number'] == number and result['payment'] == one(fields, 'od_settle_case') and result['items'] == expected)


def safe_structure(source):
    """고정 의미의 위치·존재만 반환한다. 주문번호·상품·수취인 값 없음."""
    result = detail_snapshot(source)
    doc = Document(source)
    labels = ('주문번호', '결제방법', '결제수단', '상품명', '옵션', '수량')
    return {'state': 'CONFIRMED' if result else 'UNKNOWN',
            'monthlySettlement': bool(result and result['payment'] == '월 마감 정산'),
            'positions': [{'tag': n.tag, 'label': n.text().replace(' ', '')} for n in doc.root.all('th')
                          if n.text().replace(' ', '') in labels]}
