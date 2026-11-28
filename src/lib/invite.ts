// Calendar invites by email (Scott, 11/28): once the customer has confirmed the pickup time, each person gets their own invite
// (pickup + return) that calendars add on their own; a new time sends an update to the same events, a cancel removes them.
// One email per person, nobody sees the other's address. No email on file → nothing (the rental page keeps "Add to calendar").
import type { Env, Rental, User } from './env';
import { emailUser } from './email';
import { listingById, userById } from './db';
import { logEvent, logErr } from './log';
import { shortOf } from './shortname';
import { backDay, firstName, fmtDay, tzFor } from './util';

const hm12 = (t: string) => { const [h, m] = t.split(':').map(Number); return `${h % 12 || 12}:${String(m || 0).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`; };
/* a local day + time in a time zone → the UTC stamp calendars want (20261203T190000Z) */
export function utcStamp(day: string, hm: string, tz: string, addMin = 0): string {
  const [y, mo, d] = day.split('-').map(Number), [h, mi] = hm.split(':').map(Number);
  const guess = Date.UTC(y, mo - 1, d, h, mi);
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }).formatToParts(new Date(guess)).map(x => [x.type, x.value]));
  const shown = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour % 24, +p.minute);
  return new Date(guess - (shown - guess) + addMin * 60000).toISOString().replace(/[-:]|\.\d+/g, '');
}
const esc = (s: string) => s.replace(/([,;\\])/g, '\\$1').replace(/\n/g, ' ');
const b64 = (s: string) => { const b = new TextEncoder().encode(s); let o = ''; for (const x of b) o += String.fromCharCode(x); return btoa(o); };

export async function sendInvites(env: Env, r: Rental, method: 'REQUEST' | 'CANCEL' = 'REQUEST'): Promise<number> {
  try {
    if (!r.pickup_time) return 0;
    const sent = await env.DB.prepare(`SELECT 1 FROM events WHERE kind = 'invite.sent' AND rental_id = ? LIMIT 1`).bind(r.id).first().catch(() => null);
    if (method === 'CANCEL' && !sent) return 0;
    const [owner, renter, it] = await Promise.all([userById(env.DB, r.owner_id), userById(env.DB, r.renter_id), listingById(env.DB, r.listing_id)]);
    if (!owner || !renter || !it) return 0;
    const tz = tzFor(it.lng), pt = r.pickup_time, rt = r.return_time || pt, item = shortOf(it), url = `${env.APP_URL}/r/${r.id}`;
    let spot = r.meet_spot || ''; if (!spot) { try { const s = JSON.parse((owner as any).pickup_spots || '[]') as string[]; if (s.length === 1) spot = s[0]; } catch {} }
    const seq = Math.floor(Date.now() / 1000), stamp = new Date().toISOString().replace(/[-:]|\.\d+/g, '');
    const from = (env.EMAIL_FROM || 'Lendo <hi@lendo.co>').match(/<([^>]+)>/)?.[1] || 'hi@lendo.co';
    let n = 0;
    for (const me of [owner, renter]) {
      if (!me.email) continue;
      const other = me.id === owner.id ? renter : owner, mine = me.id === owner.id;
      const ev = (uid: string, what: string, day: string, hm: string) => ['BEGIN:VEVENT', `UID:${uid}-${me.id}@lendo.co`, `SEQUENCE:${seq}`, `DTSTAMP:${stamp}`,
        `DTSTART:${utcStamp(day, hm, tz)}`, `DTEND:${utcStamp(day, hm, tz, 15)}`, `SUMMARY:${esc(what)}`, spot ? `LOCATION:${esc(spot)}` : '', `DESCRIPTION:${esc(url)}`,
        `ORGANIZER;CN=Lendo:mailto:${from}`, `ATTENDEE;CN=${esc(firstName(me.name) || 'You')};RSVP=FALSE;PARTSTAT=ACCEPTED:mailto:${me.email}`,
        `STATUS:${method === 'CANCEL' ? 'CANCELLED' : 'CONFIRMED'}`, ...(method === 'CANCEL' ? [] : ['BEGIN:VALARM', 'TRIGGER:-PT60M', 'ACTION:DISPLAY', 'DESCRIPTION:Lendo', 'END:VALARM']), 'END:VEVENT'].filter(Boolean).join('\r\n');
      const ics = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Lendo//EN', `METHOD:${method}`,
        ev(r.id + '-p', mine ? `Lendo: ${firstName(other.name)} picks up the ${item}` : `Lendo: pick up the ${item} from ${firstName(other.name)}`, r.start_day, pt),
        ev(r.id + '-r', mine ? `Lendo: ${firstName(other.name)} returns the ${item}` : `Lendo: return the ${item} to ${firstName(other.name)}`, backDay(r.end_day), rt), 'END:VCALENDAR'].join('\r\n');
      const when = `Pickup ${fmtDay(r.start_day)} ${hm12(pt)}${spot ? ' at ' + spot : ''} · back ${fmtDay(backDay(r.end_day))} ${hm12(rt)}`;
      const res = await emailUser(env, me, method === 'CANCEL' ? `Canceled: ${item} with ${firstName(other.name)}` : `${item} · pickup ${fmtDay(r.start_day)} ${hm12(pt)}`,
        method === 'CANCEL' ? [`Canceled: ${item} with ${firstName(other.name)}`, 'The calendar events are removed'] : [`${item} with ${firstName(other.name)}`, when, 'On your calendar · be on time'],
        [{ label: 'OPEN LENDO', url, pri: true }], 'Sent so the pickup and return are on your calendar', r.id, undefined,
        [{ filename: 'lendo.ics', content: b64(ics), content_type: `text/calendar; charset=utf-8; method=${method}` }]);
      if (res.ok) n++;
    }
    if (n) await logEvent(env.DB, method === 'CANCEL' ? 'invite.canceled' : 'invite.sent', { rental: r.id, data: { n, t: pt } });
    return n;
  } catch (e) { await logErr(env.DB, 'invite', e, { rental: r.id }); return 0; }
}
