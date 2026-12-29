"""이카운트 3개 업체(세비앙·명성실버케어·에이엠이)의 발주서 행 → 주문서 계획.

순수 함수만 있다. 네트워크·파일·환경 접근이 없고(설치 담당자 연락처 읽기 도우미만 환경변수를
읽는다) 운영 대기열·화면에 연결돼 있지 않다. 규칙의 근거는 사용자 확정 지시(2026-12-28~29)이며
docs/ecount-ordering.md "확정 업체별 규칙" 절에 있다. 규칙에 없는 애매한 경우는 추측하지 않고 HOLD다.

입력 행(dict): row_no(원본 행 번호, 중복 불가), recipient, phone, address, model(모델·품번),
product(품목명), quantity, note(발주서 비고). 수취인은 이카운트 전용 해석(ecount-destination.mjs)이
이미 확정한 값을 받는다. 여기서는 앞뒤 공백 제거와 연속 공백 정리만 한다.
"""
from decimal import Decimal, InvalidOperation
import os
import re

import ecount_http as E

SEBIAN, MYEONGSEONG, AME = '세비앙', '명성실버케어', '에이엠이'
VENDORS = (SEBIAN, MYEONGSEONG, AME)
INSTALL_CONTACT_ENV = 'ECOUNT_SEBIAN_INSTALL_CONTACT'
_INSTALL_MARK = re.compile(r'직배\s*설치')
# 'ASH201', 'ASH 201'처럼 하이픈이 빠진 표기도 같은 모델이다. ASH-2010, ASH-201-1은 다른 모델이다.
_ASH201_TOKEN = re.compile(r'(?<![A-Za-z0-9-])ASH[-\s]?201(?![A-Za-z0-9-])', re.I)
_ASH201_NAME = re.compile(r'(안전손잡이\s*)?ASH[-\s]?201', re.I)
_MOBILE = re.compile(r'01[016789]-?\d{3,4}-?\d{4}')
# 용차·화물 발송 "요청"의 근거 표기: 용차/화물 + 출고·발송·배송.
_TRUCK_WORD = re.compile(r'용차|화물')
_TRUCK_REQUEST = re.compile(r'(용차|화물)\s*(출고|발송|배송)')
# 부정·취소·질문 표지가 있으면 요청인지 불분명하다고 본다.
_UNCLEAR_MARKS = ('아님', '아니', '말고', '취소', '없', '불가', '금지', '불필요', '제외', '않',
                  '하지마', '마세요', '문의', '가능한지', '가능여부', '가능할', '?', '？')
_NEGATIVE_MARKS = ('아님', '아니', '말고', '취소', '없', '불가', '금지', '불필요', '제외', '않',
                   '하지마', '마세요', '?', '？')
_REQUIRED = (('recipient', '수취인'), ('phone', '연락처'), ('address', '주소'))
# 발주서의 '품목 미지정'은 상품이 아니다. 업체와 상관없이 불완전 행으로 보고 보류한다(2026-12-29).
UNSPECIFIED_PRODUCT_REASON = '품목 미지정: 상품이 정해지지 않아 처리 방법 확인 전 보류'
UNSPECIFIED_INSTALL_REASON = '비고에 설치 요청이 있음: 품목·설치 처리 방법 확인 필요'


def is_unspecified_product(row):
    return any('품목미지정' in re.sub(r'\s+', '', row[key]) for key in ('model', 'product'))


def _text(value):
    return ' '.join(value.split()) if isinstance(value, str) else ''


# 수량 한 칸의 상한. 수량 N은 줄 N개가 되므로(명성실버케어) 오타 하나가 줄 수백만 개를 만들지 않게 막는다.
MAX_ROW_QUANTITY = 1000
QUANTITY_LIMIT_REASON = f'수량이 상한({MAX_ROW_QUANTITY})을 넘음: 확인 필요'
# 숫자(0-9)와 소수점만 받는다. 지수 표기·밑줄·전각/아랍 숫자는 Decimal이 받아도 받지 않는다(화면 JS와 같은 규칙).
_QUANTITY_TEXT = re.compile(r'[0-9]+(?:\.[0-9]+)?')


def parse_quantity(value):
    """양의 정수만 받는다. 2, 2.0, '2'는 2. 그 밖(0·음수·소수·문자·불리언·지수 표기)은 None."""
    if isinstance(value, bool) or value is None:
        return None
    text = str(value).strip()
    if not _QUANTITY_TEXT.fullmatch(text):
        return None
    try:
        number = Decimal(text)
    except (InvalidOperation, ValueError):
        return None
    if not number.is_finite() or number <= 0 or number != number.to_integral_value():
        return None
    return int(number)


def valid_install_contact(value):
    return isinstance(value, str) and bool(_MOBILE.fullmatch(value.strip()))


def install_contact_from_env(environ=None):
    """설치 담당자 번호는 환경변수로만 받는다. 값은 저장소에 쓰지 않는다."""
    return (environ if environ is not None else os.environ).get(INSTALL_CONTACT_ENV, '').strip()


def is_ash201(row):
    """모델(없으면 품목명)이 'ASH-201' 또는 '안전손잡이 ASH-201'과 정확히 같을 때만 참이다."""
    return bool(_ASH201_NAME.fullmatch(row['model'] or row['product']))


def is_install(row):
    """발주서 품목명과 상품 연결표 모델명 중 어디에 적혀도 직배설치 품목으로 본다."""
    return bool(_INSTALL_MARK.search(f"{row['model']} {row['product']}"))


def _normalize_rows(rows):
    """행을 정리하고 행 단위 문제를 모은다. 반환: (정상 행 목록, 문제 dict, 빠진 행 목록)."""
    clean, issues, seen, dropped = [], {}, set(), []

    def issue(row_no, reason, placed):
        entry = issues.setdefault(row_no, {'row_no': row_no, 'reasons': [], 'placed': placed})
        entry['reasons'].append(reason)
        entry['placed'] = entry['placed'] and placed

    for index, raw in enumerate(rows):
        raw = raw if isinstance(raw, dict) else {}
        row_no = raw.get('row_no', f'#{index + 1}')
        if row_no in seen or row_no in (None, ''):
            issue(f'{row_no}(중복·누락 #{index + 1})', '원본 행 번호 중복 또는 없음', False)
            dropped.append({'row_no': row_no, **{k: _text(raw.get(k)) for k, _ in _REQUIRED}})
            continue
        seen.add(row_no)
        row = {'row_no': row_no, 'recipient': _text(raw.get('recipient')),
               'phone': _text(raw.get('phone')), 'address': _text(raw.get('address')),
               'model': _text(raw.get('model')), 'product': _text(raw.get('product')),
               'note': raw['note'].strip() if isinstance(raw.get('note'), str) else '',
               'quantity_raw': raw.get('quantity'), 'holds': []}
        missing = [label for key, label in _REQUIRED if not row[key]]
        if not row['model'] and not row['product']:
            missing.append('품목')
        if missing:
            issue(row_no, '필수 값 없음: ' + ', '.join(missing), False)
        qty = parse_quantity(raw.get('quantity'))
        if qty is None:
            issue(row_no, '수량이 양의 정수가 아님', False)
        elif qty > MAX_ROW_QUANTITY:
            issue(row_no, QUANTITY_LIMIT_REASON, False)
            qty = None
        row['quantity'] = qty
        unspecified = is_unspecified_product(row)
        if unspecified:
            issue(row_no, UNSPECIFIED_PRODUCT_REASON, False)
            if '설치' in row['note']:
                issue(row_no, UNSPECIFIED_INSTALL_REASON, False)
        if missing or qty is None or unspecified:
            dropped.append(row)
            continue
        clean.append(row)
    return clean, issues, dropped


def _customer_key(row):
    return (row['recipient'], row['phone'], row['address'])


def _partial_match_flags(rows):
    """수취인·연락처·주소 중 일부만 같은 서로 다른 고객 쌍을 찾는다. 합치지 않고 검토 표시만 한다."""
    customers = {}
    for row in rows:
        customers.setdefault(_customer_key(row), []).append(row['row_no'])
    keys, flags = list(customers), []
    for i, a in enumerate(keys):
        for b in keys[i + 1:]:
            if any(x == y for x, y in zip(a, b)):
                flags.append({'code': 'PARTIAL_CUSTOMER_MATCH',
                              'message': '수취인·연락처·주소 중 일부만 같은 고객이라 합치지 않음. 같은 고객인지 확인',
                              'rows': customers[a] + customers[b]})
    return flags


def _merge_notes(rows):
    """비고 원문을 순서대로 보존하고 같은 문구는 한 번만 둔다. 반환: (비고 목록, 검토 필요 여부)."""
    notes = []
    for row in rows:
        if row['note'] and row['note'] not in notes:
            notes.append(row['note'])
    return notes, len(notes) > 1


def _check_ash201(row):
    """ASH-201 판별은 정확한 모델 일치다. 부품이거나 모델이 ASH-201을 포함만 하면 HOLD."""
    text = f"{row['model']} {row['product']}"
    exact = is_ash201(row)
    mentioned = bool(_ASH201_TOKEN.search(text))
    if (exact or mentioned) and '부품' in text:
        row['holds'].append('ASH-201 부품은 규칙이 정해지지 않음')
    elif mentioned and not exact:
        row['holds'].append('모델이 ASH-201과 정확히 일치하지 않지만 품목에 ASH-201이 있음')


def _check_truck(row):
    """비고의 용차·화물 요청을 판정한다. 반환: 'request' | 'none' (불분명하면 holds에 사유)."""
    note = row['note']
    if not _TRUCK_WORD.search(note):
        return 'none'
    if any(mark in note for mark in _UNCLEAR_MARKS) or not _TRUCK_REQUEST.search(note):
        row['holds'].append('비고에 용차·화물이 있으나 발송 요청인지 불분명함')
        return 'unclear'
    return 'request'


def _line(row, quantity, **extra):
    return {'model': row['model'], 'product': row['product'], 'quantity': quantity,
            'source_rows': [row['row_no']], **extra}


def _finish_order(order, rows):
    held = [r for r in rows if r['holds']]
    for row in held:
        order['hold_reasons'] += [f"행 {row['row_no']}: {reason}" for reason in row['holds']]
    order['status'] = 'HOLD' if order['hold_reasons'] else 'PLANNED'
    return order


def _plan_sebian(rows, install_contact):
    orders = []
    groups = {}
    for row in rows:
        groups.setdefault(_customer_key(row), []).append(row)
    for key, members in groups.items():
        parts = {'택배': [r for r in members if not is_install(r)],
                 '설치': [r for r in members if is_install(r)]}
        split_notes = []
        for kind, part in parts.items():
            if not part:
                continue
            notes, differs = _merge_notes(part)
            split_notes.append('\n'.join(notes))
            header = {'recipient': key[0], 'phone': key[1], 'address': key[2],
                      'delivery_type': kind, 'memo': '\n'.join(notes)}
            order = {'order_key': f'{SEBIAN}:{kind}:{len(orders) + 1}', 'vendor': SEBIAN,
                     'status': '', 'hold_reasons': [], 'review_flags': [], 'header': header,
                     'lines': [_line(r, r['quantity']) for r in part],
                     'source_rows': [r['row_no'] for r in part]}
            if kind == '설치':
                if valid_install_contact(install_contact):
                    header['install_contact'] = install_contact.strip()
                else:
                    order['hold_reasons'].append('설치 주문 담당자 연락처가 없거나 형식이 틀림')
            if differs:
                order['review_flags'].append({'code': 'NOTE_DIFFERS', 'rows': order['source_rows'],
                    'message': '같은 고객 줄마다 비고가 달라 원문을 순서대로 모두 넣음. 사람 검토 필요'})
            orders.append(_finish_order(order, part))
        if len({n for n in split_notes}) > 1 and all(parts.values()):
            for order in orders[-2:]:
                order['review_flags'].append({'code': 'SPLIT_ORDER_NOTES_DIFFER',
                    'rows': [r['row_no'] for r in members],
                    'message': '같은 고객의 택배·설치 주문서 비고가 서로 다름. 확인 필요'})
    return orders


def _ame_memo(rows, notes):
    """에이엠이 특이사항. 반환: (메모, 검토 표시 목록)."""
    flags = []
    ash = [r for r in rows if is_ash201(r)]
    other = [r for r in rows if not is_ash201(r)]
    original = ' / '.join(notes)
    if not ash:
        return original, flags
    phrase = 'ASH-201은 낱개' if other else '낱개'
    if '낱개' in original:
        if any(mark in original for mark in _NEGATIVE_MARKS):
            return original, flags + [{'code': 'NATGAE_UNCLEAR', 'rows': [r['row_no'] for r in rows],
                'message': '원문 비고의 낱개 문구가 부정·질문일 수 있어 확인 필요'}]
        if not other or _ASH201_TOKEN.search(original):
            return original, flags  # 같은 뜻의 낱개 문구가 이미 있어 중복하지 않는다.
        flags.append({'code': 'NATGAE_IN_NOTE_MIXED', 'rows': [r['row_no'] for r in rows],
                      'message': '혼합 주문의 원문 비고에 ASH-201을 특정하지 않은 낱개 문구가 있음. 확인 필요'})
    return (f'{phrase} / {original}' if original else phrase), flags


def _plan_ame(rows):
    orders, groups = [], {}
    for row in rows:
        _check_ash201(row)
        groups.setdefault(_customer_key(row), []).append(row)
    for key, members in groups.items():
        notes, differs = _merge_notes(members)
        memo, flags = _ame_memo(members, notes)
        order = {'order_key': f'{AME}:{len(orders) + 1}', 'vendor': AME, 'status': '',
                 'hold_reasons': [], 'review_flags': flags,
                 'header': {'recipient': key[0], 'phone': key[1], 'address': key[2], 'memo': memo},
                 'lines': [_line(r, r['quantity']) for r in members],
                 'source_rows': [r['row_no'] for r in members]}
        if differs:
            order['review_flags'].append({'code': 'NOTE_DIFFERS', 'rows': order['source_rows'],
                'message': '같은 고객 줄마다 비고가 달라 원문을 순서대로 모두 넣음. 사람 검토 필요'})
        orders.append(_finish_order(order, members))
    return orders


def _plan_myeongseong(rows):
    """모든 주문 건을 주문서 1장에 줄로 넣는다. 용차·화물 요청 건만 수량을 합친 줄 1개다."""
    lines = []
    for row in rows:
        truck = _check_truck(row)
        info = dict(recipient=row['recipient'], phone=row['phone'], address=row['address'],
                    memo=row['note'])
        if truck == 'request':
            lines.append(_line(row, row['quantity'], truck_request=True, **info))
        else:  # 불분명(HOLD)이어도 줄은 나눠 추적한다. 주문서가 HOLD라 제출 대상이 아니다.
            lines += [_line(row, 1, **info) for _ in range(row['quantity'])]
    order = {'order_key': f'{MYEONGSEONG}:1', 'vendor': MYEONGSEONG, 'status': '',
             'hold_reasons': [], 'review_flags': [], 'header': {}, 'lines': lines,
             'source_rows': [r['row_no'] for r in rows]}
    return [_finish_order(order, rows)] if rows else []


def _hold(order, reason):
    order['hold_reasons'].append(reason)
    order['status'] = 'HOLD'


def _hold_incomplete_orders(vendor, orders, dropped):
    """빠진 행이 들어갔어야 할 주문서를 HOLD한다. 일부만 담긴 주문서가 초안이 되는 것을 막는다.

    명성실버케어는 발주서 전체가 주문서 1장이라 한 행만 빠져도 HOLD다. 나머지는 빠진 행과
    수취인·연락처·주소가 하나라도 같거나, 빠진 행의 고객을 전혀 알 수 없으면 HOLD다.
    """
    keys = [k for k, _ in _REQUIRED]
    for order in orders:
        rows = [r['row_no'] for r in dropped if vendor == MYEONGSEONG
                or not any(r[k] for k in keys)
                or any(r[k] and r[k] == order['header'].get(k) for k in keys)]
        if rows:
            _hold(order, '이 주문서에 들어갈 수 있는 행이 빠져 있음: ' + ', '.join(map(str, rows)))


def _quantity_check(rows, orders):
    """원본 행 수량과 계획 줄 수량이 행마다·합계 모두 같은지 본다. 반환: 불일치 사유 목록."""
    planned = {}
    for order in orders:
        for line in order['lines']:
            for row_no in line['source_rows']:
                planned[row_no] = planned.get(row_no, 0) + line['quantity']
    problems = []
    for row in rows:
        if planned.get(row['row_no'], 0) != row['quantity']:
            problems.append(f"행 {row['row_no']}: 원본 수량 {row['quantity']}, 계획 수량 {planned.get(row['row_no'], 0)}")
    if set(planned) - {r['row_no'] for r in rows}:
        problems.append('원본에 없는 행이 계획에 있음')
    if sum(planned.values()) != sum(r['quantity'] for r in rows):
        problems.append('합계 수량 불일치')
    return problems


def plan_ecount_orders(vendor, rows, *, install_contact=None):
    """발주서 행 목록 → 업체별 주문서 계획. 항상 검토용이며 제출 가능 상태를 만들지 않는다.

    install_contact는 세비앙 설치 주문에만 쓰이는 담당자 번호다(호출자가 환경변수 등에서 받는다).
    """
    plan = {'vendor': vendor, 'status': '', 'submission_ready': False, 'hold_reasons': [],
            'review_flags': [], 'orders': [], 'row_issues': [], 'unplaced_rows': [],
            'totals': {}}
    if vendor not in VENDORS:
        plan['hold_reasons'].append('규칙이 정해지지 않은 업체')
        plan['status'] = 'HOLD'
        return plan
    if not isinstance(rows, (list, tuple)) or not rows:
        plan['hold_reasons'].append('발주서 행이 없음')
        plan['status'] = 'HOLD'
        return plan
    clean, issues, dropped = _normalize_rows(rows)
    if vendor == SEBIAN:
        orders = _plan_sebian(clean, install_contact)
    elif vendor == AME:
        orders = _plan_ame(clean)
    else:
        orders = _plan_myeongseong(clean)
    _hold_incomplete_orders(vendor, orders, dropped)
    mismatches = _quantity_check(clean, orders)
    for order in orders if mismatches else ():
        _hold(order, '원본과 계획의 수량이 다름')
    plan['orders'] = orders
    plan['review_flags'] = _partial_match_flags(clean)
    plan['row_issues'] = list(issues.values())
    plan['unplaced_rows'] = [i['row_no'] for i in issues.values() if not i['placed']]
    for entry in plan['row_issues']:
        plan['hold_reasons'].append(f"행 {entry['row_no']}: " + '; '.join(entry['reasons']))
    for order in orders:
        if order['status'] == 'HOLD':
            plan['hold_reasons'].append(f"주문서 {order['order_key']} HOLD")
    plan['hold_reasons'] += mismatches
    plan['totals'] = {
        'source_quantity': sum(r['quantity'] for r in clean),
        'planned_quantity': sum(l['quantity'] for o in orders for l in o['lines']),
        'planned_rows': len(clean), 'unplaced_rows': len(plan['unplaced_rows']),
    }
    plan['status'] = 'HOLD' if plan['hold_reasons'] else 'PLANNED'
    return plan


def draft_from_order(screen_data, order, products, *, order_date, due_date):
    """HOLD가 아닌 주문서 1장으로 제출 불가 초안을 만든다. products: 모델 → 품목 조회 결과 dict."""
    if order.get('status') != 'PLANNED':
        raise E.EcountError('HOLD 주문서는 초안으로 만들지 않음')
    vendor, header = order['vendor'], order['header']
    lines = []
    for line in order['lines']:
        product = products.get(line['model'])
        if product is None:
            raise E.EcountError('품목 조회 결과 없음')
        item = {'product': product, 'quantity': line['quantity']}
        item.update({k: line[k] for k in ('recipient', 'phone', 'address', 'memo') if k in line})
        lines.append(item)
    if vendor == MYEONGSEONG:
        return E.create_order_draft(screen_data, None, None, order_date=order_date, due_date=due_date,
                                    delivery_fields=E.MYEONGSEONG_DELIVERY_FIELDS, lines=lines)
    mapping = E.SEBIAN_DELIVERY_FIELDS if vendor == SEBIAN else E.AME_DELIVERY_FIELDS
    extra = {k: header[k] for k in ('delivery_type', 'install_contact') if k in header}
    return E.create_order_draft(screen_data, None, None, order_date=order_date, due_date=due_date,
        recipient=header['recipient'], phone=header['phone'], address=header['address'],
        memo=header['memo'], delivery_fields=mapping, extra_fields=extra, lines=lines)
