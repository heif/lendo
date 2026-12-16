/** The $10-for-10 promo card (Scott, 12/16): ONE look wherever the promo shows: the full card on the "is live" screen, the slim one-row card (tap to open) at the top of /list and on your own profile.
 *  Ink card · orange "NYC · THIS WEEK" tag · "List 10, get $10" · 10 boxes, one per thing this owner has up · the NYC count bar.
 *  Every card ends with a small "i" in a circle after the NYC count, a link to /promo, the details page (Scott, 12/16).
 *  Styles: `.promo10` in public/app.css. The "is live" screen fills the same markup from list.js (`renderDone`). */
export const PromoCard = (p: { mine: number; nyc: number; id?: string; hidden?: boolean; style?: string; slim?: boolean }) => {
  const mine = Math.max(0, Math.min(10, p.mine || 0)), nyc = Math.max(0, Math.min(10000, p.nyc || 0));
  const more = <>
    <div class="promo10-boxes" aria-label={`${mine} of 10 listed`}>{Array.from({ length: 10 }, (_, k) => <i class={k < mine ? 'on' : undefined} />)}</div>
    <div class="promo10-nyc"><i style={`width:${Math.max(2, nyc / 100)}%`} /></div>
    <div class="promo10-foot"><span>{nyc.toLocaleString('en-US')} of the first 10,000 NYC items</span><a href="/promo" aria-label="How it works"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="10" /><path d="M12 11v6" /><path d="M12 7v.01" /></svg></a></div>
  </>;
  /* slim (Scott, 12/16: collapsed, much less tall, in most places): one row, the deal + the tag; a tap opens the boxes and the NYC count */
  if (p.slim) return (
    <details class="promo10 promo10-slim" id={p.id} style={p.style}>
      <summary><b>List 10, get $10</b><em>NYC · THIS WEEK</em><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 9l6 6 6-6" /></svg></summary>
      {more}
    </details>
  );
  return (
    <div class="promo10" id={p.id} hidden={p.hidden} style={p.style}>
      <em>NYC · THIS WEEK</em>
      <b>List 10, get $10</b>
      {more}
    </div>
  );
};
