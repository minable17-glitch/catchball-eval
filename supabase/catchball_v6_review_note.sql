-- ============================================================
-- 캐치볼 평가 v6: 확인이 필요한 영상에 표시(🚩)와 메모 남기기
-- v5 까지 실행한 뒤 SQL Editor 에 붙여넣고 Run. 여러 번 실행해도 안전함.
-- ============================================================

alter table catchball_submissions add column if not exists review_flag boolean not null default false;
alter table catchball_submissions add column if not exists review_note text;

create or replace function catchball_set_review(p_id uuid, p_flag boolean, p_note text)
returns void
language plpgsql security definer set search_path = public as $$
begin
  if catchball_current_teacher() is null then
    raise exception '선생님 로그인이 필요해요';
  end if;
  update catchball_submissions
     set review_flag = coalesce(p_flag, false),
         review_note = nullif(left(trim(coalesce(p_note, '')), 300), '')
   where id = p_id;
  if not found then
    raise exception '제출 기록을 찾지 못했어요';
  end if;
end;
$$;
grant execute on function catchball_set_review(uuid, boolean, text) to anon, authenticated;

notify pgrst, 'reload schema';
