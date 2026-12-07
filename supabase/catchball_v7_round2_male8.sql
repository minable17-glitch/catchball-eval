-- 수행평가 2 남학생 성공 기준을 8개로 (수행평가 1은 남 10 · 여 5 그대로)
insert into catchball_settings (key, value) values
  ('score_rules', '{"수행평가 1":{"남":10,"여":5},"수행평가 2":{"남":8,"여":5}}')
on conflict (key) do update set value = excluded.value;

select key, value from catchball_settings where key = 'score_rules';
