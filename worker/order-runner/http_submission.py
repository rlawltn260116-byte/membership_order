"""명시적 승인 뒤 동일 메모리 세션의 주문서 한 건만 제출하는 잠금 전송기.

외부 호출은 queue 브리지에서만 연결한다. 모의 시험 외에는 실행하지 않는다.
"""
import gzip
import json
import os
import re
import urllib.error
import urllib.parse
import urllib.request

from http_cart import Document, one, values
from http_login_draft import LoginError, check_stop_signal

ENDPOINTS = {'eroum': 'https://eroumcare.com/shop/orderformupdate.php',
             'bofeel': 'https://bofeelmall.com/order/order_ps.php'}

# 12-30 새 간편 주문서의 일반주문 전송 필드(일반주문 초기화로 pen_id·pen_nm은 빠진다). 이름 집합이 정확히 같아야 한다.
EROUM_ROW_FIELDS = ('it_id[] it_price[] it_buy_min_qty[] it_buy_max_qty[] it_buy_inc_qty[] it_sc_type[] it_sc_qty[] '
                    'it_sc_minimum[] it_sc_price[] it_even_odd[] it_even_odd_price[] io_type[] io_price[] ca_id[] ca_id2[] '
                    'ca_id3[] ca_id_delivery[] cp_price[] stock_status[] ct_price[] io_id[] prodMemo[] ct_qty[]').split()
EROUM_SINGLE_FIELDS = set('''checkUnload dc_id org_od_price od_price od_settle_case remote_area_fee_seen od_send_cost
od_installation_cost mb_order_approve form_mb_id cp_id[] od_cp_id od_cp_price sc_cp_id od_b_addr_jibeon od_delivery_type
pen_type od_b_name od_b_tel od_b_hp od_b_zip od_b_addr1 od_b_addr2 od_memo od_name od_tel od_hp od_zip od_addr1 od_addr2
od_addr3 od_addr_jibeon od_email ot_typereceipt typereceipt_bname typereceipt_boss_name typereceipt_bnum typereceipt_btel
ot_location_zip ot_location_jibeon ot_location_addr1 ot_location_addr2 typereceipt_buptae typereceipt_bupjong
typereceipt_email typereceipt_manager_name'''.split())
EROUM_FIELDS = EROUM_SINGLE_FIELDS | set(EROUM_ROW_FIELDS)
BOFEEL_FIELDS = set('''bankAccount bankSender cartAddGoodsCnt cartGoodsCnt cartSno[] chooseCouponMemberUseType
chooseMileageCoupon couponApplyOrderNo csrfToken deliveryAreaCharge deliveryFree deliveryInsuranceFee
deliveryVisit orderAddress orderAddressSub orderCellPhone orderCellPhonePrefix orderCellPhonePrefixCode
orderChannelFl orderCity orderCountryCode orderEmail orderMemo orderName orderPhone orderPhonePrefix
orderPhonePrefixCode orderState orderZipcode orderZonecode overseasSettleCurrency overseasSettlePrice
productCouponChangeLimitType receiverAddress receiverAddressSub receiverCellPhone receiverCellPhonePrefix
receiverCellPhonePrefixCode receiverCity receiverCountryCode receiverName receiverPhone receiverPhonePrefix
receiverPhonePrefixCode receiverState receiverZipcode receiverZonecode returnUrl settlePrice simpleJoin
totalCouponDeliveryDcPrice totalCouponDeliveryPrice totalCouponGoodsDcPrice totalCouponGoodsMileage
totalCouponOrderDcPrice totalCouponOrderMileage totalCouponOrderPrice totalDeliveryCharge totalDeliveryFreePrice
totalMemberDcPrice totalMemberOverlapDcPrice visitAddress visitMemo visitName visitPhone shipping settleKind
'''.split())


def submit_vendor_allowed(vendor, env):
    return vendor in ('bofeel', 'eroum') and vendor in [value.strip() for value in env.get('B2B_HTTP_SUBMIT_VENDORS', '').split(',')]


def read_bofeel_result(session, path, transport=None):
    """고정된 주문내역 또는 이번 응답 번호의 완료 페이지만 한 번씩 조회한다."""
    if path != '/mypage/order_list.php' and not re.fullmatch(r'/order/order_end\.php\?orderNo=\d{12,24}', path):
        raise LoginError('주문 결과 조회 경로 불일치')
    request = urllib.request.Request('https://bofeelmall.com' + path,
        headers={'Referer': 'https://bofeelmall.com/order/order.php'})
    with (transport or session.opener.open)(request, timeout=30) as response:
        if response.code != 200:
            raise LoginError('주문 결과 조회 실패')
        raw = response.read()
        if response.headers.get('Content-Encoding', '').lower() == 'gzip':
            raw = gzip.decompress(raw)
        text = raw.decode(response.headers.get_content_charset() or 'utf-8', errors='replace')
        check_stop_signal(text)
        if '로그아웃' not in text:
            raise LoginError('주문 결과 인증 미확인')
        return text


def confirm_bofeel_result(session, number, before, transport=None):
    end = read_bofeel_result(session, '/order/order_end.php?orderNo=' + number, transport)
    # 사이트 완료 페이지의 번호와 내역의 새 번호 한 개를 함께 대조한다.
    if not re.search(r'(?<!\d)' + re.escape(number) + r'(?!\d)', Document(end).root.text()):
        return {'state': 'UNKNOWN', 'diag': 'CONFIRM_END_MISSING'}
    after = parse_order_numbers('bofeel', read_bofeel_result(session, '/mypage/order_list.php', transport))
    # 같은 계정으로 다른 사람이 동시에 주문할 수 있다. 이번 번호가 새로 생겼는지만 본다.
    if number in before or number not in after:
        return {'state': 'UNKNOWN', 'diag': 'CONFIRM_LIST_MISSING'}
    session.get_cart().require_empty()
    return {'state': 'SUBMITTED', 'orderNumber': number}


def parse_order_numbers(vendor, html, *, completion=False):
    """주문서의 임시 od_id는 제외한다. 고객정보와 본문은 반환·저장하지 않는다."""
    numbers = set()
    document = Document(html)
    path = '/shop/orderinquiryview.php' if vendor == 'eroum' else '/mypage/order_view.php'
    origin = 'https://eroumcare.com' if vendor == 'eroum' else 'https://bofeelmall.com'
    key = 'od_id' if vendor == 'eroum' else 'orderNo'
    for anchor in (() if completion else document.root.all('a')):
        url = urllib.parse.urlsplit(urllib.parse.urljoin(origin, anchor.attrs.get('href', '')))
        if url.scheme != 'https' or url.netloc != urllib.parse.urlsplit(origin).netloc or url.path != path:
            continue
        vals = urllib.parse.parse_qs(url.query).get(key, [])
        numbers.update(v for v in vals if re.fullmatch(r'\d{12,24}', v))
    if completion:
        text = document.root.text()
        if re.search(r'주문(?:이|이 정상적으로)?\s*(?:완료|접수)', text):
            numbers.update(re.findall(r'주문\s*번호\s*[:：]?\s*(\d{12,24})(?!\d)', text))
    return numbers


def bofeel_end_redirect(text):
    """보필 주문 폼은 숨은 iframe으로 제출되고 응답 스크립트가 완료 페이지로 이동시킨다.

    경고창 없이 같은 사이트 order_end.php?orderNo=<번호> 이동이 정확히 하나일 때만 번호를 돌려준다.
    이 값은 접수 확정이 아니다. 호출자가 완료 페이지와 주문내역으로 다시 대조해야 한다.
    """
    if re.search(r'\balert\s*\(', text):
        return None
    targets = re.findall(r'location(?:\.href\s*=|\.replace\s*\(|\s*=)\s*[\'"]([^\'"]+)[\'"]', text)
    if len(set(targets)) != 1:
        return None
    url = urllib.parse.urlsplit(urllib.parse.urljoin(ENDPOINTS['bofeel'], targets[0]))
    query = urllib.parse.parse_qs(url.query, keep_blank_values=True)
    if (url.scheme != 'https' or url.hostname not in ('bofeelmall.com', 'www.bofeelmall.com') or
            url.port not in (None, 443) or url.path != '/order/order_end.php' or url.fragment or
            set(query) != {'orderNo'} or len(query['orderNo']) != 1 or
            not re.fullmatch(r'\d{12,24}', query['orderNo'][0])):
        return None
    return query['orderNo'][0]


def validate_request(vendor, url, method, fields, expected_fields, *, totals_verified=False, submission=True):
    if vendor not in ENDPOINTS or url != ENDPOINTS[vendor] or method != 'POST':
        raise LoginError('최종 제출 주소·메서드 허용 목록 불일치')
    if fields != expected_fields or not totals_verified:
        raise LoginError('준비한 필드·금액 대조 미완료')
    if not isinstance(fields, list) or any(not isinstance(pair, tuple) or len(pair) != 2 for pair in fields):
        # 전송 직전 직렬화 실패를 막는다. 제출 시도 표지 전에 HOLD한다.
        raise LoginError('제출 필드 쌍 형식 불일치')
    allowed = EROUM_FIELDS if vendor == 'eroum' else BOFEEL_FIELDS
    for name, value in fields:
        if name not in allowed and not (vendor == 'bofeel' and re.fullmatch(r'(?:memberDcInfo|mileageInfo|priceInfo)\[\d+\]\[\d+\]', name)):
            raise LoginError('최종 제출 필드 허용 목록 불일치')
        if not isinstance(value, str):
            raise LoginError('제출 필드 형식 불일치')
    counts = {k: len(values(fields, k)) for k, _ in fields}
    if any(count > 1 and not k.endswith('[]') for k, count in counts.items()):
        raise LoginError('단일 필드 중복')
    if vendor == 'eroum':
        rows = counts.get('it_id[]', 0)
        if (set(counts) != EROUM_FIELDS or any(counts[k] != 1 for k in EROUM_SINGLE_FIELDS) or
                not 1 <= rows <= 30 or any(counts[k] != rows for k in EROUM_ROW_FIELDS)):
            raise LoginError('이로움 전송 필드 집합·개수 불일치')
        names = [k for k, _ in fields]
        start = names.index('it_id[]')
        if names[start:start + len(EROUM_ROW_FIELDS) * rows] != EROUM_ROW_FIELDS * rows:
            raise LoginError('이로움 상품 줄 필드 순서 불일치')
        # 같은 상품·옵션 두 줄은 사이트 화면도 막고(overlap_chk) 상세에서도 구분할 수 없다. 합산 확인 전 보류한다.
        pairs = list(zip(values(fields, 'it_id[]'), values(fields, 'io_id[]')))
        if len(set(pairs)) != len(pairs):
            raise LoginError('같은 상품·옵션 줄 중복')
        if one(fields, 'od_settle_case') != '월 마감 정산' or one(fields, 'pen_type') != '0':
            raise LoginError('결제·일반주문 분기 미확인')
        if one(fields, 'mb_order_approve') != '1':
            raise LoginError('이로움 주문 가능 상태 미확인')
        if any(len(v) > 40 or '\r' in v or '\n' in v for v in values(fields, 'prodMemo[]')):
            raise LoginError('상품 요청사항 길이·줄바꿈 확인 필요')
        if submission:
            for key, value in {'remote_area_fee_seen': '0', 'checkUnload': '0', 'dc_id': '',
                               'od_installation_cost': '0', 'od_delivery_type': 'delivery1', 'od_b_addr_jibeon': ''}.items():
                if values(fields, key) != [value]:
                    raise LoginError('이로움 첫 제출 범위·결제·신규 배송지 미확인')
            # 줄마다 정상 재고·기본 상품 유형·쿠폰 없음을 본다(12-31 여러 상품). 하나라도 다르면 보내지 않는다.
            if values(fields, 'stock_status[]') != ['normal'] * rows or values(fields, 'io_type[]') != ['0'] * rows:
                raise LoginError('이로움 첫 제출 범위·결제·신규 배송지 미확인')
            if any(not re.fullmatch(r'[1-9]\d{0,2}', v) for v in values(fields, 'ct_qty[]')):
                raise LoginError('상품 줄 수량 형식 미확인')
            if any(not re.fullmatch(r'\d{1,15}', v) for v in values(fields, 'ct_price[]')):
                raise LoginError('상품 줄 금액 형식 미확인')
            # 주문 금액은 줄 금액의 합이다(calculate_order_price). 금액 검증이 채운 값끼리 다시 맞춰 본다.
            if not re.fullmatch(r'\d{1,15}', one(fields, 'od_price')) or one(fields, 'org_od_price') != one(fields, 'od_price') or \
                    int(one(fields, 'od_price')) != sum(int(v) for v in values(fields, 'ct_price[]')):
                raise LoginError('상품 줄 금액 합계 불일치')
            if values(fields, 'od_temp_point'):
                raise LoginError('추가 배송비·포인트 미확인')
            for key in ('cp_id[]', 'od_cp_id', 'sc_cp_id', 'cp_price[]', 'od_cp_price'):
                if any(v not in ('', '0') for v in values(fields, key)):
                    raise LoginError('쿠폰 미검증')
        required = ('od_b_name', 'od_b_tel', 'od_b_hp', 'od_b_zip', 'od_b_addr1')
    else:
        cart_ids = values(fields, 'cartSno[]')
        if not 1 <= len(cart_ids) <= 30 or len(set(cart_ids)) != len(cart_ids) or not all(cart_ids) or one(fields, 'shipping') != 'shippingNew':
            raise LoginError('직접 입력·장바구니 행 집합 미확인')
        if one(fields, 'settleKind') != 'gb' or not one(fields, 'bankAccount').strip() or not one(fields, 'bankSender').strip():
            raise LoginError('무통장 입금·계좌·입금자 미확인')
        required = ('receiverName', 'receiverPhone', 'receiverCellPhone', 'receiverZonecode', 'receiverAddress')
    if any(not one(fields, k).strip() for k in required):
        raise LoginError('신규 배송지 필수값 누락')


def require_retained_cart(session, draft):
    """같은 계정을 다른 사람이 함께 쓸 수 있다. 전송 직전 장바구니를 다시 읽어 이번 실행이 담고
    금액을 확인한 행(행 번호·상품·모델·옵션·수량)과 정확히 같을 때만 통과한다. 낯선 행이 있으면 보내지 않는다."""
    expected = getattr(session, 'created_rows', None) or []
    if not expected:
        raise LoginError('전송 직전 장바구니 기준 행 없음')
    key = lambda row: (row.cart_id, row.product_id, row.name, row.option, row.quantity)
    current = session.get_cart()
    if (sorted(map(key, current.rows)) != sorted(map(key, expected)) or
            sorted(values(draft.fields, 'cartSno[]')) != sorted(row.cart_id for row in expected)):
        raise LoginError('전송 직전 장바구니 상품·옵션·수량 변경')


def submit_prepared(session, draft, *, authorized=False, environ=None, transport=None):
    """부모의 증명·원장·행 잠금 확인 뒤 호출한다. 불명확하면 UNKNOWN, 재전송 없음."""
    env = os.environ if environ is None else environ
    if env.get('ENABLE_B2B_HTTP_SUBMIT') != 'true' or not authorized or not submit_vendor_allowed(session.vendor, env):
        raise LoginError('HTTP 최종 제출 잠금')
    if not session.authenticated or getattr(session, 'submission_attempted', False):
        raise LoginError('인증 미확인 또는 제출 재시도 금지')
    if session.vendor == 'eroum' and env.get('EROUM_REFERENCE_PAYMENT_CONFIRMED') != 'true':
        raise LoginError('기존 성공 주문 월 마감 정산 확인 필요')
    from http_amounts import validate_amount_snapshot
    validate_amount_snapshot(draft)
    url = ENDPOINTS[session.vendor]
    validate_request(session.vendor, url, 'POST', draft.fields, draft.expected_fields,
                     totals_verified=draft.report.get('submission_ready') is True)
    # 전송 전 조회 실패는 HOLD다. 전송 후 실패는 아래에서 UNKNOWN으로 멈춘다.
    if session.vendor == 'eroum':
        from eroum_submission_contract import validate_draft
        validate_draft(draft)
        before = parse_order_numbers('eroum', read_eroum_result(session, '/shop/orderinquiry.php', transport))
    else:
        before = parse_order_numbers('bofeel', read_bofeel_result(session, '/mypage/order_list.php', transport))
    if not before:
        raise LoginError('주문내역 첫 페이지 식별자 미확인')
    if session.vendor == 'bofeel':
        require_retained_cart(session, draft)
    validate_amount_snapshot(draft)
    # 전송 전에 예약한다. 전송 후 어떤 예외도 재시도하지 않는다.
    session.submission_attempted = True
    if session.vendor == 'eroum':
        return submit_eroum(session, draft, before, transport)
    request = urllib.request.Request(url, data=urllib.parse.urlencode(draft.fields).encode(),
        method='POST', headers={'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
                                'Origin': session.origin, 'Referer': session.origin + ('/shop/simple_order.php' if session.vendor == 'eroum' else '/order/order.php')})
    try:
        try:
            response = (transport or session.opener.open)(request, timeout=30)
        except urllib.error.HTTPError as exc:
            response = exc
        with response:
            # 리다이렉트를 따르거나 주문내역의 최신 번호를 이번 주문이라고 추측하지 않는다.
            if response.code != 200:
                return {'state': 'UNKNOWN', 'diag': 'HTTP_' + str(int(response.code))}
            raw = response.read()
            if response.headers.get('Content-Encoding', '').lower() == 'gzip':
                raw = gzip.decompress(raw)
            text = raw.decode(response.headers.get_content_charset() or 'utf-8', errors='replace')
            check_stop_signal(text)
            numbers = parse_order_numbers(session.vendor, text, completion=True)
            if len(numbers) == 1 and re.search(r'주문(?:이|이 정상적으로)?\s*(?:완료|접수)', Document(text).root.text()):
                return confirm_bofeel_result(session, next(iter(numbers)), before, transport)
            if session.vendor == 'bofeel':
                redirected = bofeel_end_redirect(text)
                if redirected:
                    return confirm_bofeel_result(session, redirected, before, transport)
            return {'state': 'UNKNOWN', 'diag': response_diag(text)}
    except Exception as error:
        return {'state': 'UNKNOWN', 'diag': 'EXC_' + type(error).__name__[:30]}


def read_eroum_result(session, path, transport=None):
    from eroum_order_detail import detail_path_allowed
    if path != '/shop/orderinquiry.php' and not detail_path_allowed(path):
        raise LoginError('이로움 결과 조회 경로 불일치')
    request = urllib.request.Request(session.origin + path, headers={'Referer': session.origin + '/shop/orderinquiry.php'})
    with (transport or session.opener.open)(request, timeout=30) as response:
        if response.code != 200:
            raise LoginError('이로움 결과 조회 실패')
        text = response_text(response)
        check_stop_signal(text)
        if '로그아웃' not in text:
            raise LoginError('이로움 결과 인증 미확인')
        return text


def response_text(response):
    raw = response.read()
    if response.headers.get('Content-Encoding', '').lower() == 'gzip':
        raw = gzip.decompress(raw)
    return raw.decode(response.headers.get_content_charset() or 'utf-8', errors='replace')


def eroum_candidate(target):
    url = urllib.parse.urlsplit(urllib.parse.urljoin(ENDPOINTS['eroum'], target))
    query = urllib.parse.parse_qs(url.query, keep_blank_values=True)
    if (url.scheme != 'https' or url.netloc != 'eroumcare.com' or url.path != '/shop/orderinquiryview.php' or
            url.fragment or set(query) != {'result', 'od_id', 'uid'} or
            any(len(v) != 1 for v in query.values()) or query['result'] != ['Y'] or
            not re.fullmatch(r'(?:[0-9A-Za-z]{32})?', query['uid'][0]) or
            not re.fullmatch(r'\d{16}', query['od_id'][0])):
        return None
    return query['od_id'][0]


def submit_eroum(session, draft, before, transport=None):
    """선행 AJAX도 제출 시도다. 이후 모든 실패는 UNKNOWN이며 정리·재전송하지 않는다."""
    from eroum_order_detail import confirm_detail, history_detail_path
    from http_cart import set_one
    send = transport or session.opener.open
    headers = {'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
               'Origin': session.origin, 'Referer': session.origin + '/shop/simple_order.php'}
    def post(path, fields, extra=None):
        request = urllib.request.Request(session.origin + path, method='POST',
            data=urllib.parse.urlencode(fields).encode(), headers={**headers, **(extra or {})})
        try:
            return send(request, timeout=30)
        except urllib.error.HTTPError as error:
            return error
    try:
        with post('/shop/ajax.simple_order.php', draft.fields, {'X-Requested-With': 'XMLHttpRequest',
                  'Accept': 'application/json, text/javascript, */*; q=0.01'}) as response:
            if response.code != 200:
                return {'state': 'UNKNOWN', 'diag': 'PRECHECK_HTTP'}
            try:
                data = json.loads(response_text(response), parse_constant=lambda _: (_ for _ in ()).throw(ValueError()))
            except ValueError:
                return {'state': 'UNKNOWN', 'diag': 'PRECHECK_JSON'}
            # 브라우저는 본문 키를 쓰지 않는다. 알려진 오류 표지에는 보수적으로 멈춘다.
            if isinstance(data, dict) and (data.get('status') is False or data.get('error') or
                    isinstance(data.get('data'), dict) and data['data'].get('remote_area_requote')):
                return {'state': 'UNKNOWN', 'diag': 'PRECHECK_ERROR'}
        # form_submit 성공 뒤 브라우저는 #checkUnload만 1로 바꾸고 같은 폼을 네이티브 제출한다(순서·나머지 값 그대로).
        with post('/shop/orderformupdate.php', set_one(draft.fields, 'checkUnload', '1')) as response:
            if response.code in (302, 303):
                number = eroum_candidate(response.headers.get('Location', ''))
            elif response.code == 200:
                text = response_text(response)
                targets = re.findall(r'location(?:\.href\s*=|\.replace\s*\(|\s*=)\s*[\'"]([^\'"]+)[\'"]', text)
                number = eroum_candidate(targets[0]) if len(targets) == 1 and not re.search(r'\balert\s*\(', text) else None
            else:
                number = None
        if not number:
            return {'state': 'UNKNOWN', 'diag': 'FINAL_RESPONSE'}
        history = read_eroum_result(session, '/shop/orderinquiry.php', transport)
        after = parse_order_numbers('eroum', history)
        if number in before or number not in after:
            return {'state': 'UNKNOWN', 'diag': 'CONFIRM_LIST'}
        path = history_detail_path(history, number)
        if not path:
            return {'state': 'UNKNOWN', 'diag': 'CONFIRM_LINK'}
        detail = read_eroum_result(session, path, transport)
        confirmation = confirm_detail(detail, number, draft.fields, draft.eroum_product_names)
        if confirmation is None:
            return {'state': 'UNKNOWN', 'diag': 'CONFIRM_DETAIL'}
        return {'state': 'SUBMITTED', 'orderNumber': number, **confirmation}
    except Exception as error:
        return {'state': 'UNKNOWN', 'diag': 'EXC_' + type(error).__name__[:30]}


def safe_text(value, limit=60):
    """진단 문구에서 숫자·메일 주소 기호를 지워 고객정보가 남지 않게 한다."""
    value = re.sub(r'[\d@]+', '', re.sub(r'\s+', ' ', str(value))).strip()
    return value[:limit]


def response_diag(text):
    alert = re.search(r'alert\s*\(\s*[\'"](.*?)[\'"]\s*\)', text, re.S)
    if alert:
        return 'ALERT:' + safe_text(alert.group(1).replace('\\n', ' '))
    if not text.strip():
        return 'EMPTY_RESPONSE'
    # 본문에는 수취인 정보가 있을 수 있어 길이와 제목만 남긴다.
    title = re.search(r'<title[^>]*>(.*?)</title>', text, re.S | re.I)
    return 'NO_END_REDIRECT:len' + str(len(text) // 1000) + 'k' + (':' + safe_text(title.group(1), 30) if title else '')
