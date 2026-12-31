"""제출 직전 이로움 주문서 계약 검사(12-30 새 간편 주문서). 원문은 저장하지 않는다.

학습한 제출 경로: [주문하기](#ofSubmit) → 입력 검사 → 확인 창 → form_submit(선행 ajax.simple_order.php)
→ HTMLFormElement.prototype.submit.call(form). 함수·처리기·스크립트 목록은 eroum_order_form.validate_source가 고정한다.
"""
import re

from http_cart import controls, serialize, values
from http_login_draft import LoginError, ScreenChangedError
import eroum_order_form

# 학습한 입력 종류와 pattern. 그 밖의 type·pattern이 나오면 브라우저 검사를 재현할 수 없으므로 화면 변경으로 본다.
KNOWN_INPUT_TYPES = {'text', 'hidden', 'radio', 'checkbox'}
KNOWN_PATTERNS = {('od_b_zip', '[0-9]{5}')}


def length(value):
    return len(value.encode('utf-16-le')) // 2

def validate_controls(source, fields):
    """폼 입력 제약(type·required·pattern·minlength·maxlength). 일반주문 초기화가 끄는 pen_id·pen_nm은 전송하지 않으므로 뺀다."""
    form = eroum_order_form.order_form(source)
    defaults = serialize(form)
    skipped = {name for _, name in eroum_order_form.NORMAL_MODE_DISABLED}
    for node in controls(form):
        attrs = node.attrs
        if attrs.get('name') in skipped or 'disabled' in attrs or attrs.get('type') in ('submit', 'button'):
            continue
        if node.tag == 'input' and attrs.get('type', 'text').lower() not in KNOWN_INPUT_TYPES:
            raise ScreenChangedError('주문서 입력 종류 변경')
        if node.tag != 'input' and any(key in attrs for key in ('pattern', 'minlength', 'maxlength', 'required')):
            raise ScreenChangedError('주문서 입력 제약 변경')
        current = values(fields, attrs['name'])
        if 'pattern' in attrs:
            if (attrs['name'], attrs['pattern']) not in KNOWN_PATTERNS:
                raise ScreenChangedError('주문서 입력 형식 속성 변경')
            if any(v and not re.fullmatch(attrs['pattern'], v) for v in current):
                raise LoginError('주문서 입력 형식 불일치')
        if 'minlength' in attrs:
            if not attrs['minlength'].isdigit():
                raise ScreenChangedError('주문서 입력 길이 속성 변경')
            if current != values(defaults, attrs['name']) and any(v and length(v) < int(attrs['minlength']) for v in current):
                raise LoginError('주문서 입력 길이 부족')
        if 'required' in attrs and 'readonly' not in attrs and (not current or any(not v.strip() for v in current)):
            raise LoginError('주문서 필수 입력 누락')
        if 'maxlength' in attrs:
            maximum = attrs['maxlength']
            if not maximum.isdigit():
                raise ScreenChangedError('주문서 입력 길이 속성 변경')
            if current != values(defaults, attrs['name']) and any(length(v) > int(maximum) for v in current):
                raise LoginError('주문서 입력 길이 초과')
    if any(length(v) > eroum_order_form.PROD_MEMO_MAXLENGTH for v in values(fields, 'prodMemo[]')):
        raise LoginError('상품 요청사항 길이 초과')


# 금액 계산이 채우는 칸. 그 밖의 기본값은 원문과 같아야 한다.
CALCULATED = {'od_price', 'org_od_price', 'od_send_cost', 'od_installation_cost', 'remote_area_fee_seen'}


def check_rebuilt(source, fields, objects):
    """같은 원문·같은 상품 객체로 다시 만든 필드와 같은지 본다. 받는 분 칸·계산 칸·ct_price[] 외에는 바뀌면 안 된다."""
    if not isinstance(objects, dict) or not objects:
        raise LoginError('상품 객체 기록 없음')
    before, after = eroum_order_form.default_parts(eroum_order_form.order_form(source))
    row_size = len(eroum_order_form.ROW_FIELDS)
    count = len(values(fields, 'it_id[]'))
    if len(fields) != len(before) + row_size * count + len(after):
        raise LoginError('주문서 필드 개수 변경')
    head, rows, tail = fields[:len(before)], fields[len(before):len(fields) - len(after)], fields[len(fields) - len(after):]
    free = set(eroum_order_form.RECIPIENT_FIELDS) | {'od_b_addr_jibeon'} | CALCULATED
    for got, base in ((head, before), (tail, after)):
        if [k for k, _ in got] != [k for k, _ in base] or any(g != b for g, b in zip(got, base) if g[0] not in free):
            raise LoginError('주문서 기본값 변경')
    if values(fields, 'od_b_addr_jibeon') != ['']:
        raise LoginError('신규 배송지 지번 칸 미확인')
    for index in range(count):
        row = dict(rows[index * row_size:(index + 1) * row_size])
        line = rows[index * row_size:(index + 1) * row_size]
        product = row.get('it_id[]')
        if product not in objects or not row.get('ct_qty[]', '').isdigit():
            raise LoginError('상품 줄 대조 실패')
        rebuilt = eroum_order_form.eroum_product_fields(objects[product], product_id=product, quantity=int(row['ct_qty[]']),
                                                       memo=row['prodMemo[]'], option_id=row['io_id[]'])
        if [p for p in line if p[0] != 'ct_price[]'] != [p for p in rebuilt if p[0] != 'ct_price[]']:
            raise LoginError('상품 줄 값 변경')


def validate_draft(draft):
    source = getattr(draft, 'eroum_source', '')
    if not isinstance(source, str) or not source:
        raise ScreenChangedError('주문서 원문 없음')
    form = eroum_order_form.order_form(source)
    eroum_order_form.new_address_marker(form)
    eroum_order_form.validate_source(source)
    validate_controls(source, draft.fields)
    problem = eroum_order_form.submit_button_problem(source, draft.fields)
    if problem:
        raise LoginError('주문하기 버튼 검사 미통과: ' + problem)
    check_rebuilt(source, draft.fields, getattr(draft, 'eroum_objects', None))
    if draft.report.get('address_mode') != 'new':
        raise LoginError('신규 배송지 검증 없음')
    # 제출 뒤 주문 상세는 상품명·옵션값으로 줄을 가린다. 줄마다 이름이 있고 서로 구분되어야 보낸다(12-31 여러 상품).
    from eroum_order_detail import line_keys
    names = getattr(draft, 'eroum_product_names', None)
    if (not isinstance(names, dict) or set(names) != set(values(draft.fields, 'it_id[]')) or
            any(not isinstance(v, str) or not v.strip() for v in names.values())):
        raise LoginError('상세 대조용 상품명 미확인')
    if line_keys(draft.fields, names) is None:
        raise LoginError('주문 상세에서 구분할 수 없는 상품 줄')
    # 줄바꿈 직렬화 차이는 지원 전까지 보류한다.
    if any('\r' in v or '\n' in v for k, v in draft.fields if k in ('od_memo', 'prodMemo[]')):
        raise LoginError('비고 줄바꿈 직렬화 확인 필요')
