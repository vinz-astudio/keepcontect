import { readFileSync } from 'node:fs'
import { PGlite } from '@electric-sql/pglite'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

const read = (path: string) => readFileSync(new URL(`../../../${path}`, import.meta.url), 'utf8')
const ward = 'a0000000-0000-4000-8000-000000000001'
const guardian = 'a0000000-0000-4000-8000-000000000002'
const stranger = 'a0000000-0000-4000-8000-000000000003'
const link = 'b0000000-0000-4000-8000-000000000001'
const alert = 'c0000000-0000-4000-8000-000000000001'
let db: PGlite

function baselineFunction(name: string, schema = 'private') {
  const sql = read('supabase/migrations/20260808160000_baseline_from_production.sql')
  const start = sql.indexOf(`CREATE OR REPLACE FUNCTION "${schema}"."${name}"`)
  return sql.slice(start, sql.indexOf('$$;', start) + 3)
}

async function asUser(uid: string) {
  await db.query("select set_config('request.jwt.claim.sub',$1,false)", [uid])
}
async function openAlert(cause = 'silence', stage = 'self') {
  await db.query(`insert into alerts(id,user_id,cause,stage,opened_at,next_deadline)
    values($1,$2,$3,$4,now()-interval '31 minutes',now()-interval '1 minute')`, [alert,ward,cause,stage])
}
async function ping(age = '1 minute', observedAge = age, version = 2, uid = ward) {
  await db.query(`insert into behavior_pings(user_id,event_id,kind,source,at,received_at,ingest_version)
    values($1,gen_random_uuid(),'app','app',clock_timestamp()-$2::interval,clock_timestamp()-$3::interval,$4)`,
  [uid,observedAge,age,version])
}
async function activity() {
  await db.query(`select private.apply_liveness_side_effects($1,at,received_at)
    from behavior_pings where user_id=$1 order by received_at desc limit 1`, [ward])
}
async function state() {
  return (await db.query<{status:string;stage:string;requires_explicit_unlock:boolean;next_deadline:Date|null}>('select * from alerts where id=$1',[alert])).rows[0]
}
async function events(kind: string) {
  return (await db.query('select * from alert_events where alert_id=$1 and kind=$2',[alert,kind])).rows
}
async function minutesUntilDeadline() {
  const row = (await db.query<{m:number|null}>(
    'select extract(epoch from (next_deadline-clock_timestamp()))/60 m from alerts where id=$1',[alert])).rows[0]
  return row.m === null ? null : Number(row.m)
}

describe('ADR-0046: activity holds, only the subject resolves, in PostgreSQL', () => {
  beforeAll(async () => {
    db = new PGlite()
    await db.exec(read('supabase/tests/fixtures/activity_resolution.sql'))
    await db.exec(baselineFunction('apply_liveness_side_effects'))
    await db.exec(baselineFunction('insert_behavior_ping'))
    await db.exec(baselineFunction('record_behavior_pings','public'))
    const engine = read('supabase/migrations/20260814193000_passive_window_engine.sql')
    const start = engine.indexOf('CREATE OR REPLACE FUNCTION public.process_escalations()')
    await db.exec(engine.slice(start,engine.indexOf('$$;',start)+3))
    const rolling = read('supabase/migrations/20260821020000_deadlines_roll_and_sleep_is_not_counted.sql')
    const restart = rolling.indexOf('CREATE OR REPLACE FUNCTION private.restart_passive_epoch_after_resolution()')
    await db.exec(rolling.slice(restart,rolling.indexOf('$$;',restart)+3))
    await db.exec(`create trigger alerts_restart_passive_epoch_after_resolution after update of status on alerts
      for each row execute function private.restart_passive_epoch_after_resolution()`)
    const migration = read('supabase/migrations/20260923054905_activity_auto_resolution_guardian_pattern.sql')
    await db.exec(migration)
    await db.exec(read('supabase/migrations/20260925021935_native_mechanism_integrity.sql'))
    // Responder authorization is out of scope here; resolve_alert checks it first.
    await db.exec(`create function private.can_see_alert(uuid,uuid) returns boolean language sql as $$ select true $$`)
    await db.exec(read('supabase/migrations/20261225081327_adr0046_self_confirm_only.sql'))
  }, 30000)
  afterAll(async () => { await db?.close() })
  beforeEach(async () => {
    await db.exec(`truncate alerts,alert_events,notifications,behavior_pings,device_state,guardianships,user_settings,profiles,
      passive_checkin_accounts,passive_checkin_contract_versions,passive_monitoring_epochs,passive_checkin_windows,
      private.passive_alert_causal_windows cascade;
      insert into profiles values('${ward}','Ward'),('${guardian}','Guardian'),('${stranger}','Other');
      insert into user_settings values('${ward}',encode(sha256(convert_to('kc:0-1-2-5','UTF8')),'hex'));
      insert into guardianships(id,guardian_id,ward_id) values('${link}','${guardian}','${ward}');`)
    await asUser(ward)
  })

  // ADR-0046 (human 2026-12-16) + addition 1 (2026-12-25): activity never resolves an open
  // alert; it holds escalation until renewed silence and reminds the subject once.
  it.each(['self','group','community','terminal'])('holds, never resolves, an ordinary %s alert on new activity', async stage => {
    await openAlert('silence',stage)
    await ping()
    await activity()
    const row = await state()
    expect(row.status).toBe('open')
    expect(row.stage).toBe(stage)
    // Last activity (1 minute ago) + the legacy silence threshold (fixture: 2 hours).
    expect(await minutesUntilDeadline()).toBeCloseTo(119, 0)
    expect(await events('auto_resolved')).toHaveLength(0)
    expect(await events('activity_held')).toHaveLength(1)
    const reminders = await db.query<{params:{reason:string}}>("select params from notifications where recipient_id=$1 and kind='self'",[ward])
    expect(reminders.rows.map(row => row.params.reason)).toEqual(['activity_held'])
    await activity()
    expect((await db.query('select * from alert_events')).rows).toHaveLength(1)
    expect((await db.query("select * from notifications where kind='self'")).rows).toHaveLength(1)
  })
  it('replays Bernardo: recovered activity stops the pending group escalation but keeps the alert open', async () => {
    await openAlert()
    await ping('17 minutes')
    await db.exec('select public.process_escalations()')
    expect((await state()).status).toBe('open')
    expect((await state()).stage).toBe('self')
    expect((await db.query("select * from notifications where kind='group'")).rows).toHaveLength(0)
  })
  it('resumes escalation from the current stage once silence returns after a hold', async () => {
    await openAlert('silence','group')
    await db.query("insert into notifications(recipient_id,alert_id,kind,body,pushed_at) values($1,$2,'group','sent',now())",[stranger,alert])
    await ping(); await activity()
    expect(await events('activity_held')).toHaveLength(1)
    // The responder already notified hears that activity was seen, once.
    expect((await db.query("select * from notifications where recipient_id=$1 and kind='activity_held'",[stranger])).rows).toHaveLength(1)
    // Three hours pass with no further activity: longer than the 2-hour allowance.
    await db.exec(`update behavior_pings set at=at-interval '3 hours',received_at=received_at-interval '3 hours';
      update alerts set opened_at=opened_at-interval '3 hours',next_deadline=next_deadline-interval '3 hours'`)
    await db.exec('select public.process_escalations()')
    const row = await state()
    expect(row.status).toBe('open')
    expect(row.stage).toBe('community')
    expect(await events('activity_held')).toHaveLength(1)
  })
  it('a passive account resumes after the whole miss chain, not the legacy threshold', async () => {
    const contract='d0000000-0000-4000-8000-000000000009'
    await db.query('insert into passive_checkin_contract_versions(id,user_id,interval_minutes,consecutive_misses) values($1,$2,60,3)',[contract,ward])
    await db.query("insert into passive_checkin_accounts(user_id,engine_mode,active_contract_version_id) values($1,'passive_checkin',$2)",[ward,contract])
    await openAlert(); await ping(); await activity()
    expect((await state()).status).toBe('open')
    expect(await minutesUntilDeadline()).toBeCloseTo(179, 0)
  })
  it('does not escalate or resolve a legacy silence alert while sleep is relaxed, then escalates after wake', async () => {
    await db.exec('create or replace function private.sleep_relaxed(uuid,timestamptz) returns boolean language sql as $$ select true $$')
    try {
      await openAlert('silence','self')
      await db.exec('select public.process_escalations()')
      expect((await state()).status).toBe('open')
      expect((await state()).stage).toBe('self')
      expect(await events('auto_resolved')).toHaveLength(0)
    } finally {
      await db.exec('create or replace function private.sleep_relaxed(uuid,timestamptz) returns boolean language sql as $$ select false $$')
    }
    await db.exec('select public.process_escalations()')
    expect((await state()).stage).toBe('group')
  })
  // Addition 2 (2026-12-25): a responder's 暂报平安 stops escalation; only the subject resolves.
  it('responder 暂报平安 keeps the alert open, stops escalation, and asks the subject to confirm', async () => {
    await openAlert('silence','group')
    await db.query('update alerts set paused_by=$1 where id=$2',[guardian,alert])
    await db.query("insert into notifications(recipient_id,alert_id,kind,body,pushed_at) values($1,$2,'group','sent',now())",[stranger,alert])
    await db.query("insert into notifications(recipient_id,alert_id,kind,body) values($1,$2,'group','queued')",[stranger,alert])
    await ping('2 minutes')
    await asUser(guardian)
    await db.query('select public.resolve_alert($1)',[alert])
    let row = await state()
    expect(row.status).toBe('open')
    expect(row.next_deadline).toBeNull()
    expect(await events('provisional_safe')).toHaveLength(1)
    expect((await db.query("select * from notifications where kind='group' and body='queued' and delivery_outcome='no_target'")).rows).toHaveLength(1)
    const subject = await db.query<{params:{reason:string}}>("select params from notifications where recipient_id=$1 and kind='self'",[ward])
    expect(subject.rows.map(n => n.params.reason)).toEqual(['provisional_safe'])
    const watchers = await db.query<{recipient_id:string}>("select recipient_id from notifications where kind='provisional_safe'")
    expect(watchers.rows).toEqual([{recipient_id:stranger}])
    // A second tap changes nothing and notifies no one again.
    await db.query('select public.resolve_alert($1)',[alert])
    expect(await events('provisional_safe')).toHaveLength(1)
    expect((await db.query("select * from notifications where kind='provisional_safe'")).rows).toHaveLength(1)
    // Activity from before the 暂报平安 does not restart the clock; the engine does not escalate.
    await asUser(ward); await activity()
    await db.exec('select public.process_escalations()')
    row = await state()
    expect(row.status).toBe('open')
    expect(row.stage).toBe('group')
    expect(row.next_deadline).toBeNull()
    // Only the subject's own confirmation resolves.
    await db.query('select public.acknowledge_safe($1)',[alert])
    expect((await state()).status).toBe('resolved')
  })
  it('a responder who did not reach out cannot 暂报平安', async () => {
    await openAlert('silence','group')
    await asUser(stranger)
    await expect(db.query('select public.resolve_alert($1)',[alert])).rejects.toThrow('only the responder')
    expect((await state()).next_deadline).not.toBeNull()
  })
  it.each([
    ['40 minutes','40 minutes',2], ['1 minute','1 hour',2], ['1 minute','-2 minutes',2], ['1 minute','1 minute',1],
  ])('rejects pre-alert, historical, future or v1 evidence (%s, %s, %s)', async (age,atAge,version) => {
    await openAlert(); await ping(age,atAge,version); await activity()
    expect((await state()).status).toBe('open')
  })
  it('does not treat heartbeat, cross-user activity, or forged helper arguments as an answer', async () => {
    await openAlert()
    await db.query('select private.apply_liveness_side_effects($1,now(),now())',[ward])
    await ping('1 minute','1 minute',2,stranger)
    await db.exec('select public.process_escalations()')
    expect((await state()).status).toBe('open')
  })
  it('keeps an intentional SOS open', async () => {
    await openAlert('sos'); await ping(); await activity()
    expect((await state()).status).toBe('open')
    expect((await state()).requires_explicit_unlock).toBe(false)
    await db.query('select public.acknowledge_safe($1)', [alert])
    expect((await state()).status).toBe('resolved')
  })
  it('allows only an active designated guardian to enable pattern', async () => {
    await expect(db.query('select public.set_guardian_pattern_requirement($1,true)',[link])).rejects.toThrow()
    await asUser(stranger)
    await expect(db.query('select public.set_guardian_pattern_requirement($1,true)',[link])).rejects.toThrow()
    await asUser(guardian)
    await db.query('select public.set_guardian_pattern_requirement($1,true)',[link])
    await asUser(ward); await openAlert(); await ping(); await activity()
    expect((await state()).status).toBe('open')
    expect((await state()).requires_explicit_unlock).toBe(true)
    // Activity is not the ward's answer under a pattern requirement, so it does not hold either.
    expect(await events('activity_held')).toHaveLength(0)
    await expect(db.query('select public.acknowledge_safe($1)',[alert])).rejects.toThrow('pattern_required')
    await expect(db.exec('select public.resolve_my_alert()')).rejects.toThrow('alert_id_required')
    await expect(db.query('select public.acknowledge_safe_with_pattern($1,$2)',[alert,[0,1,2,3]])).rejects.toThrow('invalid_pattern')
    await db.query('select public.acknowledge_safe_with_pattern($1,$2)',[alert,[0,1,2,5]])
    expect((await state()).status).toBe('resolved')
  })
  it('revoking the guardian removes the requirement for an already open alert', async () => {
    await asUser(guardian); await db.query('select public.set_guardian_pattern_requirement($1,true)',[link])
    await asUser(ward); await openAlert()
    await db.query('delete from guardianships where id=$1',[link])
    expect((await state()).requires_explicit_unlock).toBe(false)
    await ping(); await activity()
    expect((await state()).status).toBe('open')
    expect(await events('activity_held')).toHaveLength(1)
  })
  it('ordinary users can confirm with a button at every stage without a pattern', async () => {
    await openAlert('silence','terminal')
    await db.query('select public.acknowledge_safe($1)',[alert])
    expect((await state()).status).toBe('resolved')
  })

  it('requires an existing subject pattern before a guardian can turn the setting on', async () => {
    await db.exec('delete from user_settings')
    await asUser(guardian)
    await expect(db.query('select public.set_guardian_pattern_requirement($1,true)',[link])).rejects.toThrow('ward_pattern_not_set')
  })

  it('any active guardian requirement wins; disabling the last one lets activity hold escalation again', async () => {
    const otherLink = 'b0000000-0000-4000-8000-000000000002'
    await db.query('insert into guardianships(id,guardian_id,ward_id) values($1,$2,$3)',[otherLink,stranger,ward])
    await asUser(stranger); await db.query('select public.set_guardian_pattern_requirement($1,true)',[otherLink])
    await asUser(guardian); await db.query('select public.set_guardian_pattern_requirement($1,false)',[link])
    await asUser(ward); await openAlert(); await ping(); await activity()
    expect((await state()).status).toBe('open')
    expect(await events('activity_held')).toHaveLength(0)
    await asUser(stranger); await db.query('select public.set_guardian_pattern_requirement($1,false)',[otherLink])
    await asUser(ward); await activity()
    expect((await state()).status).toBe('open')
    expect(await events('activity_held')).toHaveLength(1)
  })

  it('does not let another user confirm an alert or read its guardian policy', async () => {
    await openAlert(); await asUser(stranger)
    const result = await db.query<{result:{ok:boolean}}>('select public.acknowledge_safe($1) result',[alert])
    expect(result.rows[0].result.ok).toBe(false)
    expect((await state()).status).toBe('open')
    expect((await db.query('select * from public.my_guardian_pattern_requirements()')).rows).toHaveLength(0)
  })

  it('holds from the real validator, withdraws queued alerts, and does not notify uninvolved group members', async () => {
    await openAlert()
    await db.query("insert into notifications(recipient_id,alert_id,kind,body) values($1,$2,'self','prompt')",[ward,alert])
    await db.query("select private.insert_behavior_ping($1,gen_random_uuid(),clock_timestamp(),'app','app')",[ward])
    expect((await state()).status).toBe('open')
    expect(await events('activity_held')).toHaveLength(1)
    expect((await db.query("select * from notifications where body='prompt' and pushed_at is null")).rows).toHaveLength(0)
    // The only unsent self notice is the new reminder to confirm.
    const unsent = await db.query<{params:{reason:string}}>("select params from notifications where kind='self' and pushed_at is null")
    expect(unsent.rows.map(n => n.params.reason)).toEqual(['activity_held'])
    expect((await db.query('select distinct recipient_id from notifications')).rows).toEqual([{recipient_id:ward}])
  })

  it('does not let authenticated or anonymous callers invoke internal mutators directly', async () => {
    const result = await db.query<{private_allowed:boolean;anonymous_allowed:boolean;public_allowed:boolean}>(`select
      has_function_privilege('authenticated','private.resolve_activity_alerts(uuid)','EXECUTE') private_allowed,
      has_function_privilege('anon','public.acknowledge_safe(uuid)','EXECUTE') anonymous_allowed,
      has_function_privilege('authenticated','public.acknowledge_safe(uuid)','EXECUTE') public_allowed`)
    expect(result.rows[0]).toEqual({private_allowed:false,anonymous_allowed:false,public_allowed:true})
  })

  it('does not clear a newer alert when an old notification is acknowledged', async () => {
    await openAlert(); await db.query('select public.acknowledge_safe($1)',[alert])
    const newer='c0000000-0000-4000-8000-000000000002'
    await db.query("insert into alerts(id,user_id,cause,stage) values($1,$2,'silence','self')",[newer,ward])
    await db.query('select public.acknowledge_safe($1)',[alert])
    expect((await db.query<{status:string}>('select status from alerts where id=$1',[newer])).rows[0].status).toBe('open')
  })

  it('rejects every unscoped legacy confirmation entry point', async () => {
    await openAlert('sos')
    await expect(db.exec('select public.acknowledge_safe()')).rejects.toThrow('alert_id_required')
    await expect(db.exec('select public.resolve_my_alert()')).rejects.toThrow('alert_id_required')
    await expect(db.exec('select public.acknowledge_safe_with_pattern(null,array[0,1,2,5])')).rejects.toThrow('alert_id_required')
    expect((await state()).status).toBe('open')
  })

  it('cannot upload A activity under a later B session, singly or in a queued batch',async()=>{
    await asUser(stranger)
    await expect(db.query("select record_owned_behavior_ping($1,gen_random_uuid(),now(),'tauri','interaction')",[ward])).rejects.toThrow('activity_owner_changed')
    await expect(db.query("select * from record_owned_behavior_pings($1,'[]')",[ward])).rejects.toThrow('activity_owner_changed')
    expect((await db.query('select * from behavior_pings')).rows).toHaveLength(0)
    await asUser(ward)
    await db.query("select record_owned_behavior_ping($1,gen_random_uuid(),now(),'tauri','interaction')",[ward])
    expect((await db.query<{user_id:string}>('select user_id from behavior_pings')).rows).toEqual([{user_id:ward}])
  })

  it('binds notification confirmation to its original subject and alert, including retries', async () => {
    await openAlert()
    const notification = 'f0000000-0000-4000-8000-000000000001'
    const newer = 'c0000000-0000-4000-8000-000000000002'
    await db.query("insert into notifications(id,recipient_id,alert_id,kind) values($1,$2,$3,'self')", [notification,ward,alert])
    await asUser(stranger)
    await expect(db.query('select public.acknowledge_notification_safe($1,$2)',[notification,alert])).rejects.toThrow('notification_not_owned')
    await asUser(ward)
    await db.query('select public.acknowledge_notification_safe($1,$2)',[notification,alert])
    await db.query("insert into alerts(id,user_id,cause,stage) values($1,$2,'sos','self')",[newer,ward])
    await expect(db.query('select public.acknowledge_notification_safe($1,$2)',[notification,newer])).rejects.toThrow('notification_alert_mismatch')
    await db.query('select public.acknowledge_notification_safe($1,$2)',[notification,alert])
    expect((await db.query<{status:string}>('select status from alerts where id=$1',[newer])).rows[0].status).toBe('open')
    expect((await db.query("select * from alert_events where kind='resolved'")).rows).toHaveLength(1)
  })

  it.each(['hold then button','button'])('starts a fresh passive window after %s instead of re-alerting for old misses', async method => {
    const contract='d0000000-0000-4000-8000-000000000001'
    const epoch='e0000000-0000-4000-8000-000000000001'
    await db.query('insert into passive_checkin_contract_versions values($1,$2,60)',[contract,ward])
    await db.query("insert into passive_checkin_accounts(user_id,engine_mode,active_contract_version_id,active_epoch_id) values($1,'passive_checkin',$2,$3)",[ward,contract,epoch])
    await db.query("insert into passive_monitoring_epochs(id,user_id,contract_version_id,started_at,start_reason) values($1,$2,$3,now()-interval '2 hours','contract_saved')",[epoch,ward,contract])
    await db.query("insert into passive_checkin_windows(user_id,epoch_id,ordinal,outcome) values($1,$2,0,'missed'),($1,$2,1,'pending')",[ward,epoch])
    await openAlert()
    await db.query('insert into private.passive_alert_causal_windows(alert_id) values($1)',[alert])
    if(method==='hold then button') {
      await ping(); await activity()
      // Activity alone leaves the alert and the old epoch in place.
      expect((await state()).status).toBe('open')
      expect((await db.query<{id:string}>('select id from passive_monitoring_epochs where ended_at is null')).rows).toEqual([{id:epoch}])
    }
    await db.query('select public.acknowledge_safe($1)',[alert])
    expect((await state()).status).toBe('resolved')
    const current = await db.query<{start_reason:string;id:string}>("select * from passive_monitoring_epochs where ended_at is null")
    expect(current.rows).toHaveLength(1)
    expect(current.rows[0].id).not.toBe(epoch)
    expect(current.rows[0].start_reason).toBe('explicit_resolution')
    const pending = await db.query<{window_end:Date;window_start:Date}>("select * from passive_checkin_windows where outcome='pending'")
    expect(pending.rows).toHaveLength(1)
    expect(new Date(pending.rows[0].window_end).getTime()-new Date(pending.rows[0].window_start).getTime()).toBe(3600000)
    expect((await db.query("select * from passive_checkin_windows where outcome='missed'")).rows).toHaveLength(1)
  })
})
