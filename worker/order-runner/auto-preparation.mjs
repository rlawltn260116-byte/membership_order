// 이로움 준비는 운영 적용을 별도로 결정할 때까지 기본 꺼짐이다. 제출 허용과 무관하다.
export function autoPreparationChannels(eroumEnabled) {
  return eroumEnabled === 'true' ? ['보필', '이로움'] : ['보필'];
}
