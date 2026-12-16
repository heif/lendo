/** The $10-for-10 promo card (Scott, 12/16): ONE look wherever the promo shows (the "is live" screen, the top of /list, your own profile).
 *  Ink card · orange "NYC · THIS WEEK" tag · "List 10, get $10" · 10 boxes, one per thing this owner has up · the NYC count bar.
 *  Styles: `.promo10` in public/app.css. The "is live" screen fills the same markup from list.js (`renderDone`). */
export const PromoCard = (p: { mine: number; nyc: number; id?: string; hidden?: boolean; style?: string }) => {
  const mine = Math.max(0, Math.min(10, p.mine || 0)), nyc = Math.max(0, Math.min(10000, p.nyc || 0));
  return (
    <div class="promo10" id={p.id} hidden={p.hidden} style={p.style}>
      <em>NYC · THIS WEEK</em>
      <b>List 10, get $10</b>
      <div class="promo10-boxes" aria-label={`${mine} of 10 listed`}>{Array.from({ length: 10 }, (_, k) => <i class={k < mine ? 'on' : undefined} />)}</div>
      <div class="promo10-nyc"><i style={`width:${Math.max(2, nyc / 100)}%`} /></div>
      <span>{nyc.toLocaleString('en-US')} of the first 10,000 NYC items</span>
    </div>
  );
};
