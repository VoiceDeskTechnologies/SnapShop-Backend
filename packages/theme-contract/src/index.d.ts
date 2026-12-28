import type { z } from 'zod';

export declare const THEME_CONTRACT_VERSION: 1;
export declare const THEME_EDITOR_CONTRACT: '1.x';
export type ThemeJson = string | number | boolean | null | ThemeJson[] | { [key: string]: ThemeJson };
export interface ThemeSetting { id: string; label: string; type: string; default?: ThemeJson; helpText?: string; placeholder?: string; options?: { label: string; value: ThemeJson; group?: string }[]; min?: number; max?: number; step?: number; unit?: string; limit?: number; visible_if?: { setting: string; equals?: ThemeJson }; validation?: { min?: number; max?: number; minLength?: number; maxLength?: number; pattern?: string }; visibleWhen?: { setting: string; equals?: ThemeJson }; responsive: boolean; dynamicSources: string[] }
export interface ThemeSectionInstance { id: string; type: string; enabled: boolean; name?: string; settings: Record<string, ThemeJson>; blocks: { id: string; type: string; enabled: boolean; settings: Record<string, ThemeJson> }[] }
export interface ThemeConfiguration { contractVersion: 1; themeId: string; themeVersion: string; settings: Record<string, ThemeJson>; templates: Record<string, { name?: string; sections: ThemeSectionInstance[] }>; sectionGroups: Record<string, { sections: ThemeSectionInstance[] }>; appEmbeds: { id: string; appId: string; enabled: boolean; settings: Record<string, ThemeJson> }[]; sourceVersion: number; metadata: { migrationWarnings: string[]; legacySnapshot?: ThemeJson } }
export interface ThemeManifest { schemaVersion: 1; theme: { id: string; name: string; version: string; editorContract: string; description: string; author?: string }; capabilities: { productTemplates: boolean; collectionTemplates: boolean; cartPresentation: ('page'|'drawer'|'popover')[]; appBlocks: boolean; appEmbeds: boolean; dynamicSources: string[]; customCss: boolean; responsiveOverrides: boolean }; templates: Record<string, { type: string; name: string; sections: ThemeSectionInstance[]; groups: string[]; assignable: boolean }>; sectionGroups: Record<string, { type: string; name: string; sections: ThemeSectionInstance[]; shared: boolean }>; sections: Record<string, { type: string; name: string; description: string; category: string; component: string; templates: string[]; settings: ThemeSetting[]; blocks: unknown[]; defaults: Record<string, ThemeJson>; presets: unknown[]; limit?: { min: number; max?: number }; appSlots: string[]; responsive: boolean }>; settings: ThemeSetting[]; presets: { id: string; name: string; settings: Record<string, ThemeJson> }[]; appSlots: string[]; requiredAssets: string[] }
export declare const ThemeSettingSchema: z.ZodType<ThemeSetting>;
export declare const ThemeBlockDefinitionSchema: z.ZodTypeAny;
export declare const ThemeSectionDefinitionSchema: z.ZodTypeAny;
export declare const ThemeSectionInstanceSchema: z.ZodType<ThemeSectionInstance>;
export declare const ThemeTemplateSchema: z.ZodTypeAny;
export declare const ThemeSectionGroupSchema: z.ZodTypeAny;
export declare const ThemeManifestSchema: z.ZodType<ThemeManifest>;
export declare const commerceSlots: readonly {
  key: string; type: 'product' | 'collection' | 'cart'; position: 'before' | 'after'; name: string; allowed: readonly string[];
}[];
export declare const ThemeConfigurationSchema: z.ZodType<ThemeConfiguration>;
export declare function validateThemeConfiguration(manifest: unknown, configuration: unknown): { success: boolean; issues: { path: (string | number)[]; message: string }[]; warnings: string[]; data?: ThemeConfiguration };
export declare function migrateLegacyStorefrontSnapshot(snapshot: unknown, themeId: string, themeVersion?: string): { success: true; data: ThemeConfiguration; warnings: string[] } | { success: false; issues: { path: (string | number)[]; message: string }[] };

export type ThemeLocaleStrings = Partial<Record<'searchPlaceholder' | 'viewAll' | 'quickAdd' | 'soldOut' | 'newsletterEmail' | 'newsletterSubscribe', string>>;
export interface ThemeStudio {
  templates: { id: string; name: string; type: 'product' | 'collection' }[];
  assignments: Record<'product' | 'collection', Record<string, string>>;
  metafields: { key: string; name: string; resource: 'store' | 'product' | 'collection' | 'page'; type: 'text' | 'number' | 'boolean' | 'image' | 'color' | 'url'; values: Record<string, string | number | boolean> }[];
  translations: Record<string, ThemeLocaleStrings>;
  blogs: { handle: string; name: string; posts: string[] }[];
}
export declare const ThemeStudioSchema: z.ZodType<ThemeStudio>;
export declare function resolveCommerceSlot(key: string): ((typeof commerceSlots)[number] & { templateId?: string }) | undefined;
