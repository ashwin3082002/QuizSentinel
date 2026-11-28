import type { ConfigEntry, OrgBrandingThemeInput, SecurityFloor } from '@quizsentinel/contracts';
import type { ResolvedConfigValue } from '@quizsentinel/ports';
import { DomainError } from './errors.js';

export interface FloorEnforcementResult<T> {
  readonly value: T;
  readonly clamped: boolean;
  readonly violationReason?: string;
}

export function enforceSecurityFloor(
  candidateValue: unknown,
  floor: SecurityFloor,
): FloorEnforcementResult<unknown> {
  if (floor.kind === 'min_number') {
    if (typeof candidateValue !== 'number' || !Number.isFinite(candidateValue)) {
      return { value: floor.min, clamped: true, violationReason: 'EXPECTED_NUMERIC_VALUE' };
    }
    if (candidateValue < floor.min) {
      return {
        value: floor.min,
        clamped: true,
        violationReason: `Value ${candidateValue} is below platform minimum floor ${floor.min}`,
      };
    }
    return { value: candidateValue, clamped: false };
  }

  if (floor.kind === 'max_number') {
    if (typeof candidateValue !== 'number' || !Number.isFinite(candidateValue)) {
      return { value: floor.max, clamped: true, violationReason: 'EXPECTED_NUMERIC_VALUE' };
    }
    if (candidateValue > floor.max) {
      return {
        value: floor.max,
        clamped: true,
        violationReason: `Value ${candidateValue} exceeds platform maximum cap ${floor.max}`,
      };
    }
    return { value: candidateValue, clamped: false };
  }

  if (floor.kind === 'boolean_true') {
    if (floor.required_true && candidateValue !== true) {
      return {
        value: true,
        clamped: true,
        violationReason: 'Platform security floor mandates this setting remain enabled',
      };
    }
    return { value: candidateValue, clamped: false };
  }

  // enum_rank
  const minIdx = floor.ordered_values.indexOf(floor.min_value);
  if (minIdx < 0) {
    throw new DomainError(
      'INVALID_SECURITY_FLOOR',
      500,
      `Security floor min_value '${floor.min_value}' is not in ordered_values`,
    );
  }
  const candIdx =
    typeof candidateValue === 'string' ? floor.ordered_values.indexOf(candidateValue) : -1;
  if (candIdx < minIdx) {
    return {
      value: floor.min_value,
      clamped: true,
      violationReason: `Value must meet or exceed '${floor.min_value}'`,
    };
  }
  return { value: candidateValue, clamped: false };
}

export function validateOrgConfigOverride(
  entry: ConfigEntry,
  candidateValue: unknown,
): { readonly valid: boolean; readonly reason?: string } {
  if (entry.override_policy === 'not_allowed') {
    return { valid: false, reason: `Overrides are not allowed for '${entry.key}'` };
  }
  if (entry.floor !== undefined) {
    const check = enforceSecurityFloor(candidateValue, entry.floor);
    if (check.clamped) {
      return { valid: false, reason: check.violationReason };
    }
  }
  return { valid: true };
}

export function resolveConfigValue<T>(
  platformEntry: ConfigEntry,
  orgOverrideValue: unknown | undefined,
): ResolvedConfigValue<T> {
  if (platformEntry.override_policy === 'not_allowed' || orgOverrideValue === undefined) {
    return {
      value: platformEntry.value as T,
      source: 'platform_default',
    };
  }
  if (platformEntry.floor !== undefined) {
    const enforced = enforceSecurityFloor(orgOverrideValue, platformEntry.floor);
    if (enforced.clamped) {
      return {
        value: enforced.value as T,
        source: 'floor_clamped',
      };
    }
  }
  return {
    value: orgOverrideValue as T,
    source: 'org_override',
  };
}

export type Tier3FallbackBehavior =
  | 'fallback_tier1'
  | 'fail_closed'
  | 'queue_retry'
  | 'skip_noop';

export function resolveWithTier3Fallback<T>(
  resolved: ResolvedConfigValue<T>,
  providerHealthy: boolean,
  fallbackBehavior: Tier3FallbackBehavior,
  tier1Default: T,
): { readonly value: T; readonly degradedAction: Tier3FallbackBehavior | 'normal' } {
  if (providerHealthy) {
    return { value: resolved.value, degradedAction: 'normal' };
  }
  if (fallbackBehavior === 'fail_closed') {
    throw new DomainError('INTEGRATION_FAIL_CLOSED', 503, 'Required security provider is unavailable');
  }
  if (fallbackBehavior === 'fallback_tier1') {
    return { value: tier1Default, degradedAction: 'fallback_tier1' };
  }
  return { value: resolved.value, degradedAction: fallbackBehavior };
}

function linearizeChannel(channel255: number): number {
  const srgb = channel255 / 255;
  return srgb <= 0.03928 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
}

export function computeRelativeLuminance(hexColor: string): number {
  const match = /^#([0-9a-fA-F]{6})$/.exec(hexColor);
  if (!match) {
    throw new DomainError('INVALID_HEX_COLOR', 422, `Invalid hex color '${hexColor}'`);
  }
  const hex = match[1]!;
  const r = Number.parseInt(hex.slice(0, 2), 16);
  const g = Number.parseInt(hex.slice(2, 4), 16);
  const b = Number.parseInt(hex.slice(4, 6), 16);
  return 0.2126 * linearizeChannel(r) + 0.7152 * linearizeChannel(g) + 0.0722 * linearizeChannel(b);
}

export function computeContrastRatio(foregroundHex: string, backgroundHex: string): number {
  const l1 = computeRelativeLuminance(foregroundHex);
  const l2 = computeRelativeLuminance(backgroundHex);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return Math.round(((lighter + 0.05) / (darker + 0.05)) * 100) / 100;
}

const LOCKED_THEME_EXACT = new Set(['exam-focus', 'exam-focus-dark']);
const LOCKED_STATUS_TOKEN_PREFIXES = [
  '--qs-success',
  '--qs-warning',
  '--qs-error',
  '--qs-info',
] as const;

function isLockedThemeToken(key: string): boolean {
  return (
    LOCKED_THEME_EXACT.has(key) ||
    LOCKED_STATUS_TOKEN_PREFIXES.some(
      (prefix) => key === prefix || key.startsWith(`${prefix}-`),
    )
  );
}

export function validateOrgBrandingColors(
  branding: OrgBrandingThemeInput,
  requestedTokenKeys: readonly string[] = [],
): { readonly valid: boolean; readonly primaryContrast: number; readonly accentContrast: number } {
  for (const key of requestedTokenKeys) {
    if (isLockedThemeToken(key)) {
      throw new DomainError(
        'LOCKED_THEME_TOKEN',
        422,
        `Theme token '${key}' is locked and cannot be overridden by organizations`,
      );
    }
  }
  const primaryContrast = computeContrastRatio(branding.brand_primary, '#FFFFFF');
  const accentContrast = computeContrastRatio(branding.brand_accent, '#FFFFFF');
  const valid = primaryContrast >= 4.5 && accentContrast >= 4.5;
  if (!valid) {
    throw new DomainError(
      'INSUFFICIENT_CONTRAST',
      422,
      `Brand colors must achieve >= 4.50:1 WCAG AA contrast on #FFFFFF (got primary=${primaryContrast}, accent=${accentContrast})`,
    );
  }
  return { valid, primaryContrast, accentContrast };
}
