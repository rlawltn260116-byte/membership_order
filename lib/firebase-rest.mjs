// 토큰은 매 요청마다 SDK에서 얻는다. URL이나 오류에 토큰을 기록하지 않는다.
export async function authenticatedRequest(base, path, init, currentUser, fetcher = fetch) {
  const user = currentUser();
  if (!user) throw new Error('Google 로그인이 필요합니다.');
  const token = await user.getIdToken();
  if (currentUser() !== user) throw new Error('로그인 계정이 변경되었습니다. 다시 시도해 주세요.');
  const url = new URL(`${base}/${path}.json`);
  url.searchParams.set('auth', token);
  let response;
  try {
    response = await fetcher(url.toString(), { ...init, cache: 'no-store', referrerPolicy: 'no-referrer' });
  } catch {
    throw new Error('Firebase 연결에 실패했습니다. 네트워크를 확인해 주세요.');
  }
  if (currentUser() !== user) {
    const reading = !init?.method || ['GET', 'HEAD'].includes(init.method.toUpperCase());
    throw new Error(reading ? '로그인 계정이 변경되었습니다. 다시 시도해 주세요.' : '로그인 계정이 변경되었습니다. 저장됐을 수 있으므로 재시도 전에 목록에서 결과를 확인해 주세요.');
  }
  if (response.status === 401 || response.status === 403) {
    throw new Error('접근 권한이 없습니다. 다시 로그인하거나 관리자에게 허용 계정을 확인해 주세요.');
  }
  return response;
}
