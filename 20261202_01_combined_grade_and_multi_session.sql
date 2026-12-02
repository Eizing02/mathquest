-- MathQuest: support combined-grade attendance sessions (e.g. ม.4 covering ม.4/1..3)
-- and multiple attendance sessions on the same day (deduplicated per session_id).
-- Safe to run on an existing MathQuest database; preserves all existing attendance rows and scores.
begin;
set local lock_timeout = '5s';
set local statement_timeout = '120s';

do $$
begin
  if to_regprocedure('mathquest_private.require_teacher(text)') is null then
    raise exception 'Run 20261010_01_school_term_reset_otp.sql before this migration';
  end if;
  perform pg_advisory_xact_lock(6101001);
end $$;

alter table public.attendance_logs add column if not exists session_id text;

create unique index if not exists attendance_logs_student_session_uidx
  on public.attendance_logs(student_id, session_id)
  where session_id is not null and btrim(session_id) <> '';

-- Allow opening either a specific room (e.g. ม.4/1) or a combined grade level (e.g. ม.4)
-- whenever at least one active STUDENT matches that exact room or belongs to a sub-room of that level.
create or replace function public.open_school_attendance_session(
  p_teacher_token text,
  p_grade text,
  p_expected_version text
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_grade text := btrim(coalesce(p_grade, ''));
  v_pin text;
  v_session text;
  v_start timestamptz := now();
begin
  perform mathquest_private.require_teacher(p_teacher_token);
  perform pg_advisory_xact_lock(6101001);
  lock table public.system_settings in share row exclusive mode;
  if (select value from public.system_settings where key = 'school_data_version') is distinct from p_expected_version then
    raise exception 'ข้อมูลเปลี่ยนแล้ว กรุณาเข้าสู่ระบบใหม่';
  end if;
  if v_grade = '' or not exists(
    select 1
    from public.students
    where role = 'STUDENT'
      and (
        grade = v_grade
        or (v_grade ~ '^ม\.[1-6]$' and grade like v_grade || '/%')
      )
  ) then
    raise exception 'ห้องนี้ไม่มีนักเรียนในระบบ กรุณาเลือกห้องจริง';
  end if;
  if coalesce((select value from public.system_settings where key = 'pin'), '') <> '' then
    return jsonb_build_object('status', 'active', 'message', 'มีคาบเปิดอยู่ กรุณาปิดหรือยกเลิกคาบเดิมก่อน');
  end if;
  v_pin := ((('x' || substr(replace(gen_random_uuid()::text, '-', ''), 1, 8))::bit(32)::bigint % 9000) + 1000)::text;
  v_session := gen_random_uuid()::text;
  insert into public.system_settings(key, value) values
    ('pin', v_pin),
    ('pin_expiry', (v_start + interval '40 minutes')::text),
    ('current_grade', v_grade),
    ('session_start', v_start::text),
    ('active_session_id', v_session)
  on conflict(key) do update set value = excluded.value;
  return jsonb_build_object(
    'status', 'success',
    'pin', v_pin,
    'sessionId', v_session,
    'startedAt', v_start,
    'expiresAt', v_start + interval '40 minutes'
  );
end;
$$;

revoke all on function public.open_school_attendance_session(text, text, text) from public;
grant execute on function public.open_school_attendance_session(text, text, text) to anon, authenticated;

-- Update student check-in core to deduplicate per session_id (allowing morning + afternoon
-- sessions on the same day), falling back to Bangkok calendar day only when session_id is absent.
do $$
begin
  if to_regprocedure('mathquest_private.attendance_check_in_core(text,text)') is not null then
    execute $fn$
      create or replace function mathquest_private.attendance_check_in_core(p_pin text, p_expected_version text)
      returns jsonb
      language plpgsql
      security definer
      set search_path = public, pg_temp
      as $body$
      declare
        v_id text := mathquest_private.google_write_student(p_expected_version);
        v_pin text;
        v_expiry timestamptz;
        v_start timestamptz;
        v_grade text;
        v_student_grade text;
        v_session text;
        v_day date;
        v_points integer := 0;
        v_now timestamptz := now();
      begin
        if not mathquest_private.consume_google_limit('check_in', 15, 300) then
          return jsonb_build_object('result', 'error', 'msg', 'ลองเช็คชื่อหลายครั้งเกินไป กรุณารอสักครู่');
        end if;
        select value into v_pin from public.system_settings where key = 'pin';
        if coalesce(v_pin, '') = '' then
          return jsonb_build_object('result', 'error', 'msg', 'ยังไม่มีคาบเรียนที่เปิดอยู่');
        end if;
        if btrim(coalesce(p_pin, '')) <> v_pin then
          return jsonb_build_object('result', 'error', 'msg', 'รหัส PIN ไม่ถูกต้อง');
        end if;
        select nullif(value, '')::timestamptz into v_expiry from public.system_settings where key = 'pin_expiry';
        select nullif(value, '')::timestamptz into v_start from public.system_settings where key = 'session_start';
        select value into v_grade from public.system_settings where key = 'current_grade';
        select nullif(btrim(value), '') into v_session from public.system_settings where key = 'active_session_id';
        if v_expiry is null or v_start is null or coalesce(v_grade, '') = '' then
          raise exception 'การตั้งค่าคาบเรียนไม่ครบ';
        end if;
        if v_now > v_expiry then
          return jsonb_build_object('result', 'error', 'msg', 'รหัส PIN หมดอายุแล้ว');
        end if;
        select grade into v_student_grade from public.students where id = v_id;
        if v_student_grade is null or (v_student_grade <> v_grade and v_student_grade not like v_grade || '/%') then
          return jsonb_build_object('result', 'error', 'msg', 'คาบนี้เปิดสำหรับชั้น ' || v_grade);
        end if;
        v_day := (v_start at time zone 'Asia/Bangkok')::date;
        if (v_session is not null and exists(
              select 1 from public.attendance_logs
              where student_id = v_id and session_id = v_session
            ))
           or (v_session is null and exists(
              select 1 from public.attendance_logs
              where student_id = v_id and (timestamp at time zone 'Asia/Bangkok')::date = v_day
            )) then
          return jsonb_build_object('result', 'duplicate', 'msg', 'เช็คชื่อคาบนี้แล้ว');
        end if;
        if v_now <= v_start + interval '5 minutes' then
          v_points := 5;
        elsif v_now <= v_start + interval '10 minutes' then
          v_points := 3;
        end if;
        begin
          insert into public.attendance_logs(student_id, timestamp, status, points, session_id)
            values(
              v_id,
              case
                when (v_now at time zone 'Asia/Bangkok')::date = v_day then v_now
                else (v_day + time '12:00') at time zone 'Asia/Bangkok'
              end,
              'มา',
              v_points,
              v_session
            );
        exception when unique_violation then
          return jsonb_build_object('result', 'duplicate', 'msg', 'เช็คชื่อคาบนี้แล้ว');
        end;
        return jsonb_build_object('result', 'success', 'points', v_points, 'grade', v_grade);
      end;
      $body$;
    $fn$;
    revoke all on function mathquest_private.attendance_check_in_core(text, text) from public, anon, authenticated, service_role;
  end if;
end $$;

notify pgrst, 'reload schema';
commit;
