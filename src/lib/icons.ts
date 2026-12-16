// Lendo icons: chunky strokes (≥3), round caps, simple shapes
export const SEND_SVG = '<svg width="20" height="20" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 20V5M5.5 11.5L12 5l6.5 6.5" fill="none" stroke="currentColor" stroke-width="3.4" stroke-linecap="round" stroke-linejoin="round"/></svg>';
export const CHAT_SVG = '<svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 4c5 0 8.5 3.1 8.5 7.2s-3.500 7.200-8.500 7.200c-1 0-2-.1-2.900-.4L4.500 20l1.200-3.700C4.300 15 3.500 13.200 3.500 11.200 3.500 7.100 7 4 12 4Z" fill="none" stroke="currentColor" stroke-width="3" stroke-linejoin="round"/></svg>';
export const CHEV_SVG = '<svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true"><path d="M9 5.5l6.5 6.5L9 18.5" fill="none" stroke="currentColor" stroke-width="3.4" stroke-linecap="round" stroke-linejoin="round"/></svg>';
/* add-contact (12/16): person + plus, for the "Add Lendo to contacts" card */
export const ADD_CONTACT_SVG = '<svg width="30" height="30" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><circle cx="9" cy="8" r="3.8"/><path d="M2.5 20.500c0-3.800 2.800-6 6.500-6s6.500 2.200 6.500 6"/><path d="M19 8v6M16 11h6"/></svg>';
export const X_SVG = '<svg width="16" height="16" viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18" fill="none" stroke="currentColor" stroke-width="3.6" stroke-linecap="round"/></svg>';

/* save heart (Scott, 11/30): pointy, thick ink outline; orange inside when saved; no box */
export const heart = (on: boolean) => `<svg width="34" height="34" viewBox="0 0 24 24" fill="${on ? '#FF4F00' : 'none'}" stroke="#1E3A2B" stroke-width="3.2" stroke-linejoin="round" aria-hidden="true"><path d="M12 20 4.6 12.6a4.4 4.4 0 0 1 6.2-6.2L12 7.6l1.2-1.2a4.4 4.4 0 0 1 6.2 6.2z"/></svg>`;

/* detail-line icons (Scott, 12/1): place · time · hold · calendar — chunky, ink, 18px; same shapes as public/i/*.png for emails */
const I = (d: string) => `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
export const CAM_I = I('<path d="M4 8.5h3l1.6-2.5h6.8L17 8.5h3V19H4z"/><circle cx="12" cy="13.3" r="3.2"/>');
export const PIN_I = I('<path d="M12 21s7-6.2 7-11.5a7 7 0 0 0-14 0C5 14.8 12 21 12 21z"/><circle cx="12" cy="9.5" r="2.3"/>');
export const CLOCK_I = I('<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/>');
export const LOCK_I = I('<rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/>');
export const CAL_I = I('<rect x="4" y="5.5" width="16" height="14.5" rx="2"/><path d="M4 10h16M8.5 3.5v4M15.5 3.5v4"/>');
export const CARD_I = I('<rect x="3.5" y="6" width="17" height="12.5" rx="2"/><path d="M3.5 10.5h17"/>');
