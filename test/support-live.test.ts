import { expect, it } from 'vitest';
import { createTestDb } from './helpers.js';

it('counts unread support messages by audience, caps counts, and wakes an open inbox', async () => {
  const t = await createTestDb();
  try {
    const merchant = await t.addUser('merchant@example.test');
    const admin = await t.addUser('admin@example.test');
    const other = await t.addUser('other@example.test');
    await t.client.query("insert into platform_admins(user_id,email,role) values ($1,$2,'SUPER_ADMIN')", [admin, 'admin@example.test']);
    const auth = (id: string) => ({ authorization: 'Bearer ' + id });
    const store = (await t.app.inject({ method: 'POST', url: '/v1/stores', headers: auth(merchant), payload: { name: 'Support shop' } })).json().id;
    const merchantUrl = '/v1/stores/' + store + '/support';
    const adminUrl = '/v1/platform/support';
    const call = (url: string, user: string, payload?: object) => t.app.inject({
      method: payload ? 'POST' : 'GET', url, headers: auth(user), payload,
    });
    const ticket = (await call(merchantUrl + '/tickets', merchant, { subject: 'Need help', message: 'Initial request' })).json().ticket;
    expect((await call(adminUrl + '/live', admin)).json().count).toBe(1);
    expect((await call(adminUrl + '/live', merchant)).statusCode).toBe(403);
    expect((await call(merchantUrl + '/live', other)).statusCode).toBe(404);
    const initial = (await call(merchantUrl + '/live', merchant)).json();
    expect(initial.count).toBe(0);

    const waiting = call(merchantUrl + '/live?' + new URLSearchParams({ since: initial.revision, count: '0' }), merchant);
    const adminReplyPath = adminUrl + '/tickets/' + ticket.id + '/messages';
    const note = (await call(adminReplyPath, admin, { body: 'Private', visibility: 'internal' })).json().message;
    const first = (await call(adminReplyPath, admin, { body: 'Public', visibility: 'public' })).json().message;
    expect((await waiting).json().revision).not.toBe(initial.revision);
    expect((await call(merchantUrl + '/live', merchant)).json().count).toBe(1);
    expect((await call(merchantUrl + '/read', merchant, { ticketId: ticket.id, messageId: note.id })).statusCode).toBe(404);
    expect((await call(merchantUrl + '/read', merchant, { ticketId: ticket.id, messageId: first.id })).statusCode).toBe(204);
    expect((await call(merchantUrl + '/live', merchant)).json().count).toBe(0);
    await t.db.insertInto('platform_support_messages').values(Array.from({ length: 24 }, (_, index) => ({
      ticket_id: ticket.id, author_user_id: admin, author_email: 'admin@example.test', body: 'Reply ' + index,
      direction: 'outbound' as const, visibility: 'public' as const, created_at: new Date(Date.now() + (index + 1) * 1000),
    }))).execute();
    expect((await call(merchantUrl + '/live', merchant)).json().count).toBe(21);
    const newest = await t.db.selectFrom('platform_support_messages').select('id').where('ticket_id', '=', ticket.id)
      .where('direction', '=', 'outbound').orderBy('created_at', 'desc').executeTakeFirstOrThrow();
    await call(merchantUrl + '/read', merchant, { ticketId: ticket.id, messageId: newest.id });
    await call(merchantUrl + '/read', merchant, { ticketId: ticket.id, messageId: first.id });
    expect((await call(merchantUrl + '/live', merchant)).json().count).toBe(0);
    expect((await call(adminUrl + '/live', admin)).json().count).toBe(1);
  } finally {
    await t.app.close();
    await t.db.destroy();
  }
}, 90000);
