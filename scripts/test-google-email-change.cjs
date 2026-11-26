const assert = require('node:assert/strict');
const { randomUUID, randomBytes } = require('node:crypto');
const { mkdtempSync } = require('node:fs');
const { createServer } = require('node:net');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { setup, event, hash, read } = require('./test-scansob.cjs');
const moduleRoot = process.env.SQL_QA_MODULE_ROOT || path.join(tmpdir(), 'mathquest-sql-qa', 'node_modules');
const migration = read('20261126_01_google_email_change_requests.sql');

const realtime = [
  'create schema realtime',
  'create table realtime.messages(topic text, extension text, payload jsonb, event text, private boolean)',
  'alter table realtime.messages enable row level security',
  'grant usage on schema realtime to anon,authenticated',
  'grant select,insert on realtime.messages to anon,authenticated',
  'create policy baseline_read on realtime.messages for select to anon,authenticated using(true)',
  'create policy baseline_send on realtime.messages for insert to anon,authenticated with check(true)',
  "create function realtime.topic() returns text language sql stable as $$ select current_setting('realtime.topic',true) $$",
  "create function realtime.send(jsonb,text,text,boolean) returns void language sql as $$ insert into realtime.messages values($3,'broadcast',$1,$2,$4) $$"
].join(';\n');

const value = async (db, sql, args = []) => (await db.query(sql, args)).rows[0]?.value;
const student = (db, action, code = null, id = null) =>
  value(db, 'select mq_google_email_change($1,$2,$3) as value', [action,code,id]);
const teacher = (db, token, action, id = null, page = 0) =>
  value(db, 'select mq_teacher_google_email_changes($1,$2,$3,$4) as value', [token,action,id,page]);

async function addAccount(db, email, verified = true) {
  await db.exec('reset role');
  const id = randomUUID();
  const session = randomUUID();
  await db.query("insert into auth.users values($1,$2,now(),'{\"provider\":\"google\"}')",[id,email]);
  await db.query("insert into auth.identities(user_id,provider,identity_data) values($1,'google',$2)",
    [id,JSON.stringify({email,email_verified:verified})]);
  await db.query('insert into auth.sessions values($1,$2)',[session,id]);
  return { id, session };
}

async function useAccount(db, account) {
  await db.exec('reset role');
  await db.query("select set_config('request.jwt.claims',$1,false)",
    [JSON.stringify({sub:account.id,session_id:account.session,amr:[{method:'oauth',timestamp:Math.floor(Date.now()/1000)}]})]);
  await db.exec('set role authenticated');
}

async function exercise(db) {
  const ids = await setup(db);
  await db.exec(read('20261118_01_scansob_student_score_view.sql'));
  await db.exec(realtime);
  await db.exec(migration);
  await db.exec(migration);
  const candidate = await addAccount(db, 'new@fixture.invalid');
  const competing = await addAccount(db, 'other-new@fixture.invalid');
  const expired = await addAccount(db, 'expired@fixture.invalid');
  const rejected = await addAccount(db, 'rejected@fixture.invalid');
  const drift = await addAccount(db, 'link-drift@fixture.invalid');
  const unverified = await addAccount(db, 'unverified@fixture.invalid', false);
  const rate = await addAccount(db, 'rate@fixture.invalid');
  const lateLink = await addAccount(db, 'late-link@fixture.invalid');
  await ids.actor(ids.teacher);
  const token = await value(db, 'select mq_open_teacher_session() as value');
  assert.equal((await student(db, 'submit', '00001')).code, 'STUDENT_ONLY');
  assert.deepEqual((await teacher(db, token, 'list')).requests, []);
  await value(db, "select mq_scansob_admin($1,'configure',$2) as value",
    [token,{enabled:true,student_view_enabled:true,accept_self_claim_risk:true}]);
  await db.exec('reset role');
  const school = await value(db, 'select id as value from mathquest_private.scansob_school');
  const connection = randomUUID();
  const workspace = randomUUID();
  const keyHash = hash('fixture-only-key');
  await db.query("insert into mathquest_private.scansob_connections(id,school_id,workspace_id,workspace_label,token_hash,status,approved_by) values($1,$2,$3,'Synthetic',$4,'active',$5)",
    [connection,school,workspace,keyHash,ids.teacher]);
  const score = event(connection,workspace);
  await db.exec('set role service_role');
  assert.equal((await value(db, 'select mq_scansob_ingest($1,$2,$3) as value',
    [score,hash(JSON.stringify(score)),keyHash])).body.accepted,1);
  await db.exec('reset role');
  await db.exec("insert into student_pets(student_id,pet_id,pet_name) values ('00001','leafy','ใบไม้')");
  await db.exec("insert into redemption_logs(student_id,item_id,item_name,points_used,status) values ('00001','bonus','แต้มพิเศษ',10,'approved')");
  const profile = async () => ({
    roster: (await db.query('select id,name,grade,photo_url from students order by id')).rows,
    attendance: (await db.query('select id,student_id,points,status from attendance_logs order by id')).rows,
    orders: (await db.query('select id,student_id,item_id,points_used from redemption_logs order by id')).rows,
    pets: (await db.query('select student_id,pet_id,pet_name from student_pets order by student_id')).rows,
    scores: (await value(db,'select mq_scansob_student_scores() as value')).rows
  });
  await ids.actor(ids.student);
  const before = await profile();
  assert.equal(before.roster[0].photo_url,'old-photo');
  assert.equal(before.scores[0].result.score,17.5);

  await db.exec('reset role; set role anon');
  await assert.rejects(() => student(db, 'status'), /permission denied/);
  await useAccount(db, unverified);
  await assert.rejects(() => student(db, 'submit', '00001'), /GOOGLE_SESSION_REQUIRED/);
  await useAccount(db, candidate);
  assert.deepEqual((await profile()).roster, []);
  assert.equal((await student(db, 'submit', '00003')).code, 'LINK_NO_LONGER_OCCUPIED');
  assert.equal((await student(db, 'submit', '99999')).code, 'LINK_NO_LONGER_OCCUPIED', 'no name or email from an unknown code');
  const pending = (await student(db, 'submit', '00001')).request;
  assert.equal(pending.status,'pending');
  assert.equal(pending.email, 'new@fixture.invalid');
  assert.equal(Date.parse(pending.expires_at)-Date.parse(pending.created_at), 48 * 3600 * 1000);
  assert.deepEqual((await student(db, 'submit', '00001')).request,pending);
  assert.deepEqual((await student(db, 'submit', '00002')).request,pending,'one pending request per account');
  assert.deepEqual((await student(db,'status')).request,pending,'status resumes without the ID entered on the previous device');
  assert.deepEqual(Object.keys(pending).sort(),['created_at','email','expires_at','id','status','student_id']);
  assert.deepEqual((await profile()).scores,[]);
  await assert.rejects(() => teacher(db, token, 'approve', pending.id), /TEACHER_GOOGLE_REQUIRED/);
  await assert.rejects(() => db.query('select * from mathquest_private.google_email_change_requests'), /permission denied/);
  await db.query("select set_config('realtime.topic','mq:google-email-changes',false)");
  assert.equal((await db.query('select * from realtime.messages')).rows.length,0);
  await assert.rejects(() => db.query("insert into realtime.messages(topic,extension) values ('mq:google-email-changes','broadcast')"), /row-level security/);
  await useAccount(db, competing);
  assert.equal((await student(db, 'status', null, pending.id)).request,null);
  const rival = (await student(db, 'submit', '00001')).request;
  assert.notEqual(rival.id,pending.id);
  await ids.actor(ids.other);
  assert.equal((await student(db, 'submit', '00001')).code,'GOOGLE_ACCOUNT_ALREADY_LINKED');
  await ids.actor(ids.student);
  assert.deepEqual(await profile(),before,'a pending request cannot change the original account');

  await ids.actor(ids.teacher);
  await assert.rejects(() => teacher(db, 'not-a-teacher-token', 'list'), /สิทธิ์ครูหมดอายุ/);
  const inbox = await teacher(db, token, 'list', null, 100);
  assert.equal(inbox.page,0);
  assert.equal(inbox.count,2);
  assert.ok(inbox.requests.every(row=>row.same_student && row.student_name==='นักเรียน ก'));
  assert.equal(inbox.requests.find(row=>row.id===pending.id).email,'new@fixture.invalid');
  const pushes = (await db.query('select payload,event,private from realtime.messages')).rows;
  assert.deepEqual(pushes,[{payload:{},event:'requests_changed',private:true},{payload:{},event:'requests_changed',private:true}]);
  await db.exec("insert into system_settings values('current_grade','ม.2') on conflict(key) do update set value=excluded.value; update system_settings set value='1234' where key='pin'");
  assert.equal((await teacher(db, token, 'approve', pending.id)).code,'ACTIVE_SESSION');
  assert.equal((await teacher(db, token, 'list')).count,2,'leave the request pending for after class');
  await db.exec("update system_settings set value='' where key='pin'");
  assert.equal((await teacher(db, token, 'approve', pending.id)).status,'approved');
  assert.equal((await teacher(db, token, 'approve', pending.id)).status,'approved','a retry returns the same decision');
  assert.equal((await teacher(db, token, 'approve', rival.id)).code,'REQUEST_CHANGED');
  assert.equal((await teacher(db, token, 'list')).count,0);
  await db.exec('reset role');
  const audit = (await db.query("select actor_auth_user_id,old_student_id,new_student_id from mathquest_private.google_link_audit where action='teacher_recovery'")).rows;
  assert.deepEqual(audit,[{actor_auth_user_id:ids.teacher,old_student_id:'00001',new_student_id:'00001'}]);
  await ids.actor(ids.student);
  assert.equal((await value(db,'select mq_google_account() as value')).state,'unlinked');
  assert.deepEqual(await profile(),{roster:[],attendance:[],orders:[],pets:[],scores:[]},'old authenticated session loses application data');
  await assert.rejects(() => value(db,"select mq_student_buy_item('bonus','fixture-v1') as value"),/LINKED_STUDENT_REQUIRED/);
  await useAccount(db, candidate);
  assert.deepEqual(await profile(),before,'same roster, attendance, purchases, pet, photo and published score');
  const received = (await student(db, 'status')).request;
  assert.equal(received.status,'approved');
  assert.equal((await student(db, 'submit', '00001')).request.id,pending.id,'lost submit response is safe after approval');
  assert.equal((await student(db, 'acknowledge', null, received.id)).ok,true);
  assert.equal((await student(db, 'status')).request,null);
  await useAccount(db, competing);
  assert.equal((await student(db, 'status')).request.status,'superseded');

  await useAccount(db, rejected);
  const toReject = (await student(db, 'submit', '00002')).request;
  await ids.actor(ids.teacher);
  assert.equal((await teacher(db, token, 'reject', toReject.id)).status,'rejected');
  await useAccount(db, rejected);
  assert.equal((await student(db, 'status')).request.status,'rejected');
  assert.equal((await value(db,'select mq_google_account() as value')).state,'unlinked');
  await useAccount(db, expired);
  const toExpire = (await student(db, 'submit', '00002')).request;
  await db.exec('reset role');
  await db.query("update mathquest_private.google_email_change_requests set created_at=now()-interval '3 days',expires_at=now()-interval '1 day' where id=$1",[toExpire.id]);
  await useAccount(db, expired);
  assert.equal((await student(db, 'status')).request.status,'expired');
  await ids.actor(ids.teacher);
  assert.equal((await teacher(db, token, 'list')).count,0);
  assert.equal((await teacher(db, token, 'approve', toExpire.id)).code,'REQUEST_EXPIRED');
  await useAccount(db, expired);
  assert.notEqual((await student(db, 'submit', '00002')).request.id,toExpire.id);

  await useAccount(db, drift);
  const stale = (await student(db, 'submit', '00002')).request;
  await db.exec('reset role');
  await db.exec("update mathquest_private.google_student_links set updated_at=clock_timestamp() where student_id='00002'");
  await ids.actor(ids.teacher);
  assert.equal((await teacher(db, token, 'approve', stale.id)).code,'LINK_STATE_CHANGED');
  await useAccount(db, lateLink);
  const toMove = (await student(db, 'submit', '00002')).request;
  assert.equal((await value(db,"select mq_student_link('claim','00003') as value")).ok,true);
  await ids.actor(ids.teacher);
  assert.equal((await teacher(db, token, 'approve', toMove.id)).code,'LINK_STATE_CHANGED');
  await useAccount(db, lateLink);
  assert.equal((await value(db,'select mq_google_account() as value')).id,'00003','do not displace another enrollment');
  await useAccount(db, competing);
  const nextOwner = (await student(db,'submit','00001')).request;
  await ids.actor(ids.teacher);
  assert.equal((await teacher(db,token,'approve',nextOwner.id)).status,'approved');
  assert.equal((await teacher(db,token,'approve',pending.id)).code,'REQUEST_CHANGED',
    'a tab with an older approval must not report the previous owner as current');
  await useAccount(db, rate);
  for (let i=0;i<5;i++) assert.equal((await student(db,'submit','99999')).code,'LINK_NO_LONGER_OCCUPIED');
  assert.equal((await student(db,'submit','99999')).code,'RATE_LIMITED');
  return { ids, token };
}

async function testConcurrent(cluster, db, ids, token) {
  const candidates = [
    await addAccount(db,'concurrent-a@fixture.invalid'),
    await addAccount(db,'concurrent-b@fixture.invalid')
  ];
  const clients = [];
  async function connection() {
    const client = cluster.getPgClient();
    await client.connect();
    clients.push(client);
    return { query:(sql,args)=>client.query(sql,args), exec:sql=>client.query(sql) };
  }
  try {
    const [a,b,duplicate,reviewA,reviewB] = await Promise.all(Array.from({length:5},connection));
    await Promise.all([useAccount(a,candidates[0]),useAccount(duplicate,candidates[0]),useAccount(b,candidates[1])]);
    const [first,repeated,second] = await Promise.all([student(a,'submit','00002'),student(duplicate,'submit','00002'),student(b,'submit','00002')]);
    assert.equal(first.request.id,repeated.request.id);
    assert.notEqual(first.request.id,second.request.id);
    const teacherSession = await value(db,'select id as value from auth.sessions where user_id=$1',[ids.teacher]);
    await Promise.all([reviewA,reviewB].map(client=>useAccount(client,{id:ids.teacher,session:teacherSession})));
    const decisions = await Promise.all([teacher(reviewA,token,'approve',first.request.id),teacher(reviewB,token,'approve',second.request.id)]);
    assert.equal(decisions.filter(result=>result.status==='approved').length,1);
    assert.equal(decisions.filter(result=>result.code==='REQUEST_CHANGED').length,1);
    const winner = decisions[0].ok ? candidates[0] : candidates[1];
    assert.equal(await value(db, "select auth_user_id as value from mathquest_private.google_student_links where student_id='00002'"),winner.id);
    assert.equal(await value(db, "select count(*)::int as value from mathquest_private.google_link_audit where action='teacher_recovery' and new_student_id='00002'"),1);
    console.log('PASS PostgreSQL concurrent submit and competing teacher approvals');
  } finally {
    await Promise.all(clients.map(client=>client.end()));
  }
}

async function main() {
  if (!process.argv.includes('--postgres')) {
    const { PGlite } = require(path.join(moduleRoot,'@electric-sql/pglite'));
    const db = new PGlite();
    try { await exercise(db); } finally { await db.close(); }
  } else {
    const { default: EmbeddedPostgres } = await import(pathToFileURL(path.join(moduleRoot,'embedded-postgres/dist/index.js')));
    const port = await new Promise(resolve=>{
      const socket = createServer();
      socket.listen(0,'127.0.0.1',()=>{const port = socket.address().port; socket.close(()=>resolve(port));});
    });
    const cluster = new EmbeddedPostgres({ databaseDir:mkdtempSync(path.join(tmpdir(),'mq-email-change-pg-')),
      user:'postgres', password:randomBytes(24).toString('hex'), port, persistent:false,
      postgresFlags:['-h','127.0.0.1'], initdbFlags:['--encoding=UTF8','--locale=C'], onLog:()=>{}, onError:()=>{} });
    let owner;
    try {
      await cluster.initialise();
      await cluster.start();
      owner = cluster.getPgClient();
      await owner.connect();
      const db = {query:(sql,args)=>owner.query(sql,args),exec:sql=>owner.query(sql)};
      const { ids, token } = await exercise(db);
      await db.exec('reset role');
      await testConcurrent(cluster,db,ids,token);
    } finally {
      if (owner) await owner.end();
      await cluster.stop();
    }
  }
  console.log('PASS email change SQL: owner-only status, teacher authorization, private notifications, expiry, limits, class and stale checks, old access revoked, all student history retained');
}

main().catch(error=>{console.error(error);process.exitCode=1;});
