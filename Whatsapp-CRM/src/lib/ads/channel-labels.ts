/**
 * Where a person came in from an ad, in plain words. One list for the Ads page
 * and the ad report, so an ad's Channel column and the By channel table always
 * use the same names. Keys are the ones channelKey() (performance.ts) returns.
 * No imports: safe in client components.
 */
export const CHANNEL_LABELS: Record<string, string> = {
  whatsapp: 'WhatsApp', messenger: 'Messenger', instagram: 'Instagram', lead_form: 'Lead Ads form', website: 'Website',
  manual: 'Added by hand', inbox: 'Inbox chat', ai: 'AI assistant', google_sheet: 'Google Sheet', referral: 'Referral',
  campaign: 'Campaign', phone_app: 'Phone app', chatbot: 'Chatbot', other: 'Other',
}

export const channelLabel = (key: string): string => CHANNEL_LABELS[key] ?? 'Other'
