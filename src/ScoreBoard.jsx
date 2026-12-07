import { useMemo, useState } from 'react';
import { GRADE_TABLE, PARTICIPATION_ROUND, studentStatus } from './scoring.js';

// 반별 명렬표에서 바로 채점: 학생마다 회차별 체크 칸을 눌러 성공 개수를 넣으면 바로 저장되고,
// 칸을 다 채운 회차 수로 성취도(A 10 / B 8 / C 6 / 미참여 4)가 자동으로 나옴.
export default function ScoreBoard({ classes, rounds, rules, scores, submissions, ready, saving, onSet, onOpenVideo, onExport }) {
  const classNames = useMemo(() => [...new Set([...classes.map((c) => c.name), ...scores.map((x) => x.className)])].filter(Boolean), [classes, scores]);
  const [picked, setPicked] = useState('');
  const [genderPick, setGenderPick] = useState({}); // 명렬표에 성별이 없는 학생을 화면에서 고른 값
  const className = classNames.includes(picked) ? picked : classNames[0] || '';
  const cls = classes.find((c) => c.name === className);

  const rows = useMemo(() => {
    if (!className) return [];
    const extra = scores.filter((x) => x.className === className && !(cls?.students || []).includes(x.student)).map((x) => x.student);
    const names = [...(cls?.students || []), ...new Set(extra)];
    return names.map((name) => {
      const inRoster = !!cls?.students?.includes(name);
      const st = studentStatus({ className, name, gender: cls?.genders?.[name] || genderPick[`${className}|${name}`] || '', rounds, rules, scores, submissions });
      return { name, no: inRoster ? cls.numbers?.[name] ?? '' : '', inRoster, ...st };
    });
  }, [className, cls, rounds, rules, scores, submissions, genderPick]);

  const tally = GRADE_TABLE.map((g) => ({ ...g, n: rows.filter((r) => r.grade.level === g.level).length }));
  const pendingCount = rows.filter((r) => r.pending).length;

  const setCount = (row, cell, n) => {
    if (cell.max == null) return;
    const next = Math.max(0, Math.min(cell.max, cell.count === n ? n - 1 : n));
    onSet({ className, student: row.name, round: cell.round, gender: row.gender, count: next, max: cell.max });
  };
  const toggleJoin = (row) => onSet({ className, student: row.name, round: PARTICIPATION_ROUND, gender: row.gender, count: row.participated ? 0 : 1, max: 1 });

  return (
    <>
      {!ready && <p className="cb-warn">⚠️ 점수를 저장할 표가 아직 없습니다. 수파베이스 SQL Editor 에서 <code>supabase/catchball_v4_scores.sql</code> 을 실행해 주세요.</p>}
      {classNames.length === 0 ? <p className="cb-note">명렬표를 넣으면 여기에 반별 채점표가 나옵니다.</p> : (
        <>
          <div className="cb-round-tabs">
            {classNames.map((cn) => <button key={cn} type="button" className={className === cn ? 'on' : ''} onClick={() => setPicked(cn)}>{cn}</button>)}
          </div>
          <p className="cb-note" style={{ margin: '0 0 8px' }}>
            칸을 누르면 그 개수까지 채워지고 바로 저장됩니다(같은 칸을 다시 누르면 하나 줄어듦). 칸을 다 채운 회차가 <b>성공</b>입니다.
            {' '}{tally.map((g) => `${g.level} ${g.n}명`).join(' · ')}{pendingCount ? ` · 채점 안 한 영상이 있는 학생 ${pendingCount}명` : ''}{saving ? ' · 저장 중...' : ''}
          </p>
          <div className="cb-board">
            {rows.map((row) => (
              <div key={row.name} className={`cb-board-row grade-${row.grade.points}`}>
                <div className="cb-board-who">
                  <span className="cb-board-no">{row.no}</span>
                  <b>{row.name}</b>
                  {row.gender ? <span className="cb-sub">{row.gender}</span> : (
                    <span className="cb-gender">
                      {['남', '여'].map((g) => <button key={g} type="button" onClick={() => setGenderPick((m) => ({ ...m, [`${className}|${row.name}`]: g }))}>{g}</button>)}
                    </span>
                  )}
                  {!row.inRoster && <span className="cb-sub">(명렬표에 없음)</span>}
                </div>
                {row.rounds.map((cell) => (
                  <div key={cell.round} className={`cb-board-cell ${cell.done ? 'done' : ''}`}>
                    <span className="cb-board-round">{cell.round}{cell.max != null ? ` ${Math.min(cell.count ?? 0, cell.max)}/${cell.max}` : ''}{cell.done ? ' ✅' : ''}</span>
                    {cell.max == null ? <span className="cb-sub">성별을 먼저 고르세요</span> : (
                      <span className="cb-tally small">
                        {Array.from({ length: cell.max }, (_, k) => k + 1).map((n) => (
                          <button key={n} type="button" className={n <= (cell.count ?? 0) ? 'on' : ''} disabled={!ready} onClick={() => setCount(row, cell, n)} aria-label={`${row.name} ${cell.round} ${n}개`}>{n <= (cell.count ?? 0) ? '✓' : n}</button>
                        ))}
                      </span>
                    )}
                    {cell.subs.length > 0 && <button type="button" className={`cb-link cb-board-video ${cell.score ? '' : 'todo'}`} onClick={() => onOpenVideo(cell.subs[0])}>{cell.subs.some((x) => x.reviewFlag) ? '🚩 ' : ''}▶ 영상{cell.subs.length > 1 ? ` ${cell.subs.length}` : ''}{cell.score ? '' : ' (채점 전)'}</button>}
                  </div>
                ))}
                <div className="cb-board-grade">
                  <span className="cb-board-level">{row.grade.level === '기본점수' ? '미참여' : row.grade.level}</span>
                  <b>{row.grade.points}점</b>
                  <span className="cb-sub">성공 {row.successes}개</span>
                  <button type="button" className="cb-board-join" disabled={!ready} onClick={() => toggleJoin(row)} title="참여/미참여를 직접 바꾸기">{row.participated ? '참여' : '미참여'}{row.forced ? '' : ' (자동)'}</button>
                </div>
              </div>
            ))}
          </div>
          <p className="cb-note">
            채점 기준: 성공 2개 = A 10점 · 1개 = B 8점 · 0개(참여) = C 6점 · 자율 미참여 = 기본점수 4점.
            영상을 냈거나 체크한 기록이 있으면 참여로 봅니다. 영상 없이 참여한 학생은 오른쪽 <b>미참여 (자동)</b>을 눌러 참여로 바꾸세요.
            <button type="button" className="cb-link" style={{ marginLeft: 8 }} onClick={onExport}>📥 엑셀로 내려받기</button>
          </p>
        </>
      )}
    </>
  );
}
