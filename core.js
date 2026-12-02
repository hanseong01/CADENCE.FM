// 추천 규칙 모음. 값과 이유는 CONFIG에만 두고, 화면 코드는 여기를 호출만 한다.
(function (g) {
  const CONFIG = {
    refPace: 6.5,       // 기준 페이스(분/km): 참고한 러닝 앱 캡처 속 러너 대부분이 5'40"~6'30"
    refSpm: 160,        // 기준 케이던스: 조깅 150~170 spm 범위의 중간 부근
    spmPerMinute: 6,    // 페이스가 1분/km 빨라질 때 늘릴 spm. 개인차가 커서 직접 입력도 허용
    minSpm: 140, maxSpm: 195,
    tolerance: 7,       // 목표 BPM 허용 오차. 너무 좁으면 후보가 거의 없음
    songMinutes: 3.5,   // 곡당 평균 길이(구간별 곡 수 계산용)
    maxSongs: 12, analyzeLimit: 24, // 미리듣기 분석은 무거우므로 후보 수 제한
    weights: { fit: 1, beat: 0.4 }, // beat: 야외 소음에서도 박자가 또렷한 곡 가점
    minPartLevel: 0.2,  // 30초 중 소리가 이 비율 밑으로 떨어지는 구간이 있으면 제외(무음·약한 인트로)
    rmsLow: 0.05, rmsHigh: 0.12,    // 에너지 구분 기준: 대략값, 실제 곡으로 조정 필요
  };
  // off: 기준 케이던스에 더하거나 뺄 spm. segs: 구간 순서(워밍업→본운동→쿨다운)와 시간 비율(f)
  const PRESETS = {
    warmup:   { name: '워밍업',     desc: '몸을 깨우는 아주 가벼운 걷기·달리기', segs: [{ n: '워밍업', f: 1, off: -10 }] },
    easy:     { name: '가볍게 조깅', desc: '옆 사람과 대화가 되는 편한 속도',   segs: [{ n: '워밍업', f: .15, off: -10 }, { n: '본운동', f: .7, off: 0 }, { n: '쿨다운', f: .15, off: -12 }] },
    tempo:    { name: '템포런',     desc: '숨이 조금 찰 정도로 꾸준히 달리기',  segs: [{ n: '워밍업', f: .2, off: -10 }, { n: '본운동', f: .6, off: 8 }, { n: '쿨다운', f: .2, off: -12 }] },
    interval: { name: '인터벌',     desc: '빠르게 달리고 천천히 쉬기를 반복',   segs: [{ n: '워밍업', f: .2, off: -10 }, { n: '본운동', f: .6, off: 14 }, { n: '쿨다운', f: .2, off: -12 }] },
    cooldown: { name: '쿨다운',     desc: '운동 뒤 심박을 내리는 천천히 걷기',  segs: [{ n: '쿨다운', f: 1, off: -14 }] },
  };
  const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
  const cadenceFromPace = (p) => clamp(Math.round(CONFIG.refSpm + (CONFIG.refPace - p) * CONFIG.spmPerMinute), CONFIG.minSpm, CONFIG.maxSpm);
  const targetBpm = (spm, off) => clamp(Math.round(spm + off), 60, CONFIG.maxSpm);
  // 곡 BPM이 목표와 같거나 절반·두 배(하프타임·더블타임)여도 인정. BPM이 없으면 null(만들어 내지 않음)
  function bpmMatch(songBpm, target) {
    if (!(songBpm > 0)) return null;
    let best = null;
    for (const [mul, label] of [[1, ''], [2, '두 배 박자로'], [.5, '절반 박자로']]) {
      const d = Math.abs(songBpm * mul - target);
      if (!best || d < best.diff) best = { diff: d, mul, label };
    }
    return best;
  }
  const beatScore = (clar) => (clar > 0 ? clamp((clar - 1) / 3, 0, 1) : 0);
  function scoreSong(s, target) {
    const m = bpmMatch(s.bpm, target);
    if (!m || m.diff > CONFIG.tolerance) return null;
    if (s.parts && Math.min(...s.parts) < CONFIG.minPartLevel) return null;
    return { m, score: (1 - m.diff / CONFIG.tolerance) * CONFIG.weights.fit + CONFIG.weights.beat * (s.beat || 0) };
  }
  const energyLabel = (rms) => (rms > 0 ? (rms < CONFIG.rmsLow ? '낮음' : rms < CONFIG.rmsHigh ? '보통' : '높음') : null);
  function buildPlan(songs, segs, spm, minutes) {
    const used = new Set(), out = { segs: [], noBpm: songs.filter((s) => !(s.bpm > 0)) };
    let left = CONFIG.maxSongs;
    for (const sg of segs) {
      const target = targetBpm(spm, sg.off);
      const want = Math.min(left, Math.max(1, Math.round(minutes * sg.f / CONFIG.songMinutes)));
      const picks = songs.filter((s) => !used.has(s.id)).map((s) => ({ s, r: scoreSong(s, target) }))
        .filter((x) => x.r).sort((a, b) => b.r.score - a.r.score).slice(0, want);
      picks.forEach((x) => used.add(x.s.id)); left -= picks.length;
      out.segs.push({ name: sg.n, off: sg.off, target, picks: picks.map((x) => ({ song: x.s, m: x.r.m })) });
    }
    return out;
  }
  const api = { CONFIG, PRESETS, cadenceFromPace, targetBpm, bpmMatch, beatScore, scoreSong, energyLabel, buildPlan };
  if (typeof module !== 'undefined') module.exports = api; else g.RB = api;
})(this);
