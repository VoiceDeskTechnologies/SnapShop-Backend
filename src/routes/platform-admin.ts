import { announcementDesignKey, announcementPresentation, appearanceKey, platformAppearance } from '../platform-presentation.js';
import type { FastifyPluginAsync } from 'fastify';
import { resolveTxt } from 'node:dns/promises';
import { sql } from 'kysely';
import { z } from 'zod';
import { randomUUID } from 'node:crypto';
import type { Db } from '../db/index.js';
import { getGoogleStorage } from '../google-storage.js';
import { getPlatformAccess, platformAudit, requirePlatformPermission } from '../platform-admin.js';
import { requireStore } from '../tenant.js';

export const platformAdminRoutes: FastifyPluginAsync<{ db: Db }> = async (app, { db }) => {
  const supportFileTypes = ['application/pdf','image/jpeg','image/png','image/webp','text/plain','text/csv'] as const;
  const supportFileSchema = z.object({ fileName: z.string().trim().min(1).max(180), contentType: z.enum(supportFileTypes), sizeBytes: z.number().int().positive().max(10 * 1024 * 1024) });
  const attachmentIdsSchema = z.array(z.string().uuid()).max(5).default([]);
  const validateSupportAttachments = async (ids: string[], ticketId: string, userId: string) => {
    if (!ids.length) return;
    const rows = await db.selectFrom('platform_support_attachments').select(['id','ticket_id','uploaded_by','status']).where('id','in',ids).execute();
    if (rows.length !== new Set(ids).size || rows.some((row) => row.ticket_id !== ticketId || row.uploaded_by !== userId || row.status !== 'ready')) throw Object.assign(new Error('invalid_support_attachments'), { statusCode: 400 });
  };
  const signSupportDownload = async (objectKey: string) => {
    const google = getGoogleStorage();
    if (!google) throw Object.assign(new Error('google_storage_not_configured'), { statusCode: 503 });
    return (await google.bucket.file(objectKey).getSignedUrl({ action: 'read', expires: Date.now() + 5 * 60 * 1000, version: 'v4', responseDisposition: 'attachment', responseType: 'application/octet-stream' }))[0];
  };
  app.get('/platform/me', async (req) => {
    const access = await getPlatformAccess(db, req.user!);
    return access ? { authorized: true, role: access.role, permissions: [...access.permissions] } : { authorized: false, role: null, permissions: [] };
  });

  app.get('/platform/overview', { preHandler: requirePlatformPermission(db, 'platform.dashboard.view') }, async (req) => {
    const days = z.coerce.number().int().min(7).max(365).default(30).parse((req.query as { days?: string }).days);
    const since = new Date(Date.now() - days * 86400000);
    const [merchants, stores, newMerchants, orders, domains] = await Promise.all([
      db.selectFrom('organisations').select((eb) => eb.fn.countAll<number>().as('count')).executeTakeFirstOrThrow(),
      db.selectFrom('stores').select((eb) => eb.fn.countAll<number>().as('count')).where('status', '=', 'active').executeTakeFirstOrThrow(),
      db.selectFrom('organisations').select((eb) => eb.fn.countAll<number>().as('count')).where('created_at', '>=', since).executeTakeFirstOrThrow(),
      db.selectFrom('orders').select((eb) => eb.fn.countAll<number>().as('count')).executeTakeFirstOrThrow(),
      db.selectFrom('store_domains').select((eb) => eb.fn.countAll<number>().as('count')).where('status', '=', 'pending').executeTakeFirstOrThrow(),
    ]);
    const recentMerchants = await db.selectFrom('organisations as o').innerJoin('profiles as p', 'p.id', 'o.owner_id').select(['p.id', 'p.email', 'p.full_name', 'o.created_at']).orderBy('o.created_at', 'desc').limit(8).execute();
    const [merchantRows, storeRows] = await Promise.all([
      sql<{ date: string; count: number }>`select to_char(created_at::date, 'YYYY-MM-DD') as date, count(*)::int as count from organisations where created_at >= ${since} group by created_at::date order by created_at::date`.execute(db),
      sql<{ date: string; count: number }>`select to_char(created_at::date, 'YYYY-MM-DD') as date, count(*)::int as count from stores where status = 'active' and created_at >= ${since} group by created_at::date order by created_at::date`.execute(db),
    ]);
    const merchantByDate = new Map(merchantRows.rows.map((row) => [row.date,row.count]));
    const storeByDate = new Map(storeRows.rows.map((row) => [row.date,row.count]));
    const series = Array.from({length:days},(_,index)=>{
      const date = new Date(); date.setHours(0,0,0,0); date.setDate(date.getDate() - days + index + 1);
      const key = date.toISOString().slice(0,10);
      return { date:key, merchants:merchantByDate.get(key)??0, stores:storeByDate.get(key)??0 };
    });
    return { days, metrics: { totalMerchants: Number(merchants.count), activeStores: Number(stores.count), newMerchants30d: Number(newMerchants.count), totalOrders: Number(orders.count), domainsPending: Number(domains.count) }, series, recentMerchants };
  });

  app.get('/platform/merchants', { preHandler: requirePlatformPermission(db, 'platform.merchants.view') }, async (req) => {
    const query = z.object({ q: z.string().trim().max(120).optional(), accountStatus: z.enum(['all','active','suspended']).default('all'), page: z.coerce.number().int().min(1).default(1), limit: z.coerce.number().int().min(1).max(100).default(25) }).parse(req.query);
    let base = db.selectFrom('profiles as p').innerJoin('organisations as o', 'o.owner_id', 'p.id').leftJoin('stores as s', 's.organisation_id', 'o.id').leftJoin('platform_merchant_accounts as a', 'a.user_id', 'p.id');
    if (query.q) base = base.where((eb) => eb.or([eb('p.email', 'ilike', `%${query.q}%`), eb('p.full_name', 'ilike', `%${query.q}%`), eb('s.name', 'ilike', `%${query.q}%`)]));
    if (query.accountStatus === 'suspended') base = base.where('a.status', '=', 'suspended');
    if (query.accountStatus === 'active') base = base.where((eb) => eb.or([eb('a.status', '=', 'active'), eb('a.status', 'is', null)]));
    const rows = await base.select(['p.id as merchant_id', 'p.email', 'p.full_name', 'o.created_at', 'a.status as account_status', 's.id as store_id', 's.name as store_name', 's.slug as store_slug', 's.status as store_status']).orderBy('o.created_at', 'desc').limit(query.limit).offset((query.page - 1) * query.limit).execute();
    return { page: query.page, limit: query.limit, merchants: rows };
  });
  app.get('/platform/merchants/export', { preHandler: requirePlatformPermission(db,'platform.merchants.view') }, async () => {
    const rows=await db.selectFrom('profiles as p').innerJoin('organisations as org','org.owner_id','p.id').leftJoin('stores as s','s.organisation_id','org.id').leftJoin('platform_merchant_accounts as a','a.user_id','p.id').select(['p.email','p.full_name','org.created_at','a.status as account_status',(eb)=>eb.fn.count('s.id').distinct().as('store_count'),(eb)=>sql<string>`coalesce(string_agg(distinct ${eb.ref('s.name')}, ' · '), 'No stores')`.as('store_names')]).groupBy(['p.id','org.id','a.status']).orderBy('org.created_at','desc').limit(10000).execute();
    const escape=(value:unknown)=>`"${String(value??'').replaceAll('"','""')}"`;
    const csv=['Merchant,Email,Stores,Store names,Account status,Joined',...rows.map((row)=>[row.full_name,row.email,row.store_count,row.store_names,row.account_status??'active',new Date(row.created_at).toISOString()].map(escape).join(','))].join('\r\n');
    return {csv};
  });
  app.post('/platform/merchants', { preHandler: requirePlatformPermission(db,'platform.merchants.manage') }, async (req,reply) => {
    const body=z.object({email:z.string().email().transform((value)=>value.trim().toLowerCase()),storeName:z.string().trim().min(1).max(120),slug:z.string().regex(/^[a-z0-9](?:[a-z0-9-]{1,61}[a-z0-9])$/)}).parse(req.body);
    const user=await sql<{id:string}>`select id from auth.users where lower(email)=${body.email} and email_confirmed_at is not null`.execute(db);
    if(!user.rows[0])return reply.code(404).send({error:'verified_account_not_found'});
    const existing=await db.selectFrom('organisations').select('id').where('owner_id','=',user.rows[0].id).executeTakeFirst();
    if(existing)return reply.code(409).send({error:'merchant_already_exists'});
    const created=await sql<{id:string}>`select app.create_store_for_user(${user.rows[0].id}::uuid,${body.storeName},${body.slug}) as id`.execute(db);
    const storeId=created.rows[0]!.id;
    await platformAudit(db,req,'merchant.create','merchant',user.rows[0].id,{email:body.email,storeId,storeName:body.storeName});
    return reply.code(201).send({merchantId:user.rows[0].id,storeId,slug:body.slug});
  });

  app.get('/platform/merchants/:merchantId', { preHandler: requirePlatformPermission(db, 'platform.merchants.view') }, async (req, reply) => {
    const { merchantId } = z.object({ merchantId: z.string().uuid() }).parse(req.params);
    const profile = await db.selectFrom('profiles as p').innerJoin('organisations as o', 'o.owner_id', 'p.id').leftJoin('platform_merchant_accounts as a', 'a.user_id', 'p.id').select(['p.id', 'p.email', 'p.full_name', 'o.name as organisation_name', 'o.created_at', 'a.status as account_status', 'a.reason as suspension_reason']).where('p.id', '=', merchantId).executeTakeFirst();
    if (!profile) return reply.code(404).send({ error: 'not_found' });
    const stores = await db.selectFrom('stores as s').leftJoin('store_domains as d', 'd.store_id', 's.id').select(['s.id', 's.name', 's.slug', 's.status', 's.currency', 's.created_at', (eb) => eb.fn.count('d.id').as('domain_count')]).where('s.organisation_id', 'in', db.selectFrom('organisations').select('id').where('owner_id', '=', merchantId)).groupBy(['s.id']).orderBy('s.created_at', 'desc').execute();
    const activity = await db.selectFrom('platform_admin_audit_logs').selectAll().where('target_type', '=', 'merchant').where('target_id', '=', merchantId).orderBy('created_at', 'desc').limit(20).execute();
    const storeIds = stores.map((store) => store.id);
    const [products, orders, customers, tickets, subscriptions, plans] = await Promise.all([
      storeIds.length ? db.selectFrom('products').select((eb) => eb.fn.countAll<number>().as('count')).where('store_id','in',storeIds).executeTakeFirstOrThrow() : { count: 0 },
      storeIds.length ? db.selectFrom('orders').select((eb) => eb.fn.countAll<number>().as('count')).where('store_id','in',storeIds).executeTakeFirstOrThrow() : { count: 0 },
      storeIds.length ? db.selectFrom('customers').select((eb) => eb.fn.countAll<number>().as('count')).where('store_id','in',storeIds).executeTakeFirstOrThrow() : { count: 0 },
      storeIds.length ? db.selectFrom('platform_support_tickets').selectAll().where('store_id','in',storeIds).orderBy('updated_at','desc').limit(10).execute() : [],
      storeIds.length ? db.selectFrom('platform_subscriptions as sub').innerJoin('platform_subscription_plans as plan','plan.id','sub.plan_id').select(['sub.store_id','sub.status','sub.billing_interval','sub.current_period_end','sub.trial_started_at','sub.trial_ends_at','plan.id as plan_id','plan.name as plan_name']).where('sub.store_id','in',storeIds).execute() : [],
      db.selectFrom('platform_subscription_plans').select(['id','name','active','monthly_price_cents','annual_price_cents','currency']).where('active','=',true).orderBy('monthly_price_cents').execute(),
    ]);
    return { merchant: profile, stores, metrics: { products: Number(products.count), orders: Number(orders.count), customers: Number(customers.count) }, activity, tickets, subscriptions, plans };
  });

  app.get('/platform/stores/:storeId', { preHandler: requirePlatformPermission(db,'platform.stores.view') }, async (req,reply) => {
    const {storeId}=z.object({storeId:z.string().uuid()}).parse(req.params);
    const store=await db.selectFrom('stores as s').innerJoin('organisations as org','org.id','s.organisation_id').innerJoin('profiles as p','p.id','org.owner_id').leftJoin('platform_merchant_accounts as a','a.user_id','p.id').leftJoin('storefronts as f','f.store_id','s.id').select(['s.id','s.name','s.slug','s.status','s.currency','s.country','s.timezone','s.created_at','p.id as merchant_id','p.email as merchant_email','p.full_name as merchant_name','a.status as account_status','f.published']).where('s.id','=',storeId).executeTakeFirst();
    if(!store)return reply.code(404).send({error:'not_found'});
    const [domains,products,orders,customers,members]=await Promise.all([
      db.selectFrom('store_domains').select(['id','hostname','status','is_primary','verified_at','created_at']).where('store_id','=',storeId).orderBy('created_at','desc').execute(),
      db.selectFrom('products').select((eb)=>eb.fn.countAll<number>().as('count')).where('store_id','=',storeId).executeTakeFirstOrThrow(),
      db.selectFrom('orders').select((eb)=>eb.fn.countAll<number>().as('count')).where('store_id','=',storeId).executeTakeFirstOrThrow(),
      db.selectFrom('customers').select((eb)=>eb.fn.countAll<number>().as('count')).where('store_id','=',storeId).executeTakeFirstOrThrow(),
      db.selectFrom('store_memberships as m').innerJoin('profiles as p','p.id','m.user_id').innerJoin('roles as r','r.id','m.role_id').select(['p.email','p.full_name','r.name as role']).where('m.store_id','=',storeId).orderBy('p.email').execute(),
    ]);
    return {store,domains,products:Number(products.count),orders:Number(orders.count),customers:Number(customers.count),members};
  });

  app.patch('/platform/stores/:storeId/status', { preHandler: requirePlatformPermission(db,'platform.stores.manage') }, async (req,reply) => {
    const {storeId}=z.object({storeId:z.string().uuid()}).parse(req.params);
    const body=z.object({status:z.enum(['active','paused','closed']),confirm:z.literal(true)}).parse(req.body);
    const store=await db.updateTable('stores').set({status:body.status}).where('id','=',storeId).returning(['id','status']).executeTakeFirst();
    if(!store)return reply.code(404).send({error:'not_found'});
    await platformAudit(db,req,'store.status.update','store',storeId,{status:body.status});
    return {store};
  });

  app.get('/platform/themes', { preHandler: requirePlatformPermission(db, 'platform.themes.view') }, async () => ({ themes: await db.selectFrom('themes').selectAll().where('slug', '=', 'fashion-snapshop').orderBy('name').execute() }));

  app.patch('/platform/themes/:themeId', { preHandler: requirePlatformPermission(db, 'platform.themes.manage') }, async (req, reply) => {
    const { themeId } = z.object({ themeId: z.string().uuid() }).parse(req.params);
    const body = z.object({ name: z.string().trim().min(1).max(120), description: z.string().max(2000), price_cents: z.number().int().min(0), status: z.enum(['planned','preview','published']) }).parse(req.body);
    if (body.status === 'published' && !body.description.trim()) return reply.code(400).send({ error: 'published_theme_requires_description' });
    const result = await db.updateTable('themes').set({ ...body, published_at: body.status === 'published' ? new Date() : null, updated_at: new Date() }).where('id', '=', themeId).where('slug', '=', 'fashion-snapshop').returning(['id','slug','status']).executeTakeFirst();
    if (!result) return reply.code(404).send({ error: 'not_found' });
    await platformAudit(db, req, body.status === 'published' ? 'theme.publish' : 'theme.update', 'theme', themeId, { slug: result.slug, status: result.status });
    return { theme: result };
  });

  app.delete('/platform/themes/:themeId', { preHandler: requirePlatformPermission(db, 'platform.themes.manage') }, async (req, reply) => {
    const { themeId } = z.object({ themeId: z.string().uuid() }).parse(req.params);
    const theme = await db.selectFrom('themes').select('slug').where('id', '=', themeId).executeTakeFirst();
    if (theme?.slug === 'fashion-snapshop') return reply.code(409).send({ error: 'default_storefront_theme_cannot_be_deleted' });
    const used = await db.selectFrom('store_theme_installations').select((eb) => eb.fn.countAll<number>().as('count')).where('theme_id', '=', themeId).executeTakeFirstOrThrow();
    if (Number(used.count)) return reply.code(409).send({ error: 'theme_is_installed', installations: Number(used.count) });
    const deleted = await db.deleteFrom('themes').where('id', '=', themeId).where('slug', '=', 'fashion-snapshop').returning(['id','slug']).executeTakeFirst();
    if (!deleted) return reply.code(404).send({ error: 'not_found' });
    await platformAudit(db, req, 'theme.delete', 'theme', themeId, { slug: deleted.slug });
    return { ok: true };
  });

  app.get('/platform/domains', { preHandler: requirePlatformPermission(db, 'platform.domains.view') }, async () => ({ domains: await db.selectFrom('store_domains as d').innerJoin('stores as s', 's.id', 'd.store_id').innerJoin('organisations as o', 'o.id', 's.organisation_id').innerJoin('profiles as p', 'p.id', 'o.owner_id').select(['d.id', 'd.hostname', 'd.is_primary', 'd.status', 'd.verified_at', 'd.verification_attempted_at', 'd.verification_error', 'd.created_at', 's.id as store_id', 's.name as store_name', 'p.email as merchant_email'] as const).orderBy('d.created_at', 'desc').limit(200).execute() }));

  app.get('/platform/domains/:domainId', { preHandler: requirePlatformPermission(db, 'platform.domains.view') }, async (req, reply) => {
    const { domainId } = z.object({ domainId: z.string().uuid() }).parse(req.params);
    const domain = await db.selectFrom('store_domains as d').innerJoin('stores as s','s.id','d.store_id').innerJoin('organisations as org','org.id','s.organisation_id').innerJoin('profiles as p','p.id','org.owner_id').select(['d.id','d.hostname','d.status','d.is_primary','d.verified_at','d.verification_attempted_at','d.verification_error','d.verification_token','d.created_at','s.id as store_id','s.name as store_name','p.email as merchant_email']).where('d.id','=',domainId).executeTakeFirst();
    if (!domain) return reply.code(404).send({error:'not_found'});
    return { domain: { ...domain, expectedTxtName:`_snapshop-verification.${domain.hostname}`, expectedTxtValue:`snapshop=${domain.verification_token}` } };
  });

  app.post('/platform/domains/:domainId/verify', { preHandler: requirePlatformPermission(db, 'platform.domains.manage') }, async (req, reply) => {
    const { domainId } = z.object({ domainId: z.string().uuid() }).parse(req.params);
    const domain = await db.selectFrom('store_domains').select(['id','hostname','verification_token','store_id']).where('id','=',domainId).executeTakeFirst();
    if (!domain || domain.hostname.endsWith('.snapshop.app')) return reply.code(404).send({error:'not_found'});
    let verified = false; let errorCode: string | null = null;
    try {
      const records = await resolveTxt(`_snapshop-verification.${domain.hostname}`);
      verified = records.some((record) => record.join('') === `snapshop=${domain.verification_token}`);
      if (!verified) errorCode = 'verification_record_mismatch';
    } catch (error) {
      req.log.warn({error, hostname:domain.hostname},'Platform DNS verification failed');
      errorCode = 'dns_lookup_failed';
    }
    await db.updateTable('store_domains').set({ status:verified?'verified':'failed', verified_at:verified?new Date():null, verification_attempted_at:new Date(), verification_error:errorCode }).where('id','=',domainId).execute();
    await platformAudit(db,req,verified?'domain.verified':'domain.verification.failed','domain',domainId,{hostname:domain.hostname,error:errorCode});
    if (!verified) return reply.code(422).send({error:errorCode});
    return {status:'verified',hostingProvisioned:false};
  });

  app.get('/platform/audit-logs', { preHandler: requirePlatformPermission(db, 'platform.audit_logs.view') }, async () => ({ logs: await db.selectFrom('platform_admin_audit_logs').selectAll().orderBy('created_at', 'desc').limit(100).execute() }));
  app.get('/platform/error-logs', { preHandler: requirePlatformPermission(db, 'platform.errors.view') }, async (req) => {
    const query = z.object({ severity: z.enum(['warning','error']).optional(), source: z.enum(['platform','merchant','storefront','frontend']).optional(), q: z.string().trim().max(120).optional(), limit: z.coerce.number().int().min(1).max(200).default(100), offset: z.coerce.number().int().min(0).max(100000).default(0) }).parse(req.query);
    const like = query.q ? `%${query.q.replace(/[%_\\]/g, '\\$&')}%` : null;
    const [rows,total,recent] = await Promise.all([
      sql`select * from platform_error_logs
        where (${query.severity ?? null}::text is null or severity=${query.severity ?? null})
          and (${query.source ?? null}::text is null or source=${query.source ?? null})
          and (${like}::text is null or concat_ws(' ',store_name,store_slug,merchant_email,route,error_code,message,request_id) ilike ${like})
        order by created_at desc limit ${query.limit} offset ${query.offset}`.execute(db),
      sql<{count:number}>`select count(*)::int as count from platform_error_logs
        where (${query.severity ?? null}::text is null or severity=${query.severity ?? null})
          and (${query.source ?? null}::text is null or source=${query.source ?? null})
          and (${like}::text is null or concat_ws(' ',store_name,store_slug,merchant_email,route,error_code,message,request_id) ilike ${like})`.execute(db),
      sql<{ severity: string; source: string; count: number }>`select severity, source, count(*)::int as count from platform_error_logs where created_at >= now() - interval '24 hours' group by severity, source`.execute(db),
    ]);
    return { logs: rows.rows, total: Number(total.rows[0]?.count ?? 0), limit:query.limit, offset:query.offset, last24Hours: recent.rows };
  });
  app.get('/platform/error-logs/unread-count', { preHandler: requirePlatformPermission(db, 'platform.errors.view') }, async (req) => {
    const cursor = await db.selectFrom('platform_error_log_reads').select('last_seen_at').where('admin_user_id','=',req.user!.id).executeTakeFirst();
    const since = cursor?.last_seen_at ?? new Date(Date.now()-24*60*60*1000);
    const result = await db.selectFrom('platform_error_logs').select((eb)=>eb.fn.countAll<number>().as('count')).where('severity','=','error').where('created_at','>',since).executeTakeFirstOrThrow();
    return { count:Number(result.count) };
  });
  app.post('/platform/error-logs/mark-seen', { preHandler: requirePlatformPermission(db, 'platform.errors.view') }, async (req) => {
    await db.transaction().execute(async (trx)=>{
      const latest = await sql<{created_at:Date|null}>`select max(created_at) as created_at from platform_error_logs where severity='error'`.execute(trx);
      await trx.insertInto('platform_error_log_reads').values({admin_user_id:req.user!.id,last_seen_at:latest.rows[0]?.created_at??new Date()})
        .onConflict((oc)=>oc.column('admin_user_id').doUpdateSet({last_seen_at:latest.rows[0]?.created_at??new Date(),updated_at:new Date()})).execute();
    });
    return { ok:true };
  });

  app.get('/platform/admins', { preHandler: requirePlatformPermission(db, 'platform.admins.manage') }, async () => ({ admins: await db.selectFrom('platform_admins as a').innerJoin('profiles as p','p.id','a.user_id').select(['a.user_id','a.email','a.role','a.status','a.created_at','a.updated_at','p.full_name']).orderBy('a.created_at','desc').execute() }));
  app.post('/platform/admins', { preHandler: requirePlatformPermission(db, 'platform.admins.manage') }, async (req, reply) => {
    const body=z.object({email:z.string().email().transform((value)=>value.trim().toLowerCase()),role:z.enum(['SUPER_ADMIN','PLATFORM_ADMIN','SUPPORT_AGENT','FINANCE_ADMIN','THEME_MANAGER'])}).parse(req.body);
    const user=await sql<{id:string;email:string}>`select id,email from auth.users where lower(email)=${body.email} and email_confirmed_at is not null`.execute(db);
    if(!user.rows[0])return reply.code(404).send({error:'verified_account_not_found'});
    const exists=await db.selectFrom('platform_admins').select('user_id').where('user_id','=',user.rows[0].id).executeTakeFirst();
    if(exists)return reply.code(409).send({error:'administrator_already_exists'});
    const admin=await db.insertInto('platform_admins').values({user_id:user.rows[0].id,email:body.email,role:body.role,status:'active',created_by:req.user!.id}).returningAll().executeTakeFirstOrThrow();
    await platformAudit(db,req,'administrator.grant','platform_admin',admin.user_id,{role:body.role});
    return reply.code(201).send({admin});
  });
  app.patch('/platform/admins/:userId', { preHandler: requirePlatformPermission(db, 'platform.admins.manage') }, async (req, reply) => {
    const {userId}=z.object({userId:z.string().uuid()}).parse(req.params);
    const body=z.object({role:z.enum(['SUPER_ADMIN','PLATFORM_ADMIN','SUPPORT_AGENT','FINANCE_ADMIN','THEME_MANAGER']),status:z.enum(['active','suspended','revoked']),confirm:z.literal(true)}).parse(req.body);
    const current=await db.selectFrom('platform_admins').select(['role','status']).where('user_id','=',userId).executeTakeFirst();
    if(!current)return reply.code(404).send({error:'not_found'});
    if(current.role==='SUPER_ADMIN'&&current.status==='active'&&(body.role!=='SUPER_ADMIN'||body.status!=='active')){
      const count=await db.selectFrom('platform_admins').select((eb)=>eb.fn.countAll<number>().as('count')).where('role','=','SUPER_ADMIN').where('status','=','active').executeTakeFirstOrThrow();
      if(Number(count.count)<=1)return reply.code(409).send({error:'last_super_admin'});
    }
    const updated=await db.updateTable('platform_admins').set({role:body.role,status:body.status,updated_at:new Date()}).where('user_id','=',userId).returningAll().executeTakeFirstOrThrow();
    await platformAudit(db,req,'administrator.update','platform_admin',userId,{previousRole:current.role,role:body.role,previousStatus:current.status,status:body.status});
    return {admin:updated};
  });

  app.post('/platform/merchants/:merchantId/suspend', { preHandler: requirePlatformPermission(db, 'platform.merchants.suspend') }, async (req, reply) => {
    const { merchantId } = z.object({ merchantId: z.string().uuid() }).parse(req.params);
    const user = await db.selectFrom('profiles').select('id').where('id', '=', merchantId).executeTakeFirst();
    if (!user) return reply.code(404).send({ error: 'not_found' });
    const body = z.object({ reason: z.string().trim().max(1000).default('') }).parse(req.body ?? {});
    await db.insertInto('platform_merchant_accounts').values({ user_id: merchantId, status: 'suspended', reason: body.reason || null, updated_by: req.user!.id }).onConflict((oc) => oc.column('user_id').doUpdateSet({ status: 'suspended', reason: body.reason || null, updated_by: req.user!.id, updated_at: new Date() })).execute();
    await platformAudit(db, req, 'merchant.suspend', 'merchant', merchantId, { reason: body.reason });
    return { ok: true };
  });

  app.post('/platform/merchants/:merchantId/reactivate', { preHandler: requirePlatformPermission(db, 'platform.merchants.suspend') }, async (req, reply) => {
    const { merchantId } = z.object({ merchantId: z.string().uuid() }).parse(req.params);
    const result = await db.updateTable('platform_merchant_accounts').set({ status: 'active', reason: null, updated_by: req.user!.id, updated_at: new Date() }).where('user_id', '=', merchantId).returning('user_id').executeTakeFirst();
    if (!result) return reply.code(404).send({ error: 'not_found' });
    await platformAudit(db, req, 'merchant.reactivate', 'merchant', merchantId);
    return { ok: true };
  });

  app.get('/platform/transactions', { preHandler: requirePlatformPermission(db, 'platform.transactions.view') }, async (req) => {
    const query = z.object({ q: z.string().trim().max(120).optional(), status: z.string().optional(), page: z.coerce.number().int().min(1).default(1) }).parse(req.query);
    let statement = db.selectFrom('orders as o').innerJoin('stores as s', 's.id', 'o.store_id').innerJoin('organisations as org', 'org.id', 's.organisation_id').innerJoin('profiles as p', 'p.id', 'org.owner_id');
    if (query.status && query.status !== 'all') statement = statement.where('o.payment_status', '=', query.status);
    if (query.q) statement = statement.where((eb) => eb.or([eb('p.email', 'ilike', `%${query.q}%`), eb('s.name', 'ilike', `%${query.q}%`), eb('o.email', 'ilike', `%${query.q}%`)]));
    const count = await statement.select((eb) => eb.fn.countAll<number>().as('count')).executeTakeFirstOrThrow();
    const transactions = await statement.select(['o.id','o.order_number','o.total_cents','o.currency','o.payment_status','o.placed_at','o.email as customer_email','s.name as store_name','p.email as merchant_email']).orderBy('o.placed_at','desc').limit(50).offset((query.page - 1) * 50).execute();
    return { transactions, page: query.page, pageSize: 50, total: Number(count.count), ledgerConnected: false };
  });

  app.get('/platform/payouts', { preHandler: requirePlatformPermission(db, 'platform.transactions.view') }, async (req) => {
    const query = z.object({ q: z.string().trim().max(120).optional(), status: z.string().max(30).optional(), page: z.coerce.number().int().min(1).default(1) }).parse(req.query);
    const result = await sql<{ id: string; store_id: string; store_name: string; merchant_email: string; amount_cents: string; fee_cents: string; currency: string; status: string; provider_reference: string | null; failure_reason: string | null; created_at: Date; submitted_at: Date | null; expected_arrival_at: Date | null; paid_at: Date | null; masked_label: string }>`
      select p.id::text, p.store_id::text, s.name as store_name, profile.email as merchant_email, p.amount_cents::text, p.fee_cents::text, p.currency, p.status, p.provider_reference, p.failure_reason, p.created_at, p.submitted_at, p.expected_arrival_at, p.paid_at, d.masked_label
      from payout_requests p
      join payout_destinations d on d.id=p.destination_id and d.store_id=p.store_id
      join stores s on s.id=p.store_id
      join organisations org on org.id=s.organisation_id
      join profiles profile on profile.id=org.owner_id
      where (${query.status ?? 'all'}='all' or p.status=${query.status ?? 'all'})
      and (${query.q ?? null}::text is null or p.id::text ilike ${`%${query.q ?? ''}%`} or s.name ilike ${`%${query.q ?? ''}%`} or profile.email ilike ${`%${query.q ?? ''}%`})
      order by p.created_at desc limit 50 offset ${(query.page - 1) * 50}`.execute(db);
    return { payouts: result.rows, page: query.page, pageSize: 50 };
  });

  app.get('/platform/transactions/export', { preHandler: requirePlatformPermission(db, 'platform.transactions.view') }, async () => {
    const rows = await db.selectFrom('orders as o').innerJoin('stores as s','s.id','o.store_id').innerJoin('organisations as org','org.id','s.organisation_id').innerJoin('profiles as p','p.id','org.owner_id').select(['o.order_number','o.total_cents','o.currency','o.payment_status','o.placed_at','o.email as customer_email','s.name as store_name','p.email as merchant_email']).orderBy('o.placed_at','desc').limit(10000).execute();
    const escape = (value: unknown) => `"${String(value ?? '').replaceAll('"','""')}"`;
    const csv = ['Order,Merchant,Store,Customer,Amount,Currency,Payment status,Date', ...rows.map((row) => [row.order_number,row.merchant_email,row.store_name,row.customer_email,(Number(row.total_cents)/100).toFixed(2),row.currency,row.payment_status,new Date(row.placed_at).toISOString()].map(escape).join(','))].join('\r\n');
    return { csv };
  });

  app.get('/platform/subscriptions', { preHandler: requirePlatformPermission(db, 'platform.subscriptions.view') }, async () => ({
    billingConnected: false,
    plans: await db.selectFrom('platform_subscription_plans as p').leftJoin('platform_plan_entitlements as e', 'e.plan_id', 'p.id').select(['p.id','p.slug','p.name','p.monthly_price_cents','p.annual_price_cents','p.currency','p.features','p.active','e.store_limit','e.staff_limit','e.monthly_ai_credits']).where('p.slug','not in',['enterprise','free-trial']).orderBy('p.monthly_price_cents').execute(),
    chatMessageCost: await db.selectFrom('ai_operation_costs').select(['credits','enabled']).where('operation','=','chat_message').executeTakeFirst() ?? null,
    subscriptions: await db.selectFrom('platform_subscriptions as sub').innerJoin('platform_subscription_plans as plan', 'plan.id', 'sub.plan_id').innerJoin('stores as s', 's.id', 'sub.store_id').innerJoin('organisations as org', 'org.id', 's.organisation_id').innerJoin('profiles as p', 'p.id', 'org.owner_id').select(['sub.id','sub.store_id','sub.status','sub.billing_interval','sub.started_at','sub.current_period_end','plan.name as plan_name','plan.monthly_price_cents','plan.annual_price_cents','plan.currency','s.name as store_name','p.email as merchant_email']).orderBy('sub.updated_at','desc').execute(),
  }));

  app.put('/platform/stores/:storeId/subscription', { preHandler: requirePlatformPermission(db, 'platform.subscriptions.manage') }, async (req, reply) => {
    const { storeId } = z.object({ storeId: z.string().uuid() }).parse(req.params);
    const body = z.object({ planId: z.string().uuid(), status: z.enum(['trialing','active','past_due','canceled','paused']), billingInterval: z.enum(['monthly','annual']), currentPeriodEnd: z.coerce.date().nullable().optional() }).parse(req.body);
    const plan = await db.selectFrom('platform_subscription_plans').select('id').where('id','=',body.planId).where('active','=',true).executeTakeFirst();
    const store = await db.selectFrom('stores').select('id').where('id','=',storeId).executeTakeFirst();
    if (!store || !plan) return reply.code(404).send({ error: 'store_or_plan_not_found' });
    await db.insertInto('platform_subscriptions').values({ store_id: storeId, plan_id: body.planId, status: body.status, billing_interval: body.billingInterval, current_period_end: body.currentPeriodEnd ?? null, updated_by: req.user!.id }).onConflict((oc) => oc.column('store_id').doUpdateSet({ plan_id: body.planId, status: body.status, billing_interval: body.billingInterval, current_period_end: body.currentPeriodEnd ?? null, updated_by: req.user!.id, updated_at: new Date() })).execute();
    await platformAudit(db, req, 'subscription.assignment.update', 'store', storeId, { planId: body.planId, status: body.status, billingInterval: body.billingInterval });
    return { ok: true };
  });

  app.post('/platform/subscription-plans', { preHandler: requirePlatformPermission(db, 'platform.subscriptions.manage') }, async (req, reply) => {
    const body = z.object({ slug: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/), name: z.string().trim().min(1).max(100), monthlyPriceCents: z.number().int().min(0), annualPriceCents: z.number().int().min(0), currency: z.string().length(3).default('USD'), features: z.array(z.string().max(160)).max(30).default([]), active: z.boolean().default(true), storeLimit: z.number().int().min(1), staffLimit: z.number().int().min(0), monthlyAiCredits: z.number().int().min(0).nullable() }).parse(req.body);
    const plan = await db.transaction().execute(async (trx) => {
      const created = await trx.insertInto('platform_subscription_plans').values({ slug: body.slug, name: body.name, monthly_price_cents: body.monthlyPriceCents, annual_price_cents: body.annualPriceCents, currency: body.currency.toUpperCase(), features: JSON.stringify(body.features), active: body.active }).returningAll().executeTakeFirstOrThrow();
      await trx.insertInto('platform_plan_entitlements').values({ plan_id: created.id, store_limit: body.storeLimit, staff_limit: body.staffLimit, monthly_ai_credits: body.monthlyAiCredits });
      return created;
    });
    await platformAudit(db, req, 'subscription.plan.create', 'subscription_plan', plan.id, { slug: plan.slug });
    return reply.code(201).send({ plan });
  });

  app.patch('/platform/subscription-plans/:planId', { preHandler: requirePlatformPermission(db, 'platform.subscriptions.manage') }, async (req, reply) => {
    const { planId } = z.object({ planId: z.string().uuid() }).parse(req.params);
    const body = z.object({ name: z.string().trim().min(1).max(100), monthlyPriceCents: z.number().int().min(0), annualPriceCents: z.number().int().min(0), features:z.array(z.string().max(160)).max(30), active: z.boolean(), storeLimit: z.number().int().min(1), staffLimit: z.number().int().min(0), monthlyAiCredits: z.number().int().min(0).nullable() }).parse(req.body);
    const plan = await db.transaction().execute(async (trx) => {
      const updated = await trx.updateTable('platform_subscription_plans').set({ name: body.name, monthly_price_cents: body.monthlyPriceCents, annual_price_cents: body.annualPriceCents, features:JSON.stringify(body.features), active: body.active, updated_at: new Date() }).where('id','=',planId).returningAll().executeTakeFirst();
      if (!updated) return null;
      await trx.insertInto('platform_plan_entitlements').values({ plan_id: planId, store_limit: body.storeLimit, staff_limit: body.staffLimit, monthly_ai_credits: body.monthlyAiCredits }).onConflict((oc) => oc.column('plan_id').doUpdateSet({ store_limit: body.storeLimit, staff_limit: body.staffLimit, monthly_ai_credits: body.monthlyAiCredits, updated_at: new Date() })).execute();
      return updated;
    });
    if (!plan) return reply.code(404).send({ error: 'not_found' });
    await platformAudit(db, req, 'subscription.plan.update', 'subscription_plan', planId);
    return { plan };
  });

  app.put('/platform/ai-operation-costs/chat-message', { preHandler: requirePlatformPermission(db, 'platform.subscriptions.manage') }, async (req) => {
    const body = z.object({ credits: z.number().int().min(1).max(100000), enabled: z.boolean() }).parse(req.body);
    await db.insertInto('ai_operation_costs').values({ operation: 'chat_message', ...body }).onConflict((oc) => oc.column('operation').doUpdateSet({ ...body, updated_at: new Date() })).execute();
    await platformAudit(db, req, 'ai.operation_cost.update', 'ai_operation_cost', 'chat_message', body);
    return { ok: true };
  });

  app.get('/platform/apps', { preHandler: requirePlatformPermission(db, 'platform.apps.view') }, async () => ({ apps: await db.selectFrom('platform_apps').selectAll().orderBy('name').execute() }));
  app.post('/platform/apps', { preHandler: requirePlatformPermission(db, 'platform.apps.manage') }, async (req, reply) => {
    const body = z.object({ slug: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/), name: z.string().trim().min(1).max(120), description: z.string().max(3000).default(''), category: z.string().trim().min(1).max(80).default('General'), developer: z.string().trim().min(1).max(120).default('SnapShop'), version: z.string().max(40).nullable().default(null), status: z.enum(['draft','published','archived']).default('draft') }).parse(req.body);
    const appRecord = await db.insertInto('platform_apps').values(body).returningAll().executeTakeFirstOrThrow();
    await platformAudit(db, req, 'app.create', 'platform_app', appRecord.id, { slug: body.slug });
    return reply.code(201).send({ app: appRecord });
  });
  app.patch('/platform/apps/:appId', { preHandler: requirePlatformPermission(db, 'platform.apps.manage') }, async (req, reply) => {
    const { appId } = z.object({ appId: z.string().uuid() }).parse(req.params);
    const body = z.object({ name: z.string().trim().min(1).max(120), description: z.string().max(3000), category: z.string().trim().min(1).max(80), developer: z.string().trim().min(1).max(120), version: z.string().max(40).nullable(), status: z.enum(['draft','published','archived']) }).parse(req.body);
    const appRecord = await db.updateTable('platform_apps').set({ ...body, updated_at: new Date() }).where('id','=',appId).returningAll().executeTakeFirst();
    if (!appRecord) return reply.code(404).send({ error: 'not_found' });
    await platformAudit(db, req, `app.${body.status}`, 'platform_app', appId, { name: body.name });
    return { app: appRecord };
  });

  app.get('/platform/settings', { preHandler: requirePlatformPermission(db, 'platform.settings.manage') }, async () => ({ settings: await db.selectFrom('platform_settings').select(['setting_key','value','updated_at']).where('setting_key', 'not like', 'announcement.design.%').orderBy('setting_key').execute() }));
  app.put('/platform/settings', { preHandler: requirePlatformPermission(db, 'platform.settings.manage') }, async (req) => {
    const body = z.object({ values: z.record(z.string(), z.unknown()).refine((values) => Object.keys(values).length <= 30) }).parse(req.body);
    const allowed = new Set([appearanceKey, 'general.supportEmail','general.supportWhatsAppNumber','registration.enabled','themes.publishingEnabled']);
    const entries = Object.entries(body.values);
    if (entries.some(([key]) => !allowed.has(key))) throw Object.assign(new Error('unsupported_setting'), { statusCode: 400 });
    if (Object.hasOwn(body.values, appearanceKey)) platformAppearance.parse(body.values[appearanceKey]);
    const whatsapp = body.values['general.supportWhatsAppNumber'];
    if (whatsapp !== undefined && (typeof whatsapp !== 'string' || (whatsapp !== '' && !/^\+?[1-9]\d{6,14}$/.test(whatsapp)))) throw Object.assign(new Error('invalid_support_whatsapp_number'), { statusCode: 400 });
    for (const [setting_key, value] of entries) {
      await db.insertInto('platform_settings').values({ setting_key, value: JSON.stringify(value) as unknown as Record<string, unknown>, updated_by: req.user!.id }).onConflict((oc) => oc.column('setting_key').doUpdateSet({ value: JSON.stringify(value) as unknown as Record<string, unknown>, updated_by: req.user!.id, updated_at: new Date() })).execute();
    }
    await platformAudit(db, req, 'platform.settings.update', 'platform_settings', null, { keys: entries.map(([key]) => key) });
    return { ok: true };
  });
  app.get('/platform/public-settings', async () => ({ settings: await db.selectFrom('platform_settings').select(['setting_key','value']).where('setting_key','in',['general.supportEmail','general.supportWhatsAppNumber','registration.enabled','themes.publishingEnabled', appearanceKey]).execute() }));
  app.get('/platform/support/integrations', { preHandler: requirePlatformPermission(db, 'platform.settings.manage') }, async () => ({
    email: { provider: 'Resend', outboundReady: Boolean(process.env.RESEND_API_KEY && process.env.SUPPORT_FROM_EMAIL), inboundReady: Boolean(process.env.RESEND_API_KEY && process.env.RESEND_INBOUND_WEBHOOK_SECRET && process.env.SUPPORT_INBOUND_EMAIL) },
    whatsapp: { mode: 'click_to_chat' },
  }));

  const manageAnnouncements = requirePlatformPermission(db, 'platform.announcements.manage');
  const announcementInput = z.object({
    title: z.string().trim().min(1).max(160), message: z.string().trim().min(1).max(5000),
    kind: z.enum(['info', 'success', 'warning', 'critical']),
    audience: z.enum(['all', 'selected_merchants', 'selected_plans']), targetIds: z.array(z.string().uuid()).max(200).default([]),
    startsAt: z.coerce.date(), expiresAt: z.coerce.date().nullable(), active: z.boolean(), dismissible: z.boolean(),
    presentation: announcementPresentation.optional(),
  }).strict().superRefine((body, ctx) => {
    if (body.expiresAt && body.expiresAt <= body.startsAt) ctx.addIssue({ code: 'custom', path: ['expiresAt'], message: 'Expiry must be after start.' });
  });
  async function checkAnnouncementAudience(body: z.infer<typeof announcementInput>) {
    if (body.audience === 'all') return null;
    const ids = [...new Set(body.targetIds)];
    if (!ids.length) return 'announcement_targets_required';
    if (body.audience === 'selected_merchants') {
      const targets = await db.selectFrom('organisations').select('owner_id').distinct().where('owner_id','in',ids).execute();
      return targets.length === ids.length ? null : 'invalid_merchant_target';
    }
    const plans = await db.selectFrom('platform_subscription_plans').select('id').where('id','in',ids).where('active','=',true).execute();
    return plans.length === ids.length ? null : 'invalid_plan_target';
  }
  function announcementValues(body: z.infer<typeof announcementInput>) {
    return {
      title: body.title, message: body.message, kind: body.kind, audience: body.audience,
      target_ids: body.audience === 'all' ? [] : [...new Set(body.targetIds)],
      starts_at: body.startsAt, expires_at: body.expiresAt, active: body.active, dismissible: body.dismissible,
    };
  }
  async function saveAnnouncementDesign(trx: Db, id: string, userId: string, presentation: z.infer<typeof announcementPresentation> | undefined) {
    if (!presentation) return;
    const value = JSON.stringify(presentation) as unknown as Record<string, unknown>;
    await trx.insertInto('platform_settings').values({ setting_key: announcementDesignKey(id), value, updated_by: userId })
      .onConflict(oc => oc.column('setting_key').doUpdateSet({ value, updated_by: userId, updated_at: new Date() })).execute();
  }
  app.get('/platform/announcements', { preHandler: manageAnnouncements }, async () => ({
    announcements: await db.selectFrom('platform_announcements as a')
      .leftJoin('platform_settings as design', join => join.on(sql<boolean>`design.setting_key = 'announcement.design.' || a.id::text`))
      .selectAll('a').select('design.value as presentation').orderBy('a.created_at','desc').execute(),
  }));
  app.get('/platform/announcement-targets', { preHandler: manageAnnouncements }, async () => ({
    merchants: await db.selectFrom('organisations as o').innerJoin('profiles as p','p.id','o.owner_id')
      .select(['p.id','p.email','p.full_name']).distinct().orderBy('p.email').execute(),
    plans: await db.selectFrom('platform_subscription_plans').select(['id','name']).where('active','=',true).orderBy('name').execute(),
  }));
  app.post('/platform/announcements', { preHandler: manageAnnouncements }, async (req, reply) => {
    const body = announcementInput.parse(req.body);
    const error = await checkAnnouncementAudience(body);
    if (error) return reply.code(400).send({ error });
    const announcement = await db.transaction().execute(async trx => {
      const item = await trx.insertInto('platform_announcements').values({ ...announcementValues(body), created_by: req.user!.id }).returningAll().executeTakeFirstOrThrow();
      await saveAnnouncementDesign(trx, item.id, req.user!.id, body.presentation);
      return item;
    });
    await platformAudit(db, req, 'announcement.create', 'announcement', announcement.id);
    return reply.code(201).send({ announcement: { ...announcement, presentation: body.presentation } });
  });
  app.put('/platform/announcements/:announcementId', { preHandler: manageAnnouncements }, async (req, reply) => {
    const { announcementId } = z.object({ announcementId: z.string().uuid() }).parse(req.params);
    const body = announcementInput.parse(req.body);
    const error = await checkAnnouncementAudience(body);
    if (error) return reply.code(400).send({ error });
    const announcement = await db.transaction().execute(async trx => {
      const item = await trx.updateTable('platform_announcements').set({ ...announcementValues(body), updated_at: new Date() })
        .where('id','=',announcementId).returning('id').executeTakeFirst();
      if (item) await saveAnnouncementDesign(trx, item.id, req.user!.id, body.presentation);
      return item;
    });
    if (!announcement) return reply.code(404).send({ error: 'not_found' });
    await platformAudit(db, req, 'announcement.update', 'announcement', announcementId);
    return { ok: true };
  });
  app.patch('/platform/announcements/:announcementId', { preHandler: manageAnnouncements }, async (req,reply) => {
    const {announcementId}=z.object({announcementId:z.string().uuid()}).parse(req.params);
    const body=z.object({active:z.boolean()}).parse(req.body);
    const announcement=await db.updateTable('platform_announcements').set({active:body.active,updated_at:new Date()}).where('id','=',announcementId).returning('id').executeTakeFirst();
    if(!announcement)return reply.code(404).send({error:'not_found'});
    await platformAudit(db,req,body.active?'announcement.activate':'announcement.deactivate','announcement',announcementId);
    return {ok:true};
  });
  app.delete('/platform/announcements/:announcementId', { preHandler: manageAnnouncements }, async (req, reply) => {
    const { announcementId } = z.object({ announcementId: z.string().uuid() }).parse(req.params);
    const deleted = await db.transaction().execute(async trx => {
      const item = await trx.deleteFrom('platform_announcements').where('id','=',announcementId).returning('id').executeTakeFirst();
      if (item) await trx.deleteFrom('platform_settings').where('setting_key','=',announcementDesignKey(announcementId)).execute();
      return item;
    });
    if (!deleted) return reply.code(404).send({ error: 'not_found' });
    await platformAudit(db, req, 'announcement.delete', 'announcement', announcementId);
    return { ok: true };
  });

  app.get('/platform/support/summary', { preHandler: requirePlatformPermission(db, 'platform.support.view') }, async (req) => {
    const [states, totalRow, unassignedRow, mineRow, priorityRow, todayRow, responseMetrics] = await Promise.all([
      sql<{ status: string; count: number }>`select status, count(*)::int as count from platform_support_tickets group by status`.execute(db),
      db.selectFrom('platform_support_tickets').select((eb) => eb.fn.countAll<number>().as('count')).executeTakeFirstOrThrow(),
      db.selectFrom('platform_support_tickets').select((eb) => eb.fn.countAll<number>().as('count')).where('assigned_admin_id','is',null).where('status','not in',['resolved','closed']).executeTakeFirstOrThrow(),
      db.selectFrom('platform_support_tickets').select((eb) => eb.fn.countAll<number>().as('count')).where('assigned_admin_id','=',req.user!.id).where('status','not in',['resolved','closed']).executeTakeFirstOrThrow(),
      db.selectFrom('platform_support_tickets').select((eb) => eb.fn.countAll<number>().as('count')).where('priority','in',['high','urgent']).where('status','not in',['resolved','closed']).executeTakeFirstOrThrow(),
      db.selectFrom('platform_support_tickets').select((eb) => eb.fn.countAll<number>().as('count')).where('created_at','>=',new Date(new Date().setHours(0,0,0,0))).executeTakeFirstOrThrow(),
      sql<{ avg_first_response_minutes: number | null; avg_resolution_minutes: number | null }>`select
        avg(extract(epoch from (first_response_at - created_at))/60)::float as avg_first_response_minutes,
        avg(extract(epoch from (resolved_at - created_at))/60)::float as avg_resolution_minutes
        from platform_support_tickets`.execute(db),
    ]);
    const count = Object.fromEntries(states.rows.map((row) => [row.status, row.count]));
    return { total: Number(totalRow.count), new: count.new ?? 0, open: count.open ?? 0, in_progress: count.in_progress ?? 0,
      pending: count.pending ?? 0, waiting_for_customer: count.waiting_for_customer ?? 0, resolved: count.resolved ?? 0,
      closed: count.closed ?? 0, snoozed: count.snoozed ?? 0, unassigned: Number(unassignedRow.count), mine: Number(mineRow.count),
      priority: Number(priorityRow.count), created_today: Number(todayRow.count),
      avg_first_response_minutes: responseMetrics.rows[0]?.avg_first_response_minutes ?? null,
      avg_resolution_minutes: responseMetrics.rows[0]?.avg_resolution_minutes ?? null, overdue: null };
  });
  app.get('/platform/support/tickets', { preHandler: requirePlatformPermission(db, 'platform.support.view') }, async (req) => {
    const query = z.object({ status: z.enum(['all','new','open','in_progress','pending','waiting_for_customer','resolved','closed','snoozed']).default('all'), queue: z.enum(['all','unassigned','mine','priority','recently_created','recently_updated']).default('all'), q: z.string().trim().max(120).optional(), priority: z.enum(['low','normal','high','urgent']).optional(), channel: z.string().max(40).optional(), category: z.string().max(80).optional(), page: z.coerce.number().int().min(1).default(1), pageSize: z.coerce.number().int().min(1).max(50).default(30) }).parse(req.query);
    let tickets = db.selectFrom('platform_support_tickets as t').innerJoin('stores as s','s.id','t.store_id').innerJoin('profiles as p','p.id','t.created_by').leftJoin('platform_admins as a','a.user_id','t.assigned_admin_id');
    if (query.status !== 'all') tickets = tickets.where('t.status','=',query.status);
    if (query.queue === 'unassigned') tickets = tickets.where('t.assigned_admin_id','is',null).where('t.status','not in',['resolved','closed']);
    if (query.queue === 'mine') tickets = tickets.where('t.assigned_admin_id','=',req.user!.id).where('t.status','not in',['resolved','closed']);
    if (query.queue === 'priority') tickets = tickets.where('t.priority','in',['high','urgent']).where('t.status','not in',['resolved','closed']);
    if (query.priority) tickets = tickets.where('t.priority','=',query.priority);
    if (query.channel) tickets = tickets.where('t.channel','=',query.channel);
    if (query.category) tickets = tickets.where('t.category','=',query.category);
    if (query.q) tickets = tickets.where((eb) => eb.or([eb('t.subject','ilike',`%${query.q}%`),eb('s.name','ilike',`%${query.q}%`),eb('p.email','ilike',`%${query.q}%`),sql<boolean>`cast(t.ticket_number as text) ilike ${`%${query.q}%`}`]));
    const total = await tickets.select((eb) => eb.fn.countAll<number>().as('count')).executeTakeFirstOrThrow();
    const rows = await tickets.select(['t.id','t.ticket_number','t.subject','t.category','t.channel','t.priority','t.status','t.created_at','t.updated_at','t.store_id','t.assigned_admin_id','s.name as store_name','p.email as merchant_email','p.full_name as merchant_name','a.email as assigned_email'])
      .orderBy(query.queue === 'recently_created' ? 't.created_at' : 't.updated_at','desc').limit(query.pageSize).offset((query.page - 1) * query.pageSize).execute();
    const ids = rows.map((row) => row.id);
    const latestMessages = ids.length ? await sql<{ ticket_id: string; body: string; created_at: Date; author_email: string | null }>`select distinct on (ticket_id) ticket_id, body, created_at, author_email from platform_support_messages where ticket_id = any(${ids}::uuid[]) order by ticket_id, created_at desc`.execute(db) : { rows: [] };
    const latestByTicket = new Map(latestMessages.rows.map((message) => [message.ticket_id, message]));
    return { tickets: rows.map((ticket) => ({ ...ticket, latest_message: latestByTicket.get(ticket.id) ?? null })), page: query.page, pageSize: query.pageSize, total: Number(total.count) };
  });
  app.get('/platform/support/tickets/:ticketId', { preHandler: requirePlatformPermission(db, 'platform.support.view') }, async (req, reply) => {
    const { ticketId } = z.object({ ticketId: z.string().uuid() }).parse(req.params);
    const ticket = await db.selectFrom('platform_support_tickets as t').innerJoin('stores as s','s.id','t.store_id').innerJoin('organisations as o','o.id','s.organisation_id').innerJoin('profiles as requester','requester.id','t.created_by').innerJoin('profiles as owner','owner.id','o.owner_id').leftJoin('platform_subscriptions as sub','sub.store_id','s.id').leftJoin('platform_subscription_plans as plan','plan.id','sub.plan_id')
      .select(['t.id','t.ticket_number','t.subject','t.category','t.channel','t.priority','t.status','t.created_at','t.updated_at','t.store_id','t.created_by','t.assigned_admin_id','t.first_response_at','t.resolved_at','t.closed_at','t.snoozed_until','t.last_customer_message_at','s.name as store_name','requester.email as requester_email','requester.full_name as requester_name','requester.created_at as account_created_at','o.owner_id as merchant_id','owner.email as merchant_email','owner.full_name as merchant_name','plan.name as plan_name','sub.status as plan_status']).where('t.id','=',ticketId).executeTakeFirst();
    if (!ticket) return reply.code(404).send({ error: 'not_found' });
    const [messages, admins, related] = await Promise.all([
      db.selectFrom('platform_support_messages').selectAll().where('ticket_id','=',ticketId).orderBy('created_at').execute(),
      db.selectFrom('platform_admins').select(['user_id','email','role']).where('status','=','active').where('role','in',['SUPER_ADMIN','PLATFORM_ADMIN','SUPPORT_AGENT']).orderBy('email').execute(),
      db.selectFrom('platform_support_tickets').select((eb) => eb.fn.countAll<number>().as('count')).where('store_id','=',ticket.store_id).where('id','!=',ticketId).executeTakeFirstOrThrow(),
    ]);
    const attachments = messages.length ? await db.selectFrom('platform_support_attachments').select(['id','message_id','file_name','content_type','size_bytes']).where('ticket_id','=',ticketId).where('status','=','ready').where('message_id','in',messages.map((message) => message.id)).execute() : [];
    return { ticket, messages: messages.map((message) => ({ ...message, attachments: attachments.filter((attachment) => attachment.message_id === message.id) })), admins, relatedTickets: Number(related.count) };
  });
  app.patch('/platform/support/tickets/:ticketId', { preHandler: requirePlatformPermission(db, 'platform.support.manage') }, async (req, reply) => {
    const { ticketId } = z.object({ ticketId: z.string().uuid() }).parse(req.params);
    const body = z.object({ status: z.enum(['new','open','in_progress','pending','waiting_for_customer','resolved','closed','snoozed']), priority: z.enum(['low','normal','high','urgent']), assignedAdminId: z.string().uuid().nullable(), category: z.string().trim().min(1).max(80).optional(), snoozedUntil: z.coerce.date().nullable().optional() }).parse(req.body);
    if (body.assignedAdminId) {
      const agent = await db.selectFrom('platform_admins').select('user_id').where('user_id','=',body.assignedAdminId).where('status','=','active').where('role','in',['SUPER_ADMIN','PLATFORM_ADMIN','SUPPORT_AGENT']).executeTakeFirst();
      if (!agent) return reply.code(400).send({ error: 'invalid_support_agent' });
    }
    const now = new Date();
    const ticket = await db.updateTable('platform_support_tickets').set({ status: body.status, priority: body.priority, category: body.category, assigned_admin_id: body.assignedAdminId, snoozed_until: body.status === 'snoozed' ? body.snoozedUntil ?? null : null, resolved_at: body.status === 'resolved' ? now : null, closed_at: body.status === 'closed' ? now : null, updated_at: now }).where('id','=',ticketId).returning('id').executeTakeFirst();
    if (!ticket) return reply.code(404).send({ error: 'not_found' });
    await platformAudit(db, req, 'support.ticket.update', 'support_ticket', ticketId, body);
    return { ok: true };
  });
  app.post('/platform/support/tickets/:ticketId/messages', { preHandler: requirePlatformPermission(db, 'platform.support.manage') }, async (req, reply) => {
    const { ticketId } = z.object({ ticketId: z.string().uuid() }).parse(req.params);
    const body = z.object({ body: z.string().trim().max(10000), visibility: z.enum(['public','internal']), attachmentIds: attachmentIdsSchema }).refine((value) => value.body.length > 0 || value.attachmentIds.length > 0).parse(req.body);
    const ticket = await db.selectFrom('platform_support_tickets as t').innerJoin('profiles as p','p.id','t.created_by').select(['t.id','t.ticket_number','t.inbound_token','t.subject','p.email']).where('t.id','=',ticketId).executeTakeFirst();
    if (!ticket) return reply.code(404).send({ error: 'not_found' });
    await validateSupportAttachments(body.attachmentIds, ticketId, req.user!.id);
    const message = await db.transaction().execute(async (trx) => {
      const inserted = await trx.insertInto('platform_support_messages').values({ ticket_id: ticketId, author_user_id: req.user!.id, author_email: req.user!.email, body: body.body, visibility: body.visibility, channel: 'help_center', direction: body.visibility === 'public' ? 'outbound' : 'system', delivery_status: body.visibility === 'public' ? (process.env.RESEND_API_KEY && process.env.SUPPORT_FROM_EMAIL ? 'sending' : 'sent_in_app') : 'internal' }).returningAll().executeTakeFirstOrThrow();
      if (body.attachmentIds.length) await trx.updateTable('platform_support_attachments').set({ message_id: inserted.id, updated_at: new Date() }).where('id','in',body.attachmentIds).execute();
      const update: Record<string, unknown> = { updated_at: new Date() };
      if (body.visibility === 'public') Object.assign(update, { status: 'waiting_for_customer', first_response_at: sql`coalesce(first_response_at, now())` });
      await trx.updateTable('platform_support_tickets').set(update as never).where('id','=',ticketId).execute();
      return inserted;
    });
    if (body.visibility === 'public' && process.env.RESEND_API_KEY && process.env.SUPPORT_FROM_EMAIL) {
      try {
        const inbound = process.env.SUPPORT_INBOUND_EMAIL?.trim();
        const [inboxLocal, inboxDomain] = inbound?.includes('@') ? inbound.split('@') : [];
        const threadedReplyTo = inboxLocal && inboxDomain ? `${inboxLocal}+${ticket.ticket_number}.${ticket.inbound_token}@${inboxDomain}` : null;
        const replyTo = threadedReplyTo || process.env.SUPPORT_REPLY_TO_EMAIL || inbound || process.env.SUPPORT_FROM_EMAIL;
        const response = await fetch('https://api.resend.com/emails', { method: 'POST', headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, 'Content-Type': 'application/json', 'Idempotency-Key': `support-reply-${message.id}` }, body: JSON.stringify({ from: process.env.SUPPORT_FROM_NAME ? `${process.env.SUPPORT_FROM_NAME} <${process.env.SUPPORT_FROM_EMAIL}>` : process.env.SUPPORT_FROM_EMAIL, to: [ticket.email], subject: `Re: ${ticket.subject}`, text: body.body, reply_to: replyTo }) });
        const responseBody = await response.json() as { id?: string; message?: string };
        if (!response.ok || !responseBody.id) throw new Error(responseBody.message || `Resend returned ${response.status}`);
        const sentMessage = await db.updateTable('platform_support_messages').set({ provider_message_id: responseBody.id, delivery_status: 'sent' }).where('id','=',message.id).returningAll().executeTakeFirstOrThrow();
        await platformAudit(db, req, 'support.ticket.reply', 'support_ticket', ticketId, { visibility: body.visibility, delivery: 'sent' });
        return reply.code(201).send({ message: sentMessage });
      } catch (error) {
        req.log.error({ error, ticketId, messageId: message.id }, 'Support email delivery failed');
        await db.updateTable('platform_support_messages').set({ delivery_status: 'failed' }).where('id','=',message.id).execute();
        return reply.code(502).send({ error: 'support_email_delivery_failed', message: 'The reply was saved, but email delivery failed. Retry after checking the Resend configuration.' });
      }
    }
    await platformAudit(db, req, 'support.ticket.reply', 'support_ticket', ticketId, { visibility: body.visibility, delivery: 'in_app' });
    return reply.code(201).send({ message });
  });

  app.post('/platform/support/tickets/:ticketId/attachments/upload-url', { preHandler: requirePlatformPermission(db, 'platform.support.manage') }, async (req, reply) => {
    const { ticketId } = z.object({ ticketId: z.string().uuid() }).parse(req.params);
    const body = supportFileSchema.parse(req.body);
    if (!await db.selectFrom('platform_support_tickets').select('id').where('id','=',ticketId).executeTakeFirst()) return reply.code(404).send({ error: 'not_found' });
    const google = getGoogleStorage(); if (!google) return reply.code(503).send({ error: 'google_storage_not_configured' });
    const id = randomUUID(); const safeName = body.fileName.replace(/[^a-zA-Z0-9._()-]+/g, '_').slice(0,180); const objectKey = `support/${ticketId}/${id}`;
    await db.insertInto('platform_support_attachments').values({ id, ticket_id: ticketId, message_id: null, uploaded_by: req.user!.id, file_name: safeName, content_type: body.contentType, size_bytes: body.sizeBytes, object_key: objectKey, status: 'uploading' }).execute();
    try { const [uploadUrl] = await google.bucket.file(objectKey).getSignedUrl({ action: 'write', contentType: body.contentType, expires: Date.now()+15*60*1000, version: 'v4' }); return reply.code(201).send({ attachmentId:id, uploadUrl, contentType:body.contentType }); }
    catch (error) { await db.deleteFrom('platform_support_attachments').where('id','=',id).execute(); req.log.error({err:error},'Could not sign support attachment upload'); return reply.code(503).send({error:'support_upload_signing_failed'}); }
  });
  app.post('/platform/support/tickets/:ticketId/attachments/:attachmentId/complete', { preHandler: requirePlatformPermission(db, 'platform.support.manage') }, async (req, reply) => {
    const { ticketId, attachmentId } = z.object({ ticketId:z.string().uuid(), attachmentId:z.string().uuid() }).parse(req.params); const google=getGoogleStorage(); if(!google)return reply.code(503).send({error:'google_storage_not_configured'});
    const attachment=await db.selectFrom('platform_support_attachments').selectAll().where('id','=',attachmentId).where('ticket_id','=',ticketId).where('uploaded_by','=',req.user!.id).executeTakeFirst(); if(!attachment)return reply.code(404).send({error:'not_found'});
    try { const [metadata]=await google.bucket.file(attachment.object_key).getMetadata(); if(Number(metadata.size)!==Number(attachment.size_bytes)||metadata.contentType!==attachment.content_type)return reply.code(400).send({error:'uploaded_attachment_validation_failed'}); await db.updateTable('platform_support_attachments').set({status:'ready',updated_at:new Date()}).where('id','=',attachmentId).execute(); return {attachmentId}; } catch { return reply.code(400).send({error:'attachment_upload_missing'}); }
  });
  app.get('/platform/support/tickets/:ticketId/attachments/:attachmentId/download', { preHandler: requirePlatformPermission(db, 'platform.support.view') }, async (req, reply) => {
    const {ticketId,attachmentId}=z.object({ticketId:z.string().uuid(),attachmentId:z.string().uuid()}).parse(req.params); const attachment=await db.selectFrom('platform_support_attachments').select(['object_key','message_id']).where('id','=',attachmentId).where('ticket_id','=',ticketId).where('status','=','ready').executeTakeFirst(); if(!attachment?.message_id)return reply.code(404).send({error:'not_found'});
    const message=await db.selectFrom('platform_support_messages').select('visibility').where('id','=',attachment.message_id).executeTakeFirst(); if(!message)return reply.code(404).send({error:'not_found'}); return {url:await signSupportDownload(attachment.object_key)};
  });

  app.get('/stores/:storeId/platform-announcements', { preHandler: requireStore(db) }, async (req) => {
    const userId = req.user!.id;
    const now = new Date();
    const rows = await sql<{id:string;title:string;message:string;kind:string;dismissible:boolean;starts_at:Date;expires_at:Date|null;presentation:unknown}>`
      select a.id,a.title,a.message,a.kind,a.dismissible,a.starts_at,a.expires_at,design.value as presentation
      from platform_announcements a
      left join platform_settings design on design.setting_key = 'announcement.design.' || a.id::text
      join stores s on s.id = ${req.tenant!.storeId}::uuid
      join organisations org on org.id = s.organisation_id
      left join platform_announcement_dismissals d on d.announcement_id = a.id and d.user_id = ${userId}::uuid
      where a.active = true and a.starts_at <= ${now} and (a.expires_at is null or a.expires_at > ${now})
        and d.user_id is null
        and (a.audience = 'all'
          or (a.audience = 'selected_merchants' and a.target_ids @> array[org.owner_id]::uuid[])
          or (a.audience = 'selected_plans' and exists (select 1 from platform_subscriptions sub where sub.store_id = s.id and a.target_ids @> array[sub.plan_id]::uuid[])))
      order by a.created_at desc limit 5`.execute(db);
    return { announcements: rows.rows };
  });
  app.post('/stores/:storeId/platform-announcements/:announcementId/dismiss', { preHandler: requireStore(db) }, async (req, reply) => {
    const { announcementId } = z.object({ announcementId: z.string().uuid() }).parse(req.params);
    const announcement = await db.selectFrom('platform_announcements').select(['id','dismissible']).where('id','=',announcementId).where('active','=',true).executeTakeFirst();
    if (!announcement) return reply.code(404).send({ error: 'not_found' });
    if (!announcement.dismissible) return reply.code(400).send({ error: 'not_dismissible' });
    await db.insertInto('platform_announcement_dismissals').values({ announcement_id: announcementId, user_id: req.user!.id }).onConflict((oc) => oc.doNothing()).execute();
    return reply.code(204).send();
  });

  app.get('/stores/:storeId/support/tickets', { preHandler: requireStore(db) }, async (req) => ({ tickets: await db.selectFrom('platform_support_tickets').select(['id','ticket_number','subject','category','channel','priority','status','created_at','updated_at']).where('store_id','=',req.tenant!.storeId).where('created_by','=',req.user!.id).orderBy('updated_at','desc').execute() }));
  app.post('/stores/:storeId/support/tickets', { preHandler: requireStore(db) }, async (req, reply) => {
    const body = z.object({ subject: z.string().trim().min(1).max(180), message: z.string().trim().min(1).max(10000), priority: z.enum(['low','normal','high','urgent']).default('normal'), category: z.string().trim().min(1).max(80).default('other'), clientRequestId: z.string().uuid().optional() }).parse(req.body);
    const ticket = await db.transaction().execute(async (trx) => {
      if (body.clientRequestId) {
        const prior = await trx.selectFrom('platform_support_tickets').selectAll().where('store_id','=',req.tenant!.storeId).where('created_by','=',req.user!.id).where('client_request_id','=',body.clientRequestId).executeTakeFirst();
        if (prior) return prior;
      }
      const inserted = await trx.insertInto('platform_support_tickets').values({ store_id: req.tenant!.storeId, created_by: req.user!.id, subject: body.subject, priority: body.priority, category: body.category, channel: 'help_center', client_request_id: body.clientRequestId ?? null })
        .onConflict((oc) => oc.columns(['store_id','created_by','client_request_id']).doNothing()).returningAll().executeTakeFirst();
      if (!inserted && body.clientRequestId) return await trx.selectFrom('platform_support_tickets').selectAll().where('store_id','=',req.tenant!.storeId).where('created_by','=',req.user!.id).where('client_request_id','=',body.clientRequestId).executeTakeFirstOrThrow();
      const created = inserted!;
      await trx.insertInto('platform_support_messages').values({ ticket_id: created.id, author_user_id: req.user!.id, author_email: req.user!.email, body: body.message, visibility: 'public', channel: 'help_center', direction: 'inbound', delivery_status: 'received' }).execute();
      await trx.updateTable('platform_support_tickets').set({ last_customer_message_at: new Date() }).where('id','=',created.id).execute();
      return created;
    });
    return reply.code(201).send({ ticket });
  });
  app.get('/stores/:storeId/support/tickets/:ticketId', { preHandler: requireStore(db) }, async (req, reply) => {
    const { ticketId } = z.object({ ticketId: z.string().uuid() }).parse(req.params);
    const ticket = await db.selectFrom('platform_support_tickets').selectAll().where('id','=',ticketId).where('store_id','=',req.tenant!.storeId).where('created_by','=',req.user!.id).executeTakeFirst();
    if (!ticket) return reply.code(404).send({ error: 'not_found' });
    const messages = await db.selectFrom('platform_support_messages').selectAll().where('ticket_id','=',ticketId).where('visibility','=','public').orderBy('created_at').execute();
    const attachments = messages.length ? await db.selectFrom('platform_support_attachments').select(['id','message_id','file_name','content_type','size_bytes']).where('ticket_id','=',ticketId).where('status','=','ready').where('message_id','in',messages.map((message) => message.id)).execute() : [];
    return { ticket, messages: messages.map((message) => ({ ...message, attachments: attachments.filter((attachment) => attachment.message_id === message.id) })) };
  });
  app.post('/stores/:storeId/support/tickets/:ticketId/messages', { preHandler: requireStore(db) }, async (req, reply) => {
    const { ticketId } = z.object({ ticketId: z.string().uuid() }).parse(req.params);
    const body = z.object({ body: z.string().trim().max(10000), attachmentIds: attachmentIdsSchema }).refine((value) => value.body.length > 0 || value.attachmentIds.length > 0).parse(req.body);
    const ticket = await db.selectFrom('platform_support_tickets').select('id').where('id','=',ticketId).where('store_id','=',req.tenant!.storeId).where('created_by','=',req.user!.id).executeTakeFirst();
    if (!ticket) return reply.code(404).send({ error: 'not_found' });
    await validateSupportAttachments(body.attachmentIds, ticketId, req.user!.id);
    const message = await db.transaction().execute(async (trx) => {
      const inserted = await trx.insertInto('platform_support_messages').values({ ticket_id: ticketId, author_user_id: req.user!.id, author_email: req.user!.email, body: body.body, visibility: 'public', channel: 'help_center', direction: 'inbound', delivery_status: 'received' }).returningAll().executeTakeFirstOrThrow();
      if (body.attachmentIds.length) await trx.updateTable('platform_support_attachments').set({ message_id: inserted.id, updated_at: new Date() }).where('id','in',body.attachmentIds).execute();
      await trx.updateTable('platform_support_tickets').set({ updated_at: new Date(), status: 'open', last_customer_message_at: new Date(), resolved_at: null, closed_at: null }).where('id','=',ticketId).execute();
      return inserted;
    });
    return reply.code(201).send({ message });
  });
  app.post('/stores/:storeId/support/tickets/:ticketId/attachments/upload-url', { preHandler: requireStore(db) }, async (req, reply) => {
    const { ticketId } = z.object({ ticketId:z.string().uuid() }).parse(req.params); const body=supportFileSchema.parse(req.body);
    if (!await db.selectFrom('platform_support_tickets').select('id').where('id','=',ticketId).where('store_id','=',req.tenant!.storeId).where('created_by','=',req.user!.id).executeTakeFirst()) return reply.code(404).send({error:'not_found'});
    const google=getGoogleStorage(); if(!google)return reply.code(503).send({error:'google_storage_not_configured'}); const id=randomUUID(); const safeName=body.fileName.replace(/[^a-zA-Z0-9._()-]+/g,'_').slice(0,180); const objectKey=`support/${req.tenant!.storeId}/${ticketId}/${id}`;
    await db.insertInto('platform_support_attachments').values({id,ticket_id:ticketId,message_id:null,uploaded_by:req.user!.id,file_name:safeName,content_type:body.contentType,size_bytes:body.sizeBytes,object_key:objectKey,status:'uploading'}).execute();
    try { const [uploadUrl]=await google.bucket.file(objectKey).getSignedUrl({action:'write',contentType:body.contentType,expires:Date.now()+15*60*1000,version:'v4'}); return reply.code(201).send({attachmentId:id,uploadUrl,contentType:body.contentType}); }
    catch(error){await db.deleteFrom('platform_support_attachments').where('id','=',id).execute();req.log.error({err:error},'Could not sign merchant support attachment upload');return reply.code(503).send({error:'support_upload_signing_failed'});}
  });
  app.post('/stores/:storeId/support/tickets/:ticketId/attachments/:attachmentId/complete', { preHandler: requireStore(db) }, async (req, reply) => {
    const {ticketId,attachmentId}=z.object({ticketId:z.string().uuid(),attachmentId:z.string().uuid()}).parse(req.params);const google=getGoogleStorage();if(!google)return reply.code(503).send({error:'google_storage_not_configured'});
    const attachment=await db.selectFrom('platform_support_attachments').selectAll().where('id','=',attachmentId).where('ticket_id','=',ticketId).where('uploaded_by','=',req.user!.id).executeTakeFirst();if(!attachment)return reply.code(404).send({error:'not_found'});
    const ownsTicket=await db.selectFrom('platform_support_tickets').select('id').where('id','=',ticketId).where('store_id','=',req.tenant!.storeId).where('created_by','=',req.user!.id).executeTakeFirst();if(!ownsTicket)return reply.code(404).send({error:'not_found'});
    try{const [metadata]=await google.bucket.file(attachment.object_key).getMetadata();if(Number(metadata.size)!==Number(attachment.size_bytes)||metadata.contentType!==attachment.content_type)return reply.code(400).send({error:'uploaded_attachment_validation_failed'});await db.updateTable('platform_support_attachments').set({status:'ready',updated_at:new Date()}).where('id','=',attachmentId).execute();return{attachmentId};}catch{return reply.code(400).send({error:'attachment_upload_missing'});}
  });
  app.get('/stores/:storeId/support/tickets/:ticketId/attachments/:attachmentId/download', { preHandler: requireStore(db) }, async (req, reply) => {
    const {ticketId,attachmentId}=z.object({ticketId:z.string().uuid(),attachmentId:z.string().uuid()}).parse(req.params);const ticket=await db.selectFrom('platform_support_tickets').select('id').where('id','=',ticketId).where('store_id','=',req.tenant!.storeId).where('created_by','=',req.user!.id).executeTakeFirst();if(!ticket)return reply.code(404).send({error:'not_found'});
    const attachment=await db.selectFrom('platform_support_attachments').select(['object_key','message_id']).where('id','=',attachmentId).where('ticket_id','=',ticketId).where('status','=','ready').executeTakeFirst();if(!attachment?.message_id)return reply.code(404).send({error:'not_found'});const message=await db.selectFrom('platform_support_messages').select('visibility').where('id','=',attachment.message_id).executeTakeFirst();if(message?.visibility!=='public')return reply.code(404).send({error:'not_found'});return{url:await signSupportDownload(attachment.object_key)};
  });
};
