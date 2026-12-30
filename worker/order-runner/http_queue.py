"""실제 취합 행의 HTTP 준비. 표준 입출력 파이프 외에는 원문을 보관하지 않는다."""
import argparse
import copy
import json
import os
import posixpath
from pathlib import Path
import sys
import time
import re
import urllib.parse

from http_cart import (CartRow, Document, OrderDraft, build_order_draft, controls,
                       one, parse_cart, replace, serialize, values)
from http_login_draft import LoginError, StopSignalError, LoginTransportError, persist_login_stop
from http_preparation import PreparationSession, eroum_product_fields
from http_submission import submit_prepared, submit_vendor_allowed
from http_amounts import quote_request, verify_eroum, verify_bofeel
from bofeel_products import product_fields
from bofeel_catalog_search import discovered_entries
import eroum_catalog_search

CATALOG = json.loads((Path(__file__).parent / 'data' / 'b2b-product-map.json').read_text(encoding='utf-8'))


def check_mapping(vendor, row):
    mapping = row['mapping']
    # 보필은 보필몰 읽기 전용 검색으로 찾아 로컬에 저장한 연결표 확장도 같은 대조에 쓴다(기본 연결표가 우선, 12-29).
    # 이로움은 검색 스위치가 켜져 있을 때만 이로움 검색 확장을 같은 규칙으로 다시 검증해 쓴다(12-29).
    items = CATALOG[vendor] + (discovered_entries(os.environ, CATALOG[vendor]) if vendor == 'bofeel' else
                               eroum_catalog_search.discovered_entries(os.environ, CATALOG[vendor]) if vendor == 'eroum' else [])
    matches = [item for item in items if not item.get('holdReason') and item['model'] == mapping['model'] and
               (item.get('it_id') or item.get('goodsNo')) == mapping['productId'] and
               any(option['name'] == mapping['optionName'] and
                   option.get('io_id', option.get('optionSno')) == mapping['optionId'] for option in item['options'])]
    if len(matches) != 1:
        raise LoginError('상품 연결표 대조 실패')
    if type(row['quantity']) is not int or row['quantity'] < 1:
        raise LoginError('주문수량 대조 실패')
    if 'optionDefaulted' in mapping:
        # 색상 미기재 보충은 연결표에 사이트 유일 색상을 명시한 이로움 상품에만 허용한다(12-29).
        fallback = matches[0].get('unspecifiedOption') or {}
        if (vendor != 'eroum' or mapping['optionDefaulted'] is not True or fallback.get('name') != mapping['optionName'] or
                [option['name'] for option in matches[0]['options']] != [mapping['optionName']]):
            raise LoginError('색상 미기재 보충 연결표 대조 실패')


def check_sole_site_option(row, obj):
    """색상 미기재 보충 행은 사이트 옵션이 연결표의 그 색 하나뿐일 때만 담는다. 품절된 다른 색도 늘어난 것으로 본다."""
    if row['mapping'].get('optionDefaulted') is not True:
        return
    options = obj.get('options') if isinstance(obj, dict) else None
    if (not isinstance(options, list) or len(options) != 1 or not isinstance(options[0], dict) or
            options[0].get('io_id') != row['mapping']['optionId']):
        raise LoginError('사이트 색상이 하나가 아니어서 색상 미기재 보충 보류')


class QueueSession(PreparationSession):
    def __init__(self, vendor, *, trial_cart=False, submit_mode=False):
        super().__init__(vendor)
        self.catalog_count = 0
        self.catalog_time = 0
        self.option_cache = {}
        if vendor == 'eroum':
            original_open = self.opener.open
            self.request_time = None
            allowed = {('GET', path) for path in ('/bbs/login.php', '/', '/shop/cart.php',
                       '/shop/simple_order.php', '/shop/orderinquiry.php', '/js/remote_area_quote.js')}
            allowed |= {('POST', path) for path in ('/bbs/login_check.php', '/shop/ajax.get_item.php',
                        '/shop/ajax.od_send_cost.php', '/shop/ajax.installation_cost.php', '/shop/ordersendcost_new.php',
                        '/shop/ajax.remote_area_quote.php')}
            # 고정 시험 상품의 장바구니 조작은 시험 실행기가 명시했을 때만 허용한다.
            # CartSession은 여기서도 상품·선택 행·mode를 별도로 검사한다.
            if trial_cart:
                allowed |= {('GET', '/shop/item.php'), ('POST', '/shop/itemcart.php'), ('POST', '/shop/cartupdate.php')}
            if submit_mode and not trial_cart:
                allowed |= {('POST', '/shop/ajax.simple_order.php'), ('POST', '/shop/orderformupdate.php'),
                            ('GET', '/shop/orderinquiryview.php')}
            def paced_open(request, *args, **kwargs):
                target = urllib.parse.urlsplit(request.full_url)
                path = posixpath.normpath(urllib.parse.unquote(target.path))
                if (target.scheme != 'https' or target.netloc != urllib.parse.urlsplit(self.origin).netloc or
                        target.fragment or path != target.path or (request.get_method(), path) not in allowed):
                    raise LoginError('이로움 준비 경로·메서드 허용 목록 불일치')
                if path in ('/shop/ajax.simple_order.php', '/shop/orderformupdate.php'):
                    fields = urllib.parse.parse_qs((request.data or b'').decode(), keep_blank_values=True)
                    if target.query or 'clean' in fields or not getattr(self, 'submission_attempted', False):
                        raise LoginError('이로움 제출 시도·정리 요청 금지')
                if path == '/js/remote_area_quote.js':
                    from http_amounts import REMOTE_SCRIPT_PATTERN
                    if not re.fullmatch(REMOTE_SCRIPT_PATTERN, path + '?' + target.query):
                        raise LoginError('도서산간 견적 모듈 주소 변경')
                if path == '/shop/orderinquiryview.php':
                    from eroum_order_detail import detail_path_allowed
                    if not detail_path_allowed(path + '?' + target.query):
                        raise LoginError('이로움 상세 조회 질의 불일치')
                if self.request_time is not None:
                    time.sleep(max(0, 1 - (time.monotonic() - self.request_time)))
                self.request_time = time.monotonic()
                return original_open(request, *args, **kwargs)
            self.opener.open = paced_open

    def read_amount(self, path, fields):
        return quote_request(self, path, fields)

    def read_remote_script(self, path):
        if not self.authenticated or self.vendor != 'eroum':
            raise LoginError('도서산간 계산 소스 인증 미확인')
        from http_amounts import REMOTE_SCRIPT_PATTERN
        if not isinstance(path, str) or not re.fullmatch(REMOTE_SCRIPT_PATTERN, path):
            raise LoginError('도서산간 견적 모듈 주소 변경')
        if hasattr(self, 'remote_script') and self.remote_script_path != path:
            raise LoginError('실행 중 도서산간 견적 모듈 주소 변경')
        if not hasattr(self, 'remote_script'):
            import urllib.request
            request = urllib.request.Request(self.origin + path)
            with self.opener.open(request, timeout=30) as response:
                self.trace.append({'method': 'GET', 'path': '/js/remote_area_quote.js', 'status': response.code})
                if response.code != 200:
                    raise LoginError('도서산간 계산 소스 조회 실패')
                self.remote_script = response.read().decode('utf-8')
                self.remote_script_path = path
        return self.remote_script

    def bofeel_option(self, product_id, selected, mileage):
        from http_login_draft import check_stop_signal
        if self.vendor != 'bofeel' or not self.authenticated or not any(p == product_id for p, _ in self.approved_bofeel_items):
            raise LoginError('옵션 조회 승인 상품 미확인')
        key = ('option', product_id, tuple(selected))
        if not 1 <= len(selected) <= 2:
            raise LoginError('옵션 조회 중복·한도 초과')
        # 다른 배송지 묶음에 같은 상품·옵션이 있으면 사이트에 다시 묻지 않고 앞의 조회 결과를 쓴다.
        if key in self.option_cache:
            return json.loads(self.option_cache[key])
        if key in self.read_once or self.catalog_count >= 60:
            raise LoginError('옵션 조회 중복·한도 초과')
        time.sleep(max(0, 1 - (time.monotonic() - self.catalog_time)))
        self.catalog_time = time.monotonic(); self.catalog_count += 1; self.read_once.add(key)
        fields = [('mode', 'option_select'), ('optionKey', str(len(selected)-1)), ('goodsNo', product_id), ('mileageFl', mileage)]
        fields += [('optionVal[]', value) for value in selected]
        import urllib.request
        request = urllib.request.Request(self.origin + '/goods/goods_ps.php', data=urllib.parse.urlencode(fields).encode(),
            headers={'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8', 'X-Requested-With': 'XMLHttpRequest'})
        with self.opener.open(request, timeout=30) as response:
            if response.code != 200:
                raise LoginError('옵션 조회 응답 실패: 재시도 없음')
            import gzip
            raw = response.read()
            if response.headers.get('Content-Encoding', '').lower() == 'gzip': raw = gzip.decompress(raw)
            text = raw.decode(response.headers.get_content_charset() or 'utf-8', errors='replace')
            check_stop_signal(text)
            data = json.loads(text)
            if not isinstance(data, dict): raise LoginError('옵션 조회 구조 변경')
            self.option_cache[key] = text
            return data

    def catalog_object(self, mapping):
        key = mapping['productId']
        if key in self.read_once or self.catalog_count >= 30:
            raise LoginError('상품 검색 재요청 또는 한도 초과')
        time.sleep(max(0, 1 - (time.monotonic() - self.catalog_time)))
        self.catalog_count += 1
        self.catalog_time = time.monotonic()
        self.read_once.add(key)
        fields = [('keyword', mapping['model']), ('contain', 'true'), ('searchIn[]', 'it_name'),
                  ('searchIn[]', 'it_model'), ('searchIn[]', 'id'), ('searchIn[]', 'it_name_no_space')]
        # 기존 읽기 전용 get_item 요청과 같은 경로·키만 사용한다.
        text = self.read_catalog_response(fields)
        data = json.loads(text)
        candidates = data if isinstance(data, list) else data.get('data', []) if isinstance(data, dict) else []
        matches = [obj for obj in candidates if isinstance(obj, dict) and obj.get('it_id') == key]
        if len(matches) != 1:
            raise LoginError('정확한 상품 검색 객체 없음')
        obj = matches[0]
        if any(str(obj.get(k)) == '1' for k in ('is_buy', 'soldout_ck')):
            raise LoginError('상품 구매 불가 또는 품절')
        return obj

    def check_purchase(self, mapping):
        """검색 객체에는 없는 판매 제한을 사이트의 기존 상품 검사 요청으로 확인한다."""
        key = ('purchase', mapping['productId'])
        if key in self.read_once:
            raise LoginError('상품 구매 검사 재요청 금지')
        self.read_once.add(key)
        data = json.loads(self.read_catalog_response([('it_id', mapping['productId'])]))
        if not isinstance(data, dict) or any(type(data.get(k)) not in (str, int) or str(data.get(k)) != '0'
                                             for k in ('is_buy', 'soldout_ck')):
            raise LoginError('상품 구매 제한·품절 또는 검사 응답 미확인')

    def read_catalog_response(self, fields):
        # 고정 시험 준비 모듈의 송신 구현을 재사용하되 허용 검사를 확장한다.
        import gzip
        import urllib.error
        import urllib.request
        from http_login_draft import check_stop_signal
        if not self.authenticated or self.vendor != 'eroum':
            raise LoginError('상품 조회 인증 미확인')
        request = urllib.request.Request(self.origin + '/shop/ajax.get_item.php',
            data=urllib.parse.urlencode(fields).encode(),
            headers={'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
                     'Origin': self.origin, 'Referer': self.origin + '/shop/simple_order.php',
                     'X-Requested-With': 'XMLHttpRequest'})
        try:
            response = self.opener.open(request, timeout=30)
        except urllib.error.HTTPError as exc:
            response = exc
        with response:
            self.trace.append({'method': 'POST', 'path': '/shop/ajax.get_item.php', 'status': response.code})
            if response.code != 200:
                raise LoginError('상품 조회 실패: 재시도 없음')
            raw = response.read()
            if response.headers.get('Content-Encoding', '').lower() == 'gzip':
                raw = gzip.decompress(raw)
            text = raw.decode(response.headers.get_content_charset() or 'utf-8', errors='replace')
            check_stop_signal(text)
            return text


def prepare_eroum_group(session, group, source, objects):
    rows = group['rows']
    if not rows or len(rows) > 30 or group.get('addressMode') != 'new':
        raise LoginError('신규 배송지·승인 행 개수 미확인')
    address = {k:v for k,v in rows[0]['recipient'].items() if k != 'memo'}
    if any({k:v for k,v in row['recipient'].items() if k != 'memo'} != address for row in rows):
        raise LoginError('배송지 묶음에 다른 수령인·주소 포함')
    pairs = [(r['mapping']['productId'], r['mapping']['optionId']) for r in rows]
    if len(set(pairs)) != len(pairs):
        raise LoginError('중복 상품·옵션 행은 합산 확인 전 보류')
    form = Document(source).form('simple_order')
    defaults = serialize(form)
    if any(k in {'it_id[]', 'io_id[]', 'ct_qty[]', 'prodMemo[]'} for k, _ in defaults):
        raise LoginError('기존 주문서 상품이 있어 합치지 않음')
    if not any(n.has_class('ad_sel_addr') and n.attrs.get('data-value') == 'new' and n.text() == '신규 배송지' for n in form.all()):
        raise LoginError('신규 배송지 표지 없음')
    product_fields = []
    quantities = {}
    for row in group['rows']:
        key = row['mapping']['productId']
        quantities[key] = quantities.get(key, 0) + row['quantity']
    for key, quantity in quantities.items():
        maximum = str(objects[key].get('it_buy_max_qty', ''))
        if not maximum.isdigit() or (int(maximum) > 0 and quantity > int(maximum)):
            raise LoginError('배송지 묶음의 상품별 최대 수량 초과 또는 미확인')
    for row in group['rows']:
        check_mapping('eroum', row)
        obj = objects[row['mapping']['productId']]
        check_sole_site_option(row, obj)
        product_fields += eroum_product_fields(source, obj, product_id=row['mapping']['productId'],
            quantity=row['quantity'], memo=row['recipient']['memo'], option_id=row['mapping']['optionId'])
    recipient = group['rows'][0]['recipient'].copy()
    # 행별 비고는 prodMemo[]에 그대로 넣는다. 다른 비고를 합성해 배송 메모에 넣지 않는다.
    if any(row['recipient']['memo'] != recipient['memo'] for row in group['rows']):
        recipient['memo'] = ''
    mapping = {'od_b_name': 'name', 'od_b_tel': 'phone', 'od_b_hp': 'phone', 'od_b_zip': 'postcode',
               'od_b_addr1': 'address', 'od_b_addr2': 'detail', 'od_memo': 'memo'}
    names = {n.attrs['name'] for n in controls(form)}
    if not set(mapping) <= names:
        raise LoginError('배송지 필드 누락')
    if urllib.parse.urljoin(session.origin + '/shop/simple_order.php', form.attrs.get('action', '')) != session.origin + '/shop/orderformupdate.php':
        raise LoginError('주문서 action 변경')
    fields = defaults + product_fields
    for key, source_key in mapping.items():
        fields = replace(fields, key, recipient[source_key])
    # 회원 기본 주소의 지번/추가 주소가 혼합되지 않게 비운다. 배송지 저장은 수행하지 않는다.
    fields = replace(fields, 'od_b_addr_jibeon', '')
    report = {'valid': True, 'address_mode': 'new', 'submission_allowed': False,
              'submission_ready': False, 'totals_recalculated': False}
    draft = OrderDraft(fields, report)
    draft.eroum_source = source
    draft.eroum_product_name = str(objects[rows[0]['mapping']['productId']].get('it_name', '')).strip()
    draft.expected_fields = copy.deepcopy(fields)
    try:
        verify_eroum(session, draft, group, source, objects)
    except StopSignalError:
        raise
    except LoginError as error:
        draft.report['validation_hold'] = True
        draft.report['validation_reason'] = safe_failure(error, 'EROUM_AMOUNTS')
    return draft


def cleanup_bofeel(session, mapping=None, quantity=None):
    session.retained_for_submit = False
    current = session.get_cart()
    rows = getattr(session, 'created_rows', None) or ([session.created_row] if session.created_row else [])
    if not rows or sorted(current.rows, key=lambda r:r.cart_id) != sorted(rows, key=lambda r:r.cart_id):
        raise LoginError('장바구니 행 변경: 삭제 중단')
    fields = [(k, v) for k, v in current.fields if k != 'cartSno[]']
    fields = replace(fields, 'mode', 'cartDelete') + [('cartSno[]', row.cart_id) for row in rows]
    session._operation('/order/cart_ps.php', fields)
    session.get_cart().require_empty()
    session.created_row = None
    session.created_rows = []
    session.approved_bofeel_items = set()
    session.order_path = None
    session.mutations = {key for key in session.mutations if key[0] != '/order/cart_ps.php'}


def prepare_bofeel_group(session, group, *, retain_for_submit=False):
    rows = group['rows']
    if not rows or len(rows) > 30:
        raise LoginError('보필 승인 행 개수 범위 밖')
    for row in rows:
        check_mapping('bofeel', row)
    first = rows[0]
    if any(row['recipient'] != first['recipient'] for row in rows):
        raise LoginError('보필 배송지·행별 비고 불일치')
    items = {}
    for row in rows:
        m = row['mapping']; key = (m['productId'], m['optionId'])
        if key not in items: items[key] = [m, 0]
        items[key][1] += row['quantity']
    # 부모가 정한 옵션을 바꾸지 않는다. 같은 상품·색상의 구간을 나눠 보내는 우회도 요청 전에 차단한다.
    tier_items = {}
    for row in rows:
        m = row['mapping']
        parts = m['optionName'].split(' / ')
        if re.fullmatch(r'\d+개\s*(?:[~-]\s*\d+개|이상)', parts[-1]):
            key = (m['productId'], tuple(parts[:-1]))
            tier_items.setdefault(key, []).append(row)
    for members in tier_items.values():
        quantity = sum(row['quantity'] for row in members)
        for row in members:
            tier = re.fullmatch(r'(\d+)개\s*(?:[~-]\s*(\d+)개|이상)', row['mapping']['optionName'].split(' / ')[-1])
            if quantity < int(tier[1]) or (tier[2] and quantity > int(tier[2])):
                raise LoginError('묶음 합산 수량에 맞는 승인 옵션이 필요합니다')
    session.get_cart().require_empty()
    session.approved_bofeel_items = set(items)
    session.created_rows = []
    draft = None
    cleanup = True
    try:
        expected = []
        for mapping, quantity in items.values():
            time.sleep(1)
            source = session._operation('/goods/goods_view.php?goodsNo=' + mapping['productId'])
            fields = product_fields(session, source, mapping, quantity)
            result = json.loads(session._operation('/order/cart_ps.php', fields))
            if not isinstance(result, dict) or str(result.get('error', '0')).lower() not in ('0', 'false', 'none', ''):
                raise LoginError('장바구니 담기 결과 미확인')
            expected.append((mapping['productId'], mapping['model'], mapping['optionName'], quantity))
            snapshot = session.get_cart()
            snapshot.require_items(expected)
            session.created_rows = snapshot.rows.copy()
            session.created_row = snapshot.rows[0]
        source = session.open_order()
        draft = build_order_draft('bofeel', source, session.created_rows, first['recipient'])
        if not draft.report['valid']:
            raise LoginError('보필 직접 입력 주문서 대조 실패')
        # 주소 저장·회원 반영 필드는 값이 없어야 한다. 선택된 상태를 보존해 제출하지 않는다.
        if values(draft.fields, 'reflectApplyDelivery'):
            raise LoginError('배송지 저장 선택 상태: 보류')
        # 사이트 우편번호 선택 브리지는 구 우편번호 칸에 '-'를 넣는다. 승인 입력값이 있으면 그 값을 쓴다.
        legacy = first['recipient'].get('legacyZipcode', '')
        if legacy not in ('', '-'):
            raise LoginError('구 우편번호 값 형식 미확인')
        draft.fields = replace(draft.fields, 'receiverZipcode', legacy)
        draft.report['submission_ready'] = False
        draft.expected_fields = copy.deepcopy(draft.fields)
        try:
            verify_bofeel(session, draft, group, source)
        except StopSignalError:
            raise
        except LoginError:
            draft.report['validation_hold'] = True
        if retain_for_submit and draft.report['submission_ready']:
            cleanup = False
            session.retained_for_submit = True
        return draft
    except StopSignalError:
        cleanup = False
        raise
    finally:
        # PREPARE 종료나 검증 실패 시 이 실행에서 담은 행만 삭제한다.
        if cleanup and session.created_row:
            cleanup_bofeel(session)


def draft_amounts(draft, vendor='bofeel'):
    """주문서 초안의 결제금액·배송비. 값이 정확히 하나씩이고 숫자일 때만 돌려준다."""
    if vendor == 'eroum':
        if isinstance(draft.report.get('amounts'), dict):
            return draft.report['amounts'].copy()
        amounts = [values(draft.fields, key) for key in ('od_price', 'od_send_cost', 'od_installation_cost', 'od_send_cost2')]
        if any(len(v) != 1 or not re.fullmatch(r'\d{1,15}', v[0]) for v in amounts):
            return None
        product, delivery, installation, extra = (int(v[0]) for v in amounts)
        return {'settlePrice': product + delivery + installation + extra, 'deliveryCharge': delivery + extra,
                'installationCharge': installation, 'remoteAreaCharge': extra}
    settle, delivery = values(draft.fields, 'settlePrice'), values(draft.fields, 'totalDeliveryCharge')
    if len(settle) != 1 or len(delivery) != 1 or not re.fullmatch(r'\d{1,15}', settle[0]) or not re.fullmatch(r'\d{1,15}', delivery[0]):
        return None
    return {'settlePrice': int(settle[0]), 'deliveryCharge': int(delivery[0])}


def check_approved_amount(draft, approved, vendor='bofeel'):
    """2단계(제출) 주문서 금액이 사람이 승인한 1단계 금액과 같은지 본다. 다르면 제출 전에 HOLD한다."""
    keys = {'settlePrice', 'deliveryCharge'} | ({'installationCharge', 'remoteAreaCharge', 'paymentMethod'} if vendor == 'eroum' else set())
    if (not isinstance(approved, dict) or set(approved) != keys or
            any(type(approved[k]) is not int or approved[k] < 0 for k in keys - {'paymentMethod'})):
        raise LoginError('승인된 첫 단계 금액 정보 없음')
    current = draft_amounts(draft, vendor)
    if vendor == 'eroum' and current is not None:
        current['paymentMethod'] = one(draft.fields, 'od_settle_case')
        if approved['paymentMethod'] != '월 마감 정산' or approved['installationCharge'] != 0 or approved['remoteAreaCharge'] != 0:
            raise LoginError('이로움 첫 제출 결제·설치비·도서산간비 범위 초과')
    if current is None:
        raise LoginError('주문서 결제금액 형식 미확인')
    if current != approved:
        raise LoginError('승인 금액과 주문서 금액 불일치')


def emit(value):
    print(json.dumps(value, ensure_ascii=False), flush=True)


def safe_failure(error, stage):
    # 예외 원문은 HTML·고객정보를 포함할 수 있어 고정 코드만 공개한다.
    kind = 'StopSignalError' if isinstance(error, StopSignalError) else 'LoginError' if isinstance(error, LoginError) else 'InternalError'
    code = 'EMPTY_CART_UNVERIFIED' if isinstance(error, LoginError) and str(error) == '빈 장바구니 미확인: 변경 없이 중단' else kind
    # LoginError 문구는 모두 코드에 고정된 문장이라(동적 값 없음) 운영 진단용으로 덧붙인다.
    detail = ''
    if isinstance(error, LoginError) and code == 'LoginError':
        message = str(error)
        if message and len(message) <= 60 and not any(ch.isdigit() for ch in message) and '@' not in message:
            detail = f' ({message})'
    return f'HTTP 준비 중단 [{stage}:{code}]{detail}. 자동 재시도 없이 장바구니 확인이 필요합니다.'


def workbook_problem(group):
    center = [row for row in group.get('rows', []) if row.get('centerQueueId')]
    ordinary = [row for row in group.get('rows', []) if not row.get('centerQueueId')]
    if center:
        if len({row.get('lineNo') for row in group['rows']}) != len(group['rows']):
            return '작업 행 번호가 중복되어 있습니다.'
        for row in center:
            if type(row.get('sourceLineNo')) is not int or row['sourceLineNo'] < 1 or not re.fullmatch(r'20\d{6}', str(row.get('sourceDate', ''))):
                return '센터 행의 원본 날짜·행 정보가 없습니다.'
            original = dict(row)
            original.pop('centerQueueId')
            problem = workbook_problem({'filename': row.get('sourceFile'), 'selectedSheet': row.get('selectedSheet'),
                                        'sourceWorkbook': row.get('sourceWorkbook'), 'rows': [original]})
            if problem:
                return problem
        if not ordinary:
            return None
        group = dict(group, rows=ordinary)
    source = group.get('sourceWorkbook')
    if not isinstance(source, dict) or not isinstance(group.get('filename'), str) or not group['filename'] or source.get('filename') != group['filename']:
        return '파일의 시트 정보가 없거나 파일명이 다릅니다. 다시 업로드해 주세요.'
    sheets = source.get('sheets')
    if not isinstance(sheets, list) or not sheets or any(not isinstance(sheet, dict) or
            not isinstance(sheet.get('name'), str) or not sheet['name'] or
            sheet.get('state') not in ('visible', 'hidden', 'veryHidden') for sheet in sheets):
        return '파일의 시트 목록이 올바르지 않습니다.'
    if len({sheet['name'] for sheet in sheets}) != len(sheets):
        return '파일의 시트 이름이 중복되어 있습니다.'
    selected = group.get('selectedSheet')
    if not isinstance(selected, str) or not selected:
        return '처리 시트 미선택: 사람이 시트를 확인해야 합니다.'
    if not any(sheet['name'] == selected and sheet['state'] == 'visible' for sheet in sheets):
        return '선택한 시트가 파일에 없거나 숨김 상태입니다.'
    if not group.get('rows') or any(row.get('sourceSheet') != selected for row in group['rows']):
        return '주문 행의 출처 시트와 선택한 시트가 다릅니다.'
    return None


def run(vendor, groups, env, session_factory=QueueSession, execution_mode='PREPARE'):
    if execution_mode == 'SUBMIT' and (env.get('ENABLE_B2B_HTTP_SUBMIT') != 'true' or not submit_vendor_allowed(vendor, env) or
            vendor == 'eroum' and env.get('EROUM_REFERENCE_PAYMENT_CONFIRMED') != 'true'):
        emit({'event': 'prepared', 'submissionReady': False,
              'details': [{'lineNo': row['lineNo'], 'status': 'HOLD', 'vendor': vendor,
                           'reason': 'HTTP 제출 스위치·허용 업체 목록·기존 결제방식 확인 설정을 확인하지 못했습니다.'}
                          for group in groups for row in group['rows']]})
        return
    problem = next((issue for group in groups if (issue := workbook_problem(group))), None)
    if problem:
        emit({'event': 'prepared', 'submissionReady': False, 'reason': problem,
              'details': [{'lineNo': row['lineNo'], 'status': 'HOLD', 'vendor': vendor, 'reason': problem}
                          for group in groups for row in group['rows']]})
        return
    if env.get('ENABLE_B2B_HTTP_CART') != 'true':
        emit({'event': 'prepared', 'details': [], 'reason': 'HTTP 준비 기능이 꺼져 있습니다.', 'submissionReady': False})
        return
    if vendor == 'eroum' and env.get('ENABLE_EROUM_HTTP_PREPARE') != 'true':
        emit({'event': 'prepared', 'submissionReady': False, 'reason': '이로움 HTTP 준비 기능이 꺼져 있습니다.',
              'details': [{'lineNo': row['lineNo'], 'status': 'HOLD', 'vendor': vendor,
                           'reason': '이로움 HTTP 준비 기능이 꺼져 있습니다.'} for group in groups for row in group['rows']]})
        return
    prefix = 'EROUM' if vendor == 'eroum' else 'BOFEEL'
    username, password = env.get(prefix + '_LOGIN_ID'), env.get(prefix + '_LOGIN_PASSWORD')
    if not username or not password:
        # 없는 키 이름만 알린다(값 없음). 이름에는 숫자·@가 없어 화면 사유에 그대로 보인다.
        missing = [key for key, value in ((prefix + '_LOGIN_ID', username), (prefix + '_LOGIN_PASSWORD', password)) if not value]
        raise LoginError('업체 로그인 설정 누락: ' + ', '.join(missing))
    if not groups or len(groups) > 30 or sum(len(g['rows']) for g in groups) > 30:
        raise LoginError('실행당 준비 범위 초과')
    if vendor == 'eroum' and execution_mode == 'SUBMIT' and (len(groups) != 1 or len(groups[0]['rows']) != 1):
        raise LoginError('이로움 제출은 프로세스당 한 배송지 한 상품 행만 허용')
    session = session_factory(vendor, submit_mode=True) if session_factory is QueueSession and execution_mode == 'SUBMIT' else session_factory(vendor)
    drafts = []
    stop_requested = False
    stage = 'LOGIN'
    try:
        # 공급 업체당 이 프로세스 전체에서 한 번만 로그인한다.
        session.login(username, password)
        stage = 'INITIAL_CART'
        parse_cart(vendor, session.cart_html).require_empty()
        stage = 'PREPARE_GROUP'
        source, objects = None, {}
        if vendor == 'eroum':
            source = session.read_preparation('/shop/simple_order.php')
            if '로그아웃' not in source:
                raise LoginError('주문서 로그인 상태 미확인')
            for group in groups:
                for row in group['rows']:
                    check_mapping(vendor, row)
                    key = row['mapping']['productId']
                    if key not in objects:
                        if execution_mode == 'SUBMIT':
                            session.check_purchase(row['mapping'])
                        objects[key] = session.catalog_object(row['mapping'])
        details = []
        interrupted = False
        for index, group in enumerate(groups):
            current_amounts = current_reason = None
            try:
                draft = (prepare_eroum_group(session, group, source, objects) if vendor == 'eroum'
                         else prepare_bofeel_group(session, group, retain_for_submit=execution_mode == 'SUBMIT' and len(groups) == 1))
                drafts.append(draft)
                current_amounts = draft_amounts(draft, vendor) if draft.report.get('totals_match') is True else None
                # 이로움 금액 보류 사유(고정 문구)를 화면에 그대로 보여 준다. 예: 추가 도서산간비 사람 확인.
                current_reason = draft.report.get('validation_reason') if vendor == 'eroum' else None
                if draft.report.get('submission_ready') is not True:
                    raise LoginError('금액·결제·동의 검증 보류')
                amounts = draft_amounts(draft, vendor)
                if execution_mode == 'SUBMIT':
                    check_approved_amount(draft, group.get('approvedAmount'), vendor)
                    if vendor == 'eroum':
                        from eroum_submission_contract import validate_draft
                        from http_submission import validate_request, ENDPOINTS
                        validate_draft(draft)
                        validate_request(vendor, ENDPOINTS[vendor], 'POST', draft.fields, draft.expected_fields, totals_verified=True)
                for row in group['rows']:
                    details.append({'lineNo': row['lineNo'], 'status': 'READY', 'productId': row['mapping']['productId'],
                        'quantity': row['quantity'], 'vendor': vendor, 'orderGroup': index + 1,
                        'addressMode': group['addressMode'], 'submissionReady': vendor == 'bofeel' or execution_mode == 'SUBMIT', **(amounts or {}),
                        **({'paymentMethod': one(draft.fields, 'od_settle_case')} if vendor == 'eroum' else {}),
                        'reason': 'HTTP 금액·배송비·결제·동의·신규 배송지 대조 완료. 실제 제출 잠금은 별도입니다.' +
                                  (f" 결제금액 {one(draft.fields, 'settlePrice')}원, 배송비 {one(draft.fields, 'totalDeliveryCharge')}원."
                                   if vendor == 'bofeel' and len(values(draft.fields, 'settlePrice')) == len(values(draft.fields, 'totalDeliveryCharge')) == 1 and re.fullmatch(r'\d+', one(draft.fields, 'settlePrice')) and re.fullmatch(r'\d+', one(draft.fields, 'totalDeliveryCharge')) else
                                   f" 결제: 월 마감 정산, 설치비 {amounts['installationCharge']}원, 도서산간비 {amounts['remoteAreaCharge']}원." if vendor == 'eroum' and amounts else '')})
            except Exception as error:
                interrupted = True
                stop_requested = isinstance(error, StopSignalError)
                if stop_requested:
                    persist_login_stop()
                # 실패 뒤 다음 그룹 요청을 보내지 않는다. 원문·예외에는 고객정보가 섞일 수 있다.
                for pending_index, pending in enumerate(groups[index:], start=index):
                    for row in pending['rows']:
                        details.append({'lineNo': row['lineNo'], 'status': 'HOLD', 'vendor': vendor,
                                        'orderGroup': pending_index + 1,
                                        **(current_amounts if pending_index == index and current_amounts else {}),
                                        'reason': ((current_reason if isinstance(current_reason, str) and current_reason
                                                    else safe_failure(error, 'PREPARE_GROUP')) if pending_index == index else
                                                   '앞 묶음 실패로 준비하지 않음. 장바구니 확인 후 다시 준비해야 합니다.')})
                break
        if vendor == 'eroum' and not interrupted:
            session.get_cart().require_empty()
        preparation_ready = (not interrupted and len(groups) == len(drafts) and
                            all(d.report.get('submission_ready') is True for d in drafts))
        submission_ready = preparation_ready and (vendor == 'bofeel' or execution_mode == 'SUBMIT')
        emit({'event': 'prepared', 'details': details, 'submissionReady': submission_ready,
              'preparationReady': preparation_ready,
              'loginStop': stop_requested, 'loginStopReason': 'stop_signal' if stop_requested else 'uncertain',
              'sourceKey': groups[0]['rows'][0]['sourceKey'] if len(groups) == 1 and len(groups[0]['rows']) == 1 else '',
              'sourceKeys': [r['sourceKey'] for r in groups[0]['rows']] if len(groups) == 1 else [],
              'finalEmpty': not interrupted and session.created_row is None,
              'cartVerified': not interrupted})
        # 금액 검증 뒤에도 부모의 증명·원장·행 잠금 승인이 필요하다.
        if execution_mode == 'SUBMIT' and len(groups) == 1 and submission_ready and env.get('ENABLE_B2B_HTTP_SUBMIT') == 'true':
            stage = 'SUBMIT_COMMAND'
            command = json.loads(sys.stdin.readline(4097) or '{}')
            if command.get('submit') is True and command.get('sourceKeys', [command.get('sourceKey')]) == [r['sourceKey'] for r in groups[0]['rows']]:
                result = submit_prepared(session, drafts[0], authorized=True, environ=env)
                emit({'event': 'submitted', **result})
    except Exception as error:
        stop_requested = isinstance(error, StopSignalError)
        if stop_requested:
            persist_login_stop()
        reason = safe_failure(error, stage)
        emit({'event': 'prepared', 'submissionReady': False, 'reason': reason,
              'loginStop': stop_requested or (stage == 'LOGIN' and not (isinstance(error, LoginTransportError) and session.login_stage == 'login_form')),
              'loginStopReason': 'stop_signal' if stop_requested else getattr(error, 'kind', 'uncertain') if stage == 'LOGIN' else 'uncertain',
              'details': [{'lineNo': row['lineNo'], 'status': 'HOLD', 'vendor': vendor, 'reason': reason}
                          for group in groups for row in group['rows']]})
    finally:
        try:
            if vendor == 'bofeel' and getattr(session, 'retained_for_submit', False) and session.created_row and not getattr(session, 'submission_attempted', False) and not stop_requested:
                # 부모가 승인하지 않은 보관 행만 한 번 정리한다. 전송 뒤나 중단 신호 뒤에는 추가 요청하지 않는다.
                cleanup_bofeel(session, groups[0]['rows'][0]['mapping'], sum(r['quantity'] for r in groups[0]['rows']))
        finally:
            for draft in drafts:
                draft.clear()
                draft.expected_fields.clear()
                if hasattr(draft, 'eroum_source'):
                    draft.eroum_source = ''
                if hasattr(draft, 'eroum_product_name'):
                    draft.eroum_product_name = ''
            session.clear()


def main():
    parser = argparse.ArgumentParser(description='B2B 주문 행의 제출 없는 HTTP 준비')
    parser.add_argument('--vendor', choices=('eroum', 'bofeel'), required=True)
    args = parser.parse_args()
    try:
        payload = json.loads(sys.stdin.readline(1_000_001))
        run(args.vendor, payload['groups'], os.environ, execution_mode=payload.get('executionMode', 'PREPARE'))
        return 0
    except Exception as error:
        if isinstance(error, StopSignalError):
            persist_login_stop()
        emit({'event': 'prepared', 'details': [], 'submissionReady': False,
              'loginStop': isinstance(error, StopSignalError), 'loginStopReason': 'stop_signal',
              'reason': safe_failure(error, 'INPUT_OR_CLEANUP')})
        return 1


if __name__ == '__main__':
    raise SystemExit(main())
