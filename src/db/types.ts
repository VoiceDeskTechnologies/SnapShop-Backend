import type { ColumnType, Generated } from 'kysely';

type Id = Generated<string>;
type Money = ColumnType<string, number | string, number | string>; // bigint arrives as string from pg

export interface StoresTable {
  id: Id;
  organisation_id: string;
  name: string;
  slug: string;
  currency: string;
  country: string | null;
  timezone: string;
  locale: string;
  status: 'active' | 'paused' | 'closed';
  created_at: Generated<Date>;
}

export interface RolesTable {
  id: Id;
  store_id: string | null;
  name: string;
}

export interface RolePermissionsTable {
  role_id: string;
  permission_key: string;
}

export interface StoreMembershipsTable {
  id: Id;
  store_id: string;
  user_id: string;
  role_id: string;
}

export interface ProductsTable {
  id: Id;
  store_id: string;
  title: string;
  handle: string;
  description: Generated<string>;
  status: Generated<'draft' | 'active' | 'archived'>;
  product_type: Generated<'physical' | 'digital'>;
  vendor: string | null;
  tags: Generated<string[]>;
  seo: Generated<Record<string, unknown>>;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
}

export interface ProductAssetsTable {
  id: Id;
  store_id: string;
  product_id: string;
  asset_type: 'image' | 'video' | 'model';
  object_key: string;
  file_name: string;
  content_type: string;
  size_bytes: Money;
  status: Generated<'uploading' | 'ready'>;
  position: number | null;
  alt: Generated<string>;
  variant_id: string | null;
  created_at: Generated<Date>;
}

export interface ProductImagesTable {
  id: Id; store_id: string; product_id: string; image_data: Uint8Array | null; original_image_data: Uint8Array | null;
  original_size_bytes: Generated<number>; optimized_size_bytes: Generated<number>; optimized_at: Date | null;
  alt: Generated<string>; position: Generated<number>; object_key: Generated<string | null>; content_type: Generated<string | null>;
  size_bytes: Generated<Money | null>; status: Generated<'uploading' | 'ready'>; created_at: Generated<Date>;
}
export interface ProductVariantImagesTable {
  id: Id; store_id: string; product_id: string; variant_id: string; image_data: Uint8Array | null;
  alt: Generated<string>; object_key: Generated<string | null>; content_type: Generated<string | null>; created_at: Generated<Date>;
}

export interface StorefrontMediaAssetsTable {
  id: Id; store_id: string; collection_id: string | null; usage: 'hero' | 'logo' | 'section' | 'collection';
  media_type: 'image' | 'video'; object_key: string; file_name: string; content_type: string; size_bytes: Money;
  alt: Generated<string>; status: Generated<'uploading' | 'ready'>; created_at: Generated<Date>;
}

export interface ProductVariantsTable {
  id: Id;
  store_id: string;
  product_id: string;
  title: Generated<string>;
  sku: string | null;
  barcode: string | null;
  price_cents: Money;
  compare_at_price_cents: Money | null;
  cost_cents: Money | null;
  options: Generated<Record<string, string>>;
  weight_grams: number | null;
  position: Generated<number>;
  created_at: Generated<Date>;
}

export interface InventoryLevelsTable {
  id: Id;
  store_id: string;
  variant_id: string;
  location_id: string;
  available: number;
  updated_at: Generated<Date>;
}

export interface LocationsTable {
  id: Id;
  store_id: string;
  name: string;
  is_default: boolean;
}

export interface CustomersTable {
  id: Id;
  store_id: string;
  email: string | null;
  first_name: string | null;
  last_name: string | null;
  phone: string | null;
  tags: Generated<string[]>;
  accepts_marketing: Generated<boolean>;
  notes: string | null;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
}

export interface OrdersTable {
  id: Id;
  store_id: string;
  order_number: number;
  customer_id: string | null;
  email: string | null;
  currency: string;
  total_cents: Money;
  subtotal_cents: Money;
  discount_cents: Money;
  shipping_cents: Money;
  tax_cents: Money;
  first_name: Generated<string | null>;
  last_name: Generated<string | null>;
  phone: Generated<string | null>;
  shipping_address: Generated<unknown | null>;
  discount_code: Generated<string | null>;
  customer_note: Generated<string | null>;
  terms_accepted_at: Generated<Date | null>;
  paypal_order_id: Generated<string | null>;
  paypal_capture_id: Generated<string | null>;
  payment_method: Generated<string | null>;
  payment_details: Generated<unknown | null>;
  dispute_provider: Generated<string | null>;
  dispute_id: Generated<string | null>;
  dispute_status: Generated<'needs_response' | 'under_review' | 'won' | 'lost' | 'closed' | null>;
  dispute_amount_cents: Generated<Money | null>;
  paid_at: Generated<Date | null>;
  payment_status: string;
  fulfilment_status: string;
  status: string;
  placed_at: Generated<Date>;
  deleted_at: Generated<Date | null>;
}

export interface OrderItemsTable {
  id: Id;
  store_id: string;
  order_id: string;
  title: string;
  quantity: number;
  unit_price_cents: Money;
  variant_id: string | null;
  sku: string | null;
}

export interface OrderFulfillmentsTable {
  id: Id; store_id: string; order_id: string; tracking_company: string | null; tracking_number: string | null; tracking_url: string | null; notification_status: Generated<'pending' | 'sent' | 'failed' | 'skipped'>; notification_message_id: string | null; notification_error: string | null; notification_sent_at: Date | null; notification_attempted_at: Date | null; created_at: Generated<Date>;
}
export interface OrderFulfillmentItemsTable { store_id: string; fulfillment_id: string; order_item_id: string; quantity: number }
export interface StoreNotificationTemplatesTable {
  store_id: string; notification_key: string; subject: string; preview_text: string; content: Generated<unknown>; enabled: Generated<boolean>; updated_by: string | null; created_at: Generated<Date>; updated_at: Generated<Date>;
}

export interface StoreDomainsTable {
  id: Id;
  store_id: string;
  hostname: string;
  is_primary: boolean;
  status: string;
  verification_token: string;
  verified_at: Date | null;
  verification_attempted_at: Date | null;
  verification_error: string | null;
  created_at: Generated<Date>;
}

export interface AuditLogsTable {
  id: Id;
  store_id: string | null;
  actor_id: string | null;
  action: string;
  entity_type: string;
  entity_id: string | null;
  metadata: Generated<Record<string, unknown>>;
  created_at: Generated<Date>;
}

export interface AnalyticsEventsTable {
  id: Generated<number>;
  store_id: string;
  type: string;
  session_id: string;
  properties: Generated<Record<string, unknown>>;
  created_at: Generated<Date>;
}

export interface ContentPagesTable {
  id: Id;
  store_id: string;
  handle: string;
  title: string;
  body: Generated<string>;
  published_title: Generated<string | null>;
  published_body: Generated<string | null>;
  published_at: Generated<Date | null>;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
}

export interface StorefrontsTable {
  store_id: string;
  published: unknown | null;
}

export interface StoreThemeEditorConfigsTable {
  store_id: string; theme_id: string; contract_version: number; draft_config: unknown; published_config: unknown | null;
  version: Money; published_version: Money | null; updated_by: string | null; updated_at: Generated<Date>; published_at: Date | null;
}
export interface StoreThemeEditorRevisionsTable {
  id: Id; store_id: string; theme_id: string; revision_number: Money; config: unknown; revision_type: 'draft'|'published'|'restored';
  description: Generated<string>; created_by: string | null; created_at: Generated<Date>;
}

export interface StoreThemeCodeTable {
  store_id: string;
  path: 'layout/theme.liquid' | 'templates/index.liquid' | 'assets/theme.css';
  draft_content: string;
  published_content: string | null;
  updated_at: Generated<Date>;
}

export interface StoreConfigurationTable {
  store_id: string;
  section: string;
  settings: unknown;
  updated_at: Generated<Date>;
}

export interface ShippingZonesTable {
  id: Id; store_id: string; name: string; country_codes: string[]; regions: Generated<string[]>; active: Generated<boolean>;
  position: Generated<number>; created_at: Generated<Date>; updated_at: Generated<Date>;
}
export interface ShippingRatesTable {
  id: Id; store_id: string; zone_id: string; name: string; rate_type: 'flat' | 'free' | 'price' | 'weight';
  price_cents: Money; min_order_cents: Money | null; max_order_cents: Money | null;
  min_weight_grams: number | null; max_weight_grams: number | null; delivery_estimate: Generated<string>;
  active: Generated<boolean>; position: Generated<number>; created_at: Generated<Date>; updated_at: Generated<Date>;
}
export interface ShippingPackagesTable {
  id: Id; store_id: string; name: string; package_type: 'box' | 'envelope' | 'soft_pack' | 'other';
  length_mm: Generated<number>; width_mm: Generated<number>; height_mm: Generated<number>; weight_grams: Generated<number>;
  is_default: Generated<boolean>; active: Generated<boolean>; created_at: Generated<Date>; updated_at: Generated<Date>;
}
export interface StoreNavigationMenusTable {
  id: Id; store_id: string; name: string; location: 'main' | 'footer' | 'customer' | 'mobile' | 'custom';
  items: unknown; is_primary: Generated<boolean>; created_at: Generated<Date>; updated_at: Generated<Date>;
}

export interface MarketingCampaignsTable {
  id: Id;
  store_id: string;
  name: string;
  subject: string;
  body: Generated<string>;
  template: Generated<'editorial' | 'product_launch' | 'special_offer'>;
  status: Generated<'draft' | 'sent' | 'failed'>;
  sent_at: Date | null;
  sent_count: Generated<number>;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
}

export interface StoreContactDetailsTable {
  store_id: string;
  email: string | null;
  phone: string | null;
  address: string | null;
  show_on_storefront: Generated<boolean>;
  updated_at: Generated<Date>;
}

export interface StorePoliciesTable {
  id: Id;
  store_id: string;
  kind: 'refund' | 'privacy' | 'terms' | 'shipping' | 'contact' | 'custom';
  handle: string;
  title: string;
  body: Generated<string>;
  published_title: Generated<string | null>;
  published_body: Generated<string | null>;
  published_at: Generated<Date | null>;
  show_in_footer: Generated<boolean>;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
}

export interface ThemesTable {
  id: Id;
  slug: string;
  name: string;
  description: Generated<string>;
  price_cents: number;
  currency: Generated<string>;
  design_style: string | null;
  developer: Generated<string>;
  version: string | null;
  status: Generated<'planned' | 'preview' | 'published'>;
  published_at: Date | null;
  preview_image: string | null;
  demo_path: string | null;
  updated_at: Generated<Date>;
}

export interface ThemeCategoriesTable { slug: string; name: string }
export interface ThemeCategoryAssignmentsTable { theme_id: string; category_slug: string }
export interface ThemeFeaturesTable { slug: string; name: string }
export interface ThemeFeatureAssignmentsTable { theme_id: string; feature_slug: string }

export interface PlatformAppsTable {
  id: Id; slug: string; name: string; description: Generated<string>; short_description: Generated<string>; category: Generated<string>; developer: Generated<string>; version: string | null; status: 'draft' | 'published' | 'archived'; icon_key: Generated<string>; pricing_type: Generated<'free' | 'paid'>; monthly_price_cents: Generated<number>; is_first_party: Generated<boolean>; featured: Generated<boolean>; permissions: Generated<string[]>; requirements: Generated<Record<string, unknown>>; features: Generated<string[]>; screenshots: Generated<string[]>; changelog: Generated<unknown[]>; created_at: Generated<Date>; updated_at: Generated<Date>;
}
export interface StoreAppInstallationsTable { id: Id; store_id: string; app_id: string; status: Generated<'installed' | 'needs_configuration' | 'paused' | 'failed'>; version: string | null; settings: Generated<Record<string, unknown>>; installed_by: string; installed_at: Generated<Date>; updated_at: Generated<Date>; uninstalled_at: Date | null }
export interface StoreAppReviewsTable { id: Id; store_id: string; app_id: string; author_user_id: string; rating: number; title: string; body: string; status: Generated<'pending' | 'published' | 'rejected'>; created_at: Generated<Date>; updated_at: Generated<Date> }
export interface StoreAppRecordsTable { id: Id; store_id: string; installation_id: string; record_type: string; title: string; status: Generated<string>; data: Generated<Record<string, unknown>>; provider_message_id: string | null; delivered_at: Date | null; created_by: string | null; created_at: Generated<Date>; updated_at: Generated<Date> }
export interface StoreAppEventsTable { id: Id; store_id: string; app_id: string; event_type: string; event_key: string; payload: Generated<Record<string, unknown>>; created_at: Generated<Date> }
export interface StoreAppIntegrationsTable { id: Id; store_id: string; app_id: string; provider: 'resend' | 'whatsapp_cloud' | 'aftership'; status: 'connected' | 'error'; encrypted_credentials: string; public_settings: Generated<Record<string, unknown>>; last_verified_at: Generated<Date>; last_error: string | null; created_at: Generated<Date>; updated_at: Generated<Date> }
export interface PlatformAppCategoriesTable { slug: string; name: string; description: Generated<string>; icon_key: Generated<string>; sort_order: Generated<number> }

export interface Database {
  store_paypal_accounts: { store_id: string; merchant_id: string | null; onboarding_tracking_id: Generated<string>; status: 'not_connected' | 'pending' | 'connected' | 'restricted'; payments_receivable: Generated<boolean>; primary_email_confirmed: Generated<boolean>; enabled_for_checkout: Generated<boolean>; merchant_email: string | null; updated_at: Generated<Date>; created_at: Generated<Date> };
  store_stripe_accounts: { store_id: string; account_id: string; enabled_for_checkout: Generated<boolean>; charges_enabled: Generated<boolean>; payouts_enabled: Generated<boolean>; details_submitted: Generated<boolean>; updated_at: Generated<Date>; created_at: Generated<Date> };
  stripe_store_payments: { id: Id; store_id: string; order_id: string; payment_intent_id: string; amount_cents: Money; refunded_amount_cents: Generated<Money>; currency: string; status: 'created' | 'succeeded' | 'failed' | 'partially_refunded' | 'refunded'; metadata: Generated<Record<string, unknown>>; created_at: Generated<Date>; updated_at: Generated<Date> };
  discount_codes: { id: Id; store_id: string; code: string; discount_type: 'percentage' | 'fixed'; value: number; currency: string | null; minimum_subtotal_cents: Generated<number>; usage_limit: number | null; usage_count: Generated<number>; starts_at: Date | null; expires_at: Date | null; active: Generated<boolean>; created_at: Generated<Date>; updated_at: Generated<Date> };
  paypal_transactions: { id: Id; purpose: 'store_order' | 'theme_purchase' | 'plan_purchase'; store_id: string | null; order_id: string | null; theme_id: string | null; plan_id: string | null; buyer_user_id: string | null; paypal_merchant_id: string | null; paypal_order_id: string; paypal_capture_id: string | null; currency: string; amount_cents: Money; refunded_amount_cents: Generated<Money>; status: 'created' | 'approved' | 'captured' | 'failed' | 'partially_refunded' | 'refunded'; metadata: Generated<Record<string, unknown>>; created_at: Generated<Date>; updated_at: Generated<Date> };
  payment_provider_events: { id: Id; provider: 'stripe' | 'paypal'; event_id: string; event_type: string; store_id: string | null; status: 'processing' | 'processed' | 'failed'; processing_error: string | null; received_at: Generated<Date>; processed_at: Date | null; updated_at: Generated<Date> };
  payment_provider_refunds: { id: Id; provider: 'stripe' | 'paypal'; refund_id: string; store_id: string; order_id: string; amount_cents: Money; currency: string; created_at: Generated<Date> };
  store_theme_purchases: { store_id: string; theme_id: string; transaction_id: string; purchased_at: Generated<Date> };
  theme_reviews: { id: Id; theme_id: string; store_id: string; author_user_id: string; rating: number; title: string; body: string; status: 'pending'|'published'|'hidden'; created_at: Generated<Date>; updated_at: Generated<Date> };
  platform_merchant_accounts: { user_id: string; status: 'active' | 'suspended'; reason: string | null; updated_at: Generated<Date>; updated_by: string | null };
  platform_announcements: { id: Id; title: string; message: string; kind: 'info' | 'success' | 'warning' | 'critical'; audience: 'all' | 'selected_merchants' | 'selected_plans'; target_ids: Generated<string[]>; starts_at: Date; expires_at: Date | null; active: Generated<boolean>; dismissible: Generated<boolean>; created_by: string | null; created_at: Generated<Date>; updated_at: Generated<Date> };
  platform_announcement_dismissals: { announcement_id: string; user_id: string; dismissed_at: Generated<Date> };
  platform_support_tickets: { id: Id; ticket_number: Generated<number>; inbound_token: Generated<string>; store_id: string; created_by: string; assigned_admin_id: string | null; subject: string; category: Generated<string>; channel: Generated<string>; priority: Generated<'low' | 'normal' | 'high' | 'urgent'>; status: Generated<'new' | 'open' | 'in_progress' | 'pending' | 'waiting_for_customer' | 'resolved' | 'closed' | 'snoozed'>; first_response_at: Date | null; resolved_at: Date | null; closed_at: Date | null; snoozed_until: Date | null; last_customer_message_at: Date | null; client_request_id: string | null; created_at: Generated<Date>; updated_at: Generated<Date> };
  platform_support_messages: { id: Id; ticket_id: string; author_user_id: string | null; author_email: string | null; visibility: 'public' | 'internal'; body: string; channel: Generated<string>; direction: Generated<'inbound' | 'outbound' | 'system'>; delivery_status: Generated<string>; provider_message_id: string | null; created_at: Generated<Date> };
  platform_support_attachments: { id: Id; ticket_id: string; message_id: string | null; uploaded_by: string; file_name: string; content_type: string; size_bytes: Money; object_key: string; status: 'uploading'|'ready'|'failed'; created_at: Generated<Date>; updated_at: Generated<Date> };
  merchant_forum_topics: { id: Id; store_id: string; author_user_id: string; category: string; title: string; body: string; status: Generated<'open' | 'solved' | 'locked' | 'hidden'>; created_at: Generated<Date>; updated_at: Generated<Date> };
  merchant_forum_replies: { id: Id; topic_id: string; store_id: string; author_user_id: string; body: string; created_at: Generated<Date> };
  platform_settings: { setting_key: string; value: unknown; updated_at: Generated<Date>; updated_by: string | null };
  platform_apps: PlatformAppsTable;
  platform_app_categories: PlatformAppCategoriesTable;
  store_app_installations: StoreAppInstallationsTable;
  store_app_reviews: StoreAppReviewsTable;
  store_app_records: StoreAppRecordsTable;
  store_app_events: StoreAppEventsTable;
  store_app_integrations: StoreAppIntegrationsTable;
  platform_subscription_plans: { id: Id; slug: string; name: string; monthly_price_cents: Generated<number>; annual_price_cents: Generated<number>; currency: Generated<string>; active: Generated<boolean>; features: Generated<unknown>; created_at: Generated<Date>; updated_at: Generated<Date> };
  platform_plan_entitlements: { plan_id: string; store_limit: number; staff_limit: number; monthly_ai_credits: number | null; transaction_fee_basis_points: number | null; feature_flags: Generated<Record<string, unknown>>; updated_at: Generated<Date> };
  snapbot_conversations: { id: Id; store_id: string; created_by: string; title: string; created_at: Generated<Date>; updated_at: Generated<Date> };
  snapbot_messages: { id: Id; conversation_id: string; store_id: string; author_user_id: string | null; role: 'user' | 'assistant' | 'system'; content: string; provider: string | null; model: string | null; input_tokens: number | null; output_tokens: number | null; created_at: Generated<Date> };
  ai_credit_balances: { store_id: string; period_start: Date; period_end: Date; allowance: number; available: number; reserved: number; updated_at: Generated<Date> };
  ai_credit_ledger: { id: Id; store_id: string; actor_user_id: string | null; conversation_id: string | null; request_key: string; operation: string; credits: number; status: 'reserved' | 'consumed' | 'refunded'; provider: string | null; model: string | null; usage_metadata: Generated<Record<string, unknown>>; created_at: Generated<Date>; updated_at: Generated<Date> };
  ai_operation_costs: { operation: string; credits: number; enabled: boolean; updated_at: Generated<Date> };
  platform_subscriptions: { id: Id; store_id: string; plan_id: string; status: 'trialing' | 'active' | 'past_due' | 'canceled' | 'paused'; billing_interval: 'monthly' | 'annual'; started_at: Generated<Date>; current_period_end: Date | null; trial_started_at: Date | null; trial_ends_at: Date | null; stripe_customer_id: string | null; stripe_subscription_id: string | null; cancel_at_period_end: Generated<boolean>; payment_provider: string | null; updated_at: Generated<Date>; updated_by: string | null };
  platform_trial_accounts: { user_id: string; trial_started_at: Generated<Date>; trial_ends_at: Generated<Date>; claimed_store_id: string | null; created_at: Generated<Date> };
  profiles: { id: string; email: string; full_name: string | null; avatar_url: string | null; is_platform_admin: boolean; created_at: Date };
  organisations: { id: Id; name: string; owner_id: string; created_at: Generated<Date> };
  platform_admins: { id: Id; user_id: string; email: string; role: 'SUPER_ADMIN' | 'PLATFORM_ADMIN' | 'SUPPORT_AGENT' | 'FINANCE_ADMIN' | 'THEME_MANAGER'; status: 'active' | 'suspended' | 'revoked'; created_at: Generated<Date>; updated_at: Generated<Date>; created_by: string | null };
  platform_permissions: { permission_key: string; description: string; created_at: Generated<Date> };
  platform_role_permissions: { role: string; permission_key: string };
  platform_admin_audit_logs: { id: Id; actor_user_id: string | null; actor_email: string | null; action: string; target_type: string; target_id: string | null; metadata: Generated<Record<string, unknown>>; ip_address: string | null; created_at: Generated<Date> };
  platform_error_logs: { id: Id; request_id: string | null; severity: 'warning' | 'error'; source: 'platform' | 'merchant' | 'storefront' | 'frontend'; store_id: string | null; store_name: string | null; store_slug: string | null; merchant_email: string | null; method: string; route: string; status_code: number | null; error_code: string | null; message: string; suggested_fix: string; stack_trace: string | null; environment: string | null; created_at: Generated<Date> };
  platform_error_log_reads: { admin_user_id: string; last_seen_at: Date; updated_at: Generated<Date> };
  storefront_cart_items: { store_id: string; session_id: string; line_key: string; variant_id: string | null; product_handle: string | null; quantity: number; updated_at: Generated<Date> };
  order_fulfillments: OrderFulfillmentsTable;
  order_fulfillment_items: OrderFulfillmentItemsTable;
  store_notification_templates: StoreNotificationTemplatesTable;
  stores: StoresTable;
  roles: RolesTable;
  role_permissions: RolePermissionsTable;
  store_memberships: StoreMembershipsTable;
  store_domains: StoreDomainsTable;
  products: ProductsTable;
  product_assets: ProductAssetsTable;
  product_images: ProductImagesTable;
  product_variant_images: ProductVariantImagesTable;
  collections: { id: Id; store_id: string; title: string; handle: string; description: Generated<string>; status: Generated<'draft' | 'active'>; image_asset_id: string | null; created_at: Generated<Date>; updated_at: Generated<Date> };
  storefront_media_assets: StorefrontMediaAssetsTable;
  collection_products: { store_id: string; collection_id: string; product_id: string; position: Generated<number>; created_at: Generated<Date> };
  product_variants: ProductVariantsTable;
  inventory_levels: InventoryLevelsTable;
  locations: LocationsTable;
  customers: CustomersTable;
  orders: OrdersTable;
  order_items: OrderItemsTable;
  audit_logs: AuditLogsTable;
  analytics_events: AnalyticsEventsTable;
  content_pages: ContentPagesTable;
  storefronts: StorefrontsTable;
  store_theme_code: StoreThemeCodeTable;
  store_theme_editor_configs: StoreThemeEditorConfigsTable;
  store_theme_editor_revisions: StoreThemeEditorRevisionsTable;
  store_configuration: StoreConfigurationTable;
  shipping_zones: ShippingZonesTable;
  shipping_rates: ShippingRatesTable;
  shipping_packages: ShippingPackagesTable;
  store_navigation_menus: StoreNavigationMenusTable;
  marketing_campaigns: MarketingCampaignsTable;
  store_contact_details: StoreContactDetailsTable;
  store_policies: StorePoliciesTable;
  themes: ThemesTable;
  store_theme_installations: { store_id:string; theme_id:string; theme_version:string; draft_config:unknown; installed_at:Generated<Date> };
  theme_categories: ThemeCategoriesTable;
  theme_category_assignments: ThemeCategoryAssignmentsTable;
  theme_features: ThemeFeaturesTable;
  theme_feature_assignments: ThemeFeatureAssignmentsTable;
}
