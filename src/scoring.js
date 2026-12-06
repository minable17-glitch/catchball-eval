// 성취도 자동 채점: 회차(수행평가 1·2 = 직선·뜬공)마다 체크 칸을 다 채우면 "성공 영상" 1개.
//   성공 2개 → A 10점 / 1개 → B 8점 / 0개(참여했으나 미달) → C 6점 / 자율 미참여 → 기본점수 4점
import { maxFor } from './api.js';

export const PARTICIPATION_ROUND = '__참여'; // 참여 여부를 선생님이 직접 정했을 때 점수 표에 남기는 표시 (count 1 = 참여, 0 = 미참여)
export const GRADE_TABLE = [
  { level: 'A', points: 10, label: '2개 성공' },
  { level: 'B', points: 8, label: '1개 성공' },
  { level: 'C', points: 6, label: '참여했으나 미달' },
  { level: '기본점수', points: 4, label: '자율 미참여' },
];

export function gradeFor(successes, participated) {
  if (!participated) return GRADE_TABLE[3];
  if (successes >= 2) return GRADE_TABLE[0];
  if (successes === 1) return GRADE_TABLE[1];
  return GRADE_TABLE[2];
}

/**
 * 학생 한 명의 채점 상태.
 * @param scores      [{className, student, round, gender, count, max}]
 * @param submissions [{className, student1, student2, round}]
 * @returns { gender, rounds:[{round, max, count, done, score, subs}], successes, participated, forced, pending, grade }
 */
export function studentStatus({ className, name, gender: rosterGender = '', rounds, rules, scores, submissions }) {
  const mine = scores.filter((s) => s.className === className && s.student === name);
  const gender = rosterGender || mine.find((s) => s.gender)?.gender || '';
  const mySubs = submissions.filter((s) => s.className === className && (s.student1 === name || s.student2 === name));
  const cells = rounds.map((round) => {
    const score = mine.find((s) => s.round === round) || null;
    const max = maxFor(rules, round, gender);
    const count = score ? score.count : null;
    return { round, max, count, done: max != null && count != null && count >= max, score, subs: mySubs.filter((s) => s.round === round) };
  });
  const successes = cells.filter((c) => c.done).length;
  const mark = mine.find((s) => s.round === PARTICIPATION_ROUND) || null;
  const auto = cells.some((c) => c.score) || mySubs.length > 0;
  const participated = mark ? mark.count >= 1 : auto;
  const pending = cells.some((c) => c.subs.length > 0 && !c.score); // 영상은 냈는데 아직 채점 안 한 회차가 있음
  return { gender, rounds: cells, successes, participated, forced: !!mark, pending, grade: gradeFor(successes, participated) };
}
