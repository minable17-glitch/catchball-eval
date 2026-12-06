-- ============================================================
-- 캐치볼 평가 v5: 회차를 잘못 골라 낸 영상을 다른 회차로 옮기기
--  - 제출 기록의 회차를 바꾸고, 그 영상으로 채점해 둔 점수도 함께 옮김
--    (옮길 회차에 그 학생 점수가 이미 있으면 점수는 그대로 둠)
-- v4 까지 실행한 뒤 SQL Editor 에 붙여넣고 Run. 여러 번 실행해도 안전함.
-- ============================================================

create or replace function catchball_move_submission(p_id uuid, p_round text)
returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_old text;
  v_new text := left(trim(coalesce(p_round, '')), 30);
  v_moved int := 0;
begin
  if catchball_current_teacher() is null then
    raise exception '선생님 로그인이 필요해요';
  end if;
  if v_new = '' then
    raise exception '옮길 회차가 없어요';
  end if;
  select eval_round into v_old from catchball_submissions where id = p_id;
  if v_old is null then
    raise exception '제출 기록을 찾지 못했어요';
  end if;
  if v_old = v_new then
    return jsonb_build_object('old_round', v_old, 'new_round', v_new, 'moved_scores', 0);
  end if;
  update catchball_submissions set eval_round = v_new where id = p_id;
  -- 이 영상으로 채점한 점수: 옮길 회차에 같은 학생 점수가 없을 때만 함께 옮김
  update catchball_scores s set eval_round = v_new, updated_at = now()
   where s.submission_id = p_id and s.eval_round = v_old
     and not exists (select 1 from catchball_scores t
                      where t.class_name = s.class_name and t.student = s.student and t.eval_round = v_new);
  get diagnostics v_moved = row_count;
  return jsonb_build_object('old_round', v_old, 'new_round', v_new, 'moved_scores', v_moved);
end;
$$;
grant execute on function catchball_move_submission(uuid, text) to anon, authenticated;

notify pgrst, 'reload schema';
