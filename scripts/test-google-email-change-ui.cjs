const assert = require('node:assert/strict');
const { mkdirSync } = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { chromium } = require('playwright');
const { startServer } = require('./serve.cjs');

function installFixtureSdk() {
  const post = async (name, args) => {
    const response = await fetch('/__email-change-fixture', {
      method: 'POST', headers: {'Content-Type':'application/json'}, body: JSON.stringify({name,args})
    });
    return response.json();
  };
  const subscriptions = new Map();
  let onAuthEvent;
  window.fixtureBroadcast = topic => subscriptions.get(topic)?.();
  window.fixtureAuthEvent = (event, session) => onAuthEvent?.(event,session);
  window.supabase = {createClient() {
    return {
      auth: {
        getSession: () => post('session'), signOut: () => post('signout'),
        onAuthStateChange: function(handler) {
          onAuthEvent=handler;
          return {data:{subscription:{unsubscribe(){onAuthEvent=null;}}}};
        }
      },
      rpc: post,
      removeChannel: channel => { subscriptions.delete(channel.name); return Promise.resolve(); },
      channel(name, options) {
        const channel = {name, on(type, _filter, onEvent) {
          if (type === 'broadcast' && options?.config?.private) subscriptions.set(name,onEvent);
          return channel;
        }, subscribe(callback) { callback?.('SUBSCRIBED'); return channel; }};
        return channel;
      },
      from(table) {
        let one=false, filters=[];
        const query = {select(){return query;},order(){return query;},range(){return query;},limit(){return query;},
          in(){return query;},or(){return query;},gt(){return query;},gte(){return query;},lte(){return query;},is(){return query;},
          eq(key,value){filters.push([key,value]);return query;},maybeSingle(){one=true;return query;},single(){one=true;return query;},
          then(resolve,reject){return post('table',{table,one,filters}).then(resolve,reject);}};
        return query;
      }
    };
  }};
}

async function main() {
  const output = path.resolve(__dirname,'../output/playwright');
  if (!process.argv.includes('--no-capture')) mkdirSync(output,{recursive:true});
  const server = await startServer();
  const url = 'http://127.0.0.1:' + server.address().port;
  let browser;
  const newEmail = 'student.recovery.with-a-long-address.for-the-mobile-layout@fixture.invalid';
  const originalEmail = 'previous-account@fixture.invalid';
  const roster = {id:'00001',name:'นักเรียนทดสอบ ชื่อและนามสกุลยาวสำหรับทดสอบคำขอบนมือถือ',grade:'ม.2/1',role:'STUDENT'};
  const asLinked = email => ({...roster,state:'linked',email,authMode:'google',linkVersion:email,authSessionId:email});
  const asUnlinked = email => ({state:'unlinked',email});
  const teacher = {state:'linked',id:'teacher',name:'ครูทดสอบ',role:'TEACHER',grade:'-',email:'teacher@fixture.invalid',
    authMode:'google',linkVersion:'',authSessionId:'teacher'};
  const settings = {school_name:'โรงเรียนทดสอบ',app_name:'ระบบเช็คชื่อ',semester_number:'1',semester_year:'2569',school_data_version:'fixture-v1',pin:''};
  const fixture = {
    accounts: {applicant:asUnlinked(newEmail), original:asLinked(originalEmail), teacher,
      other:asUnlinked('another-student@fixture.invalid')},
    requests: new Map(), calls: [], errors: [], production: [],
    dropSubmitResponse:true, classOpen:true
  };
  const channel = 'mq:google-email-changes';

  async function wire(page, role) {
    page.on('pageerror',error=>fixture.errors.push(error.message));
    await page.route('**/*.supabase.co/**',route=>{fixture.production.push(route.request().url());return route.abort();});
    await page.route('https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2', route=>route.fulfill({
      contentType:'application/javascript',body:'(' + installFixtureSdk.toString() + ')();'
    }));
    await page.route('**/__email-change-fixture', async route=>{
      const {name,args}=route.request().postDataJSON();
      fixture.calls.push({name,args,role});
      const account = fixture.accounts[role];
      let data=null, error=null;
      if (name==='session') data={session:account?{user:{id:role,email:account.email}}:null};
      else if (name==='signout') {fixture.accounts[role]=null; data={};}
      else if (name==='mq_google_account') data=account;
      else if (name==='mq_student_link') data={ok:false,code:'STUDENT_ALREADY_LINKED'};
      else if (name==='mq_open_teacher_session') data='fixture-teacher-token';
      else if (name==='mq_scansob_pairing_inbox') data={count:0,page:0,page_size:15,requests:[]};
      else if (name==='mq_google_email_change') {
        let row=fixture.requests.get(role);
        if (args.p_action==='submit') {
          if (!row) {
            row={id:randomUUID(),student_id:args.p_student_code,email:account.email,status:'pending',
              created_at:new Date().toISOString(),expires_at:new Date(Date.now()+48*3600000).toISOString()};
            fixture.requests.set(role,row);
          }
          if (fixture.dropSubmitResponse) {
            fixture.dropSubmitResponse=false;
            return route.abort('internetdisconnected');
          }
        } else if (args.p_action==='acknowledge') {
          if (row && row.id===args.p_request_id) row.seen=true;
        }
        const visible = row && (args.p_request_id ? row.id===args.p_request_id : !row.seen);
        data={ok:true,request:visible?row:null};
      } else if (name==='mq_teacher_google_email_changes') {
        assert.equal(role,'teacher');
        assert.equal(args.p_teacher_token,'fixture-teacher-token');
        if (args.p_action==='list') {
          const requests=[...fixture.requests.values()].filter(row=>row.status==='pending')
            .map(row=>({...row,student_name:roster.name,grade:roster.grade}));
          data={ok:true,count:requests.length,page:0,page_size:20,requests};
        } else {
          const entry=[...fixture.requests].find(([,row])=>row.id===args.p_request_id);
          if (!entry || entry[1].status!=='pending') data={ok:false,code:'REQUEST_CHANGED'};
          else if (args.p_action==='approve' && fixture.classOpen) data={ok:false,code:'ACTIVE_SESSION'};
          else {
            const [requester,row]=entry;
            row.status=args.p_action==='approve'?'approved':'rejected';
            if (row.status==='approved') {
              fixture.accounts[requester]=asLinked(row.email);
              fixture.accounts.original=asUnlinked(originalEmail);
            }
            data={ok:true,status:row.status};
          }
        }
      } else if (name==='table') {
        let rows=args.table==='system_settings'?Object.entries(settings).map(([key,value])=>({key,value})):
          args.table==='students' && account?.state==='linked' && account.role==='STUDENT'?[roster]:[];
        rows=rows.filter(row=>args.filters.every(([key,value])=>row[key]===value));
        data=args.one?rows[0]||null:rows;
      }
      return route.fulfill({contentType:'application/json',body:JSON.stringify({data,error})});
    });
  }

  async function widthCheck(page, width, name) {
    await page.setViewportSize({width,height:768});
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth+1),false,name+' horizontal overflow');
    if (!process.argv.includes('--no-capture')) {
      await page.screenshot({path:path.join(output,'google-email-change-'+name+'-'+width+'.png'),fullPage:true,animations:'disabled'});
    }
  }
  async function enterConflict(page) {
    await page.locator('#googleStudentCode').fill('๐๐๐๐๑');
    await page.locator('#googleLinkSubmit').click();
    await page.waitForFunction(()=>document.querySelector('#googleEmailChangeTitle').textContent.includes('บัญชี Google อื่น'));
  }
  const next = page => page.locator('#googleEmailChangeNext');
  const back = page => page.locator('#googleEmailChangeBack');
  const count = page => page.locator('#googleEmailNavCount');
  const decisions = () => fixture.calls.filter(call=>call.name==='mq_teacher_google_email_changes' && call.args.p_action==='approve');
  try {
    browser = await chromium.launch({channel:'msedge',headless:true});
    const pupil = await browser.newPage({viewport:{width:390,height:844},hasTouch:true});
    const staff = await browser.newPage({viewport:{width:1366,height:900}});
    const original = await browser.newPage();
    const other = await browser.newPage();
    await Promise.all([[pupil,'applicant'],[staff,'teacher'],[original,'original'],[other,'other']].map(([page,role])=>wire(page,role)));
    await Promise.all([pupil,staff,original,other].map(page=>page.goto(url,{waitUntil:'domcontentloaded'})));
    await pupil.waitForSelector('#googleLinkForm:not([hidden]) #googleStudentCode');
    await staff.waitForFunction(()=>teacherGoogleEmailInbox?.ready);
    await original.waitForSelector('#studentSection:not(.hidden)');
    await other.waitForSelector('#googleLinkSection:not(.hidden)');

    await enterConflict(pupil);
    assert.match(await pupil.locator('#googleEmailChangeTitle').textContent(),/รหัสนักเรียนนี้เชื่อม/);
    assert.equal(await pupil.locator('#googleEmailChangeTitle').evaluate(el=>el===document.activeElement),true);
    assert.equal(await next(pupil).textContent(),'ขอเปลี่ยนอีเมล');
    assert.equal(await back(pupil).textContent(),'ย้อนกลับ');
    assert.equal((await pupil.locator('#googleLinkSection').innerText()).includes(originalEmail),false);
    await widthCheck(pupil,320,'conflict');
    await back(pupil).click();
    assert.equal(await pupil.locator('#googleStudentCode').inputValue(),'๐๐๐๐๑');
    await enterConflict(pupil);
    await next(pupil).click();
    assert.equal(await next(pupil).textContent(),'ยืนยันส่งคำขอ');
    assert.equal(await pupil.locator('#googleEmailChangeCode').textContent(),'00001');
    assert.equal(await pupil.locator('#googleAccountEmail').textContent(),newEmail);
    assert.equal(fixture.requests.size,0);
    await widthCheck(pupil,390,'confirm');
    await next(pupil).click();
    await pupil.waitForFunction(()=>document.querySelector('#googleEmailChangeError').textContent.includes('อินเทอร์เน็ต'));
    await next(pupil).click();
    await pupil.waitForFunction(()=>document.querySelector('#googleEmailChangeTitle').textContent.includes('รอครูอนุมัติ'));
    assert.equal(fixture.requests.size,1);
    assert.deepEqual(fixture.calls.find(call=>call.args?.p_action==='submit').args,{p_action:'submit',p_student_code:'00001'});
    await pupil.reload({waitUntil:'domcontentloaded'});
    await pupil.waitForFunction(()=>document.querySelector('#googleEmailChangeTitle').textContent.includes('รอครูอนุมัติ'));
    assert.equal(await pupil.locator('#studentSection').isVisible(),false);
    await widthCheck(pupil,390,'waiting');

    await staff.bringToFront();
    await staff.evaluate(topic=>window.fixtureBroadcast(topic),channel);
    await staff.waitForSelector('#googleEmailInboxToast:not([hidden])');
    assert.equal(await count(staff).textContent(),'1');
    await staff.locator('#googleEmailInboxToast button').filter({hasText:'ดูคำขอ'}).click();
    await staff.waitForSelector('#googleEmailInboxList .google-email-request');
    assert.equal(await staff.locator('#teacher-tab-manual').getAttribute('aria-current'),'page');
    assert.equal(await staff.locator('#teacher-tab-email-changes').getAttribute('aria-selected'),'true');
    assert.match(await staff.locator('.google-email-request').innerText(),/ม\.2\/1/);
    assert.equal(await staff.locator('.google-email-request bdi').textContent(),newEmail);
    await widthCheck(staff,320,'inbox');
    await widthCheck(staff,1366,'inbox');
    await staff.locator('#teacher-tab-email-changes').focus();
    await staff.keyboard.press('ArrowLeft');
    assert.equal(await staff.locator('#student-edit-tab').getAttribute('aria-selected'),'true');
    await staff.keyboard.press('ArrowRight');
    assert.equal(await staff.locator('#teacher-tab-email-changes').getAttribute('aria-selected'),'true');

    await staff.locator('[data-email-decision="approve"]').click();
    const verified = staff.locator('.swal2-checkbox input');
    await verified.waitFor();
    await staff.locator('.swal2-confirm').click();
    await staff.waitForSelector('.swal2-validation-message:visible');
    assert.equal(decisions().length,0,'explicit verification before calling the approval RPC');
    await verified.check();
    await staff.locator('.swal2-confirm').click();
    await staff.waitForFunction(()=>document.querySelector('.swal2-validation-message').textContent.includes('ปิดคาบก่อน'));
    assert.equal(fixture.requests.get('applicant').status,'pending');
    await widthCheck(staff,390,'review');
    fixture.classOpen=false;
    await staff.locator('.swal2-confirm').click();
    await staff.waitForFunction(()=>document.querySelector('#googleEmailInboxFeedback').textContent.includes('อนุมัติการเปลี่ยนอีเมลแล้ว'));
    await staff.waitForFunction(()=>document.querySelector('#googleEmailNavCount').classList.contains('hidden'));

    await pupil.bringToFront();
    await pupil.reload({waitUntil:'domcontentloaded'});
    await pupil.waitForFunction(()=>document.querySelector('#googleEmailChangeTitle').textContent.includes('เปลี่ยนอีเมลสำเร็จ'));
    assert.equal(await next(pupil).textContent(),'เข้าสู่หน้าของฉัน');
    await next(pupil).click();
    await pupil.waitForSelector('#studentSection:not(.hidden)');
    assert.equal(await pupil.locator('#studentCodeLabel').textContent(),'รหัส 00001');
    assert.equal(await pupil.locator('#sNameDisp').textContent(),roster.name);
    await original.bringToFront();
    await original.evaluate(()=>checkGoogleAccountGuard());
    await original.waitForSelector('#googleLinkSection:not(.hidden)');
    assert.equal(await original.locator('#studentSection').isVisible(),false);

    await other.bringToFront();
    await enterConflict(other);
    await next(other).click();
    await next(other).click();
    await other.waitForFunction(()=>document.querySelector('#googleEmailChangeTitle').textContent.includes('รอครูอนุมัติ'));
    await staff.bringToFront();
    await staff.evaluate(()=>window.dispatchEvent(new Event('online')));
    await staff.waitForFunction(()=>document.querySelector('#googleEmailNavCount').textContent==='1');
    await staff.locator('[data-email-decision="reject"]').click();
    await staff.locator('.swal2-confirm').click();
    await staff.waitForFunction(()=>document.querySelector('#googleEmailInboxFeedback').textContent.includes('ปฏิเสธคำขอแล้ว'));
    await other.bringToFront();
    await next(other).click();
    await other.waitForFunction(()=>document.querySelector('#googleEmailChangeTitle').textContent.includes('ครูไม่อนุมัติ'));
    await next(other).click();
    assert.equal(await other.locator('#googleStudentCode').inputValue(),'00001');
    fixture.accounts.other=asUnlinked('switched@fixture.invalid');
    await other.evaluate(()=>window.fixtureAuthEvent('SIGNED_IN',{user:{id:'switched'}}));
    await other.waitForFunction(()=>document.querySelector('#googleAccountEmail').textContent==='switched@fixture.invalid');
    assert.deepEqual(fixture.errors,[]);
    assert.deepEqual(fixture.production,[],'browser fixture never contacts the production database');
    console.log('PASS email change UI: back/confirm, lost response and reload, private alert/badge, keyboard tabs, teacher confirmation and class gate, approved and rejected notices, same student home, 320/390/1366 layouts');
  } finally {
    if(browser) await browser.close();
    await new Promise(resolve=>server.close(resolve));
  }
}
main().catch(error=>{console.error(error);process.exitCode=1;});
