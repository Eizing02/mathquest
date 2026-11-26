-- MathQuest: teacher-reviewed recovery of a student code already linked to Google.
-- Apply after 20261015_01_google_login_student_links.sql and before deploying the web changes.
begin;
set local lock_timeout = '5s';

do $$
begin
  if to_regclass('mathquest_private.google_student_links') is null
    or to_regprocedure('mathquest_private.google_uid()') is null then
    raise exception 'Install 20261015_01_google_login_student_links.sql first';
  end if;
end;
$$;

create table if not exists mathquest_private.google_email_change_requests (
  id uuid primary key default gen_random_uuid(),
  student_id text not null references public.students(id) on delete cascade,
  -- Keep a record of the identities at review even if an Auth user is later removed.
  requester_auth_user_id uuid not null,
  requester_email text not null,
  previous_auth_user_id uuid not null,
  previous_link_version timestamptz not null,
  status text not null default 'pending'
    check (status in ('pending','approved','rejected','expired','superseded')),
  created_at timestamptz not null default clock_timestamp(),
  expires_at timestamptz not null,
  reviewed_at timestamptz,
  reviewed_by uuid,
  acknowledged_at timestamptz,
  check (previous_auth_user_id <> requester_auth_user_id),
  check (expires_at > created_at)
);
alter table mathquest_private.google_email_change_requests enable row level security;
revoke all on mathquest_private.google_email_change_requests from public, anon, authenticated;
create unique index if not exists mq_google_email_change_pending_requester
  on mathquest_private.google_email_change_requests(requester_auth_user_id) where status='pending';
create index if not exists mq_google_email_change_requester_history
  on mathquest_private.google_email_change_requests(requester_auth_user_id,created_at desc,id desc);
create index if not exists mq_google_email_change_inbox
  on mathquest_private.google_email_change_requests(created_at desc,id desc) where status='pending';
create index if not exists mq_google_email_change_pending_student
  on mathquest_private.google_email_change_requests(student_id) where status='pending';

create or replace function mathquest_private.google_email_change_student_view(
  p_request mathquest_private.google_email_change_requests
) returns jsonb language sql stable set search_path=public,pg_temp as $$
  select case when (p_request).id is null then null else jsonb_build_object(
    'id',(p_request).id, 'student_id',(p_request).student_id, 'email',(p_request).requester_email,
    'created_at',(p_request).created_at, 'expires_at',(p_request).expires_at, 'status',
    case
      when (p_request).status='pending' and (p_request).expires_at<=statement_timestamp() then 'expired'
      when (p_request).status='approved' and not exists(
        select 1 from mathquest_private.google_student_links l
        where l.auth_user_id=(p_request).requester_auth_user_id and l.student_id=(p_request).student_id
          and l.updated_at=(p_request).reviewed_at
      ) then 'superseded'
      else (p_request).status
    end
  ) end;
$$;
revoke all on function mathquest_private.google_email_change_student_view(mathquest_private.google_email_change_requests)
  from public, anon, authenticated;

create or replace function public.mq_google_email_change(
  p_action text, p_student_code text default null, p_request_id uuid default null
) returns jsonb language plpgsql security definer set search_path=public,pg_temp as $$
declare
  v_uid uuid := mathquest_private.google_uid();
  v_email text;
  v_now timestamptz;
  v_request mathquest_private.google_email_change_requests%rowtype;
  v_link mathquest_private.google_student_links%rowtype;
begin
  if v_uid is null then raise exception 'GOOGLE_SESSION_REQUIRED'; end if;
  select lower(email) into v_email from auth.users where id=v_uid;
  if exists(select 1 from mathquest_private.google_login_config where teacher_email=v_email) then
    return jsonb_build_object('ok',false,'code','STUDENT_ONLY');
  end if;

  if p_action='status' then
    select * into v_request from mathquest_private.google_email_change_requests
      where requester_auth_user_id=v_uid and (p_request_id is null or id=p_request_id)
      order by created_at desc,id desc limit 1;
    return jsonb_build_object('ok',true,'request',
      case when p_request_id is not null or v_request.acknowledged_at is null
        then mathquest_private.google_email_change_student_view(v_request) end);
  end if;
  if p_action='acknowledge' then
    update mathquest_private.google_email_change_requests
      set acknowledged_at=coalesce(acknowledged_at,clock_timestamp())
      where requester_auth_user_id=v_uid and id=p_request_id
        and (status<>'pending' or expires_at<=clock_timestamp());
    return jsonb_build_object('ok',true);
  end if;
  if p_action is distinct from 'submit' then return jsonb_build_object('ok',false,'code','INVALID_ACTION'); end if;

  perform pg_advisory_xact_lock_shared(6101001);
  perform pg_advisory_xact_lock(hashtextextended('mq:identity:'||v_uid::text,0));
  if p_student_code is null or p_student_code !~ '^[0-9]{5}$' then
    return jsonb_build_object('ok',false,'code','INVALID_STUDENT_CODE');
  end if;
  select * into v_request from mathquest_private.google_email_change_requests
    where requester_auth_user_id=v_uid and status='pending' and expires_at>clock_timestamp();
  if mathquest_private.google_student_id() is not null then
    -- A lost submit response may arrive after the teacher has already approved.
    select * into v_request from mathquest_private.google_email_change_requests
      where requester_auth_user_id=v_uid and student_id=p_student_code and status='approved'
      order by created_at desc,id desc limit 1;
    if mathquest_private.google_email_change_student_view(v_request)->>'status'='approved' then
      return jsonb_build_object('ok',true,'request',mathquest_private.google_email_change_student_view(v_request));
    end if;
    return jsonb_build_object('ok',false,'code','GOOGLE_ACCOUNT_ALREADY_LINKED');
  end if;
  if v_request.id is not null then
    return jsonb_build_object('ok',true,'request',mathquest_private.google_email_change_student_view(v_request));
  end if;
  if not mathquest_private.consume_google_limit('email_change_submit',5,3600) then
    return jsonb_build_object('ok',false,'code','RATE_LIMITED');
  end if;
  perform 1 from public.students where id=p_student_code and role='STUDENT' for update;
  if found then
    select * into v_link from mathquest_private.google_student_links where student_id=p_student_code;
  end if;
  if v_link.auth_user_id is null then return jsonb_build_object('ok',false,'code','LINK_NO_LONGER_OCCUPIED'); end if;

  v_now:=clock_timestamp();
  update mathquest_private.google_email_change_requests set status='expired'
    where requester_auth_user_id=v_uid and status='pending' and expires_at<=v_now;
  insert into mathquest_private.google_email_change_requests(
    student_id,requester_auth_user_id,requester_email,previous_auth_user_id,previous_link_version,created_at,expires_at
  ) values(p_student_code,v_uid,v_email,v_link.auth_user_id,v_link.updated_at,v_now,v_now+interval '48 hours')
    returning * into v_request;
  return jsonb_build_object('ok',true,'request',mathquest_private.google_email_change_student_view(v_request));
end;
$$;

create or replace function public.mq_teacher_google_email_changes(
  p_teacher_token text, p_action text, p_request_id uuid default null, p_page integer default 0
) returns jsonb language plpgsql security definer set search_path=public,pg_temp as $$
declare
  v_teacher uuid;
  v_request mathquest_private.google_email_change_requests%rowtype;
  v_student public.students%rowtype;
  v_identity uuid;
  v_grade text;
  v_now timestamptz := clock_timestamp();
  v_count integer;
  v_page integer;
  v_page_size constant integer := 20;
  v_rows jsonb;
  v_status text;
begin
  perform mathquest_private.require_teacher(p_teacher_token);
  v_teacher:=mathquest_private.google_uid();
  if p_action='list' then
    with pending as (
      select r.id,r.student_id,s.name as student_name,s.grade,r.requester_email as email,r.created_at,r.expires_at,
        count(*) over (partition by r.student_id)>1 as same_student
      from mathquest_private.google_email_change_requests r
      join public.students s on s.id=r.student_id and s.role='STUDENT'
      where r.status='pending' and r.expires_at>v_now
    ), paging as (
      select count(*)::integer as total from pending
    ), page as (
      select total,least(greatest(0,coalesce(p_page,0)),greatest(0,(total-1)/v_page_size)) as idx from paging
    )
    select total,idx,(select coalesce(jsonb_agg(to_jsonb(r) order by r.created_at desc,r.id desc),'[]'::jsonb)
      from (select * from pending order by created_at desc,id desc limit v_page_size offset page.idx*v_page_size) r)
    into v_count,v_page,v_rows from page;
    return jsonb_build_object('ok',true,'count',v_count,'page',v_page,'page_size',v_page_size,'requests',v_rows);
  end if;
  if p_action is null or p_action not in ('approve','reject') then
    return jsonb_build_object('ok',false,'code','INVALID_ACTION');
  end if;

  perform pg_advisory_xact_lock_shared(6101001);
  select * into v_request from mathquest_private.google_email_change_requests where id=p_request_id;
  if not found then return jsonb_build_object('ok',false,'code','REQUEST_CHANGED'); end if;
  -- Match the lock used by Google linking and student writes. Lock all accounts
  -- before the student and request rows so concurrent reviews have one ordering.
  for v_identity in select id from unnest(array[v_request.previous_auth_user_id,v_request.requester_auth_user_id]) as t(id) order by id loop
    perform pg_advisory_xact_lock(hashtextextended('mq:identity:'||v_identity::text,0));
  end loop;
  select * into v_student from public.students where id=v_request.student_id and role='STUDENT' for update;
  select * into v_request from mathquest_private.google_email_change_requests where id=p_request_id for update;
  if not found then return jsonb_build_object('ok',false,'code','REQUEST_CHANGED'); end if;
  if (p_action='approve' and mathquest_private.google_email_change_student_view(v_request)->>'status'='approved')
    or (p_action='reject' and v_request.status='rejected') then
    return jsonb_build_object('ok',true,'status',v_request.status);
  end if;
  if v_request.status='expired' or (v_request.status='pending' and v_request.expires_at<=clock_timestamp()) then
    update mathquest_private.google_email_change_requests set status='expired'
      where id=p_request_id and status='pending';
    return jsonb_build_object('ok',false,'code','REQUEST_EXPIRED');
  end if;
  if v_request.status<>'pending' then return jsonb_build_object('ok',false,'code','REQUEST_CHANGED'); end if;

  if p_action='reject' then
    update mathquest_private.google_email_change_requests
      set status='rejected',reviewed_at=clock_timestamp(),reviewed_by=v_teacher where id=p_request_id;
    return jsonb_build_object('ok',true,'status','rejected');
  end if;

  if v_student.id is null or not exists(
    select 1 from mathquest_private.google_student_links l
    where l.student_id=v_request.student_id and l.auth_user_id=v_request.previous_auth_user_id
      and l.updated_at=v_request.previous_link_version
  ) or exists(select 1 from mathquest_private.google_student_links where auth_user_id=v_request.requester_auth_user_id)
    or not exists (
      select 1 from auth.users u
      join auth.identities i on i.user_id=u.id and i.provider='google'
      where u.id=v_request.requester_auth_user_id and lower(u.email)=v_request.requester_email
        and u.email_confirmed_at is not null and u.raw_app_meta_data->>'provider'='google'
        and i.identity_data->>'email_verified'='true' and lower(i.identity_data->>'email')=lower(u.email)
        and not exists(select 1 from mathquest_private.google_login_config c where c.teacher_email=lower(u.email))
    ) then
    update mathquest_private.google_email_change_requests
      set status='superseded',reviewed_at=clock_timestamp(),reviewed_by=v_teacher where id=p_request_id;
    return jsonb_build_object('ok',false,'code','LINK_STATE_CHANGED');
  end if;

  -- Attendance opening uses the exclusive form of the school lock. Retain the
  -- open-class check even for expired PINs until the teacher closes the class.
  perform 1 from public.system_settings where key in ('pin','current_grade') order by key for share;
  select value into v_grade from public.system_settings where key='current_grade';
  if exists(select 1 from public.system_settings where key='pin' and coalesce(value,'')<>'')
    and (coalesce(v_grade,'')='' or v_student.grade=v_grade or starts_with(v_student.grade,v_grade||'/')) then
    return jsonb_build_object('ok',false,'code','ACTIVE_SESSION');
  end if;

  v_now:=clock_timestamp();
  if v_request.expires_at<=v_now then
    update mathquest_private.google_email_change_requests set status='expired' where id=p_request_id;
    return jsonb_build_object('ok',false,'code','REQUEST_EXPIRED');
  end if;
  begin
    update mathquest_private.google_student_links
      set auth_user_id=v_request.requester_auth_user_id,updated_at=v_now
      where student_id=v_request.student_id and auth_user_id=v_request.previous_auth_user_id
        and updated_at=v_request.previous_link_version;
    v_status:=case when found then 'approved' else 'superseded' end;
  exception when unique_violation or foreign_key_violation then
    v_status:='superseded';
  end;
  update mathquest_private.google_email_change_requests
    set status=v_status,reviewed_at=v_now,reviewed_by=v_teacher where id=p_request_id;
  if v_status='superseded' then return jsonb_build_object('ok',false,'code','LINK_STATE_CHANGED'); end if;

  update mathquest_private.google_email_change_requests
    set status='superseded',reviewed_at=v_now,reviewed_by=v_teacher
    where student_id=v_request.student_id and status='pending' and expires_at>v_now;
  insert into mathquest_private.google_link_audit(actor_auth_user_id,old_student_id,new_student_id,action)
    values(v_teacher,v_request.student_id,v_request.student_id,'teacher_recovery');
  return jsonb_build_object('ok',true,'status','approved');
end;
$$;

revoke all on function public.mq_google_email_change(text,text,uuid),
  public.mq_teacher_google_email_changes(text,text,uuid,integer) from public, anon, service_role;
grant execute on function public.mq_google_email_change(text,text,uuid),
  public.mq_teacher_google_email_changes(text,text,uuid,integer) to authenticated;

create or replace function mathquest_private.google_email_change_notify()
returns trigger language plpgsql security definer set search_path=public,pg_temp as $$
begin
  if tg_op='UPDATE' and old.status=new.status then return new; end if;
  perform realtime.send('{}'::jsonb,'requests_changed','mq:google-email-changes',true);
  return new;
exception when others then
  -- The inbox also polls. A missing Realtime partition must not undo a request.
  raise warning 'Google email change broadcast unavailable (%)',sqlstate;
  return new;
end;
$$;
revoke all on function mathquest_private.google_email_change_notify() from public, anon, authenticated;

do $$
begin
  if to_regclass('realtime.messages') is not null and to_regprocedure('realtime.topic()') is not null
    and to_regprocedure('realtime.send(jsonb,text,text,boolean)') is not null then
    drop policy if exists mq_google_email_change_broadcast_read on realtime.messages;
    drop policy if exists mq_google_email_change_broadcast_scope on realtime.messages;
    drop policy if exists mq_google_email_change_broadcast_no_client_send on realtime.messages;
    create policy mq_google_email_change_broadcast_read on realtime.messages for select to authenticated
      using (extension='broadcast' and (select realtime.topic())='mq:google-email-changes'
        and (select mathquest_private.is_google_teacher()));
    create policy mq_google_email_change_broadcast_scope on realtime.messages as restrictive for select to anon, authenticated
      using ((coalesce((select realtime.topic()),'')<>'mq:google-email-changes' and coalesce(topic,'')<>'mq:google-email-changes')
        or (extension='broadcast' and topic=(select realtime.topic()) and topic='mq:google-email-changes'
          and (select mathquest_private.is_google_teacher())));
    create policy mq_google_email_change_broadcast_no_client_send on realtime.messages as restrictive for insert to anon, authenticated
      with check (coalesce((select realtime.topic()),'')<>'mq:google-email-changes' and coalesce(topic,'')<>'mq:google-email-changes');
    drop trigger if exists mq_google_email_change_broadcast on mathquest_private.google_email_change_requests;
    create trigger mq_google_email_change_broadcast after insert or update of status on mathquest_private.google_email_change_requests
      for each row execute function mathquest_private.google_email_change_notify();
  end if;
end;
$$;

notify pgrst, 'reload schema';
commit;
