import { z } from 'zod';
import { CHAT_PRESETS } from '../../../contracts/ai-chat.js';
import { PROMPT_DELIVERY_MODES, type PromptDeliveryMode } from '../../../core/prompt.js';

export type ChatPreference = {
  id: string;
  custom: string;
  delivery: PromptDeliveryMode;
  saved: boolean;
};
const key = 'flowslate:chat';
export function readChat(): ChatPreference {
  const fallback: ChatPreference = { id: 'copilot', custom: '', delivery: 'auto', saved: true };
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return fallback;
    const value: unknown = JSON.parse(raw);
    if (
      !value ||
      typeof value !== 'object' ||
      !('id' in value) ||
      typeof value.id !== 'string' ||
      !('custom' in value) ||
      typeof value.custom !== 'string' ||
      !(value.id === 'custom' || CHAT_PRESETS.some((item) => item.id === value.id))
    )
      return { ...fallback, saved: false };
    let delivery: PromptDeliveryMode = 'auto';
    if ('delivery' in value && value.delivery !== undefined) {
      const matched = PROMPT_DELIVERY_MODES.find((mode) => mode === value.delivery);
      if (!matched) return { ...fallback, saved: false };
      delivery = matched;
    }
    return { id: value.id, custom: value.custom, delivery, saved: true };
  } catch {
    return { ...fallback, saved: false };
  }
}
export function saveChat(
  id: string,
  custom: string,
  delivery: PromptDeliveryMode = 'auto',
): ChatPreference {
  try {
    localStorage.setItem(key, JSON.stringify({ id, custom, delivery }));
    return { id, custom, delivery, saved: true };
  } catch {
    return { id, custom, delivery, saved: false };
  }
}

const displayKey = 'power-flow-json-editor:editorPreferences';
export const whitespaceModes = ['none', 'boundary', 'selection', 'all'] as const;
const displaySchema = z.object({
  fontSize: z.number().int().min(10).max(24),
  wordWrap: z.enum(['on', 'off']),
  lineNumbers: z.enum(['on', 'off']),
  minimapEnabled: z.boolean(),
  foldingEnabled: z.boolean(),
  stickyScrollEnabled: z.boolean(),
  renderWhitespace: z.enum(whitespaceModes),
});
export type DisplayPreferences = z.infer<typeof displaySchema>;
export const defaultDisplay: DisplayPreferences = {
  fontSize: 14,
  wordWrap: 'off',
  lineNumbers: 'on',
  minimapEnabled: true,
  foldingEnabled: true,
  stickyScrollEnabled: true,
  renderWhitespace: 'selection',
};

export function readDisplay() {
  try {
    const raw = localStorage.getItem(displayKey);
    return {
      value: raw === null ? defaultDisplay : displaySchema.parse(JSON.parse(raw)),
      saved: true,
    };
  } catch {
    return { value: defaultDisplay, saved: false };
  }
}

export function saveDisplay(value: DisplayPreferences) {
  try {
    localStorage.setItem(displayKey, JSON.stringify({ ...value, tabSize: 2 }));
    return { value, saved: true };
  } catch {
    return { value, saved: false };
  }
}

const graphKey = 'power-flow-json-editor:flowVisualizationPreferences';
const graphSchema = z.object({
  inspectorVisible: z.boolean(),
  inspectorPosition: z.enum(['left', 'bottom']),
});
export type GraphPreferences = z.infer<typeof graphSchema>;
export function readGraphPreferences(): GraphPreferences {
  const defaults: GraphPreferences = { inspectorVisible: true, inspectorPosition: 'left' };
  try {
    const raw = localStorage.getItem(graphKey);
    return raw ? graphSchema.parse(JSON.parse(raw)) : defaults;
  } catch {
    return defaults;
  }
}
export function saveGraphPreferences(value: GraphPreferences) {
  try {
    localStorage.setItem(graphKey, JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}
