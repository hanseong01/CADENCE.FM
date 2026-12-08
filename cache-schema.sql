-- cadence-cache: 곡 → BPM 조회 결과 캐시. 사람(이용자)에 대한 정보는 넣지 않음
CREATE TABLE IF NOT EXISTS bpm_cache (
  k TEXT PRIMARY KEY,      -- "b|정규화한제목|정규화한가수"
  body TEXT NOT NULL,      -- /bpm 이 돌려준 JSON
  until INTEGER NOT NULL   -- 이 시각(ms)까지 유효
);
