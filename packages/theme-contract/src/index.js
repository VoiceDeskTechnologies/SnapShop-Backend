import { z } from 'zod';

export const THEME_CONTRACT_VERSION = 1;
export const THEME_EDITOR_CONTRACT = '1.x';

const jsonValue = z.lazy(() => z.union([
  z.string(), z.number().finite(), z.boolean(), z.null(),
  z.array(jsonValue), z.record(z.string(), jsonValue),
]));
const identifier = z.string().trim().min(1).max(120).regex(/^[a-zA-Z0-9][a-zA-Z0-9_.:/-]*$/);
const settingTypes = [
  'text', 'textarea', 'richtext', 'number', 'range', 'checkbox', 'select', 'radio', 'color',
  'image', 'image_picker', 'video', 'video_url', 'url', 'product', 'product_list', 'collection', 'collection_list',
  'menu', 'link_list', 'font', 'font_picker', 'spacing', 'alignment', 'text_alignment', 'datetime', 'inline_richtext',
  'html', 'liquid', 'css', 'color_background', 'color_scheme', 'color_scheme_group', 'blog', 'article', 'page', 'header', 'paragraph',
];

export const ThemeSettingSchema = z.object({
  id: identifier,
  label: z.string().trim().min(1).max(120),
  type: z.enum(settingTypes),
  default: jsonValue.optional(),
  helpText: z.string().max(500).optional(),
  placeholder: z.string().max(200).optional(),
  options: z.array(z.object({ label: z.string().min(1).max(120), value: jsonValue, group: z.string().max(120).optional() }).strict()).max(100).optional(),
  validation: z.object({ min: z.number().finite().optional(), max: z.number().finite().optional(), minLength: z.number().int().min(0).optional(), maxLength: z.number().int().min(0).optional(), pattern: z.string().max(250).optional() }).strict().optional(),
  min: z.number().finite().optional(), max: z.number().finite().optional(),
  step: z.number().positive().finite().optional(), unit: z.string().max(12).optional(),
  limit: z.number().int().min(1).max(100).optional(),
  visible_if: z.object({ setting: identifier, equals: jsonValue.optional() }).strict().optional(),
  visibleWhen: z.object({ setting: identifier, equals: jsonValue.optional() }).strict().optional(),
  responsive: z.boolean().default(false),
  dynamicSources: z.array(z.enum(['store', 'product', 'variant', 'collection', 'page', 'article', 'metafield'])).max(10).default([]),
}).strict().superRefine((setting, context) => {
  if (['select', 'radio'].includes(setting.type) && !setting.options?.length) context.addIssue({ code: 'custom', path: ['options'], message: 'Select and radio settings need at least one option.' });
  if (setting.type === 'range' && ((setting.validation?.min ?? setting.min) === undefined || (setting.validation?.max ?? setting.max) === undefined)) context.addIssue({ code: 'custom', path: ['validation'], message: 'Range settings need minimum and maximum values.' });
  if ((setting.validation?.min ?? setting.min ?? -Infinity) > (setting.validation?.max ?? setting.max ?? Infinity)) context.addIssue({ code: 'custom', path: ['validation'], message: 'Minimum must not exceed maximum.' });
});

export const ThemeBlockDefinitionSchema = z.object({
  type: identifier,
  name: z.string().trim().min(1).max(120),
  description: z.string().max(500).default(''),
  settings: z.array(ThemeSettingSchema).max(100).default([]),
  defaults: z.record(z.string(), jsonValue).default({}),
  presets: z.array(z.object({ name: z.string().min(1).max(120), settings: z.record(z.string(), jsonValue).default({}) }).strict()).max(50).default([]),
  limit: z.object({ min: z.number().int().min(0).default(0), max: z.number().int().min(1).max(100).optional() }).strict().optional(),
}).strict();

export const ThemeSectionDefinitionSchema = z.object({
  type: identifier,
  name: z.string().trim().min(1).max(120),
  description: z.string().max(500).default(''),
  category: z.string().trim().min(1).max(80),
  component: identifier,
  templates: z.array(identifier).min(1).max(30),
  settings: z.array(ThemeSettingSchema).max(150).default([]),
  blocks: z.array(ThemeBlockDefinitionSchema).max(50).default([]),
  defaults: z.record(z.string(), jsonValue).default({}),
  presets: z.array(z.object({ name: z.string().min(1).max(120), settings: z.record(z.string(), jsonValue).default({}), blocks: z.array(jsonValue).optional() }).strict()).max(50).default([]),
  limit: z.object({ min: z.number().int().min(0).default(0), max: z.number().int().min(1).max(100).optional() }).strict().optional(),
  appSlots: z.array(identifier).max(30).default([]),
  responsive: z.boolean().default(true),
}).strict();

export const ThemeSectionInstanceSchema = z.object({
  id: identifier,
  type: identifier,
  enabled: z.boolean().default(true),
  name: z.string().trim().max(120).optional(),
  settings: z.record(z.string(), jsonValue).default({}),
  blocks: z.array(z.object({ id: identifier, type: identifier, enabled: z.boolean().default(true), settings: z.record(z.string(), jsonValue).default({}) }).strict()).max(100).default([]),
}).strict();

const templateKinds = ['home', 'product', 'collection', 'cart', 'search', 'page', 'blog', 'article', 'contact', 'faq', 'about', '404', 'customer-login', 'customer-register', 'customer-account', 'orders', 'policy', 'thank-you'];
export const ThemeTemplateSchema = z.object({
  type: z.enum(templateKinds),
  name: z.string().trim().min(1).max(120),
  sections: z.array(ThemeSectionInstanceSchema).max(100).default([]),
  groups: z.array(identifier).max(20).default([]),
  assignable: z.boolean().default(false),
}).strict();

export const ThemeSectionGroupSchema = z.object({
  type: identifier,
  name: z.string().trim().min(1).max(120),
  sections: z.array(ThemeSectionInstanceSchema).max(30).default([]),
  shared: z.boolean().default(true),
}).strict();

export const ThemeManifestSchema = z.object({
  schemaVersion: z.literal(THEME_CONTRACT_VERSION),
  theme: z.object({ id: identifier, name: z.string().trim().min(1).max(120), version: z.string().trim().min(1).max(40), editorContract: z.string().trim().min(1).max(20), description: z.string().max(500).default(''), author: z.string().max(120).optional() }).strict(),
  capabilities: z.object({ productTemplates: z.boolean().default(false), collectionTemplates: z.boolean().default(false), cartPresentation: z.array(z.enum(['page', 'drawer', 'popover'])).max(3).default([]), appBlocks: z.boolean().default(false), appEmbeds: z.boolean().default(false), dynamicSources: z.array(z.string().max(80)).max(100).default([]), customCss: z.boolean().default(false), responsiveOverrides: z.boolean().default(false) }).strict(),
  templates: z.record(identifier, ThemeTemplateSchema).default({}),
  sectionGroups: z.record(identifier, ThemeSectionGroupSchema).default({}),
  sections: z.record(identifier, ThemeSectionDefinitionSchema).default({}),
  settings: z.array(ThemeSettingSchema).max(300).default([]),
  presets: z.array(z.object({ id: identifier, name: z.string().min(1).max(120), settings: z.record(z.string(), jsonValue).default({}) }).strict()).max(100).default([]),
  appSlots: z.array(identifier).max(100).default([]),
  requiredAssets: z.array(identifier).max(100).default([]),
}).strict().superRefine((manifest, context) => {
  for (const [templateKey, template] of Object.entries(manifest.templates)) {
    for (const group of template.groups) if (!manifest.sectionGroups[group]) context.addIssue({ code: 'custom', path: ['templates', templateKey, 'groups'], message: `Unknown section group: ${group}` });
    const ids = new Set();
    for (const section of template.sections) {
      if (ids.has(section.id)) context.addIssue({ code: 'custom', path: ['templates', templateKey, 'sections'], message: `Duplicate section ID: ${section.id}` });
      ids.add(section.id);
      if (!manifest.sections[section.type]) context.addIssue({ code: 'custom', path: ['templates', templateKey, 'sections'], message: `Unknown section type: ${section.type}` });
      else if (!manifest.sections[section.type].templates.includes(template.type)) context.addIssue({ code: 'custom', path: ['templates', templateKey, 'sections'], message: `Section ${section.type} is not supported by ${template.type} templates.` });
      const blockIds = new Set();
      for (const block of section.blocks) {
        if (blockIds.has(block.id)) context.addIssue({ code: 'custom', path: ['templates', templateKey, 'sections'], message: `Duplicate block ID: ${block.id}` });
        blockIds.add(block.id);
      }
    }
  }
});

// These slots surround required commerce controls. Neither slot owns checkout or inventory.
const commonSections = ['announcement', 'menu', 'rich-text', 'benefits', 'promotional-banner', 'featured-products'];
export const commerceSlots = ['product', 'collection', 'cart'].flatMap(type =>
  ['before', 'after'].map(position => ({
    key: type + ':' + position, type, position,
    name: ({ product: 'Product', collection: 'Collection', cart: 'Cart' })[type] + (position === 'before' ? ' - Above' : ' - Below'),
    allowed: [...commonSections,
      ...(type !== 'cart' ? ['hero', 'image-text', 'video', 'image-gallery'] : []),
      ...(type === 'product' ? ['faq', 'testimonials'] : []),
      ...(type === 'collection' ? ['collection-grid'] : []),
    ],
  })));


const studioHandle = z.string().max(120).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
const studioId = studioHandle.max(48);
const studioType = z.enum(['product', 'collection']);
export const ThemeStudioSchema = z.object({
  templates: z.array(z.object({ id: studioId, name: z.string().trim().min(1).max(70), type: studioType }).strict()).max(20).default([]),
  assignments: z.object({
    product: z.record(studioHandle, studioId).default({}),
    collection: z.record(studioHandle, studioId).default({}),
  }).strict().default({ product: {}, collection: {} }),
  metafields: z.array(z.object({
    key: z.string().max(80).regex(/^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$/),
    name: z.string().trim().min(1).max(70), resource: z.enum(['store', 'product', 'collection', 'page']),
    type: z.enum(['text', 'number', 'boolean', 'image', 'color', 'url']),
    values: z.record(studioHandle, z.union([z.string().max(2000), z.number().finite(), z.boolean()])),
  }).strict()).max(40).default([]),
  translations: z.record(z.string().regex(/^[a-z]{2}(?:-[A-Z]{2})?$/), z.partialRecord(
    z.enum(['searchPlaceholder', 'viewAll', 'quickAdd', 'soldOut', 'newsletterEmail', 'newsletterSubscribe']), z.string().trim().max(200),
  )).default({}),
  blogs: z.array(z.object({ handle: studioId, name: z.string().trim().min(1).max(70), posts: z.array(studioHandle).max(100) }).strict()).max(20).default([]),
}).strict().superRefine((studio, context) => {
  for (const [key, values] of [
    ['templates', studio.templates.map(item => item.id)],
    ['metafields', studio.metafields.map(item => item.resource + ':' + item.key)],
    ['blogs', studio.blogs.map(item => item.handle)],
  ]) if (new Set(values).size !== values.length) context.addIssue({ code: 'custom', path: [key], message: 'Identifiers must be unique.' });
  for (const type of ['product', 'collection']) if (Object.entries(studio.assignments[type]).some(([, id]) => !studio.templates.some(item => item.id === id && item.type === type))) {
    context.addIssue({ code: 'custom', path: ['assignments', type], message: 'Invalid template assignment.' });
  }
  for (const [index, field] of studio.metafields.entries()) {
    const expected = field.type === 'number' ? 'number' : field.type === 'boolean' ? 'boolean' : 'string';
    if (Object.keys(field.values).length > 500 || Object.values(field.values).some(value => typeof value !== expected)) {
      context.addIssue({ code: 'custom', path: ['metafields', index, 'values'], message: 'Invalid metafield values.' });
    }
  }
});
export function resolveCommerceSlot(key) {
  const base = commerceSlots.find(slot => slot.key === key);
  if (base) return base;
  const match = /^(product|collection):custom:([a-z0-9]+(?:-[a-z0-9]+)*):(before|after)$/.exec(key);
  if (!match) return undefined;
  const [, type, templateId, position] = match;
  const slot = commerceSlots.find(item => item.type === type && item.position === position);
  return slot && { ...slot, key, templateId };
}

export const ThemeConfigurationSchema = z.object({
  contractVersion: z.literal(THEME_CONTRACT_VERSION),
  themeId: identifier,
  themeVersion: z.string().trim().min(1).max(40),
  settings: z.record(z.string(), jsonValue).default({}),
  templates: z.record(identifier, z.object({ name: z.string().max(120).optional(), sections: z.array(ThemeSectionInstanceSchema).max(100) }).strict()).default({}),
  sectionGroups: z.record(identifier, z.object({ sections: z.array(ThemeSectionInstanceSchema).max(30) }).strict()).default({}),
  appEmbeds: z.array(z.object({ id: identifier, appId: identifier, enabled: z.boolean(), settings: z.record(z.string(), jsonValue).default({}) }).strict()).max(100).default([]),
  sourceVersion: z.number().int().min(0).default(0),
  metadata: z.object({ migrationWarnings: z.array(z.string().max(500)).max(100).default([]), legacySnapshot: jsonValue.optional() }).strict().default({}),
}).strict().superRefine(({ templates, settings }, context) => {
  const parsed = ThemeStudioSchema.safeParse(settings.themeStudio ?? {});
  if (!parsed.success) for (const issue of parsed.error.issues) context.addIssue({ code: 'custom', path: ['settings', 'themeStudio', ...issue.path], message: issue.message });
  for (const [key, template] of Object.entries(templates)) {
    const slot = resolveCommerceSlot(key);
    if (!slot) {
      if (/^(product|collection):custom:/.test(key)) context.addIssue({ code: 'custom', path: ['templates', key], message: 'Invalid custom template key.' });
      continue;
    }
    if (slot.templateId && parsed.success && !parsed.data.templates.some(item => item.id === slot.templateId && item.type === slot.type)) {
      context.addIssue({ code: 'custom', path: ['templates', key], message: 'Custom template has no definition.' });
    }
    const { sections } = template;
    const ids = new Set();
    for (const [index, section] of sections.entries()) {
      if (index >= 30 || !slot.allowed.includes(section.type) || ids.has(section.id)) {
        context.addIssue({ code: 'custom', path: ['templates', slot.key, 'sections', index], message: 'Invalid, duplicate or unsupported commerce section.' });
      }
      ids.add(section.id);
    }
  }
});

function checkSettings(definitions, values, path, issues) {
  for (const definition of definitions ?? []) {
    if (!(definition.id in values)) continue;
    const value = values[definition.id]; const valuePath = [...path, definition.id];
    const valid = definition.type === 'checkbox' ? typeof value === 'boolean'
      : ['number', 'range'].includes(definition.type) ? typeof value === 'number' && Number.isFinite(value)
        : value === null || ['string', 'number', 'boolean', 'object'].includes(typeof value);
    if (!valid) issues.push({ path: valuePath, message: `Value does not match ${definition.type}.` });
    if (typeof value === 'number' && (definition.validation?.min !== undefined && value < definition.validation.min || definition.validation?.max !== undefined && value > definition.validation.max)) issues.push({ path: valuePath, message: 'Value is outside the allowed range.' });
    if (typeof value === 'string' && (definition.validation?.minLength !== undefined && value.length < definition.validation.minLength || definition.validation?.maxLength !== undefined && value.length > definition.validation.maxLength)) issues.push({ path: valuePath, message: 'Text length is outside the allowed limits.' });
    if (['select', 'radio'].includes(definition.type) && definition.options && !definition.options.some((option) => JSON.stringify(option.value) === JSON.stringify(value))) issues.push({ path: valuePath, message: 'Value is not one of the declared options.' });
  }
}

export function validateThemeConfiguration(manifestInput, configurationInput) {
  const manifestResult = ThemeManifestSchema.safeParse(manifestInput);
  const configurationResult = ThemeConfigurationSchema.safeParse(configurationInput);
  const issues = [];
  if (!manifestResult.success) issues.push(...manifestResult.error.issues.map((issue) => ({ path: ['manifest', ...issue.path], message: issue.message })));
  if (!configurationResult.success) issues.push(...configurationResult.error.issues.map((issue) => ({ path: ['configuration', ...issue.path], message: issue.message })));
  if (!manifestResult.success || !configurationResult.success) return { success: false, issues, warnings: [] };
  const manifest = manifestResult.data; const configuration = configurationResult.data;
  if (configuration.themeId !== manifest.theme.id) issues.push({ path: ['configuration', 'themeId'], message: 'Configuration theme does not match the manifest.' });
  if (configuration.themeVersion !== manifest.theme.version) issues.push({ path: ['configuration', 'themeVersion'], message: 'Configuration version does not match the installed theme.' });
  checkSettings(manifest.settings, configuration.settings, ['settings'], issues);
  for (const [templateKey, template] of Object.entries(configuration.templates)) {
    const definition = manifest.templates[templateKey];
    if (!definition) { issues.push({ path: ['templates', templateKey], message: 'Template is not declared by this theme.' }); continue; }
    for (const section of template.sections) {
      const sectionDefinition = manifest.sections[section.type];
      if (!sectionDefinition) { issues.push({ path: ['templates', templateKey, section.id], message: `Section type ${section.type} is not declared.` }); continue; }
      if (!sectionDefinition.templates.includes(definition.type)) issues.push({ path: ['templates', templateKey, section.id], message: `Section is not supported by ${definition.type} templates.` });
      checkSettings(sectionDefinition.settings, section.settings, ['templates', templateKey, section.id, 'settings'], issues);
      for (const block of section.blocks) {
        const blockDefinition = sectionDefinition.blocks.find((item) => item.type === block.type);
        if (!blockDefinition) issues.push({ path: ['templates', templateKey, section.id, block.id], message: `Block type ${block.type} is not allowed in ${section.type}.` });
        else checkSettings(blockDefinition.settings, block.settings, ['templates', templateKey, section.id, block.id, 'settings'], issues);
      }
    }
  }
  const warnings = configuration.metadata.migrationWarnings;
  return { success: issues.length === 0, issues, warnings, data: configuration };
}

export function migrateLegacyStorefrontSnapshot(snapshot, themeId, themeVersion = '1.0.0') {
  const input = snapshot && typeof snapshot === 'object' && !Array.isArray(snapshot) ? snapshot : {};
  const templates = {};
  const toSections = (sections) => Array.isArray(sections) ? sections.filter((section) => section && typeof section === 'object' && typeof section.id === 'string' && typeof section.type === 'string').map((section) => ({
    id: section.id, type: section.type, enabled: section.enabled !== false,
    settings: section.settings && typeof section.settings === 'object' && !Array.isArray(section.settings) ? section.settings : {},
    blocks: Array.isArray(section.blocks) ? section.blocks : [],
  })) : [];
  if (Array.isArray(input.sections)) templates.home = { name: 'Home page', sections: toSections(input.sections) };
  if (input.pageSections && typeof input.pageSections === 'object' && !Array.isArray(input.pageSections)) {
    for (const [handle, sections] of Object.entries(input.pageSections)) templates[`page:${handle}`] = { name: handle, sections: toSections(sections) };
  }
  const result = ThemeConfigurationSchema.safeParse({
    contractVersion: THEME_CONTRACT_VERSION, themeId, themeVersion,
    settings: { headline: input.headline ?? '', description: input.description ?? '', design: input.design ?? { theme: themeId }, cartSettings: input.cartSettings ?? {} },
    templates, sectionGroups: {}, appEmbeds: [], sourceVersion: 0,
    metadata: { migrationWarnings: ['Legacy storefront JSON was wrapped without deleting or rewriting its source fields.'], legacySnapshot: input },
  });
  if (!result.success) return { success: false, issues: result.error.issues };
  return { success: true, data: result.data, warnings: result.data.metadata.migrationWarnings };
}
