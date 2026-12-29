import { afterEach, describe, expect, it } from 'vitest';
import { createHmac, randomUUID } from 'node:crypto';
import { createTestDb } from './helpers.js';

const oldBootstrap = process.env.SNAPSHOP_BOOTSTRAP_ADMIN_EMAILS;
afterEach(() => {
  if (oldBootstrap === undefined) delete process.env.SNAPSHOP_BOOTSTRAP_ADMIN_EMAILS;
  else process.env.SNAPSHOP_BOOTSTRAP_ADMIN_EMAILS = oldBootstrap;
});

describe('platform administration security', () => {
  it('rejects ordinary authenticated users at the platform API', async () => {
    const { app, db, addUser } = await createTestDb();
    try {
      const userId = await addUser('merchant@example.com');
      const response = await app.inject({ method: 'GET', url: '/v1/platform/overview', headers: { authorization: `Bearer ${userId}` } });
      expect(response.statusCode).toBe(403);
    } finally { await app.close(); await db.destroy(); }
  }, 60000);

  it('grants a verified configured bootstrap email once and never overwrites an existing role', async () => {
    const { app, db, addUser } = await createTestDb(async (token) => ({ id: token, email: 'OWNER@example.com' }));
    process.env.SNAPSHOP_BOOTSTRAP_ADMIN_EMAILS = ' OWNER@example.com ';
    try {
      const userId = await addUser('owner@example.com');
      const response = await app.inject({ method: 'GET', url: '/v1/platform/me', headers: { authorization: `Bearer ${userId}` } });
      expect(response.statusCode).toBe(200);
      expect(response.json().authorized).toBe(true);
      expect((await db.selectFrom('platform_admins').selectAll().execute())[0]?.role).toBe('SUPER_ADMIN');
      await db.updateTable('platform_admins').set({ role: 'THEME_MANAGER' }).where('user_id', '=', userId).execute();
      await app.inject({ method: 'GET', url: '/v1/platform/me', headers: { authorization: `Bearer ${userId}` } });
      expect((await db.selectFrom('platform_admins').selectAll().execute())[0]?.role).toBe('THEME_MANAGER');
    } finally { await app.close(); await db.destroy(); }
  }, 60000);

  it('shows real platform metrics only to an administrator with dashboard permission', async () => {
    const { app, db, addUser } = await createTestDb();
    try {
      const userId = await addUser('admin@example.com');
      await db.insertInto('platform_admins').values({ user_id: userId, email: 'admin@example.com', role: 'SUPER_ADMIN', status: 'active', created_by: null }).execute();
      await db.insertInto('organisations').values({ name: 'Merchant organization', owner_id: userId }).execute();
      const response = await app.inject({ method: 'GET', url: '/v1/platform/overview', headers: { authorization: `Bearer ${userId}` } });
      expect(response.statusCode).toBe(200);
      expect(response.json().metrics).toMatchObject({ totalMerchants: 1, activeStores: 0, totalOrders: 0 });
    } finally { await app.close(); await db.destroy(); }
  }, 60000);

  it('records request errors with merchant attribution and exposes them only to permitted platform admins', async () => {
    const { app, db, addUser } = await createTestDb();
    try {
      const admin = await addUser('logs-admin@example.com'); const merchant = await addUser('logs-merchant@example.com');
      await db.insertInto('platform_admins').values({ user_id: admin, email: 'logs-admin@example.com', role: 'SUPER_ADMIN', status: 'active', created_by: null }).execute();
      const created = await app.inject({ method: 'POST', url: '/v1/stores', headers: { authorization: `Bearer ${merchant}` }, payload: { name: 'Log attribution shop' } });
      const storeId = created.json().id as string;
      const failed = await app.inject({ method: 'POST', url: `/v1/stores/${storeId}/orders`, headers: { authorization: `Bearer ${merchant}` }, payload: {} });
      expect(failed.statusCode).toBe(400);
      const logs = await app.inject({ method: 'GET', url: '/v1/platform/error-logs?severity=warning', headers: { authorization: `Bearer ${admin}` } });
      expect(logs.statusCode).toBe(200);
      expect(logs.json().logs).toEqual(expect.arrayContaining([expect.objectContaining({ store_id: storeId, store_name: 'Log attribution shop', merchant_email: 'logs-merchant@example.com', severity: 'warning', error_code: 'validation_error', suggested_fix: expect.stringContaining('request fields') })]));
      expect((await app.inject({ method: 'GET', url: '/v1/platform/error-logs', headers: { authorization: `Bearer ${merchant}` } })).statusCode).toBe(403);
    } finally { await app.close(); await db.destroy(); }
  }, 60000);

  it('accepts signed frontend runtime errors and resolves public storefront attribution', async () => {
    const secret = 'observability-test-secret-with-at-least-thirty-two-characters';
    const { app, db, addUser } = await createTestDb(undefined, undefined, secret);
    try {
      const admin=await addUser('frontend-log-admin@example.com');const merchant=await addUser('frontend-log-merchant@example.com');
      await db.insertInto('platform_admins').values({user_id:admin,email:'frontend-log-admin@example.com',role:'SUPER_ADMIN',status:'active',created_by:null}).execute();
      const created=await app.inject({method:'POST',url:'/v1/stores',headers:{authorization:`Bearer ${merchant}`},payload:{name:'Client error store'}});
      const event={eventId:randomUUID(),message:'  A browser rendering error  ',route:'/shop/client-error-store/products/example',method:'CLIENT',storeSlug:created.json().slug,errorCode:'TypeError'};
      const body = JSON.stringify(event, null, 2);
      const timestamp=String(Date.now());const signature=createHmac('sha256',secret).update(`${timestamp}.${body}`).digest('hex');
      const response=await app.inject({method:'POST',url:'/public/observability/errors',headers:{'content-type':'application/json','x-snapshop-timestamp':timestamp,'x-snapshop-signature':signature},payload:body});
      expect(response.statusCode).toBe(202);
      const logs=await app.inject({method:'GET',url:'/v1/platform/error-logs?source=storefront',headers:{authorization:`Bearer ${admin}`}});
      expect(logs.json().logs).toEqual(expect.arrayContaining([expect.objectContaining({source:'storefront',store_name:'Client error store',merchant_email:'frontend-log-merchant@example.com',error_code:'TypeError',message:'A browser rendering error',stack_trace:null})]));
      const rejected=await app.inject({method:'POST',url:'/public/observability/errors',headers:{'x-snapshop-timestamp':timestamp,'x-snapshop-signature':'0'.repeat(64)},payload:event});
      expect(rejected.statusCode).toBe(401);
    } finally { await app.close(); await db.destroy(); }
  },60000);

  it('tracks unread platform errors per admin and acknowledges only up to the current watermark',async()=>{
    const {app,db,addUser}=await createTestDb();
    try{
      const admin=await addUser('unread-errors-admin@example.com');const merchant=await addUser('unread-errors-merchant@example.com');
      await db.insertInto('platform_admins').values({user_id:admin,email:'unread-errors-admin@example.com',role:'SUPER_ADMIN',status:'active',created_by:null}).execute();
      const record=(created_at:Date)=>({request_id:randomUUID(),severity:'error' as const,source:'platform' as const,store_id:null,store_name:null,store_slug:null,merchant_email:null,method:'GET',route:'/health-check',status_code:500,error_code:'HTTP_500',message:'Internal failure',suggested_fix:'Check the backend.',stack_trace:null,environment:'test',created_at});
      await db.insertInto('platform_error_logs').values(record(new Date(Date.now()-1000))).execute();
      const base='/v1/platform/error-logs';const headers={authorization:`Bearer ${admin}`};
      expect((await app.inject({method:'GET',url:`${base}/unread-count`,headers})).json().count).toBe(1);
      expect((await app.inject({method:'POST',url:`${base}/mark-seen`,headers,payload:{}})).statusCode).toBe(200);
      expect((await app.inject({method:'GET',url:`${base}/unread-count`,headers})).json().count).toBe(0);
      await db.insertInto('platform_error_logs').values(record(new Date(Date.now()+10_000))).execute();
      expect((await app.inject({method:'GET',url:`${base}/unread-count`,headers})).json().count).toBe(1);
      expect((await app.inject({method:'GET',url:`${base}/unread-count`,headers:{authorization:`Bearer ${merchant}`}})).statusCode).toBe(403);
    }finally{await app.close();await db.destroy();}
  },60000);

  it('creates a merchant workspace only for a verified existing account', async () => {
    const { app, db, addUser } = await createTestDb();
    try {
      const admin = await addUser('admin@example.com');
      await addUser('new-merchant@example.com');
      await db.insertInto('platform_admins').values({ user_id: admin, email: 'admin@example.com', role: 'SUPER_ADMIN', status: 'active', created_by: null }).execute();
      const created = await app.inject({ method: 'POST', url: '/v1/platform/merchants', headers: { authorization: `Bearer ${admin}` }, payload: { email: 'new-merchant@example.com', storeName: 'New Shop', slug: 'new-shop' } });
      expect(created.statusCode).toBe(201);
      expect(created.json().slug).toBe('new-shop');
      const me = await app.inject({ method: 'GET', url: '/v1/me', headers: { authorization: `Bearer ${created.json().merchantId}` } });
      expect(me.json().stores).toHaveLength(1);
      const duplicate = await app.inject({ method: 'POST', url: '/v1/platform/merchants', headers: { authorization: `Bearer ${admin}` }, payload: { email: 'new-merchant@example.com', storeName: 'Again', slug: 'again-shop' } });
      expect(duplicate.statusCode).toBe(409);
    } finally { await app.close(); await db.destroy(); }
  }, 60000);

  it('suspends a merchant and blocks store-scoped API requests', async () => {
    const { app, db, addUser } = await createTestDb();
    try {
      const admin = await addUser('admin@example.com'); const merchant = await addUser('merchant@example.com');
      await db.insertInto('platform_admins').values({ user_id: admin, email: 'admin@example.com', role: 'SUPER_ADMIN', status: 'active', created_by: null }).execute();
      const created = await app.inject({ method: 'POST', url: '/v1/stores', headers: { authorization: `Bearer ${merchant}` }, payload: { name: 'Merchant shop' } });
      const storeId = created.json().id as string;
      const suspended = await app.inject({ method: 'POST', url: `/v1/platform/merchants/${merchant}/suspend`, headers: { authorization: `Bearer ${admin}` }, payload: { reason: 'Policy review' } });
      expect(suspended.statusCode).toBe(200);
      const blocked = await app.inject({ method: 'GET', url: `/v1/stores/${storeId}/products`, headers: { authorization: `Bearer ${merchant}` } });
      expect(blocked.statusCode).toBe(403);
      expect(blocked.json().error).toBe('merchant_suspended');
      const reactivated = await app.inject({ method: 'POST', url: `/v1/platform/merchants/${merchant}/reactivate`, headers: { authorization: `Bearer ${admin}` } });
      expect(reactivated.statusCode).toBe(200);
      expect((await app.inject({ method: 'GET', url: `/v1/stores/${storeId}/products`, headers: { authorization: `Bearer ${merchant}` } })).statusCode).toBe(200);
    } finally { await app.close(); await db.destroy(); }
  }, 60000);

  it('keeps support internal notes out of merchant ticket reads', async () => {
    const { app, db, addUser } = await createTestDb();
    try {
      const admin = await addUser('admin@example.com'); const merchant = await addUser('merchant@example.com');
      await db.insertInto('platform_admins').values({ user_id: admin, email: 'admin@example.com', role: 'SUPER_ADMIN', status: 'active', created_by: null }).execute();
      const createdStore = await app.inject({ method: 'POST', url: '/v1/stores', headers: { authorization: `Bearer ${merchant}` }, payload: { name: 'Support shop' } });
      const storeId = createdStore.json().id as string;
      const clientRequestId = 'a4108044-97bb-4453-9fc1-2454490fe9bb';
      const ticketPayload = { subject: 'Need help', message: 'Please assist', category: 'payments', clientRequestId };
      const createdTicket = await app.inject({ method: 'POST', url: `/v1/stores/${storeId}/support/tickets`, headers: { authorization: `Bearer ${merchant}` }, payload: ticketPayload });
      expect(createdTicket.statusCode).toBe(201);
      const ticketId = createdTicket.json().ticket.id as string;
      expect(createdTicket.json().ticket).toMatchObject({ status: 'new', category: 'payments', channel: 'help_center' });
      expect(createdTicket.json().ticket.ticket_number).toBeGreaterThan(0);
      const duplicate = await app.inject({ method: 'POST', url: `/v1/stores/${storeId}/support/tickets`, headers: { authorization: `Bearer ${merchant}` }, payload: ticketPayload });
      expect(duplicate.json().ticket.id).toBe(ticketId);
      const otherStore = (await app.inject({ method: 'POST', url: '/v1/stores', headers: { authorization: `Bearer ${merchant}` }, payload: { name: 'Second support shop' } })).json().id as string;
      const sameKeyOtherStore = await app.inject({ method: 'POST', url: `/v1/stores/${otherStore}/support/tickets`, headers: { authorization: `Bearer ${merchant}` }, payload: ticketPayload });
      expect(sameKeyOtherStore.json().ticket.id).not.toBe(ticketId);
      const initialSummary = await app.inject({ method: 'GET', url: '/v1/platform/support/summary', headers: { authorization: `Bearer ${admin}` } });
      expect(initialSummary.json()).toMatchObject({ total: 2, new: 2, unassigned: 2 });
      const queue = await app.inject({ method: 'GET', url: '/v1/platform/support/tickets?status=new&q=Need%20help', headers: { authorization: `Bearer ${admin}` } });
      const listedTicket = queue.json().tickets.find((item: { id: string }) => item.id === ticketId);
      expect(listedTicket).toMatchObject({ id: ticketId, ticket_number: createdTicket.json().ticket.ticket_number, latest_message: { body: 'Please assist' } });
      const detail = await app.inject({ method: 'GET', url: `/v1/platform/support/tickets/${ticketId}`, headers: { authorization: `Bearer ${admin}` } });
      expect(detail.json().ticket).toMatchObject({ store_name: 'Support shop', merchant_email: 'merchant@example.com', plan_name: '14 day free trial' });
      const internal = await app.inject({ method: 'POST', url: `/v1/platform/support/tickets/${ticketId}/messages`, headers: { authorization: `Bearer ${admin}` }, payload: { body: 'Internal review note', visibility: 'internal' } });
      expect(internal.statusCode).toBe(201);
      const publicReply = await app.inject({ method: 'POST', url: `/v1/platform/support/tickets/${ticketId}/messages`, headers: { authorization: `Bearer ${admin}` }, payload: { body: 'We are looking into this', visibility: 'public' } });
      expect(publicReply.statusCode).toBe(201);
      const merchantView = await app.inject({ method: 'GET', url: `/v1/stores/${storeId}/support/tickets/${ticketId}`, headers: { authorization: `Bearer ${merchant}` } });
      expect(merchantView.json().messages.map((message: { body: string }) => message.body)).toEqual(['Please assist', 'We are looking into this']);
      expect(merchantView.json().ticket.status).toBe('waiting_for_customer');
      expect((await app.inject({ method: 'GET', url: '/v1/platform/support/summary', headers: { authorization: `Bearer ${admin}` } })).json()).toMatchObject({ new: 1, waiting_for_customer: 1 });
    } finally { await app.close(); await db.destroy(); }
  }, 60000);

  it('sends selected-merchant announcements only to the targeted merchant', async () => {
    const { app, db, addUser } = await createTestDb();
    try {
      const admin = await addUser('admin@example.com'); const target = await addUser('target@example.com'); const other = await addUser('other@example.com');
      await db.insertInto('platform_admins').values({ user_id: admin, email: 'admin@example.com', role: 'SUPER_ADMIN', status: 'active', created_by: null }).execute();
      const targetStore=(await app.inject({method:'POST',url:'/v1/stores',headers:{authorization:`Bearer ${target}`},payload:{name:'Target store'}})).json().id as string;
      const otherStore=(await app.inject({method:'POST',url:'/v1/stores',headers:{authorization:`Bearer ${other}`},payload:{name:'Other store'}})).json().id as string;
      const created=await app.inject({method:'POST',url:'/v1/platform/announcements',headers:{authorization:`Bearer ${admin}`},payload:{title:'Targeted update',message:'For one merchant only',kind:'info',audience:'selected_merchants',targetIds:[target],startsAt:new Date(Date.now()-1000).toISOString(),expiresAt:null,active:true,dismissible:true}});
      expect(created.statusCode).toBe(201);
      const visible=await app.inject({method:'GET',url:`/v1/stores/${targetStore}/platform-announcements`,headers:{authorization:`Bearer ${target}`}});
      const hidden=await app.inject({method:'GET',url:`/v1/stores/${otherStore}/platform-announcements`,headers:{authorization:`Bearer ${other}`}});
      expect(visible.json().announcements).toHaveLength(1);
      expect(hidden.json().announcements).toHaveLength(0);
    } finally { await app.close(); await db.destroy(); }
  }, 60000);
});
