import { afterEach, describe, expect, it, vi } from 'vitest';
import sharp from 'sharp';
import { createTestDb } from './helpers.js';

const cleanup:Array<()=>Promise<void>>=[];
afterEach(async()=>{vi.restoreAllMocks();for(const dispose of cleanup.splice(0))await dispose();});
const auth=(token:string)=>({authorization:`Bearer ${token}`});

async function makeStore(app:Awaited<ReturnType<typeof createTestDb>>['app'],userId:string,name='App Store Test'){
  const created=await app.inject({method:'POST',url:'/v1/stores',headers:auth(userId),payload:{name}});
  expect(created.statusCode).toBe(201);return created.json().id as string;
}

describe('merchant app marketplace',()=>{
  it('serves the real first-party catalog and categories without fabricated ratings or installs',async()=>{
    const t=await createTestDb();cleanup.push(async()=>{await t.app.close();await t.db.destroy();});const owner=await t.addUser('owner@apps.test');const store=await makeStore(t.app,owner);
    const response=await t.app.inject({method:'GET',url:`/v1/stores/${store}/apps`,headers:auth(owner)});
    expect(response.statusCode).toBe(200);expect(response.json().apps).toHaveLength(12);expect(response.json().categories).toHaveLength(12);
    const reviews=response.json().apps.find((item:{slug:string})=>item.slug==='snap-reviews');
    expect(reviews).toMatchObject({install_count:0,average_rating:null,review_count:0,own_status:null});
  },60000);

  it('installs once, isolates installations by store, saves app-specific configuration and retains install history on uninstall',async()=>{
    const t=await createTestDb();cleanup.push(async()=>{await t.app.close();await t.db.destroy();});const owner=await t.addUser('owner@apps.test');const other=await t.addUser('other@apps.test');const store=await makeStore(t.app,owner);const otherStore=await makeStore(t.app,other,'Other App Store');
    const detail=await t.app.inject({method:'GET',url:`/v1/stores/${store}/apps/snap-reviews`,headers:auth(owner)});const permissions=detail.json().app.permissions;
    const install=await t.app.inject({method:'POST',url:`/v1/stores/${store}/apps/snap-reviews/install`,headers:auth(owner),payload:{permissions,permissionApproval:true}});
    expect(install.statusCode).toBe(201);const installationId=install.json().installation.id;
    expect((await t.app.inject({method:'POST',url:`/v1/stores/${store}/apps/snap-reviews/install`,headers:auth(owner),payload:{permissions,permissionApproval:true}})).statusCode).toBe(409);
    expect((await t.app.inject({method:'GET',url:`/v1/stores/${store}/apps/installations`,headers:auth(other)})).statusCode).toBe(404);
    expect((await t.app.inject({method:'GET',url:`/v1/stores/${otherStore}/apps/installations`,headers:auth(other)})).json().items).toHaveLength(0);
    const save=await t.app.inject({method:'PUT',url:`/v1/stores/${store}/apps/installations/${installationId}/settings`,headers:auth(owner),payload:{settings:{moderation:false,verifiedPurchaseOnly:true,requestDelayDays:10}}});
    expect(save.statusCode).toBe(200);expect(save.json().installation.settings).toMatchObject({moderation:false,requestDelayDays:10});
    expect((await t.app.inject({method:'DELETE',url:`/v1/stores/${store}/apps/installations/${installationId}`,headers:auth(owner)})).statusCode).toBe(204);
    const after=await t.app.inject({method:'GET',url:`/v1/stores/${store}/apps/snap-reviews`,headers:auth(owner)});
    expect(after.json().app).toMatchObject({install_count:1,own_status:null});
  },60000);

  it('processes an actual stored product image and records measured optimization results',async()=>{
    const t=await createTestDb();cleanup.push(async()=>{await t.app.close();await t.db.destroy();});const owner=await t.addUser('optimizer@apps.test');const store=await makeStore(t.app,owner);
    const created=await t.app.inject({method:'POST',url:`/v1/stores/${store}/products`,headers:auth(owner),payload:{title:'Optimizer sample',priceCents:100,quantity:1}});expect(created.statusCode).toBe(201);
    const imageBytes=await sharp({create:{width:4,height:4,channels:4,background:'#fff'}}).png().toBuffer();
    const image=await t.app.inject({method:'POST',url:`/v1/stores/${store}/products/${created.json().id}/image`,headers:auth(owner),payload:{data:imageBytes.toString('base64'),alt:'white square'}});expect(image.statusCode).toBe(200);
    const catalog=await t.app.inject({method:'GET',url:`/v1/stores/${store}/apps/snap-image-optimizer`,headers:auth(owner)});const permissions=catalog.json().app.permissions;
    const installed=await t.app.inject({method:'POST',url:`/v1/stores/${store}/apps/snap-image-optimizer/install`,headers:auth(owner),payload:{permissions,permissionApproval:true}});expect(installed.statusCode).toBe(201);
    const optimized=await t.app.inject({method:'POST',url:`/v1/stores/${store}/apps/snap-image-optimizer/images/${image.json().id}/optimize`,headers:auth(owner),payload:{}});
    expect(optimized.statusCode).toBe(200);expect(optimized.json()).toMatchObject({ok:true});expect(optimized.json().optimizedBytes).toBeGreaterThan(0);
    const workspace=await t.app.inject({method:'GET',url:`/v1/stores/${store}/apps/snap-image-optimizer`,headers:auth(owner)});
    expect(workspace.json().records).toHaveLength(1);expect(workspace.json().imageQueue[0].optimized_at).toBeTruthy();
  },60000);

  it('encrypts provider credentials, sends Resend campaigns only to opted-in customers, and honors one-click unsubscribe',async()=>{
    const key=Buffer.alloc(32,7).toString('base64');const t=await createTestDb(undefined,key);cleanup.push(async()=>{await t.app.close();await t.db.destroy();});const owner=await t.addUser('email@apps.test');const store=await makeStore(t.app,owner);
    const catalog=await t.app.inject({method:'GET',url:`/v1/stores/${store}/apps/snap-email-marketing`,headers:auth(owner)});const permissions=catalog.json().app.permissions;
    const installed=await t.app.inject({method:'POST',url:`/v1/stores/${store}/apps/snap-email-marketing/install`,headers:auth(owner),payload:{permissions,permissionApproval:true}});expect(installed.statusCode).toBe(201);const installationId=installed.json().installation.id;
    const optedIn=await t.db.insertInto('customers').values({store_id:store,email:'yes@example.com',first_name:'Yes',last_name:null,phone:null,tags:[],accepts_marketing:true,notes:null}).returning('id').executeTakeFirstOrThrow();
    await t.db.insertInto('customers').values({store_id:store,email:'no@example.com',first_name:'No',last_name:null,phone:null,tags:[],accepts_marketing:false,notes:null}).execute();
    let emailPayload:unknown;vi.spyOn(globalThis,'fetch').mockImplementation(async(input,init)=>{const url=String(input);if(url.endsWith('/domains'))return new Response(JSON.stringify({data:[]}),{status:200,headers:{'content-type':'application/json'}});if(url.endsWith('/emails/batch')){emailPayload=JSON.parse(String(init?.body));return new Response(JSON.stringify({data:[{id:'email_123'}]}),{status:200,headers:{'content-type':'application/json'}});}throw new Error('Unexpected provider request');});
    const connected=await t.app.inject({method:'PUT',url:`/v1/stores/${store}/apps/snap-email-marketing/integration`,headers:auth(owner),payload:{apiKey:'re_test_secret_key_123456',fromEmail:'news@example.com',fromName:'Example'}});expect(connected.statusCode).toBe(200);expect(JSON.stringify(connected.json())).not.toContain('re_test_secret_key_123456');
    const stored=await t.client.query<{encrypted_credentials:string}>('select encrypted_credentials from store_app_integrations where store_id=$1',[store]);expect(stored.rows[0]!.encrypted_credentials).not.toContain('re_test_secret_key_123456');
    const campaign=await t.app.inject({method:'POST',url:`/v1/stores/${store}/apps/installations/${installationId}/records`,headers:auth(owner),payload:{recordType:'campaign',title:'Launch note',status:'draft',data:{subject:'Hello',segment:'all opted-in customers',content:'Welcome'}}});expect(campaign.statusCode).toBe(201);
    const sent=await t.app.inject({method:'POST',url:`/v1/stores/${store}/apps/email/campaigns/${campaign.json().record.id}/send`,headers:auth(owner),payload:{}});expect(sent.statusCode).toBe(200);expect(sent.json()).toMatchObject({status:'sent',sent:1});expect(emailPayload).toHaveLength(1);
    const html=(emailPayload as {html:string}[])[0]!.html;const link=html.match(/href="([^"]+\/unsubscribe\?token=[^"]+)"/)?.[1];expect(link).toBeTruthy();const token=new URL(link!).searchParams.get('token');
    const unsubscribed=await t.app.inject({method:'POST',url:'/public/apps/email/unsubscribe',payload:{token}});expect(unsubscribed.statusCode).toBe(200);expect((await t.db.selectFrom('customers').select('accepts_marketing').where('id','=',optedIn.id).executeTakeFirstOrThrow()).accepts_marketing).toBe(false);
  },60000);

  it('verifies a WhatsApp Cloud connection and records a successful approved-template send',async()=>{
    const key=Buffer.alloc(32,9).toString('base64');const t=await createTestDb(undefined,key);cleanup.push(async()=>{await t.app.close();await t.db.destroy();});const owner=await t.addUser('whatsapp@apps.test');const store=await makeStore(t.app,owner);
    const detail=await t.app.inject({method:'GET',url:`/v1/stores/${store}/apps/whatsapp-notifications`,headers:auth(owner)});const installed=await t.app.inject({method:'POST',url:`/v1/stores/${store}/apps/whatsapp-notifications/install`,headers:auth(owner),payload:{permissions:detail.json().app.permissions,permissionApproval:true}});expect(installed.statusCode).toBe(201);
    let providerSend:Record<string,unknown>|undefined;vi.spyOn(globalThis,'fetch').mockImplementation(async(input,init)=>{if(!init?.method)return new Response(JSON.stringify({verified_name:'KwikPages Demo',display_phone_number:'+1 876-555-0100'}),{status:200,headers:{'content-type':'application/json'}});providerSend=JSON.parse(String(init.body)) as Record<string,unknown>;return new Response(JSON.stringify({messages:[{id:'wamid.test123'}]}),{status:200,headers:{'content-type':'application/json'}});});
    const connected=await t.app.inject({method:'PUT',url:`/v1/stores/${store}/apps/whatsapp-notifications/integration`,headers:auth(owner),payload:{accessToken:'EAA_test_access_token_123456789012345',phoneNumberId:'123456789012345',graphVersion:'v26.0'}});expect(connected.statusCode).toBe(200);expect(JSON.stringify(connected.json())).not.toContain('EAA_test_access_token');
    const sent=await t.app.inject({method:'POST',url:`/v1/stores/${store}/apps/whatsapp/messages`,headers:auth(owner),payload:{to:'+18765550123',templateName:'order_update',language:'en_US',parameters:['Alex','1042'],consentConfirmed:true}});expect(sent.statusCode).toBe(201);expect(sent.json()).toMatchObject({status:'sent',messageId:'wamid.test123'});expect(providerSend).toMatchObject({messaging_product:'whatsapp',to:'+18765550123',type:'template'});
    const workspace=await t.app.inject({method:'GET',url:`/v1/stores/${store}/apps/whatsapp-notifications`,headers:auth(owner)});expect(workspace.json().records).toHaveLength(1);expect(workspace.json().records[0]).toMatchObject({record_type:'message',status:'sent',provider_message_id:'wamid.test123'});
  },60000);

  it('creates an AfterShip tracking record when connected and refreshes it from carrier events',async()=>{
    const key=Buffer.alloc(32,5).toString('base64');const t=await createTestDb(undefined,key);cleanup.push(async()=>{await t.app.close();await t.db.destroy();});const owner=await t.addUser('tracking@apps.test');const store=await makeStore(t.app,owner);
    const order=await t.db.insertInto('orders').values({store_id:store,order_number:1042,customer_id:null,email:'buyer@example.com',currency:'USD',subtotal_cents:1000,discount_cents:0,shipping_cents:0,tax_cents:0,total_cents:1000,payment_status:'paid',fulfilment_status:'unfulfilled',status:'open'}).returning('id').executeTakeFirstOrThrow();
    const detail=await t.app.inject({method:'GET',url:`/v1/stores/${store}/apps/snap-order-tracking`,headers:auth(owner)});const installed=await t.app.inject({method:'POST',url:`/v1/stores/${store}/apps/snap-order-tracking/install`,headers:auth(owner),payload:{permissions:detail.json().app.permissions,permissionApproval:true}});expect(installed.statusCode).toBe(201);const installationId=installed.json().installation.id;
    vi.spyOn(globalThis,'fetch').mockImplementation(async(input,init)=>{const url=String(input);if(url.endsWith('/couriers'))return new Response(JSON.stringify({data:{couriers:[{slug:'ups'}]}}),{status:200,headers:{'content-type':'application/json'}});if(url.endsWith('/trackings'))return new Response(JSON.stringify({data:{tracking:{id:'as_track_1',tag:'Pending'}}}),{status:201,headers:{'content-type':'application/json'}});return new Response(JSON.stringify({data:{tracking:{tag:'Delivered',subtag:'Delivered_Other',subtag_message:'Delivered',checkpoints:[{tag:'Delivered'}]}}}),{status:200,headers:{'content-type':'application/json'}});});
    const connected=await t.app.inject({method:'PUT',url:`/v1/stores/${store}/apps/snap-order-tracking/integration`,headers:auth(owner),payload:{apiKey:'aftership_test_key_123456789'}});expect(connected.statusCode).toBe(200);
    const shipment=await t.app.inject({method:'POST',url:`/v1/stores/${store}/apps/installations/${installationId}/records`,headers:auth(owner),payload:{recordType:'shipment',title:'Shipment 1042',status:'label_created',data:{orderNumber:'1042',carrier:'UPS',trackingNumber:'1Z12345'}}});expect(shipment.statusCode).toBe(201);expect(shipment.json().record.data.aftershipTrackingId).toBe('as_track_1');
    const synced=await t.app.inject({method:'POST',url:`/v1/stores/${store}/apps/order-tracking/records/${shipment.json().record.id}/sync`,headers:auth(owner),payload:{}});expect(synced.statusCode).toBe(200);expect(synced.json()).toMatchObject({status:'delivered',tag:'Delivered',checkpointCount:1});
    const current=await t.db.selectFrom('store_app_records').select(['status','data']).where('id','=',shipment.json().record.id).executeTakeFirstOrThrow();expect(current.status).toBe('delivered');expect(current.data.aftershipTag).toBe('Delivered');expect(order.id).toBeTruthy();
  },60000);
});
