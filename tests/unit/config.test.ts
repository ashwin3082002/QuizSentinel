import { describe, expect, it } from 'vitest';
import type { ConfigEntry } from '@quizsentinel/contracts';
import {
  DomainError,
  computeContrastRatio,
  computeRelativeLuminance,
  enforceSecurityFloor,
  resolveConfigValue,
  resolveWithTier3Fallback,
  validateOrgBrandingColors,
  validateOrgConfigOverride,
} from '@quizsentinel/domain';

describe('Config hierarchy, security floors, and Tier-3 fallback', () => {
  it('enforces min_number, max_number, boolean_true, and enum_rank security floors', () => {
    expect(enforceSecurityFloor('12', { kind: 'min_number', min: 12 })).toEqual({
      value: 12,
      clamped: true,
      violationReason: 'EXPECTED_NUMERIC_VALUE',
    });
    expect(enforceSecurityFloor(8, { kind: 'min_number', min: 12 })).toMatchObject({
      value: 12,
      clamped: true,
    });
    expect(enforceSecurityFloor(16, { kind: 'min_number', min: 12 })).toEqual({
      value: 16,
      clamped: false,
    });

    expect(enforceSecurityFloor(Number.NaN, { kind: 'max_number', max: 300 })).toEqual({
      value: 300,
      clamped: true,
      violationReason: 'EXPECTED_NUMERIC_VALUE',
    });
    expect(enforceSecurityFloor(500, { kind: 'max_number', max: 300 })).toMatchObject({
      value: 300,
      clamped: true,
    });
    expect(enforceSecurityFloor(120, { kind: 'max_number', max: 300 })).toEqual({
      value: 120,
      clamped: false,
    });

    expect(enforceSecurityFloor(false, { kind: 'boolean_true', required_true: true })).toMatchObject({
      value: true,
      clamped: true,
    });
    expect(enforceSecurityFloor(true, { kind: 'boolean_true', required_true: true })).toEqual({
      value: true,
      clamped: false,
    });
    expect(enforceSecurityFloor(false, { kind: 'boolean_true', required_true: false })).toEqual({
      value: false,
      clamped: false,
    });

    const enumFloor = {
      kind: 'enum_rank' as const,
      ordered_values: ['off', 'warn', 'strict'],
      min_value: 'warn',
    };
    expect(enforceSecurityFloor(123, enumFloor)).toMatchObject({ value: 'warn', clamped: true });
    expect(enforceSecurityFloor('off', enumFloor)).toMatchObject({ value: 'warn', clamped: true });
    expect(enforceSecurityFloor('strict', enumFloor)).toEqual({ value: 'strict', clamped: false });

    expect(() =>
      enforceSecurityFloor('strict', {
        kind: 'enum_rank',
        ordered_values: ['off', 'warn'],
        min_value: 'strict',
      }),
    ).toThrow(DomainError);
  });

  it('validates org overrides and resolves config precedence', () => {
    const lockedEntry: ConfigEntry = {
      key: 'security.audit_chain',
      value: true,
      override_policy: 'not_allowed',
    };
    expect(validateOrgConfigOverride(lockedEntry, false).valid).toBe(false);
    expect(resolveConfigValue(lockedEntry, false)).toEqual({
      value: true,
      source: 'platform_default',
    });

    const flooredEntry: ConfigEntry = {
      key: 'security.min_password_length',
      value: 14,
      override_policy: 'optional',
      floor: { kind: 'min_number', min: 12 },
    };
    expect(validateOrgConfigOverride(flooredEntry, 8).valid).toBe(false);
    expect(validateOrgConfigOverride(flooredEntry, 16)).toEqual({ valid: true });
    expect(resolveConfigValue(flooredEntry, undefined)).toEqual({
      value: 14,
      source: 'platform_default',
    });
    expect(resolveConfigValue(flooredEntry, 8)).toEqual({
      value: 12,
      source: 'floor_clamped',
    });
    expect(resolveConfigValue(flooredEntry, 18)).toEqual({
      value: 18,
      source: 'org_override',
    });

    const unflooredEntry: ConfigEntry = {
      key: 'ui.welcome_banner',
      value: 'Welcome',
      override_policy: 'optional',
    };
    expect(validateOrgConfigOverride(unflooredEntry, 'Hello')).toEqual({ valid: true });
    expect(resolveConfigValue(unflooredEntry, 'Hello')).toEqual({
      value: 'Hello',
      source: 'org_override',
    });
  });

  it('handles Tier-3 provider health and degraded fallback policies', () => {
    const resolved = { value: 'custom-provider', source: 'org_override' as const };
    expect(resolveWithTier3Fallback(resolved, true, 'fail_closed', 'tier1')).toEqual({
      value: 'custom-provider',
      degradedAction: 'normal',
    });
    expect(() => resolveWithTier3Fallback(resolved, false, 'fail_closed', 'tier1')).toThrow(
      DomainError,
    );
    expect(resolveWithTier3Fallback(resolved, false, 'fallback_tier1', 'tier1')).toEqual({
      value: 'tier1',
      degradedAction: 'fallback_tier1',
    });
    expect(resolveWithTier3Fallback(resolved, false, 'queue_retry', 'tier1')).toEqual({
      value: 'custom-provider',
      degradedAction: 'queue_retry',
    });
  });
});

describe('WCAG AA branding contrast and locked theme tokens', () => {
  it('computes relative luminance and contrast ratio accurately and rejects invalid hex colors', () => {
    expect(() => computeRelativeLuminance('red')).toThrow(DomainError);
    expect(computeRelativeLuminance('#000000')).toBe(0);
    expect(computeRelativeLuminance('#FFFFFF')).toBeCloseTo(1, 5);
    expect(computeContrastRatio('#000000', '#FFFFFF')).toBe(21);
    expect(computeContrastRatio('#FFFFFF', '#000000')).toBe(21);
  });

  it('validates WCAG >= 4.50:1 brand contrast and rejects locked exam-focus/status tokens', () => {
    expect(() =>
      validateOrgBrandingColors(
        { brand_primary: '#1E3A8A', brand_accent: '#0F766E' },
        ['exam-focus'],
      ),
    ).toThrow(DomainError);

    expect(() =>
      validateOrgBrandingColors(
        { brand_primary: '#1E3A8A', brand_accent: '#0F766E' },
        ['--qs-success'],
      ),
    ).toThrow(DomainError);

    expect(() =>
      validateOrgBrandingColors(
        { brand_primary: '#1E3A8A', brand_accent: '#0F766E' },
        ['--qs-warning-bg'],
      ),
    ).toThrow(DomainError);

    expect(() =>
      validateOrgBrandingColors(
        { brand_primary: '#CCCCCC', brand_accent: '#0F766E' },
        ['--qs-brand-primary'],
      ),
    ).toThrow('WCAG AA contrast');

    try {
      validateOrgBrandingColors({ brand_primary: '#1E3A8A', brand_accent: '#CCCCCC' });
    } catch (err) {
      expect(err).toBeInstanceOf(DomainError);
      expect((err as DomainError).code).toBe('INSUFFICIENT_CONTRAST');
    }

    const result = validateOrgBrandingColors({
      brand_primary: '#1E3A8A',
      brand_accent: '#0F766E',
    });
    expect(result.valid).toBe(true);
    expect(result.primaryContrast).toBeGreaterThanOrEqual(4.5);
    expect(result.accentContrast).toBeGreaterThanOrEqual(4.5);
  });
});
