import { timingSafeEqual, createHmac } from 'node:crypto';
import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import type { Db } from '../db/index.js';

const eventSchema=z.object({type:z.string(),data:z.object({email_id:z.string().min(1).max(200),from:z.string().max(320),to:z.array(z.string().max(320)).default([]),received_for:z.array(z.string().max(320)).default([]),subject:z.string().max(998).default('')}).passthrough()}).passthrough();
function verifiedSvix(req:{rawBody?:Buffer;headers:Record<string,string|string[]|undefined>},secret:string){
  if(!req.rawBody)return false;
  const id=req.headers['svix-id'];const timestamp=req.headers['svix-timestamp'];const signature=req.headers['svix-signature'];
  if(typeof id!=='string'||typeof timestamp!=='string'||typeof signature!=='string'||!/^\d{1,12}$/.test(timestamp))return false;
  if(Math.abs(Date.now()-Number(timestamp)*1000)>5*60_000)return false;
  const secretBytes=Buffer.from(secret.replace(/^whsec_/,''),'base64');
  if(!secretBytes.length)return false;
  const expected=createHmac('sha256',secretBytes).update(`${id}.${timestamp}.`).update(req.rawBody).digest();
  return signature.split(' ').some((part)=>{
    const [version,value]=part.split(',',2);if(version!=='v1'||!value)return false;
    try{const actual=Buffer.from(value,'base64');return actual.length===expected.length&&timingSafeEqual(actual,expected);}catch{return false;}
  });
}

export const supportInboundWebhookRoutes:FastifyPluginAsync<{db:Db}>=async(app,{db})=>{
  app.post('/webhooks/resend/support',async(req,reply)=>{
    const secret=process.env.RESEND_INBOUND_WEBHOOK_SECRET?.trim();
    const apiKey=process.env.RESEND_API_KEY?.trim();
    const inbox=process.env.SUPPORT_INBOUND_EMAIL?.trim().toLowerCase();
    if(!secret||!apiKey||!inbox)return reply.code(503).send({error:'support_inbound_not_configured'});
    if(!verifiedSvix(req,secret))return reply.code(400).send({error:'invalid_signature'});
    const event=eventSchema.safeParse(req.body);
    if(!event.success)return reply.code(400).send({error:'invalid_event'});
    if(event.data.type!=='email.received')return {received:true,ignored:true};
    const recipients=[...event.data.data.to,...event.data.data.received_for].map((value)=>value.trim().toLowerCase());
    const address=recipients.find((value)=>value.endsWith(`@${inbox.split('@').at(-1)}`));
    const alias=address?.match(/^([^+@]+)\+(\d+)\.([a-f0-9]{32})@/i);
    if(!alias)return {received:true,ignored:true};
    const ticketNumber=Number(alias[2]);
    if(!Number.isSafeInteger(ticketNumber))return {received:true,ignored:true};
    const sender=event.data.data.from.match(/<([^<>]+)>/)?.[1]??event.data.data.from;
    const ticket=await db.selectFrom('platform_support_tickets as t').innerJoin('profiles as p','p.id','t.created_by')
      .select(['t.id','t.store_id','t.status','t.subject','p.email']).where('t.ticket_number','=',ticketNumber).where('t.inbound_token','=',alias[3]!).executeTakeFirst();
    if(!ticket||ticket.email?.trim().toLowerCase()!==sender.trim().toLowerCase())return {received:true,ignored:true};
    let email:{text:string|null;html:string|null;headers:Record<string,unknown>|null};
    try{
      const response=await fetch(`https://api.resend.com/emails/receiving/${encodeURIComponent(event.data.data.email_id)}`,{headers:{authorization:`Bearer ${apiKey}`},signal:AbortSignal.timeout(15000)});
      if(!response.ok)throw new Error(`resend_received_email_${response.status}`);
      const payload=await response.json() as {text?:unknown;html?:unknown;headers?:unknown};
      email={text:typeof payload.text==='string'?payload.text:null,html:typeof payload.html==='string'?payload.html:null,headers:payload.headers&&typeof payload.headers==='object'&&!Array.isArray(payload.headers)?payload.headers as Record<string,unknown>:null};
    }catch(error){req.log.error({err:error,storeId:ticket.store_id,receivedEmailId:event.data.data.email_id},'Inbound support email could not be retrieved');return reply.code(503).send({error:'received_email_unavailable'});}
    const text=(email.text??'').trim();
    const body=(text||event.data.data.subject||'Email reply received without readable text.').slice(0,10000);
    try{
      await db.transaction().execute(async(trx)=>{
        const inserted=await trx.insertInto('platform_support_messages').values({ticket_id:ticket.id,author_user_id:null,author_email:sender,body,visibility:'public',channel:'email',direction:'inbound',delivery_status:'received',provider_message_id:`resend:${event.data.data.email_id}`})
          .onConflict((oc)=>oc.column('provider_message_id').doNothing()).returning('id').executeTakeFirst();
        if(!inserted)return;
        await trx.updateTable('platform_support_tickets').set({status:'open',updated_at:new Date(),last_customer_message_at:new Date(),resolved_at:null,closed_at:null}).where('id','=',ticket.id).execute();
      });
      return {received:true};
    }catch(error){req.log.error({err:error,storeId:ticket.store_id,ticketId:ticket.id},'Inbound support reply could not be recorded');return reply.code(500).send({error:'support_reply_record_failed'});}
  });
};
