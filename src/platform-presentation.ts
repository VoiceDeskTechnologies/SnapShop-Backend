import { z } from 'zod';

const color = z.string().regex(/^#[0-9a-f]{6}$/i);
const webUrl = z.string().max(2000).refine(value => {
  if (!value) return true;
  return URL.canParse(value) && new URL(value).protocol === 'https:';
});
const actionUrl = z.string().max(2000).refine(value => {
  if (!value) return true;
  if (/[\\\p{Cc}]/u.test(value)) return false;
  return value.startsWith('/') ? !value.startsWith('//') : URL.canParse(value) && new URL(value).protocol === 'https:';
});

export const announcementPresentation = z.object({
  placement: z.enum(['bar', 'popup', 'both']),
  barMotion: z.enum(['still', 'scroll', 'bounce', 'glow']),
  speed: z.number().int().min(8).max(45),
  popupPreset: z.enum(['bulletin', 'launch', 'celebration', 'holiday', 'jamaica']),
  effect: z.enum(['none', 'ribbons', 'sparkles', 'snow']),
  background: color,
  text: color,
  accent: color,
  imageUrl: webUrl,
  actionLabel: z.string().trim().max(45),
  actionUrl,
}).strict().refine(value => Boolean(value.actionLabel) === Boolean(value.actionUrl), {
  path: ['actionUrl'], message: 'Provide both the button label and destination.',
});

export const platformAppearance = z.object({
  preset: z.enum(['standard', 'christmas', 'new-year', 'easter', 'independence', 'emancipation', 'carnival']),
  ornament: z.boolean(),
  motion: z.boolean(),
  accents: z.boolean(),
}).strict();

export const appearanceKey = 'platform.appearance';
export const announcementDesignKey = (id: string) => 'announcement.design.' + id;
