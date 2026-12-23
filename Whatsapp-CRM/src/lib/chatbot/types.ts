/**
 * Chatbot builder — node config discriminated union.
 */

// ─── Node-type union ────────────────────────────────────────────
export type ChatbotNodeType =
  | 'start'
  | 'send_text'
  | 'send_buttons'
  | 'send_list'
  | 'send_media'
  | 'collect_input'
  | 'condition'
  | 'ai_reply'
  | 'http_request'
  | 'delay'
  | 'set_variable'
  | 'set_tag'
  | 'update_contact'
  | 'crm_action'
  | 'handoff'
  | 'end'
  | 'link_chatbot'
  | 'send_flow'
  | 'wait_flow_submit'
  | 'send_template'
  | 'join'
  | 'switch_case'
  | 'send_to_number'
  | 'send_catalog'
  | 'update_table_row'
  | 'google_sheet'

// ─── Shared primitives ──────────────────────────────────────────

export interface ChatbotButton {
  reply_id: string
  title: string          // ≤ 20 chars (Meta limit)
  next_node_key: string
}

export interface ChatbotListRow {
  reply_id: string
  title: string          // ≤ 24 chars
  description?: string   // ≤ 72 chars
  next_node_key: string
}

export interface ChatbotListSection {
  title?: string
  rows: ChatbotListRow[]
}

// ─── Per-node config interfaces ─────────────────────────────────

/** Holds the chatbot until the customer submits a WhatsApp Flow —
 *  typically the one inside a template sent by the step before. */
export interface WaitFlowSubmitNodeCfg {
  /** Meta Flow id to wait for; empty accepts any submitted Flow. */
  flow_id?: string
  flow_name?: string
  /** The Flow's field names, cached for {{vars.flow_x}} autocomplete. */
  available_vars?: string[]
  /** 'until_submitted' waits with no limit; 'time_limit' (default)
   *  gives up after wait_hours. */
  wait_mode?: 'until_submitted' | 'time_limit'
  /** How long to hold before giving up, in hours (1–168, default 24). */
  wait_hours?: number
  next_node_key: string
}

export interface StartNodeCfg {
  next_node_key: string
  /** Keyword that triggers this chatbot. Empty = always triggers (no filter). */
  trigger_keyword?: string
  trigger_match?: 'exact' | 'contains' | 'starts_with'
}

export interface SendTextNodeCfg {
  /** Supports {{vars.name}}, {{contact.phone}}, {{contact.email}} interpolation */
  text: string
  header_text?: string
  footer_text?: string
  next_node_key: string
}

export interface ChatbotCtaButton {
  title: string          // ≤ 20 chars (Meta limit)
  url: string             // must be http:// or https://
  next_node_key: string  // single auto-advance target — WhatsApp never reports a tap
}

export interface SendButtonsNodeCfg {
  text: string
  /** Plain-text header — mutually exclusive with header_media_url (WhatsApp allows only one header type per message). Ignored when header_media_url is set. */
  header_text?: string
  footer_text?: string
  /** Optional image/video/document shown as the header instead of header_text. */
  header_media_url?: string
  header_media_type?: 'image' | 'video' | 'document'
  /** 'normal' (default, quick-reply buttons, suspends) | 'cta' (single URL button, auto-advances). Omitted = 'normal'. */
  mode?: 'normal' | 'cta'
  /** 1–3 buttons (Meta cap). Used when mode !== 'cta'. */
  buttons: ChatbotButton[]
  /** Optional: save the tapped button's title to this variable key. 'normal' mode only. */
  save_reply_to?: string
  /** Used when mode === 'cta'. */
  cta_button?: ChatbotCtaButton
}

export interface SendListNodeCfg {
  text: string
  button_label: string   // label on the "tap to open" button
  header_text?: string
  footer_text?: string
  /** ≤ 10 rows total across all sections */
  sections: ChatbotListSection[]
  /** Optional: save the selected row's title to this variable key */
  save_reply_to?: string
}

export interface SendMediaNodeCfg {
  media_type: 'image' | 'video' | 'document' | 'audio'
  media_url: string
  filename?: string      // documents only
  caption?: string
  next_node_key: string
}

export interface CollectInputNodeCfg {
  prompt_text: string
  /** Variable key to store the answer under (accessed as {{vars.key}}) */
  var_key: string
  input_type: 'text' | 'number' | 'email' | 'website' | 'date' | 'time' | 'phone' | 'file' | 'location'
  /** Optional regex or min/max for number validation */
  validation?: {
    pattern?: string
    min?: number
    max?: number
    error_message?: string
  }
  next_node_key: string
}

export interface ConditionNodeCfg {
  subject: 'var' | 'tag' | 'contact_field'
  subject_key: string
  operator: 'equals' | 'not_equals' | 'contains' | 'starts_with' | 'ends_with' | 'present' | 'absent' | 'gt' | 'lt' | 'gte' | 'lte'
  value?: string
  /** Support AND / OR chains */
  extra_conditions?: Array<{
    logical: 'and' | 'or'
    subject: 'var' | 'tag' | 'contact_field'
    subject_key: string
    operator: ConditionNodeCfg['operator']
    value?: string
  }>
  true_next: string
  false_next: string
}

export interface AiReplyNodeCfg {
  /** System-level instructions for the AI */
  system_prompt: string
  /** Optional: inject conversation history context */
  include_history: boolean
  /** Number of past messages to include (1–20) */
  history_depth?: number
  /** Max tokens for the AI response */
  max_tokens?: number
  /** Save the AI response text to this variable */
  save_response_to?: string
  next_node_key: string
}

export interface HttpRequestNodeCfg {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'
  url: string                               // supports {{vars.x}} interpolation
  headers?: Record<string, string>
  body?: string                             // JSON template string
  /** JSONPath expression to extract from response, e.g. "$.data.id" */
  response_var?: string                     // variable key to store result
  /** Advance on success */
  next_node_key: string
  /** Advance on HTTP error (4xx/5xx) — falls through to next if omitted */
  error_node_key?: string
}

export interface DelayNodeCfg {
  /** How long to wait */
  duration: number
  unit: 'seconds' | 'minutes' | 'hours'
  /** Optional: show a "typing..." indicator to the user during delay */
  show_typing: boolean
  next_node_key: string
}

export interface SetVariableNodeCfg {
  assignments: Array<{
    var_key: string
    /** Literal value, or use {{vars.x}} / {{contact.field}} for computed */
    value: string
  }>
  next_node_key: string
}

export interface SetTagNodeCfg {
  mode: 'add' | 'remove'
  tag_id: string
  next_node_key: string
}

export interface UpdateContactNodeCfg {
  field: string          // e.g. "name", "email", "phone", or custom field key
  value: string          // supports {{vars.x}} interpolation
  next_node_key: string
}

export type CrmSubAction = 'create_lead' | 'add_to_segment' | 'create_followup' | 'create_task'

export interface CrmActionNodeCfg {
  /** Which CRM operation to perform */
  action: CrmSubAction
  next_node_key: string

  // ── create_lead ─────────────────────────────────────────────────
  /** Lead title — supports {{vars.x}} interpolation; falls back to contact name */
  lead_title?: string
  lead_source?: string   // manual | whatsapp_flow | import | broadcast | referral
  lead_status?: string   // a lead status (src/lib/leads/statuses.ts); anything else is ignored
  lead_score?: string    // hot | warm | cold
  lead_assigned_to?: string  // user_id
  /** "upsert" (default) = update existing lead for contact if found, else create.
   *  "create_new" = always create a fresh lead regardless. */
  lead_mode?: 'upsert' | 'create_new'

  // ── add_to_segment ──────────────────────────────────────────────
  segment_id?: string

  // ── create_followup ─────────────────────────────────────────────
  followup_title?: string      // supports {{vars.x}}
  followup_note?: string
  /** Hours from now when the follow-up is due (default 24) */
  followup_due_hours?: number
  followup_assigned_to?: string

  // ── create_task ─────────────────────────────────────────────────
  task_title?: string          // supports {{vars.x}}
  task_description?: string
  task_priority?: string       // low | medium | high | urgent
  /** Days from now when the task is due (default 1) */
  task_due_days?: number
  task_assigned_to?: string
}

export interface HandoffNodeCfg {
  note?: string
  assign_to?: string            // user_id of the agent to assign
  notify_message?: string       // WhatsApp message sent to the agent's registered number
  timeout_hours?: number        // optional: auto-reopen conversation after N hours (0 = no timeout)
}

export interface EndNodeCfg {
  close_conversation?: boolean
}

export interface LinkChatbotNodeCfg {
  /** The chatbot template to jump to */
  target_chatbot_id: string
  target_chatbot_name?: string
}

export interface SendFlowNodeCfg {
  /** Meta WhatsApp Flow ID */
  flow_id: string
  flow_name?: string
  /** Button text the user taps to open the flow */
  button_text: string
  next_node_key: string
  /** Every named field token across the selected flow's screens, cached at
   *  selection time so later nodes can offer {{vars.flow_x}} autocomplete
   *  without re-fetching the flow. May go stale if the flow's fields change
   *  after this node was configured — re-select the flow to refresh it. */
  available_vars?: string[]
}

export interface SendTemplateNodeCfg {
  /** Template name as registered in Meta Business Manager */
  template_name: string
  /** Language code e.g. "en_US", "ar", "pt_BR" */
  language_code: string
  /** Comma-separated variable values to replace {{1}}, {{2}} in body */
  body_params?: string
  next_node_key: string
}

export interface SendCatalogNodeCfg {
  /** 'catalog' sends the whole connected catalog; 'single_product' one
   *  item; 'multi_product' a curated pick (≤30 items, one section). */
  mode: 'catalog' | 'single_product' | 'multi_product'
  /** Body text — supports {{vars.x}}/{{contact.x}} interpolation, same as send_text. */
  body_text: string
  /** Required for mode 'multi_product' (Meta requires a header there). */
  header_text?: string
  footer_text?: string
  /** Required for mode 'single_product'. */
  product_retailer_id?: string
  /** Required for mode 'multi_product' — up to 30 retailer_ids. */
  product_retailer_ids?: string[]
  next_node_key: string
}

/** Change a column on this customer's row in a Data Store table
 *  (src/lib/data-store/contact-rows.ts). */
export interface UpdateTableRowNodeCfg {
  table_id: string
  /** Phone column that holds the customer's number; '' = only rows the
   *  bot or the assistant saved for this contact. */
  match_field: string
  which: 'latest' | 'oldest' | 'all'
  sets: Array<{ field_key: string; mode: 'value' | 'today' | 'now' | 'yes' | 'no' | 'clear'; value?: string }>
  /** Row found and changed. */
  next_node_key: string
  /** No row for this customer (or a problem). Empty = carry on along next. */
  not_found_node_key?: string
}

/** Add, update or delete rows straight in a Google Sheet (sheet-step.ts). */
export interface GoogleSheetNodeCfg {
  spreadsheet_id: string
  spreadsheet_name?: string
  sheet_title: string
  action: 'add' | 'update' | 'delete'
  /** Sheet column ← template ({{vars.x}}, {{contact.phone}}, {{today}}, text). */
  mapping: Array<{ column: string; value: string }>
  /** add: always, only when no row matches, or update the row that matches. */
  add_mode?: 'always' | 'if_missing' | 'upsert'
  conditions: Array<{ column: string; op: 'equals' | 'phone' | 'contains' | 'empty' | 'not_empty'; value: string }>
  match?: 'all' | 'any'
  which?: 'latest' | 'oldest' | 'all'
  /** Decides "latest" and "older than"; '' = by position in the sheet. */
  date_column?: string
  older_than_days?: number
  delete_mode?: 'archive' | 'delete'
  next_node_key: string
  not_found_node_key?: string
}

export interface JoinNodeCfg {
  /** Optional label to describe what flows are converging here */
  label?: string
  next_node_key: string
}

export interface SwitchCaseBranch {
  /** Exact value to match against the variable (string comparison) */
  value: string
  /** Optional display label shown on the canvas handle */
  label?: string
  next_node_key: string
}

export interface SendToNumberNodeCfg {
  /**
   * Destination phone number in E.164 or local format.
   * Supports {{vars.x}} interpolation so you can collect it from the user.
   * Example: "+919876543210" or "{{vars.admin_phone}}"
   */
  phone: string
  /** Message text — supports {{vars.x}} and {{contact.x}} interpolation */
  text: string
  next_node_key: string
}

export interface SwitchCaseNodeCfg {
  /** Variable key to switch on — stored without {{vars.}} wrapper, e.g. "choice" */
  variable: string
  /** Default false — uppercase/lowercase treated as equal */
  case_sensitive?: boolean
  cases: SwitchCaseBranch[]
  /** Node to go to when no case matches */
  default_next: string
}

// ─── Discriminated union ────────────────────────────────────────

export type ChatbotNodeConfig =
  | ({ node_type: 'start' } & StartNodeCfg)
  | ({ node_type: 'send_text' } & SendTextNodeCfg)
  | ({ node_type: 'send_buttons' } & SendButtonsNodeCfg)
  | ({ node_type: 'send_list' } & SendListNodeCfg)
  | ({ node_type: 'send_media' } & SendMediaNodeCfg)
  | ({ node_type: 'collect_input' } & CollectInputNodeCfg)
  | ({ node_type: 'condition' } & ConditionNodeCfg)
  | ({ node_type: 'ai_reply' } & AiReplyNodeCfg)
  | ({ node_type: 'http_request' } & HttpRequestNodeCfg)
  | ({ node_type: 'delay' } & DelayNodeCfg)
  | ({ node_type: 'set_variable' } & SetVariableNodeCfg)
  | ({ node_type: 'set_tag' } & SetTagNodeCfg)
  | ({ node_type: 'update_contact' } & UpdateContactNodeCfg)
  | ({ node_type: 'crm_action' } & CrmActionNodeCfg)
  | ({ node_type: 'handoff' } & HandoffNodeCfg)
  | ({ node_type: 'end' } & EndNodeCfg)
  | ({ node_type: 'link_chatbot' } & LinkChatbotNodeCfg)
  | ({ node_type: 'send_flow' } & SendFlowNodeCfg)
  | ({ node_type: 'wait_flow_submit' } & WaitFlowSubmitNodeCfg)
  | ({ node_type: 'send_template' } & SendTemplateNodeCfg)
  | ({ node_type: 'join' } & JoinNodeCfg)
  | ({ node_type: 'switch_case' } & SwitchCaseNodeCfg)
  | ({ node_type: 'send_to_number' } & SendToNumberNodeCfg)
  | ({ node_type: 'send_catalog' } & SendCatalogNodeCfg)
  | ({ node_type: 'update_table_row' } & UpdateTableRowNodeCfg)
  | ({ node_type: 'google_sheet' } & GoogleSheetNodeCfg)

// ─── Builder node (client state) ───────────────────────────────

export interface ChatbotBuilderNode {
  node_key: string
  node_type: ChatbotNodeType
  config: Record<string, unknown>
  position_x: number
  position_y: number
}

// ─── Editor state ───────────────────────────────────────────────

export interface ChatbotBuilderState {
  id: string
  name: string
  description: string
  trigger_type: 'always' | 'keyword' | 'manual'
  trigger_config: Record<string, unknown>
  entry_node_id: string | null
  status: 'draft' | 'active' | 'archived'
  nodes: ChatbotBuilderNode[]
}

// ─── Trigger configs ────────────────────────────────────────────

export interface KeywordTriggerConfig {
  keywords: string[]
  match_type: 'exact' | 'contains' | 'starts_with'
  case_sensitive: boolean
}

// ─── Helpers ────────────────────────────────────────────────────

export const CHATBOT_NODE_TYPES = [
  'start', 'send_text', 'send_buttons', 'send_list', 'send_media',
  'collect_input', 'condition', 'ai_reply', 'http_request', 'delay',
  'set_variable', 'set_tag', 'update_contact', 'crm_action', 'handoff', 'end',
  'link_chatbot', 'send_flow', 'wait_flow_submit', 'send_template', 'join', 'switch_case', 'send_to_number',
  'send_catalog', 'update_table_row', 'google_sheet',
] as const satisfies readonly ChatbotNodeType[]

export function isChatbotNodeType(v: unknown): v is ChatbotNodeType {
  return typeof v === 'string' && (CHATBOT_NODE_TYPES as readonly string[]).includes(v)
}

/** Default empty config for each node type — used when adding new nodes. */
export function defaultConfigFor(type: ChatbotNodeType): Record<string, unknown> {
  switch (type) {
    case 'start':        return { next_node_key: '', trigger_keyword: '', trigger_match: 'exact' }
    case 'send_text':    return { text: '', next_node_key: '' }
    case 'send_buttons': return { text: '', buttons: [{ reply_id: 'btn_1', title: 'Option 1', next_node_key: '' }] }
    case 'send_list':    return { text: '', button_label: 'View options', sections: [{ title: '', rows: [{ reply_id: 'row_1', title: 'Option 1', next_node_key: '' }] }] }
    case 'send_media':   return { media_type: 'image', media_url: '', next_node_key: '' }
    case 'collect_input': return { prompt_text: '', var_key: '', input_type: 'text', next_node_key: '' }
    case 'condition':    return { subject: 'var', subject_key: '', operator: 'equals', value: '', true_next: '', false_next: '' }
    case 'ai_reply':     return { system_prompt: 'You are a helpful customer support assistant.', include_history: true, history_depth: 5, max_tokens: 300, next_node_key: '' }
    case 'http_request': return { method: 'GET', url: '', next_node_key: '' }
    case 'delay':        return { duration: 3, unit: 'seconds', show_typing: true, next_node_key: '' }
    case 'set_variable': return { assignments: [{ var_key: '', value: '' }], next_node_key: '' }
    case 'set_tag':      return { mode: 'add', tag_id: '', next_node_key: '' }
    case 'update_contact': return { field: 'name', value: '', next_node_key: '' }
    case 'crm_action':  return { action: 'create_lead', lead_title: '', lead_source: 'whatsapp', lead_status: 'new', lead_score: 'warm', next_node_key: '' }
    case 'handoff':      return { note: '', assign_to: '', notify_message: '' }
    case 'end':          return { close_conversation: false }
    case 'link_chatbot': return { target_chatbot_id: '', target_chatbot_name: '' }
    case 'send_flow':    return { flow_id: '', flow_name: '', button_text: 'Open form', next_node_key: '' }
    case 'wait_flow_submit': return { flow_id: '', flow_name: '', wait_mode: 'until_submitted', wait_hours: 24, next_node_key: '' }
    case 'send_template': return { template_name: '', language_code: 'en_US', body_params: '', next_node_key: '' }
    case 'join':          return { label: '', next_node_key: '' }
    case 'switch_case':   return {
      variable: '',
      case_sensitive: false,
      cases: [
        { value: '1', label: 'Option 1', next_node_key: '' },
        { value: '2', label: 'Option 2', next_node_key: '' },
      ],
      default_next: '',
    }
    case 'send_to_number': return { phone: '', text: '', next_node_key: '' }
    case 'send_catalog':  return { mode: 'catalog', body_text: '', header_text: '', footer_text: '', product_retailer_id: '', product_retailer_ids: [], next_node_key: '' }
    case 'google_sheet': return { spreadsheet_id: '', spreadsheet_name: '', sheet_title: '', action: 'add', mapping: [], add_mode: 'always', conditions: [], match: 'all', which: 'latest', date_column: '', older_than_days: 0, delete_mode: 'archive', next_node_key: '', not_found_node_key: '' }
    case 'update_table_row': return { table_id: '', match_field: '', which: 'latest', sets: [{ field_key: '', mode: 'value', value: '' }], next_node_key: '', not_found_node_key: '' }
  }
}
