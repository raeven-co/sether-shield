// Sether Pro: what every part of Shield needs to know, with no logic.
// Free never contacts Sether. See pro.ts for how a Pro pass is checked.

/** The Pro features of this release. The list is fixed per release: a valid
 *  trial or Pro pass unlocks all of them. */
export type ProFeature = 'decoy' | 'watchlist' | 'rules' | 'files';
export type ProPlan = 'free' | 'trial' | 'pro';
/** Why the last activation or renewal did not give a usable pass. */
export type ProError = 'invalid' | 'network' | 'not_pro' | 'failed';

/** What a page, the popup or the Composer is told about Pro. */
export interface ProView {
  /** Pro features can be used right now. */
  active: boolean;
  plan: ProPlan;
  /** End of the trial or paid period (ms), for display. */
  endsAt: number | null;
  /** When the current pass stops working offline (ms). */
  passEndsAt: number | null;
  /** An activation code is stored in this browser. */
  hasCode: boolean;
  error?: ProError;
}

export const FREE_VIEW: ProView = { active: false, plan: 'free', endsAt: null, passEndsAt: null, hasCode: false };

export const PRO_ISSUER = 'https://sether.ai';
export const PRO_ACCOUNT_URL = `${PRO_ISSUER}/account`;
export const PRO_PRICING_URL = `${PRO_ISSUER}/pricing`;

/** chrome.storage.local key of the stored code and pass. Written only by the
 *  background worker; others listen for changes and ask it for a ProView. */
export const PRO_STORAGE_KEY = 'pro';
