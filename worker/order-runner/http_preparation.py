"""고정 시험 상품의 HTTP 주문서 초안. 주문 전송과 운영 큐 접근은 없다."""
import argparse
import gzip
import json
import os
import urllib.error
import urllib.parse
import urllib.request

from http_cart import CartSession, Document, PRODUCTS, parse_cart
from http_login_draft import LoginError, ScreenChangedError, StopSignalError, check_stop_signal


class PreparationSession(CartSession):
    def __init__(self, vendor):
        super().__init__(vendor)
        self.read_once = set()

    def read_preparation(self, path, fields=None):
        """승인된 조회만 허용한다. 상품 검사·검색은 응답 유실에도 반복하지 않는다."""
        if not self.authenticated or self.vendor != 'eroum':
            raise LoginError('이로움 인증 확인 후 조회만 허용')
        if fields is None:
            if path not in ('/shop/simple_order.php', '/shop/orderinquiry.php'):
                raise LoginError('조회 경로 범위 밖')
        else:
            if path != '/shop/ajax.get_item.php':
                raise LoginError('조회 POST 경로 범위 밖')
            if fields == [('it_id', PRODUCTS['eroum'][0])]:
                key = 'item'
            elif fields == [('keyword', 'DYJ-03'), ('contain', 'true'),
                            ('searchIn[]', 'it_name'), ('searchIn[]', 'it_model'),
                            ('searchIn[]', 'id'), ('searchIn[]', 'it_name_no_space')]:
                key = 'search'
            else:
                raise LoginError('상품 검사·검색 필드 범위 밖')
            if key in self.read_once:
                raise LoginError('상품 조회 재전송 금지')
            self.read_once.add(key)
        request = urllib.request.Request(self.origin + path,
            data=urllib.parse.urlencode(fields).encode() if fields is not None else None,
            headers={'User-Agent': 'Mozilla/5.0', 'Referer': self.origin + '/shop/simple_order.php',
                     'Origin': self.origin, 'X-Requested-With': 'XMLHttpRequest',
                     'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8'})
        try:
            response = self.opener.open(request, timeout=30)
        except urllib.error.HTTPError as exc:
            response = exc
        with response:
            self.trace.append({'method': request.get_method(), 'path': path, 'status': response.code})
            if response.code != 200:
                raise LoginError('조회 응답 미확인: 재전송 없이 중단')
            raw = response.read()
            if response.headers.get('Content-Encoding', '').lower() == 'gzip':
                raw = gzip.decompress(raw)
            text = raw.decode(response.headers.get_content_charset() or 'utf-8', errors='replace')
            check_stop_signal(text)
            return text

    def order_identifiers(self):
        text = self.read_preparation('/shop/orderinquiry.php')
        if '로그아웃' not in text:
            raise LoginError('주문내역 인증 미확인')
        ids = set()
        for node in Document(text).root.all('a'):
            query = urllib.parse.parse_qs(urllib.parse.urlsplit(node.attrs.get('href', '')).query)
            ids.update(query.get('od_id', []))
        if not ids:
            raise LoginError('주문내역 첫 페이지 식별자 미확인')
        return ids


def prepare_eroum(session, recipient):
    """12-30 이로움 화면 변경으로 예전 고정 시험 초안(구 주문서 줄 형식)은 쓰지 않는다. 요청 없이 멈춘다.
    실제 준비는 http_queue(eroum_order_form)만 사용한다."""
    raise ScreenChangedError('이로움 예전 고정 시험 준비 경로 사용 중지')


def prepare_bofeel(session, recipient):
    initial = parse_cart('bofeel', session.cart_html)
    initial.require_empty()
    cart = session.add_one(initial)
    draft = None
    cleanup_allowed = True
    try:
        draft = session.order_draft(recipient)
        report = draft.safe_summary()
        if not report['valid']:
            raise LoginError('보필 상품·직접 입력 필드 대조 실패')
    except StopSignalError:
        cleanup_allowed = False
        raise
    finally:
        if draft:
            draft.clear()
        if cleanup_allowed and session.created_row:
            current = session.get_cart()
            row = current.require_single(*PRODUCTS['bofeel'])
            if row != session.created_row:
                raise LoginError('시험 행 식별자 변경: 삭제 중단')
            session.delete_row(current, row)
            session.get_cart().require_empty()
    return dict(draft=report, final_empty=True, cart_matched=bool(cart.rows))


def main(argv=None, environ=None):
    env = os.environ if environ is None else environ
    if env.get('ENABLE_B2B_HTTP_CART') != 'true':
        print(json.dumps({'enabled': False, 'site_requests': 0}, ensure_ascii=False))
        return 0
    parser = argparse.ArgumentParser(description='고정 시험 상품의 제출 없는 HTTP 준비')
    parser.add_argument('--vendor', choices=('eroum', 'bofeel'), required=True)
    args = parser.parse_args(argv)
    prefix = 'EROUM' if args.vendor == 'eroum' else 'BOFEEL'
    username, password = env.get(prefix + '_LOGIN_ID'), env.get(prefix + '_LOGIN_PASSWORD')
    if not username or not password:
        print('로그인 secret 설정 누락: 요청 없이 중단')
        return 1
    if args.vendor == 'eroum':
        print('이로움 고정 시험 준비는 12-30 화면 변경으로 중지: 요청 없이 중단')
        return 1
    recipient = dict(name='시험', phone='010-0000-0000', postcode='04524',
                     address='서울특별시 중구 세종대로 110', detail='시험', memo='시험 입력 제출 안 함')
    session = PreparationSession(args.vendor)
    try:
        session.login(username, password)
        result = (prepare_eroum if args.vendor == 'eroum' else prepare_bofeel)(session, recipient)
        print(json.dumps(result, ensure_ascii=False))
        return 0
    except Exception:
        # 서버 본문·secret이 예외에 포함될 수 있어 원문을 출력하지 않는다.
        print('HTTP 준비 실패: 재시도 없이 중단, 장바구니 상태 확인 필요')
        return 1
    finally:
        session.clear()


if __name__ == '__main__':
    raise SystemExit(main())
